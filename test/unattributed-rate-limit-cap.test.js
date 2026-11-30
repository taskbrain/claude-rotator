import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { createProxyServer } from '../src/proxy-server.js';
import {
  createReactiveConfirmLimiter,
  createUnattributedRateLimitTracker,
  normalizeUnattributedRateLimitCap,
  parseRetryAfterSeconds,
} from '../src/unattributed-rate-limit.js';

// 枠ヘッダ（anthropic-ratelimit-*）の無い 429 が同じ口座で続いたときの上限と、Fable の利用量照会の上限。

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function fakeClock(start = 1_800_000_000_000) {
  const clock = { ms: start };
  return { clock, now: () => clock.ms };
}

describe('createUnattributedRateLimitTracker', () => {
  const account = { id: 'acct_1' };
  const fire = (tracker, clock, steps) => {
    let decision = null;
    for (const [advanceMs, session, retryAfterSeconds] of steps) {
      clock.ms += advanceMs;
      decision = tracker.record(account, { session, retryAfterSeconds }) ?? decision;
    }
    return decision;
  };

  it('does not fire on two 429s in the same second from one session (the startup burst)', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    assert.equal(fire(tracker, clock, [[0, 's1'], [0, 's1']]), null);
  });

  it('does not fire on one session repeating five times within 60 seconds', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    assert.equal(fire(tracker, clock, [[0, 's1'], [10_000, 's1'], [10_000, 's1'], [10_000, 's1'], [10_000, 's1']]), null);
  });

  it('rule A: four 429s from two sessions over at least 5 seconds', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    assert.equal(fire(tracker, clock, [[0, 's1'], [1_000, 's2'], [1_000, 's1']]), null);
    assert.equal(tracker.record(account, { session: 's2' }), null, '4回目でも 2秒では成立しない');
    clock.ms += 3_000;
    assert.deepEqual(tracker.record(account, { session: 's1' }), { rule: 'A', count: 5, sessions: 2, spanSeconds: 5, holdSeconds: 30 });
  });

  it('counts requests without a session as one session', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    assert.equal(fire(tracker, clock, [[0, null], [2_000, null], [2_000, null], [2_000, null]]), null);
  });

  it('rule B: six 429s over at least 60 seconds regardless of sessions', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const decision = fire(tracker, clock, [[0, 's1'], [12_000, 's1'], [12_000, 's1'], [12_000, 's1'], [12_000, 's1'], [12_000, 's1']]);
    assert.equal(decision.rule, 'B');
    assert.equal(decision.count, 6);
  });

  it('starts over after a success, and forgets 429s older than 180 seconds', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    fire(tracker, clock, [[0, 's1'], [2_000, 's2'], [2_000, 's1']]);
    tracker.success(account);
    assert.equal(fire(tracker, clock, [[2_000, 's2'], [2_000, 's1'], [2_000, 's2']]), null, '成功の後は3回目');

    const other = createUnattributedRateLimitTracker({ now });
    for (const session of ['s1', 's2', 's1']) { clock.ms += 1_000; other.record(account, { session }); }
    clock.ms += 181_000;
    assert.equal(other.record(account, { session: 's2' }), null, '古い3件は数えない');
  });

  it('rounds retry-after into 10-60 seconds, doubles a repeat within 10 minutes of an actual release up to 300, and resets after', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const burst = retryAfterSeconds => fire(tracker, clock, [[0, 's1', retryAfterSeconds], [2_000, 's2', retryAfterSeconds], [2_000, 's1', retryAfterSeconds], [2_000, 's2', retryAfterSeconds]]);
    const hold = retryAfterSeconds => {
      const decision = burst(retryAfterSeconds);
      tracker.commitHold(account, decision.holdSeconds);
      return decision.holdSeconds;
    };
    assert.equal(hold(5), 10);
    clock.ms += 11 * 60_000;
    assert.equal(hold(120), 60);
    clock.ms += 11 * 60_000;
    assert.equal(hold(null), 30);
    assert.equal(burst(null).holdSeconds, 30, '停止中の再成立は倍にしない');
    clock.ms += 60_000;
    assert.equal(hold(null), 60, '解除から10分以内の再成立は倍');
    clock.ms += 61_000;
    assert.equal(hold(null), 120);
    clock.ms += 121_000;
    assert.equal(hold(null), 240);
    clock.ms += 241_000;
    assert.equal(hold(null), 300, '上限300秒');
    clock.ms += 300_000 + 10 * 60_000 + 1;
    assert.equal(burst(null).holdSeconds, 30, '解除から10分を過ぎたら元に戻る');
  });

  it('does not double after decisions that did not hold (observe, or no other account)', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const burst = () => fire(tracker, clock, [[0, 's1'], [2_000, 's2'], [2_000, 's1'], [2_000, 's2']]);
    assert.equal(burst().holdSeconds, 30);
    clock.ms += 60_000;
    assert.equal(burst().holdSeconds, 30);
  });

  it('keys state by account id, so a reload that rebuilds account objects keeps the count', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    for (const session of ['s1', 's2', 's1']) { clock.ms += 2_000; tracker.record({ id: 'acct' }, { session }); }
    clock.ms += 2_000;
    assert.equal(tracker.record({ id: 'acct' }, { session: 's2' })?.rule, 'A');
  });

  it('drops 429s whose headers are older than 180 seconds at the time of the decision', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const snapshots = [];
    for (const offset of [0, 1_000, 2_000, 179_000]) { clock.ms += offset - (snapshots.length ? snapshots.at(-1).offset : 0); snapshots.push({ offset, snapshot: tracker.snapshot(account) }); }
    clock.ms += 2_000;
    let decision = null;
    for (const [index, item] of snapshots.entries()) decision = tracker.record(account, { session: `s${index % 2}`, snapshot: item.snapshot });
    assert.equal(decision, null, '判定の時点で180秒を超えた見出しは数えない');
  });

  it('does not carry a 429 whose headers came before a decision into the next sequence', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const pending = tracker.snapshot(account);
    for (const session of ['s1', 's2', 's1', 's2']) { clock.ms += 2_000; tracker.record(account, { session }); }
    assert.equal(tracker.record(account, { session: 's1', snapshot: pending }), null);
    for (const session of ['s2', 's1']) { clock.ms += 2_000; tracker.record(account, { session }); }
    clock.ms += 2_000;
    assert.equal(tracker.record(account, { session: 's2' }), null, '成立の後の3件だけでは成立しない');
  });

  it('forgets the state of accounts whose upstream changed or that were removed', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    for (const session of ['s1', 's2', 's1']) { clock.ms += 2_000; tracker.record({ id: 'acct' }, { session }); }
    tracker.retain(id => id !== 'acct');
    clock.ms += 2_000;
    assert.equal(tracker.record({ id: 'acct' }, { session: 's2' }), null);
    const limiter = createReactiveConfirmLimiter({ now });
    limiter.remember({ id: 'acct' }, 'token-a', 'failed');
    limiter.retain(() => false);
    assert.equal(limiter.blockReason({ id: 'acct' }, 'token-a'), null);
  });

  it('counts at the header time, and drops a 429 whose headers came before a later success', () => {
    const { clock, now } = fakeClock();
    const tracker = createUnattributedRateLimitTracker({ now });
    const early = tracker.snapshot(account);
    clock.ms += 2_000;
    tracker.success(account);
    assert.equal(tracker.record(account, { session: 's1', snapshot: early }), null);
    const snapshots = [];
    for (let index = 0; index < 4; index += 1) { snapshots.push(tracker.snapshot(account)); clock.ms += 2_000; }
    clock.ms += 30_000;
    let decision = null;
    for (const [index, snapshot] of snapshots.entries()) decision = tracker.record(account, { session: `s${index % 2}`, snapshot });
    assert.equal(decision?.rule, 'A');
    assert.equal(decision.spanSeconds, 6, '見出しの時刻で幅を測る');
  });
});

describe('parseRetryAfterSeconds / normalizeUnattributedRateLimitCap', () => {
  it('reads seconds and HTTP dates, and null otherwise', () => {
    const now = Date.parse('2026-12-01T00:00:00Z');
    assert.equal(parseRetryAfterSeconds('45', now), 45);
    assert.equal(parseRetryAfterSeconds(['7'], now), 7);
    assert.equal(parseRetryAfterSeconds('Tue, 01 Dec 2026 00:00:20 GMT', now), 20);
    assert.equal(parseRetryAfterSeconds('soon', now), null);
    assert.equal(parseRetryAfterSeconds('1.5', now), null, '小数は日時として読まない');
    assert.equal(parseRetryAfterSeconds('2026-01-01T00:00:00Z', now), null, 'HTTP 日時の形だけを受ける');
    assert.equal(parseRetryAfterSeconds(undefined, now), null);
  });

  it('defaults to observe', () => {
    assert.deepEqual(normalizeUnattributedRateLimitCap(undefined), { mode: 'observe' });
    assert.deepEqual(normalizeUnattributedRateLimitCap({ mode: 'yes' }), { mode: 'observe' });
    assert.deepEqual(normalizeUnattributedRateLimitCap({ mode: 'on' }), { mode: 'on' });
    assert.deepEqual(normalizeUnattributedRateLimitCap({ mode: 'off' }), { mode: 'off' });
  });
});

describe('createReactiveConfirmLimiter', () => {
  it('remembers not-exhausted for 60s and failures for 30s per token', () => {
    const { clock, now } = fakeClock();
    const limiter = createReactiveConfirmLimiter({ now });
    const account = { id: 'acct_1' };
    limiter.remember(account, 'token-a', 'not-exhausted');
    assert.equal(limiter.blockReason(account, 'token-a'), 'recent-not-exhausted');
    assert.equal(limiter.blockReason(account, 'token-b'), null, 'トークンが替われば使わない');
    clock.ms += 60_000;
    assert.equal(limiter.blockReason(account, 'token-a'), null);
    limiter.remember(account, 'token-a', 'failed');
    clock.ms += 29_999;
    assert.equal(limiter.blockReason(account, 'token-a'), 'recent-failure');
    clock.ms += 1;
    assert.equal(limiter.blockReason(account, 'token-a'), null);
  });

  it('remembers an undecided result for 30 seconds with its own reason', () => {
    const { clock, now } = fakeClock();
    const limiter = createReactiveConfirmLimiter({ now });
    const account = { id: 'acct_1' };
    limiter.remember(account, 'token-a', 'undecided');
    clock.ms += 29_999;
    assert.equal(limiter.blockReason(account, 'token-a'), 'recent-undecided');
    clock.ms += 1;
    assert.equal(limiter.blockReason(account, 'token-a'), null);
  });

  it('allows 12 new confirmations per account per hour, but joining one in flight is free', () => {
    const { clock, now } = fakeClock();
    const start = clock.ms;
    const limiter = createReactiveConfirmLimiter({ now });
    const account = { id: 'acct_1' };
    for (let index = 0; index < 12; index += 1) {
      assert.equal(limiter.blockReason(account, 'token-a'), null, `start ${index + 1}`);
      limiter.started(account);
      clock.ms += 60_000;
    }
    assert.equal(limiter.blockReason(account, 'token-a'), 'hourly-limit', '13回目');
    assert.equal(limiter.blockReason(account, 'token-a', { joinable: true }), null);
    assert.equal(limiter.blockReason({ id: 'acct_2' }, 'token-a'), null, '別の口座は別に数える');
    assert.equal(limiter.blockReason({ id: 'acct_1' }, 'token-a'), 'hourly-limit', '作り直した口座オブジェクトでも数は残る');
    clock.ms = start + 3_600_000;
    assert.equal(limiter.blockReason(account, 'token-a'), null, '最初の1件が1時間より古くなった');
  });
});

// ---- プロキシを通した試験 ----

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref?.();
  cleanups.push(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startUpstream(state = {}) {
  const seen = [];
  const url = await listen(http.createServer((req, res) => {
    seen.push({ authorization: req.headers.authorization, path: req.url });
    req.resume();
    req.on('end', () => {
      const status = state.status ?? 429;
      res.writeHead(status, { 'content-type': 'application/json', ...(state.headers || {}) });
      res.end(JSON.stringify(status === 200
        ? { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 } }
        : { type: 'error', error: { type: 'rate_limit_error', message: 'synthetic' } }));
    });
  }));
  return { url, seen, state };
}

async function startProxy(upstream, { clock, config = {}, options = {} } = {}) {
  const upstreamUrl = typeof upstream === 'string' ? upstream : upstream.url;
  const secretStore = new MemorySecretStore();
  for (const id of ['acct_1', 'acct_2']) await secretStore.set(id, { accessToken: `access-token-${id}` });
  const accountManager = new AccountManager({
    accounts: [{ id: 'acct_1', type: 'oauth' }, { id: 'acct_2', type: 'oauth' }],
    now: () => clock.ms,
  });
  const logLines = [];
  const url = await listen(createProxyServer({
    accountManager,
    secretStore,
    config: { upstream: upstreamUrl, usagePolling: { enabled: false }, sessionAffinity: { mode: 'on' }, ...config },
    logger: line => logLines.push(line),
    ...options,
  }));
  return { url, accountManager, logLines, state: typeof upstream === 'string' ? null : upstream.state };
}

function request(url, { method = 'POST', path = '/v1/messages', model = 'claude-haiku-5-5', session = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${url}${path}`);
    const req = http.request({
      hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method,
      headers: { 'content-type': 'application/json', ...(session ? { 'x-claude-code-session-id': session } : {}) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 本文が JSON でないとき */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }));
  });
}

// 2つのセッションを acct_1 に固定する（acct_2 を少しだけ止めた間に 200 で結び付け、止めを解く）。
async function pinSessionsToAcct1(proxy, clock, state) {
  proxy.accountManager.markRateLimited('acct_2', 1);
  state.status = 200;
  for (const session of ['session-cap-0001', 'session-cap-0002']) {
    assert.equal((await request(proxy.url, { session })).status, 200);
  }
  state.status = 429;
  clock.ms += 2_000;
  assert.equal(proxy.accountManager.isAvailable(proxy.accountManager.accounts.find(item => item.id === 'acct_2')), true);
}

// 2セッションから 2秒おきに4回（最初から最後まで6秒）＝ A が成立する並び
async function spreadBurst(proxy, clock, options = {}) {
  if (proxy.state && !options.skipPin) await pinSessionsToAcct1(proxy, clock, proxy.state);
  const sessions = ['session-cap-0001', 'session-cap-0002', 'session-cap-0001', 'session-cap-0002'];
  for (const [index, session] of sessions.entries()) {
    if (index > 0) clock.ms += 2_000;
    const response = await request(proxy.url, { session, path: options.path });
    assert.equal(response.status, 429, '429 はそのまま返す');
  }
}

const acct1 = proxy => proxy.accountManager.accounts.find(item => item.id === 'acct_1');

describe('proxy: cap on repeated 429s without anthropic-ratelimit-* headers', () => {
  it('defaults to observe: logs would-cap and never holds the account', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const proxy = await startProxy(upstream, { clock });
    await spreadBurst(proxy, clock);
    assert.equal(acct1(proxy).rateLimitedUntil ?? null, null, '止めない');
    assert.ok(proxy.logLines.some(line => /rate-limit-hold-would-cap account=acct_1 rule=A count=4 sessions=2 spanSec=6 holdSec=30 wouldHold=yes/.test(line)));
    assert.equal(proxy.logLines.some(line => line.includes('rate-limit-hold-capped')), false);
    const health = await request(proxy.url, { method: 'GET', path: '/internal/health' });
    assert.equal(health.json.unattributedRateLimitCap, 'observe');
  });

  it('mode on: holds the account for 30 seconds and logs capped', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const proxy = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'on' } } });
    await spreadBurst(proxy, clock);
    assert.equal(acct1(proxy).rateLimitedUntil, clock.ms + 30_000);
    assert.ok(proxy.logLines.some(line => /rate-limit-hold-capped account=acct_1 rule=A count=4 sessions=2 spanSec=6 holdSec=30$/.test(line)));
  });

  it('mode on: rounds retry-after down to 60 seconds', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({ headers: { 'retry-after': '120' } });
    const proxy = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'on' } } });
    await spreadBurst(proxy, clock);
    assert.equal(acct1(proxy).rateLimitedUntil, clock.ms + 60_000);
  });

  it('mode on: does not hold the last usable account', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const proxy = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'on' } } });
    await pinSessionsToAcct1(proxy, clock, proxy.state);
    proxy.accountManager.markRateLimited('acct_2', 600);
    await spreadBurst(proxy, clock, { skipPin: true });
    assert.equal(acct1(proxy).rateLimitedUntil ?? null, null);
    assert.ok(proxy.logLines.some(line => /rate-limit-hold-cap-skipped account=acct_1 rule=A .* reason=no-other-account/.test(line)));
  });

  it('starts over after a 2xx on the same account', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream();
    const state = upstream.state;
    const proxy = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'on' } } });
    await pinSessionsToAcct1(proxy, clock, state);
    for (const session of ['session-cap-0001', 'session-cap-0002', 'session-cap-0001']) {
      await request(proxy.url, { session }); clock.ms += 2_000;
    }
    state.status = 200;
    assert.equal((await request(proxy.url, { session: 'session-cap-0001' })).status, 200);
    state.status = 429;
    for (const session of ['session-cap-0002', 'session-cap-0001', 'session-cap-0002']) {
      clock.ms += 2_000; await request(proxy.url, { session });
    }
    assert.equal(acct1(proxy).rateLimitedUntil ?? null, null);
    assert.equal(proxy.logLines.some(line => line.includes('rate-limit-hold-capped')), false);
  });

  it('counts only POST /v1/messages', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const proxy = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'on' } } });
    await spreadBurst(proxy, clock, { path: '/v1/messages/count_tokens' });
    assert.equal(acct1(proxy).rateLimitedUntil ?? null, null);
    assert.equal(proxy.logLines.some(line => /rate-limit-hold-(capped|would-cap)/.test(line)), false);
  });

  it('mode off counts nothing; 429s with headers still hold immediately as before', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const off = await startProxy(upstream, { clock, config: { unattributedRateLimitCap: { mode: 'off' } } });
    await spreadBurst(off, clock);
    assert.equal(off.logLines.some(line => /rate-limit-hold-(capped|would-cap)/.test(line)), false);

    const withHeaders = await startUpstream({ headers: { 'anthropic-ratelimit-requests-remaining': '0' } });
    const proxy = await startProxy(withHeaders, { clock });
    assert.equal((await request(proxy.url, { session: 'session-cap-0001' })).status, 429);
    assert.equal(acct1(proxy).rateLimitedUntil, clock.ms + 60_000);
  });

  it('does not count a 429 on the internal resend after a token refresh', async () => {
    const { clock } = fakeClock(Date.now());
    let hits = 0;
    const url = await listen(http.createServer((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        // 論理要求ごとに、最初の送信は 401、更新後の再送は枠ヘッダの無い 429
        res.writeHead(hits % 2 === 1 ? 401 : 429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: hits % 2 === 1 ? 'authentication_error' : 'rate_limit_error', message: 'synthetic' } }));
      });
    }));
    const secretStore = new MemorySecretStore();
    for (const id of ['acct_1', 'acct_2']) {
      await secretStore.set(id, {
        accessToken: `access-token-${id}`, refreshToken: `refresh-token-${id}`, expiresAt: clock.ms + 86_400_000,
        scopes: ['user:profile', 'user:inference'], refreshTokenExpiresAt: 9999999999999,
      });
    }
    const accountManager = new AccountManager({
      accounts: [{ id: 'acct_1', type: 'oauth' }, { id: 'acct_2', type: 'oauth' }],
      now: () => clock.ms,
    });
    let refreshes = 0;
    const logLines = [];
    const proxyUrl = await listen(createProxyServer({
      accountManager,
      secretStore,
      config: { upstream: url, usagePolling: { enabled: false } },
      logger: line => logLines.push(line),
      tokenRefresher: async (_refreshToken, context) => {
        refreshes += 1;
        return {
          accessToken: `fresh-${refreshes}`, refreshToken: `refresh-${refreshes}`, expiresAt: clock.ms + 86_400_000,
          scopes: context.scopes, refreshTokenExpiresAt: context.refreshTokenExpiresAt,
        };
      },
    }));
    for (let index = 0; index < 7; index += 1) {
      if (index > 0) clock.ms += 12_000;
      const response = await request(proxyUrl);
      assert.equal(response.status, 429, `${index}\n${logLines.join('\n')}`);
    }
    assert.equal(refreshes, 7, '毎回、更新してから再送した');
    assert.equal(logLines.some(line => /rate-limit-hold-(capped|would-cap)/.test(line)), false, '内部の再送の 429 は数えない');
  });

  it('tells sessions apart even when session affinity is off', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    const proxy = await startProxy(upstream, { clock, config: { sessionAffinity: { mode: 'off' } } });
    await spreadBurst(proxy, clock, { skipPin: true });
    assert.ok(proxy.logLines.some(line => /rate-limit-hold-would-cap account=acct_1 rule=A count=4 sessions=2 spanSec=6/.test(line)));
  });

  it('switches mode on POST /internal/reload', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    let next = { mode: 'on' };
    const proxy = await startProxy(upstream, { clock, options: { reloadUnattributedRateLimitCap: async () => next } });
    assert.equal((await request(proxy.url, { method: 'GET', path: '/internal/health' })).json.unattributedRateLimitCap, 'observe');
    assert.equal((await request(proxy.url, { path: '/internal/reload' })).status, 200);
    assert.equal((await request(proxy.url, { method: 'GET', path: '/internal/health' })).json.unattributedRateLimitCap, 'on');
    assert.ok(proxy.logLines.some(line => /unattributed-rate-limit-cap mode=on previous=observe/.test(line)));
    next = undefined;
    await request(proxy.url, { path: '/internal/reload' });
    assert.equal((await request(proxy.url, { method: 'GET', path: '/internal/health' })).json.unattributedRateLimitCap, 'observe', '鍵を消すと observe に戻る');
  });
});

describe('proxy: limits on Fable usage confirmations', () => {
  const futureReset = () => new Date(Date.now() + 86_400_000).toISOString();

  it('does not query again within 60 seconds after a not-exhausted result, and counts those 429s', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    let usageCalls = 0;
    const proxy = await startProxy(upstream, {
      clock,
      options: {
        usageFetcher: async () => {
          usageCalls += 1;
          return { scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }] };
        },
      },
    });
    assert.equal((await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' })).status, 429);
    assert.equal(usageCalls, 1);
    clock.ms += 30_000;
    assert.equal((await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' })).status, 429);
    assert.equal(usageCalls, 1, '60秒以内は照会しない');
    assert.ok(proxy.logLines.some(line => /reactive-quota-confirmation account=acct_1 model=fable result=skipped reason=recent-not-exhausted/.test(line)));
    clock.ms += 30_001;
    // 完了した照会は実時間で250ミリ秒だけ合流先として残るので、それが消えるのを待つ
    await new Promise(resolve => setTimeout(resolve, 300));
    await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' });
    assert.equal(usageCalls, 2, '60秒を過ぎたら照会する');
    assert.equal(upstream.seen.length, 3, '別口座へ再送しない');
  });

  it('counts Fable 429s from two sessions, confirmed once and then skipped, as rule A', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    let usageCalls = 0;
    const proxy = await startProxy(upstream, {
      clock,
      options: {
        usageFetcher: async () => {
          usageCalls += 1;
          return { scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }] };
        },
      },
    });
    await pinSessionsToAcct1(proxy, clock, proxy.state);
    const sessions = ['session-cap-0001', 'session-cap-0002', 'session-cap-0001', 'session-cap-0002'];
    for (const [index, session] of sessions.entries()) {
      if (index > 0) clock.ms += 2_000;
      assert.equal((await request(proxy.url, { model: 'claude-fable-5-1', session })).status, 429);
    }
    assert.equal(usageCalls, 1, '照会は最初の1回だけ');
    assert.ok(proxy.logLines.some(line => /result=skipped reason=recent-not-exhausted/.test(line)));
    assert.ok(proxy.logLines.some(line => /rate-limit-hold-would-cap account=acct_1 rule=A count=4 sessions=2 spanSec=6/.test(line)));
  });

  // 判定できない利用量の応答は「枯渇でない」と60秒覚えず、30秒（recent-undecided）だけ覚える。
  const undecidedCases = [
    ['no Fable window', () => ({ five_hour: { utilization: 0.2, resets_at: futureReset() } })],
    ['a used-up five-hour window without a reset time', () => ({
      five_hour: { utilization: 1, resets_at: null },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }],
    })],
    ['an empty list of limits', () => ({ scoped_weekly: [] })],
    ['a five-hour window without a utilization', () => ({
      five_hour: {},
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }],
    })],
    ['a Fable window without a utilization', () => ({
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: null, resets_at: futureReset() }],
    })],
  ];
  // 判定できる「枯渇でない」は60秒のまま（明示の null は「その枠が無い」）。
  const decidedCases = [
    ['an explicit null five-hour window', () => ({
      five_hour: null,
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }],
    })],
    ['readable shared and Fable windows', () => ({
      five_hour: { utilization: 0.3, resets_at: futureReset() },
      seven_day: { utilization: 0.5, resets_at: futureReset() },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.1, resets_at: futureReset() }],
    })],
  ];
  for (const [label, payload] of decidedCases) {
    it(`remembers ${label} as not-exhausted for 60 seconds`, async () => {
      const { clock } = fakeClock(Date.now());
      const upstream = await startUpstream({});
      let usageCalls = 0;
      const proxy = await startProxy(upstream, {
        clock,
        options: { usageFetcher: async () => { usageCalls += 1; return payload(); } },
      });
      await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' });
      clock.ms += 31_000;
      await new Promise(resolve => setTimeout(resolve, 300));
      await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' });
      assert.equal(usageCalls, 1, '60秒以内は照会しない');
      assert.ok(proxy.logLines.some(line => /result=skipped reason=recent-not-exhausted/.test(line)));
    });
  }
  for (const [label, payload] of undecidedCases) {
    it(`does not remember ${label} as not-exhausted; asks again after 30 seconds`, async () => {
      const { clock } = fakeClock(Date.now());
      const upstream = await startUpstream({});
      let usageCalls = 0;
      const proxy = await startProxy(upstream, {
        clock,
        options: { usageFetcher: async () => { usageCalls += 1; return payload(); } },
      });
      assert.equal((await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' })).status, 429);
      assert.equal(usageCalls, 1);
      clock.ms += 29_000;
      await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' });
      assert.equal(usageCalls, 1, '30秒以内は照会しない');
      assert.ok(proxy.logLines.some(line => /result=skipped reason=recent-undecided/.test(line)));
      clock.ms += 1_001;
      // 完了した照会は実時間で250ミリ秒だけ合流先として残るので、それが消えるのを待つ
      await new Promise(resolve => setTimeout(resolve, 300));
      await request(proxy.url, { model: 'claude-fable-5-1', session: 'session-fable-0001' });
      assert.equal(usageCalls, 2, '30秒を過ぎたら照会する（60秒は待たない）');
    });
  }

  it('remembers a failed confirmation for 30 seconds', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    let usageCalls = 0;
    const proxy = await startProxy(upstream, {
      clock,
      options: { usageFetcher: async () => { usageCalls += 1; throw new Error('usage unavailable'); } },
    });
    await request(proxy.url, { model: 'claude-fable-5-1' });
    clock.ms += 29_000;
    await request(proxy.url, { model: 'claude-fable-5-1' });
    assert.equal(usageCalls, 1);
    assert.ok(proxy.logLines.some(line => /result=skipped reason=recent-failure/.test(line)));
    clock.ms += 1_001;
    await request(proxy.url, { model: 'claude-fable-5-1' });
    assert.equal(usageCalls, 2);
  });

  it('stops new confirmations after 12 per account per hour', async () => {
    const { clock } = fakeClock(Date.now());
    const upstream = await startUpstream({});
    let usageCalls = 0;
    const proxy = await startProxy(upstream, {
      clock,
      options: { usageFetcher: async () => { usageCalls += 1; throw new Error('usage unavailable'); } },
    });
    for (let index = 0; index < 13; index += 1) {
      await request(proxy.url, { model: 'claude-fable-5-1' });
      clock.ms += 31_000;
    }
    assert.equal(usageCalls, 12);
    assert.ok(proxy.logLines.some(line => /result=skipped reason=hourly-limit/.test(line)));
  });
});
