import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { createProxyServer, hasAccountRateLimitHeaders } from '../src/proxy-server.js';

// 枠ヘッダ（anthropic-ratelimit-*）の無い上流 429 で口座を止めないこと。
// 経緯: 2026-11-30、サブスクリプションでログインした Claude Code の起動直後の要求が
// unified 系の枠ヘッダの無い 429 を受け、口座の一時停止で本番の多数のセッションが別口座へ退避した
// （ほかの枠ヘッダの有無は記録されていない）。

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref?.();
  cleanups.push(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startUpstream(headersFor) {
  const seen = [];
  const url = await listen(http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      const status = headersFor.status ?? 429;
      res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_upstream', ...headersFor.headers });
      res.end(JSON.stringify(status === 200
        ? { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 } }
        : { type: 'error', error: { type: 'rate_limit_error', message: 'synthetic' } }));
    });
  }));
  return { url, seen };
}

async function startProxy(upstreamUrl, logLines, extraConfig = {}, extraOptions = {}) {
  const secretStore = new MemorySecretStore();
  for (const id of ['acct_1', 'acct_2']) await secretStore.set(id, { accessToken: `access-token-${id}` });
  const accountManager = new AccountManager({
    accounts: [{ id: 'acct_1', type: 'oauth' }, { id: 'acct_2', type: 'oauth' }],
    now: () => Date.now(),
  });
  const url = await listen(createProxyServer({
    accountManager,
    secretStore,
    config: { upstream: upstreamUrl, usagePolling: { enabled: false }, ...extraConfig },
    logger: line => logLines.push(line),
    ...extraOptions,
  }));
  return { url, accountManager };
}

function post(url, model = 'claude-haiku-5-5', extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${url}/v1/messages`);
    const req = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }));
  });
}

describe('hasAccountRateLimitHeaders', () => {
  it('is true only when an anthropic-ratelimit-* header name is present', () => {
    assert.equal(hasAccountRateLimitHeaders(null), false);
    assert.equal(hasAccountRateLimitHeaders({}), false);
    assert.equal(hasAccountRateLimitHeaders({ 'retry-after': '30', 'request-id': 'x' }), false);
    assert.equal(hasAccountRateLimitHeaders({ 'anthropic-ratelimit-unified-status': 'rejected' }), true);
    assert.equal(hasAccountRateLimitHeaders({ 'anthropic-ratelimit-requests-remaining': '0' }), true);
    assert.equal(hasAccountRateLimitHeaders({ 'Anthropic-RateLimit-Unified-7d-Utilization': '1' }), true);
  });
});

describe('upstream 429 without anthropic-ratelimit-* headers', () => {
  it('passes the 429 through unchanged and does not hold the account', async () => {
    const upstream = await startUpstream({ headers: { 'retry-after': '30' } });
    const logLines = [];
    const proxy = await startProxy(upstream.url, logLines);

    const response = await post(proxy.url);

    assert.equal(response.status, 429, 'そのまま返す');
    assert.equal(response.headers['request-id'], 'req_upstream');
    assert.match(response.body, /rate_limit_error/);
    const account = proxy.accountManager.accounts.find(item => item.id === 'acct_1');
    assert.equal(account.rateLimitedUntil ?? null, null, '口座を一時停止にしない');
    assert.equal(proxy.accountManager.getStatus().currentAccount, 'acct_1', '今の口座を動かさない');
    assert.equal(proxy.accountManager.unavailableReason(account) ?? null, null);
    assert.ok(logLines.some(line => /rate-limit-hold-skipped account=acct_1 .*reason=no-ratelimit-headers/.test(line)));
    assert.ok(logLines.some(line => / proxy account=acct_1 .*status=429 .*outcome=rate-limit-passthrough/.test(line)), 'outcome の語は変えない');
  });

  it('keeps the pinned session (and its cache) on the same account', async () => {
    const upstream = await startUpstream({ headers: {} });
    const proxy = await startProxy(upstream.url, [], { sessionAffinity: { mode: 'on' } });
    const session = { 'x-claude-code-session-id': 'session-pinned-0001' };
    await post(proxy.url, 'claude-haiku-5-5', session);
    await post(proxy.url, 'claude-haiku-5-5', session);
    assert.equal(upstream.seen.length, 2);
    assert.equal(upstream.seen[1], upstream.seen[0], '別口座へ迂回しない');
  });
});

describe('upstream 429 without anthropic-ratelimit-* headers on a Fable request', () => {
  // Fable の枠切れの 429 は枠ヘッダを持たないことがあるため、従来どおり同じ口座の利用量で確かめる
  // （利用量が枯渇を示したときだけ別口座へ1回再送する。既存の proxy-server.test.js が扱う）。
  // 利用量が枯渇を示さなければ、口座を止めずに元の 429 をそのまま返す。
  it('confirms via same-account usage only, then returns the 429 without holding the account', async () => {
    const upstream = await startUpstream({ headers: {} });
    let usageCalls = 0;
    const proxy = await startProxy(upstream.url, [], {}, {
      usageFetcher: async () => {
        usageCalls += 1;
        return { scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: new Date(Date.now() + 86_400_000).toISOString() }] };
      },
    });
    const response = await post(proxy.url, 'claude-fable-5-1');
    assert.equal(response.status, 429, 'そのまま返す');
    assert.match(response.body, /rate_limit_error/);
    assert.equal(usageCalls, 1, '差し替えた利用量の口だけを使う（外へ出ない）');
    assert.equal(upstream.seen.length, 1, '別口座へ再送しない');
    const account = proxy.accountManager.accounts.find(item => item.id === 'acct_1');
    assert.equal(account.rateLimitedUntil ?? null, null);
  });
});

describe('upstream 429 with anthropic-ratelimit-* headers (unchanged behavior)', () => {
  it('still holds the account', async () => {
    const upstream = await startUpstream({
      headers: { 'retry-after': '30', 'anthropic-ratelimit-unified-status': 'allowed' },
    });
    const logLines = [];
    const proxy = await startProxy(upstream.url, logLines);

    const response = await post(proxy.url);

    assert.equal(response.status, 429);
    const account = proxy.accountManager.accounts.find(item => item.id === 'acct_1');
    assert.notEqual(account.rateLimitedUntil ?? null, null, '従来どおり一時停止にする');
    assert.equal(logLines.some(line => line.includes('rate-limit-hold-skipped')), false);
  });
});
