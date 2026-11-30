import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { createProxyServer } from '../src/proxy-server.js';
import { SessionAffinity } from '../src/session-affinity.js';

// GET /internal/session/<sid>: そのセッションを実際に処理した口座と、その口座の枠の値を返す読み取り口。
// sid は statusline が stdin の session_id から作る sha256 先頭12桁（proxy 行の sid= と同じ）。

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

const sidOf = sessionId => createHash('sha256').update(sessionId).digest('hex').slice(0, 12);

async function startUpstream() {
  return listen(http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-7d-utilization': '0.42',
        'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 3600),
      });
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5',
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  }));
}

async function startProxy(upstreamUrl, { mode = 'on' } = {}) {
  const secretStore = new MemorySecretStore();
  for (const id of ['acct_1', 'acct_2']) await secretStore.set(id, { accessToken: `access-token-${id}` });
  const accountManager = new AccountManager({
    accounts: [
      { id: 'acct_1', name: 'one@example.com', type: 'oauth' },
      { id: 'acct_2', name: 'two@example.com', type: 'oauth' },
    ],
    now: () => Date.now(),
  });
  const url = await listen(createProxyServer({
    accountManager,
    secretStore,
    config: { upstream: upstreamUrl, usagePolling: { enabled: false }, sessionAffinity: { mode } },
    logger: () => {},
  }));
  return { url, accountManager };
}

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({
      hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 本文が JSON でないときは null */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const ask = (url, sessionId) => request(`${url}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId },
  body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
});

describe('GET /internal/session/<sid>', () => {
  it('returns the account that served the session and its quota', async () => {
    const proxy = await startProxy(await startUpstream());
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const served = await ask(proxy.url, sessionId);
    assert.equal(served.status, 200);

    const response = await request(`${proxy.url}/internal/session/${sidOf(sessionId)}`);

    assert.equal(response.status, 200);
    assert.equal(response.json.sid, '11e594f48195', 'proxy 行の sid= と同じ値（sha256 の先頭12桁）');
    assert.equal(response.json.affinityMode, 'on');
    const session = response.json.session;
    assert.ok(session, '表にある');
    assert.ok(['acct_1', 'acct_2'].includes(session.lastSent.id));
    assert.equal(session.lastSent.id, session.bound.id);
    assert.match(session.lastSent.name, /@example\.com$/);
    assert.equal(session.lastSent.quota.unified7d, 0.42, '処理した口座の枠の値');
    assert.equal(session.requests, 1);
  });

  it('returns session:null for an unknown sid and when affinity is off', async () => {
    const upstreamUrl = await startUpstream();
    const on = await startProxy(upstreamUrl);
    const unknown = await request(`${on.url}/internal/session/000000000000`);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json.session, null);
    assert.equal(unknown.json.currentAccount, 'acct_1');

    const off = await startProxy(upstreamUrl, { mode: 'off' });
    await ask(off.url, 'session-off-0001');
    const response = await request(`${off.url}/internal/session/${sidOf('session-off-0001')}`);
    assert.equal(response.status, 200);
    assert.equal(response.json.affinityMode, 'off');
    assert.equal(response.json.session, null);
  });

  it('rejects malformed sid and family with 400', async () => {
    const proxy = await startProxy(await startUpstream());
    for (const path of ['/internal/session/xyz', '/internal/session/ABCDEF012345', '/internal/session/0123456789ab/extra', '/internal/session/']) {
      const response = await request(`${proxy.url}${path}`);
      assert.equal(response.status, 400, path);
    }
    const badFamily = await request(`${proxy.url}/internal/session/0123456789ab?family=Fable!`);
    assert.equal(badFamily.status, 400);
  });

  it('answers other methods locally with 405 and never forwards them upstream', async () => {
    let upstreamHits = 0;
    const upstreamUrl = await listen(http.createServer((req, res) => { upstreamHits += 1; req.resume(); res.end('{}'); }));
    const proxy = await startProxy(upstreamUrl);
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
      const response = await request(`${proxy.url}/internal/session/0123456789ab`, { method });
      assert.equal(response.status, 405, method);
    }
    // 絶対 URI 形式（http://host/internal/session/...）でも、上流へは送らない
    const target = new URL(proxy.url);
    for (const method of ['GET', 'POST']) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: target.hostname, port: target.port, method,
          path: `${upstreamUrl}/internal/session/0123456789ab`,
        }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, method === 'GET' ? 200 : 405, `absolute ${method}`);
    }
    assert.equal(upstreamHits, 0);
  });

  it('does not change the affinity table', async () => {
    const proxy = await startProxy(await startUpstream());
    await ask(proxy.url, 'session-readonly-0001');
    const before = await request(`${proxy.url}/internal/status`);
    for (let index = 0; index < 3; index += 1) {
      await request(`${proxy.url}/internal/session/${sidOf('session-readonly-0001')}?family=fable`);
    }
    const after = await request(`${proxy.url}/internal/status`);
    assert.deepEqual(after.json.sessionAffinity.sessions, before.json.sessionAffinity.sessions);
    assert.deepEqual(after.json.sessionAffinity.requests, before.json.sessionAffinity.requests);
    assert.deepEqual(after.json.sessionAffinity.switchesByReason, before.json.sessionAffinity.switchesByReason);
  });
});

describe('SessionAffinity#peek', () => {
  it('reads a binding by hash without changing the table, and hides idle entries without dropping them', () => {
    let now = 1_000_000;
    const affinity = new SessionAffinity({ mode: 'on', now: () => now });
    const sessionId = 'session-peek-0001';
    affinity.note(sessionId, { account: 'home' });
    affinity.note(sessionId, { account: 'family', modelFamily: 'fable', reason: 'family_exhausted' });
    affinity.noteSent(sessionId, 'family');
    const exported = JSON.stringify(affinity.export());

    const view = affinity.peek(sidOf(sessionId), { modelFamily: 'fable' });
    assert.equal(view.bound, 'family');
    assert.equal(view.home, 'home');
    assert.equal(view.lastSent, 'family');
    assert.equal(affinity.peek(sidOf(sessionId)).bound, 'home', '系統なしは home');
    assert.equal(affinity.peek('not-a-hash'), null);
    assert.equal(affinity.peek(sidOf('unknown-session')), null);

    now += 365 * 24 * 3_600_000;
    assert.equal(affinity.peek(sidOf(sessionId)), null, '期限切れは見せない');
    assert.equal(affinity.size, 1, '期限切れでも落とさない（読むだけ）');
    now -= 365 * 24 * 3_600_000;
    assert.equal(JSON.stringify(affinity.export()), exported, '表は変わらない');
  });
});
