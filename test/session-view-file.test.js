import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { AccountManager } from '../src/account-manager.js';
import { writeSessionViewFile } from '../src/cli.js';
import { createProxyServer } from '../src/proxy-server.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { sidHash } from '../src/session-affinity.js';

const START = 1_700_000_000_000;
const SESSION_ID = 'session-view-example';
const SID = sidHash(SESSION_ID);
const SAVED_STATE = {
  sessionAffinity: {
    version: 1, savedAt: new Date(START).toISOString(),
    entries: [{ k: SID, a: 'acct-a', f: { fable: 'acct-b' }, t: START, s: 0 }],
  },
};

async function tempDir(t) {
  const root = await mkdtemp(join(tmpdir(), 'session-view-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function mockTime(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START });
}

function setup(t, { settings, sessionViewWriter, sessionViewIntervalMs, savedState } = {}) {
  const logs = [];
  const accountManager = new AccountManager({
    accounts: [{ id: 'acct-a', name: 'A', type: 'apikey' }, { id: 'acct-b', name: 'B', type: 'apikey' }],
    now: () => Date.now(),
  });
  let nextSettings = settings;
  const server = createProxyServer({
    accountManager,
    secretStore: new MemorySecretStore(),
    allowLiveClaudeCodeCredentials: false,
    config: { usagePolling: { enabled: false }, sessionAffinity: settings },
    reloadSessionAffinity: () => nextSettings,
    sessionViewWriter,
    sessionViewIntervalMs,
    savedState,
    logger: line => logs.push(line),
  });
  const close = () => new Promise(resolve => server.close(() => resolve()));
  t.after(close);
  return { server, close, accountManager, logs, setSettings: value => { nextSettings = value; } };
}

async function listen(server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return `http://127.0.0.1:${server.address().port}`;
}

async function request(url, method = 'GET') {
  const response = await fetch(url, { method, headers: { connection: 'close' } });
  assert.equal(response.status, 200);
  return response.json();
}

const accountId = ({ session }) => (session.lastSent ?? session.detour ?? session.bound).id;

it('writes every three seconds and stops at close', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  const calls = [];
  const { close } = setup(t, {
    settings: { mode: 'on', viewFile },
    sessionViewWriter: async (path, value) => { calls.push({ path, value }); },
  });

  t.mock.timers.tick(2_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(3_000);
  await Promise.resolve();
  assert.deepEqual(calls.map(({ path, value }) => [path, value.generatedAt]), [
    [viewFile, START + 3_000], [viewFile, START + 6_000],
  ]);

  await close();
  t.mock.timers.tick(3_000);
  assert.equal(calls.length, 2);
});

it('writes only the display fields for sessions and accounts', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const calls = [];
  const { accountManager } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    sessionViewWriter: async (_path, value) => { calls.push(value); },
    savedState: SAVED_STATE,
  });
  const resetAt = START + 7_200_000;
  const status = {
    accounts: [
      {
        id: 'acct-a', name: 'A', status: 'active', email: 'unused-field', usage: { requests: 2 },
        quota: {
          unified7d: 0.38, unified7dReset: resetAt, unified5h: 0.5,
          weeklyScoped: [{ key: 'fable', utilization: 0.12, resetAt, other: true }, { key: 'opus' }],
        },
      },
      { id: 'acct-b', quota: {} },
      { id: 'acct-c' },
    ],
  };
  let currentAccount = 'acct-a';
  t.mock.method(accountManager, 'getStatus', () => ({ ...status, currentAccount }));

  t.mock.timers.tick(3_000);
  const [view] = calls;
  assert.deepEqual(view, {
    v: 1,
    generatedAt: START + 3_000,
    affinityMode: 'on',
    currentAccount: 'acct-a',
    accounts: {
      'acct-a': {
        name: 'A', status: 'active',
        quota: {
          unified7d: 0.38, unified7dReset: resetAt,
          weeklyScoped: [{ key: 'fable', utilization: 0.12, resetAt }, { key: 'opus', utilization: null, resetAt: null }],
        },
      },
      'acct-b': { name: null, status: null, quota: { unified7d: null, unified7dReset: null, weeklyScoped: [] } },
      'acct-c': { name: null, status: null, quota: null },
    },
    sessions: { [SID]: { a: 'acct-a', f: { fable: 'acct-b' } } },
  });
  assert.ok(Object.keys(view.sessions).every(key => /^[0-9a-f]{12}$/.test(key)));
  const serialized = JSON.stringify(view);
  assert.ok(!serialized.includes(SESSION_ID));
  assert.doesNotMatch(serialized, /@|bearer|token|sk-ant-/i);

  await Promise.resolve();
  currentAccount = undefined;
  t.mock.timers.tick(3_000);
  assert.equal(calls[1].currentAccount, null);
});

it('matches the account ids returned by the session endpoint with and without a family', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const calls = [];
  const { server } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    sessionViewWriter: async (_path, value) => { calls.push(value); },
    savedState: SAVED_STATE,
  });
  const endpoint = `${await listen(server)}/internal/session/${SID}`;

  t.mock.timers.tick(3_000);
  const session = calls[0].sessions[SID];
  assert.equal(session.a, accountId(await request(endpoint)));
  assert.equal(session.f.fable, accountId(await request(`${endpoint}?family=fable`)));
});

it('skips pending writes and logs only failure and recovery transitions', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  const pending = Promise.withResolvers();
  let calls = 0;
  const { logs } = setup(t, {
    settings: { mode: 'on', viewFile },
    sessionViewIntervalMs: 100,
    sessionViewWriter: () => {
      calls += 1;
      if (calls === 1) return pending.promise;
      if (calls === 2) throw new Error(viewFile);
      return Promise.resolve();
    },
  });

  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(calls, 1);
  pending.reject(new Error(viewFile));
  await Promise.resolve();
  for (let tick = 0; tick < 3; tick += 1) {
    t.mock.timers.tick(100);
    await Promise.resolve();
  }
  assert.equal(calls, 4);
  const writeLogs = logs.filter(line => line.includes('session_view_file'));
  assert.deepEqual(writeLogs.map(line => line.split('session_view_file ')[1]), [
    'result=write-failed', 'result=recovered',
  ]);
});

it('does not start an interval unless mode, path and writer enable it', async t => {
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  for (const [label, settings, writer] of [
    ['off', { mode: 'off', viewFile }, true],
    ['no path', { mode: 'on' }, true],
    ['no writer', { mode: 'on', viewFile }, false],
  ]) {
    await t.test(label, sub => {
      const intervals = sub.mock.method(globalThis, 'setInterval', () => ({}));
      const writes = sub.mock.fn(async () => {});
      setup(sub, { settings, sessionViewWriter: writer ? writes : undefined });
      assert.equal(intervals.mock.callCount(), 0);
      assert.equal(writes.mock.callCount(), 0);
    });
  }
});

it('enables, changes destination and disables on reload', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const first = join(root, 'first.json');
  const second = join(root, 'second.json');
  const calls = [];
  const { server, setSettings } = setup(t, {
    settings: { mode: 'off', viewFile: first },
    sessionViewWriter: async (path, value) => { calls.push([path, value.affinityMode]); },
  });
  const reloadUrl = `${await listen(server)}/internal/reload`;
  const reload = async settings => {
    setSettings(settings);
    await request(reloadUrl, 'POST');
  };

  t.mock.timers.tick(3_000);
  assert.deepEqual(calls, []);
  await reload({ mode: 'on', viewFile: first });
  t.mock.timers.tick(3_000);
  await reload({ mode: 'observe', viewFile: second });
  t.mock.timers.tick(3_000);
  await reload({ mode: 'observe' });
  t.mock.timers.tick(3_000);
  await reload({ mode: 'on', viewFile: first });
  t.mock.timers.tick(3_000);
  await reload({ mode: 'off', viewFile: first });
  t.mock.timers.tick(3_000);

  assert.deepEqual(calls, [[first, 'on'], [second, 'observe'], [first, 'on']]);
});

it('warns once per startup or reload with an invalid path without logging the value', async t => {
  const invalidPath = 'relative/session-view.json';
  const { server, logs, setSettings } = setup(t, { settings: { mode: 'off', viewFile: invalidPath } });
  const warnings = () => logs.filter(line => line.includes('affinity_view_file'));
  assert.equal(warnings().length, 1);
  const reloadUrl = `${await listen(server)}/internal/reload`;
  setSettings({ mode: 'on', viewFile: invalidPath });
  await request(reloadUrl, 'POST');
  setSettings({ mode: 'on', viewFile: null });
  await request(reloadUrl, 'POST');
  assert.deepEqual(warnings().map(line => line.split('affinity_view_file ')[1]), [
    'warning=invalid-path', 'warning=invalid-path',
  ]);
});

it('writes and replaces JSON with private permissions and no leftover temporary file', async t => {
  const root = await tempDir(t);
  const path = join(root, 'private', 'view.json');
  await writeSessionViewFile(path, { v: 1 });
  await writeSessionViewFile(path, { v: 1, sessions: {} });

  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { v: 1, sessions: {} });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(dirname(path)), ['view.json']);
});
