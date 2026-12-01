import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gunzip, gzipSync } from 'node:zlib';

import { AccountManager } from '../src/account-manager.js';
import { shutdownServer, waitForShutdown } from '../src/cli.js';
import { writeJsonFileDurable } from '../src/json-file.js';
import { createProxyServer } from '../src/proxy-server.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { close, listen, requestJson } from './helpers/mapping-proxy.js';

const START_MS = Date.parse('2026-01-01T00:00:00Z');
const INTERVAL_MS = 5_000;

async function listenOnTestPort(server) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const listening = await listen(server);
    if (new URL(listening.url).port !== '37891') return listening;
    await close(server);
  }
  assert.fail('Could not get an ephemeral port other than 37891 after five attempts');
}

async function setup(t, {
  writeState, affinityInterval, beforeReply, reply, accountType = 'apikey', logger,
} = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS });
  let clockOffset = 0;
  let requestCount = 0;
  const upstream = await listenOnTestPort(http.createServer(async (req, res) => {
    const count = ++requestCount;
    await beforeReply?.(count);
    if (reply?.(count, req, res)) return;
    res.writeHead(req.url === '/error' ? 400 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: count, output_tokens: 1 } }));
  }));
  t.after(() => close(upstream.server));
  const accounts = ['sample-a', 'sample-b'].map(id => ({ id, type: accountType }));
  const accountManager = new AccountManager({ accounts, now: () => Date.now() + clockOffset });
  const secretStore = new MemorySecretStore();
  const credentialField = accountType === 'oauth' ? 'accessToken' : 'apiKey';
  for (const { id } of accounts) await secretStore.set(id, { [credentialField]: randomUUID() });
  const writes = [];
  const proxy = await listenOnTestPort(createProxyServer({
    accountManager,
    secretStore,
    logger,
    allowLiveClaudeCodeCredentials: false,
    currentCredentialReader: async () => null,
    currentProfileFetcher: async () => assert.fail('unexpected profile request'),
    usageFetcher: async () => assert.fail('unexpected usage request'),
    tokenRefresher: async () => assert.fail('unexpected credential refresh'),
    config: {
      upstream: upstream.url,
      usagePolling: { enabled: false },
      sessionAffinity: { mode: affinityInterval === undefined ? 'off' : 'on' },
    },
    stateWriter: async snapshot => {
      writes.push(snapshot);
      await writeState?.(writes.length);
    },
    sessionAffinityPersistIntervalMs: affinityInterval,
  }));
  t.after(() => close(proxy.server));

  function ask({ path = '/v1/messages', session } = {}) {
    return requestJson(`${proxy.url}${path}`, {
      method: 'POST',
      headers: session ? { 'x-claude-code-session-id': session } : {},
      body: JSON.stringify({ model: 'sonnet' }),
    });
  }

  return {
    ...proxy, accountManager, ask, writes, tick: ms => t.mock.timers.tick(ms),
    shiftClock: ms => { clockOffset += ms; },
  };
}

it('saves once immediately and once at the end of the interval with the latest usage', async t => {
  const { ask, writes, tick } = await setup(t);
  for (let index = 0; index < 5; index++) {
    if (index > 0) tick(1000);
    assert.equal((await ask()).status, 200);
    assert.equal(writes.length, 1);
  }

  tick(999);
  await Promise.resolve();
  assert.equal(writes.length, 1);
  tick(1);
  await Promise.resolve();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].savedAt, new Date(START_MS + INTERVAL_MS).toISOString());
  const { usage } = writes[1].accounts[0];
  assert.equal(usage.totalRequests, 5);
  assert.equal(usage.totalInputTokens, 15);
  assert.equal(usage.lastUsed, new Date(START_MS + 4_000).toISOString());
});

it('saves a single successful request immediately after an idle interval', async t => {
  const { ask, writes, tick } = await setup(t);
  assert.equal((await ask()).status, 200);
  tick(INTERVAL_MS);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(writes.map(state => state.accounts[0].usage.totalRequests), [1, 2]);
});

it('saves an error response immediately within the interval', async t => {
  const { ask, writes, tick } = await setup(t);
  assert.equal((await ask()).status, 200);
  tick(1000);
  assert.equal((await ask({ path: '/error' })).status, 400);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].savedAt, new Date(START_MS + 1000).toISOString());
});

it('saves immediately when forwarding changes the current account', async t => {
  const { ask, writes, tick, accountManager } = await setup(t);
  assert.equal((await ask()).status, 200);
  tick(1000);
  accountManager.updateQuota('sample-b', {
    'anthropic-ratelimit-unified-7d-utilization': '0.25',
    'anthropic-ratelimit-unified-7d-reset': String((START_MS + 86_400_000) / 1000),
  });
  accountManager.markError('sample-a');
  assert.equal(accountManager.getCurrentAccount()?.id, 'sample-a');
  assert.equal((await ask()).status, 200);
  assert.deepEqual(writes.map(state => state.currentAccount), ['sample-a', 'sample-b']);
  assert.equal(writes[1].accounts[1].usage.totalRequests, 1);
});

it('saves a new token stop masked by a scoped weekly stop after a single successful upstream response', async t => {
  const resetAt = new Date(START_MS + 60_000).toISOString();
  let upstreamRequests = 0;
  const { ask, writes, tick, accountManager } = await setup(t, {
    reply(count, _req, res) {
      upstreamRequests++;
      if (count !== 2) return false;
      res.writeHead(200, {
        'anthropic-ratelimit-tokens-limit': '1000',
        'anthropic-ratelimit-tokens-remaining': '0',
        'anthropic-ratelimit-tokens-reset': resetAt,
      });
      res.end(JSON.stringify({ usage: { input_tokens: 2, output_tokens: 1 } }));
      return true;
    },
  });
  accountManager.applyUsage('sample-a', {
    scoped_weekly: [{ key: 'fable', utilization: 1, resets_at: resetAt }],
  });
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].currentAccount, 'sample-a');
  assert.equal(writes[0].accounts[0].status, 'exhausted');
  assert.equal(writes[0].accounts[0].quota.tokensRemaining, null);

  tick(1000);
  assert.equal((await ask()).status, 200);
  assert.equal(upstreamRequests, 2);
  assert.equal(accountManager.getCurrentAccount()?.id, 'sample-a');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].savedAt, new Date(START_MS + 1000).toISOString());
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
  const { quota } = writes[1].accounts[0];
  assert.equal(quota.tokensRemaining, 0);
  assert.equal(quota.resetsAt, resetAt);
});

for (const status of [403, 429]) {
  it(`saves a pinned request retried from ${status} to 200 without changing the current account`, async t => {
    const resetAt = START_MS + 3_600_000;
    const seen = [];
    const { ask, writes, tick, accountManager } = await setup(t, {
      affinityInterval: INTERVAL_MS,
      accountType: 'oauth',
      reply(count, req, res) {
        seen.push(req.headers.authorization);
        if (count !== 2) return false;
        res.writeHead(status, status === 429 ? {
          'anthropic-ratelimit-unified-7d-utilization': '1',
          'anthropic-ratelimit-unified-7d-reset': String(resetAt / 1000),
        } : {});
        res.end(JSON.stringify(status === 403 ? {
          error: { type: 'permission_error', details: { error_code: 'oauth_not_allowed_for_organization' } },
        } : { error: { type: 'rate_limit_error' } }));
        return true;
      },
    });
    const session = randomUUID();
    assert.equal((await ask({ session })).status, 200);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].sessionAffinity.entries[0].a, 'sample-a');
    const current = accountManager.getCurrentAccount()?.id;
    assert.equal(current, 'sample-a');
    tick(1000);
    assert.equal((await ask({ session })).status, 200);
    assert.equal(seen.length, 3);
    assert.ok(seen[0] && seen[1] === seen[0] && seen[2] && seen[2] !== seen[0]);
    assert.equal(accountManager.getCurrentAccount()?.id, current);
    assert.equal(writes.length, 2);
    const stopped = writes[1].accounts[0];
    assert.equal(stopped.id, current);
    if (status === 403) {
      assert.equal(stopped.status, 'error');
      assert.equal(stopped.errorReason.type, 'oauth_organization_denied');
    } else {
      assert.equal(stopped.status, 'exhausted');
      assert.equal(stopped.quota.unified7d, 1);
      assert.equal(stopped.quota.unified7dReset, resetAt);
    }
  });
}

it('caps the scheduled delay at the interval when the wall clock goes backwards', async t => {
  const { ask, writes, tick, shiftClock } = await setup(t);
  assert.equal((await ask()).status, 200);
  shiftClock(-60_000);
  assert.equal((await ask()).status, 200);
  tick(INTERVAL_MS - 1);
  await Promise.resolve();
  assert.equal(writes.length, 1);
  tick(1);
  await Promise.resolve();
  assert.deepEqual(writes.map(state => state.accounts[0].usage.totalRequests), [1, 2]);
});

it('saves a new session immediately and batches reuse of its binding', async t => {
  const { ask, writes, tick } = await setup(t, { affinityInterval: INTERVAL_MS });
  assert.equal((await ask()).status, 200);
  tick(1000);
  const session = randomUUID();
  assert.equal((await ask({ session })).status, 200);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].sessionAffinity.entries.length, 1);
  assert.equal((await ask({ session })).status, 200);
  assert.equal(writes.length, 2);
  tick(INTERVAL_MS);
  await Promise.resolve();
  assert.deepEqual(writes.map(state => state.accounts[0].usage.totalRequests), [1, 2, 3]);
});

it('cancels a scheduled save when an internal switch persists the state', async t => {
  const { ask, writes, tick, url } = await setup(t);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);

  const response = await requestJson(`${url}/internal/switch`, {
    method: 'POST', body: JSON.stringify({ account: 'sample-b' }),
  });
  assert.equal(response.status, 200);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].currentAccount, 'sample-b');
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
  tick(INTERVAL_MS);
  await Promise.resolve();
  assert.equal(writes.length, 2);
});

for (const affinityInterval of [2_000, 8_000]) {
  it(`saves both changes once when timers overlap with a ${affinityInterval} ms affinity interval`, { timeout: 5000 }, async t => {
    const upstreamStarted = Promise.withResolvers();
    const finishResponse = Promise.withResolvers();
    t.after(() => finishResponse.resolve());
    const { ask, writes, tick } = await setup(t, {
      affinityInterval,
      async beforeReply(count) {
        if (count !== 3) return;
        upstreamStarted.resolve();
        await finishResponse.promise;
      },
    });
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    const pending = ask({ session: randomUUID() });
    await upstreamStarted.promise;
    assert.equal(writes.length, 1);
    tick(Math.min(affinityInterval, INTERVAL_MS));
    await Promise.resolve();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].sessionAffinity.entries.length, 1);
    assert.equal(writes[1].accounts.reduce((total, account) => total + account.usage.totalRequests, 0), 2);
    tick(Math.max(affinityInterval, INTERVAL_MS));
    await Promise.resolve();
    assert.equal(writes.length, 2);
    finishResponse.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(writes.length, 3);
    assert.equal(writes[2].accounts[0].usage.totalRequests, 3);
  });
}

it('flushes pending changes once and waits for a write already in progress', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { ask, writes, server } = await setup(t, {
    async writeState(count) {
      if (count !== 2) return;
      started.resolve();
      await release.promise;
    },
  });
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);

  let completed = 0;
  const first = server.flushState().then(() => { completed++; });
  await started.promise;
  const second = server.flushState().then(() => { completed++; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(completed, 0);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
});

it('flushState skips clean state and retries the latest state after a write failure', async t => {
  const { ask, writes, server, accountManager } = await setup(t, {
    async writeState(count) {
      if (count === 2) throw new Error('state write failed');
    },
  });
  await server.flushState();
  assert.equal(writes.length, 0);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);
  await server.flushState();
  assert.equal(writes.length, 2);
  accountManager.updateUsage('sample-a', { inputTokens: 3, countRequest: true });
  await server.flushState();
  assert.deepEqual(writes.map(state => state.accounts[0].usage.totalRequests), [1, 2, 3]);
  await server.flushState();
  assert.equal(writes.length, 3);
});

it('retries a failed write on the next interval with the latest state and bindings', async t => {
  const { ask, writes, tick, accountManager } = await setup(t, {
    affinityInterval: INTERVAL_MS,
    async writeState(count) {
      if (count === 1) throw new Error('state write failed');
    },
  });
  const session = randomUUID();
  assert.equal((await ask({ session })).status, 200);
  tick(1000);
  accountManager.updateUsage('sample-a', { inputTokens: 3, countRequest: true });
  tick(INTERVAL_MS - 1001);
  await Promise.resolve();
  assert.equal(writes.length, 1);
  tick(1);
  await Promise.resolve();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].sessionAffinity.entries.length, 1);
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
});

it('keeps a successful response and retries when exporting state throws', async t => {
  const failures = [];
  const { ask, writes, tick, accountManager } = await setup(t, {
    logger(line) {
      if (line.startsWith('state persist failed:')) failures.push(line);
    },
  });
  const unhandledRejections = [];
  const onUnhandledRejection = reason => unhandledRejections.push(reason);
  process.on('unhandledRejection', onUnhandledRejection);
  t.after(() => process.off('unhandledRejection', onUnhandledRejection));

  const savedState = accountManager.exportState();
  savedState.accounts[1].rateLimitedUntil = 9e15;
  accountManager.restoreState(savedState);

  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { usage: { input_tokens: 1, output_tokens: 1 } });
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
  assert.deepEqual(failures, ['state persist failed: Invalid time value']);

  tick(INTERVAL_MS);
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
  assert.deepEqual(failures, Array(2).fill('state persist failed: Invalid time value'));

  accountManager.accounts[1].rateLimitedUntil = null;
  tick(INTERVAL_MS - 1);
  await Promise.resolve();
  assert.deepEqual(writes, []);
  tick(1);
  await new Promise(setImmediate);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].accounts[0].usage.totalRequests, 1);
  assert.equal(writes[0].accounts[1].rateLimitedUntil, null);
  assert.deepEqual(unhandledRejections, []);
});

it('stops the scheduled write on close and keeps the pending changes available to flush', async t => {
  const { ask, writes, server, tick } = await setup(t);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);
  await close(server);
  tick(INTERVAL_MS);
  await Promise.resolve();
  assert.equal(writes.length, 1);
  await server.flushState();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
});

it('flushes before closing and again after an active request finishes during shutdown', { timeout: 5000 }, async t => {
  const upstreamStarted = Promise.withResolvers();
  const finishResponse = Promise.withResolvers();
  const closeStarted = Promise.withResolvers();
  const flushStarted = Promise.withResolvers();
  const finishFlush = Promise.withResolvers();
  t.after(() => {
    finishResponse.resolve();
    finishFlush.resolve();
  });
  const { ask, writes, server, tick } = await setup(t, {
    async beforeReply(count) {
      if (count !== 3) return;
      upstreamStarted.resolve();
      await finishResponse.promise;
    },
    async writeState(count) {
      if (count !== 2) return;
      flushStarted.resolve();
      await finishFlush.promise;
    },
  });
  const closeProxy = server.close;
  t.mock.method(server, 'close', function (callback) {
    const result = closeProxy.call(this, callback);
    closeStarted.resolve();
    return result;
  });
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal(writes.length, 1);
  const pendingRequest = ask();
  await upstreamStarted.promise;

  const shutdown = shutdownServer(server);
  await flushStarted.promise;
  assert.equal(server.listening, true);
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
  finishFlush.resolve();
  await closeStarted.promise;
  finishResponse.resolve();
  assert.equal((await pendingRequest).status, 200);
  await shutdown;
  assert.equal(server.listening, false);
  assert.equal(writes.length, 3);
  assert.equal(writes[2].accounts[0].usage.totalRequests, 3);
  tick(INTERVAL_MS);
  await Promise.resolve();
  assert.equal(writes.length, 3);
});

it('closes even if flushing fails or is unavailable', async () => {
  const steps = [];
  const server = {
    close(callback) {
      steps.push('close');
      callback();
    },
  };
  await shutdownServer(server);
  assert.deepEqual(steps, ['close']);
  await shutdownServer({
    ...server,
    async flushState() {
      steps.push('flush');
      throw new Error('state write failed');
    },
  });
  assert.deepEqual(steps.slice(1), ['flush', 'close', 'flush']);
});

it('bounds each shutdown flush when the state writer never finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steps = [];
  const writer = new Promise(() => {});
  const server = {
    flushState() { steps.push('flush'); return writer; },
    close(callback) { steps.push('close'); callback(); },
  };
  const timeoutMs = 100;
  const shutdown = shutdownServer(server, { timeoutMs }).then(() => steps.push('done'));
  await new Promise(setImmediate);
  t.mock.timers.tick(timeoutMs - 1);
  await new Promise(setImmediate);
  assert.deepEqual(steps, ['flush']);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.deepEqual(steps, ['flush', 'close', 'flush']);
  t.mock.timers.tick(timeoutMs - 1);
  await new Promise(setImmediate);
  assert.deepEqual(steps, ['flush', 'close', 'flush']);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.deepEqual(steps, ['flush', 'close', 'flush', 'done']);
  await shutdown;
});

async function setupPendingAccounting(t) {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const fixture = await setup(t, {
    reply(count, _req, res) {
      if (count !== 2) return false;
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(gzipSync(JSON.stringify({ usage: { input_tokens: 4, output_tokens: 1 } })));
      return true;
    },
  });
  const transform = Gunzip.prototype._transform;
  const started = Promise.withResolvers();
  // 応答を受信してから、使用量を読むための解凍だけを再開する。
  t.mock.method(Gunzip.prototype, '_transform', function (...args) {
    started.resolve();
    release.promise.then(() => transform.apply(this, args));
  });
  const { ask, url, writes, accountManager } = fixture;
  assert.equal((await ask()).status, 200);
  const accounted = Promise.withResolvers();
  const updateUsage = accountManager.updateUsage;
  t.mock.method(accountManager, 'updateUsage', function (...args) {
    updateUsage.apply(this, args);
    accounted.resolve();
  });
  const status = await new Promise((resolve, reject) => {
    http.get(`${url}/v1/messages`, { agent: false }, res => {
      res.once('error', reject);
      res.once('end', () => resolve(res.statusCode));
      res.resume();
    }).once('error', reject);
  });
  assert.equal(status, 200);
  await started.promise;
  assert.equal(writes.length, 1);
  return { ...fixture, release: release.resolve, accounted: accounted.promise };
}

it('bounds shutdown while response accounting remains pending', { timeout: 5000 }, async t => {
  const { server, tick, release, accounted } = await setupPendingAccounting(t);
  const flush = server.flushState;
  const firstFlush = Promise.withResolvers();
  const lastFlush = Promise.withResolvers();
  let flushCalls = 0;
  t.mock.method(server, 'flushState', () => {
    const pending = flush();
    if (++flushCalls === 1) firstFlush.resolve();
    else if (flushCalls === 2) lastFlush.resolve();
    return pending;
  });

  const timeoutMs = 100;
  let done = false;
  const shutdown = shutdownServer(server, { timeoutMs }).then(() => { done = true; });
  await firstFlush.promise;
  tick(timeoutMs);
  await new Promise(setImmediate);
  assert.equal(server.listening, false);
  await lastFlush.promise;
  tick(timeoutMs);
  await new Promise(setImmediate);
  assert.equal(done, true);
  await shutdown;

  release();
  await accounted;
});

it('saves response accounting immediately after close without scheduling another write', { timeout: 5000 }, async t => {
  const { server, writes, tick, release, accounted } = await setupPendingAccounting(t);
  await close(server);
  release();
  await accounted;
  await new Promise(setImmediate);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].accounts[0].usage.totalRequests, 2);
  assert.equal(writes[1].accounts[0].usage.totalInputTokens, 5);
  tick(INTERVAL_MS);
  await new Promise(setImmediate);
  assert.equal(writes.length, 2);
});

for (const [firstSignal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  it(`forces shutdown eight seconds after ${firstSignal} when flushing and closing hang`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signals = new EventEmitter();
    const steps = [];
    const server = {
      flushState() {
        steps.push('flush');
        return new Promise(() => {});
      },
      close() { steps.push('close'); },
    };
    const shutdown = waitForShutdown(server, { signals, exit: status => steps.push(status) });
    signals.emit(firstSignal);
    await new Promise(setImmediate);
    assert.deepEqual(steps, ['flush']);
    t.mock.timers.tick(5_000);
    await new Promise(setImmediate);
    assert.deepEqual(steps, ['flush', 'close']);
    t.mock.timers.tick(2_999);
    assert.deepEqual(steps, ['flush', 'close']);
    t.mock.timers.tick(1);
    assert.deepEqual(steps, ['flush', 'close', code]);
    await shutdown;
  });
}

it('keeps the total shutdown deadline active during cleanup after the server closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = new EventEmitter();
  const exitCodes = [];
  const server = { close(callback) { callback(); } };
  const shutdown = waitForShutdown(server, {
    signals, totalTimeoutMs: 150, exit: code => exitCodes.push(code),
  });
  const cleanup = Promise.withResolvers();
  const finished = shutdown.then(() => cleanup.promise);
  signals.emit('SIGTERM');
  await shutdown;
  t.mock.timers.tick(149);
  assert.deepEqual(exitCodes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(exitCodes, [143]);
  cleanup.resolve();
  await finished;
});

for (const [secondSignal, code, phase] of [['SIGINT', 130, 'flush'], ['SIGTERM', 143, 'close']]) {
  it(`forces shutdown on a second signal (${secondSignal}) while waiting for ${phase}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signals = new EventEmitter();
    const steps = [];
    const server = {
      flushState() {
        steps.push('flush');
        if (phase === 'flush') return new Promise(() => {});
      },
      close() { steps.push('close'); },
      closeAllConnections() { steps.push('force-close'); },
    };
    const timeoutMs = 100;
    const totalTimeoutMs = 150;
    const shutdown = waitForShutdown(server, {
      signals, timeoutMs, totalTimeoutMs, exit: status => steps.push(status),
    });
    signals.emit(secondSignal === 'SIGINT' ? 'SIGTERM' : 'SIGINT');
    await new Promise(setImmediate);
    const initial = phase === 'flush' ? ['flush'] : ['flush', 'close'];
    assert.deepEqual(steps, initial);
    signals.emit(secondSignal);
    assert.deepEqual(steps, [...initial, code]);
    await shutdown;
    t.mock.timers.tick(totalTimeoutMs);
    await new Promise(setImmediate);
    assert.deepEqual(steps, [...initial, code]);
    assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0);
  });
}

it('leaves the previous complete file and removes the temporary file when rename fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rotator-state-persist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime-state.json');
  await writeJsonFileDurable(path, { version: 1, currentAccount: 'sample-a' });
  const previous = await readFile(path, 'utf8');
  await assert.rejects(
    writeJsonFileDurable(path, { version: 1, currentAccount: 'sample-b' }, 0o600, {
      async rename() { throw new Error('rename failed'); },
    }),
    /rename failed/,
  );
  assert.equal(await readFile(path, 'utf8'), previous);
  assert.deepEqual(await readdir(dir), ['runtime-state.json']);
});
