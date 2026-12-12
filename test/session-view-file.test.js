import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { AccountManager } from '../src/account-manager.js';
import { cleanupStaleSessionViewTmpFiles, writeSessionViewFile } from '../src/cli.js';
import { createProxyServer } from '../src/proxy-server.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { SessionAffinity, sidHash } from '../src/session-affinity.js';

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

function setup(t, {
  settings, sessionViewWriter, sessionViewIntervalMs, sessionViewReservedPaths, savedState,
  accounts = [{ id: 'acct-a', name: 'A', type: 'apikey' }, { id: 'acct-b', name: 'B', type: 'apikey' }],
  secretStore = new MemorySecretStore(),
  onReload,
} = {}) {
  const logs = [];
  const accountManager = new AccountManager({
    accounts,
    now: () => Date.now(),
  });
  let nextSettings = settings;
  const server = createProxyServer({
    accountManager,
    secretStore,
    allowLiveClaudeCodeCredentials: false,
    config: { usagePolling: { enabled: false }, sessionAffinity: settings },
    reloadSessionAffinity: () => {
      onReload?.();
      return nextSettings;
    },
    sessionViewWriter,
    sessionViewIntervalMs,
    sessionViewReservedPaths,
    savedState,
    logger: line => logs.push(line),
  });
  const close = () => new Promise(resolve => server.close(() => resolve()));
  t.after(close);
  return { server, close, accountManager, logs, setSettings: value => { nextSettings = value; } };
}

async function listen(server) {
  const host = '127.0.0.1';
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Select the port separately because closing the proxy stops its view timer.
    const probe = createServer(socket => socket.destroy());
    await once(probe.listen(0, host), 'listening');
    const { port } = probe.address();
    const closed = once(probe, 'close');
    probe.close();
    await closed;
    if (port === 37891) continue;

    try {
      await once(server.listen(port, host), 'listening');
      return `http://${host}:${port}`;
    } catch (error) {
      // Another process may claim the port after the probe releases it.
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  assert.fail(`Could not obtain a loopback port other than 37891 in ${maxAttempts} attempts`);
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

  await setImmediate();
  t.mock.timers.tick(2_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  t.mock.timers.tick(3_000);
  await setImmediate();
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
        id: 'acct-a', name: 'A', status: 'active', email: 'unused@example.invalid', usage: { requests: 2 },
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

  await setImmediate();
  t.mock.timers.tick(3_000);
  const [view] = calls;
  assert.deepEqual(view, {
    v: 1,
    generatedAt: START + 3_000,
    affinityMode: 'on',
    currentAccount: 'acct-a',
    accounts: {
      'acct-a': {
        name: 'A', label: 'A', status: 'active',
        quota: {
          unified7d: 0.38, unified7dReset: resetAt,
          weeklyScoped: [{ key: 'fable', utilization: 0.12, resetAt }, { key: 'opus', utilization: null, resetAt: null }],
        },
      },
      'acct-b': { name: null, label: null, status: null, quota: { unified7d: null, unified7dReset: null, weeklyScoped: [] } },
      'acct-c': { name: null, label: null, status: null, quota: null },
    },
    sessions: { [SID]: { a: 'acct-a', f: { fable: 'acct-b' } } },
  });
  assert.ok(Object.keys(view.sessions).every(key => /^[0-9a-f]{12}$/.test(key)));
  const serialized = JSON.stringify(view);
  assert.ok(!serialized.includes(SESSION_ID));
  assert.doesNotMatch(serialized, /@|bearer|token|sk-ant-/i);

  await setImmediate();
  currentAccount = undefined;
  t.mock.timers.tick(3_000);
  assert.equal(calls[1].currentAccount, null);
});

it('omits display names containing an at sign from the serialized view', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const writes = [];
  setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    accounts: [
      { id: 'acct-a', name: 'someone@example.invalid', type: 'apikey' },
      { id: 'acct-b', name: 'B', type: 'apikey' },
    ],
    sessionViewWriter: async (_path, value) => { writes.push(value); },
  });

  await setImmediate();
  t.mock.timers.tick(3_000);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].accounts['acct-a'].name, null);
  assert.equal(writes[0].accounts['acct-b'].name, 'B');
  assert.doesNotMatch(JSON.stringify(writes[0]), /@/);
});

it('writes the part of the display name before the first at sign as the label', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const writes = [];
  const { accountManager } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    sessionViewWriter: async (_path, value) => { writes.push(value); },
  });
  // getStatus() fills an empty name with the account ID, so stub it to reach the empty case.
  t.mock.method(accountManager, 'getStatus', () => ({
    accounts: [
      { id: 'acct-a', name: 'someone@example.invalid', status: 'active' },
      { id: 'acct-b', name: 'B', status: 'active' },
      { id: 'acct-c', name: '@example.invalid', status: 'active' },
      { id: 'acct-d', name: '', status: 'active' },
    ],
    currentAccount: 'acct-b',
  }));

  await setImmediate();
  t.mock.timers.tick(3_000);
  assert.equal(writes.length, 1);
  const { accounts } = writes[0];
  assert.deepEqual(Object.keys(accounts['acct-a']), ['name', 'label', 'status', 'quota']);
  assert.deepEqual([accounts['acct-a'].name, accounts['acct-a'].label], [null, 'someone']);
  assert.deepEqual([accounts['acct-b'].name, accounts['acct-b'].label], ['B', 'B']);
  assert.equal(accounts['acct-c'].label, null);
  assert.equal(accounts['acct-d'].label, null);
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

  await setImmediate();
  t.mock.timers.tick(3_000);
  const session = calls[0].sessions[SID];
  assert.equal(session.a, accountId(await request(endpoint)));
  assert.equal(session.f.fable, accountId(await request(`${endpoint}?family=fable`)));
});

it('matches both session endpoints for a default detour before and after the first send', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const calls = [];
  const restore = t.mock.method(SessionAffinity.prototype, 'restore');
  const { server } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    sessionViewWriter: async (_path, value) => { calls.push(value); },
    savedState: {
      sessionAffinity: {
        ...SAVED_STATE.sessionAffinity,
        entries: [{ k: SID, a: 'acct-a', t: START, s: 0 }],
      },
    },
  });
  const affinity = restore.mock.calls[0].this;
  const { gen } = affinity.get(SESSION_ID);
  affinity.noteDetour(SESSION_ID, { from: 'acct-a', to: 'acct-b', expectedGen: gen });
  const endpoint = `${await listen(server)}/internal/session/${SID}`;
  const check = async expected => {
    t.mock.timers.tick(3_000);
    const session = calls.at(-1).sessions[SID];
    assert.deepEqual(session, expected);
    assert.equal(session.a, accountId(await request(endpoint)));
    assert.equal(session.f?.fable ?? session.a, accountId(await request(`${endpoint}?family=fable`)));
  };

  await setImmediate();
  await check({ a: 'acct-b', f: { fable: 'acct-a' } });
  affinity.noteSent(SESSION_ID, 'acct-b');
  await check({ a: 'acct-b' });
  assert.equal(calls.length, 2);
});

it('skips ticks during the initial check and writes on the first tick after it succeeds', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const pending = Promise.withResolvers();
  const secretStore = new MemorySecretStore();
  const reads = t.mock.method(secretStore, 'get', () => pending.promise);
  const writes = t.mock.fn(async () => {});
  const { accountManager, logs } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    accounts: [{ id: 'acct-a', name: 'A', type: 'oauth' }],
    secretStore,
    sessionViewWriter: writes,
  });
  const getStatus = t.mock.method(accountManager, 'getStatus');
  await setImmediate();
  assert.equal(reads.mock.callCount(), 1);
  for (let tick = 0; tick < 3; tick += 1) {
    t.mock.timers.tick(3_000);
    await setImmediate();
  }
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(getStatus.mock.callCount(), 0);
  assert.equal(logs.some(line => line.includes('view_file')), false);

  pending.resolve(null);
  await setImmediate();
  assert.equal(writes.mock.callCount(), 0);
  t.mock.timers.tick(3_000);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(getStatus.mock.callCount(), 1);
  assert.equal(writes.mock.calls[0].arguments[1].generatedAt, START + 12_000);
});

it('does not write if the initial check fails', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const secretStore = new MemorySecretStore();
  const reads = t.mock.method(secretStore, 'get', async () => { throw new Error('example read failure'); });
  const writes = t.mock.fn(async () => {});
  const { accountManager, logs } = setup(t, {
    settings: { mode: 'on', viewFile: join(root, 'view.json') },
    accounts: [{ id: 'acct-a', name: 'A', type: 'oauth' }],
    secretStore,
    sessionViewWriter: writes,
  });
  const getStatus = t.mock.method(accountManager, 'getStatus');
  await setImmediate();
  assert.equal(reads.mock.callCount(), 1);
  t.mock.timers.tick(3_000);
  await setImmediate();
  t.mock.timers.tick(3_000);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(getStatus.mock.callCount(), 0);
  assert.equal(logs.some(line => line.includes('view_file')), false);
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

  await setImmediate();
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(calls, 1);
  pending.reject(new Error(viewFile));
  await setImmediate();
  for (let tick = 0; tick < 3; tick += 1) {
    t.mock.timers.tick(100);
    await setImmediate();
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

it('warns without scheduling a write to a reserved path', async t => {
  const root = await tempDir(t);
  const reserved = join(root, 'missing', 'config.json');
  const intervals = t.mock.method(globalThis, 'setInterval', () => ({}));
  const writes = t.mock.fn(async () => {});
  const { logs } = setup(t, {
    settings: { mode: 'on', viewFile: `${root}/missing/./config.json` },
    sessionViewReservedPaths: [reserved],
    sessionViewWriter: writes,
  });
  assert.deepEqual(logs.filter(line => line.includes('affinity_view_file')), [
    'affinity_view_file warning=reserved-path',
  ]);
  assert.equal(intervals.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
});

it('preserves the reserved file byte for byte through direct and symlink paths', async t => {
  for (const useSymlink of [false, true]) {
    await t.test(useSymlink ? 'symlink' : 'direct', async sub => {
      mockTime(sub);
      const root = await tempDir(sub);
      const configDir = join(root, 'config-dir');
      const aliasDir = join(root, 'alias');
      const reserved = join(configDir, 'config.json');
      await mkdir(configDir);
      if (useSymlink) await symlink(configDir, aliasDir, 'dir');
      const viewFile = useSymlink ? join(aliasDir, 'config.json') : reserved;
      const original = Buffer.from('{\n  "example": true\n}\n');
      await writeFile(reserved, original);

      const writes = [];
      const { logs } = setup(sub, {
        settings: { mode: 'on', viewFile },
        sessionViewReservedPaths: [reserved],
        sessionViewWriter: (path, value) => {
          const writing = writeSessionViewFile(path, value);
          writes.push(writing);
          return writing;
        },
      });
      await setImmediate();
      sub.mock.timers.tick(3_000);
      await Promise.all(writes);
      assert.deepEqual(await readFile(reserved), original);
      assert.equal(writes.length, 0);
      assert.deepEqual(logs.filter(line => line.includes('affinity_view_file')), [
        'affinity_view_file warning=reserved-path',
      ]);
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

  await setImmediate();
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

it('pauses writes on reload to a reserved path and resumes on an allowed path', async t => {
  mockTime(t);
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  const reserved = join(root, 'config.json');
  const writes = [];
  const { server, logs, setSettings } = setup(t, {
    settings: { mode: 'on', viewFile },
    sessionViewReservedPaths: [reserved],
    sessionViewWriter: async path => { writes.push(path); },
  });
  const endpoint = `${await listen(server)}/internal/reload`;
  await setImmediate();
  t.mock.timers.tick(3_000);
  await setImmediate();
  assert.deepEqual(writes, [viewFile]);

  setSettings({ mode: 'on', viewFile: reserved });
  await request(endpoint, 'POST');
  t.mock.timers.tick(3_000);
  assert.deepEqual(writes, [viewFile]);
  assert.deepEqual(logs.filter(line => line.includes('affinity_view_file')), [
    'affinity_view_file warning=reserved-path',
  ]);

  setSettings({ mode: 'on', viewFile });
  await request(endpoint, 'POST');
  t.mock.timers.tick(3_000);
  assert.deepEqual(writes, [viewFile, viewFile]);
});

it('waits for an in-flight write before acknowledging disable or destination change', async t => {
  for (const disable of [true, false]) {
    await t.test(disable ? 'disable' : 'change destination', async sub => {
      mockTime(sub);
      const root = await tempDir(sub);
      const first = join(root, 'first.json');
      const second = join(root, 'second.json');
      const pending = Promise.withResolvers();
      const reloading = Promise.withResolvers();
      const writes = [];
      const { server, setSettings } = setup(sub, {
        settings: { mode: 'on', viewFile: first },
        sessionViewWriter: async path => {
          writes.push(path);
          if (path === first) await pending.promise;
        },
        onReload: reloading.resolve,
      });
      const endpoint = `${await listen(server)}/internal/reload`;
      let ended = false;
      server.prependOnceListener('request', (_req, res) => {
        const end = res.end;
        res.end = function (...args) {
          ended = true;
          return end.apply(this, args);
        };
      });
      await setImmediate();
      sub.mock.timers.tick(3_000);
      assert.deepEqual(writes, [first]);
      setSettings(disable ? { mode: 'off', viewFile: first } : { mode: 'on', viewFile: second });
      const reload = request(endpoint, 'POST');
      try {
        await reloading.promise;
        await setImmediate();
        assert.equal(ended, false);
        sub.mock.timers.tick(3_000);
        assert.deepEqual(writes, [first]);
      } finally {
        pending.resolve();
        await reload;
      }
      assert.equal(ended, true);
      sub.mock.timers.tick(3_000);
      assert.deepEqual(writes, disable ? [first] : [first, second]);
    });
  }
});

it('rejects invalid paths at startup without scheduling a write', async t => {
  const root = await tempDir(t);
  for (const [label, viewFile] of [
    ['relative', 'relative/session-view.json'], ['not a string', 42], ['NUL', join(root, 'view\0.json')],
  ]) {
    await t.test(label, sub => {
      const intervals = sub.mock.method(globalThis, 'setInterval', () => ({}));
      const writes = sub.mock.fn(async () => {});
      const { logs } = setup(sub, { settings: { mode: 'on', viewFile }, sessionViewWriter: writes });
      assert.deepEqual(logs.filter(line => line.includes('affinity_view_file')), [
        'affinity_view_file warning=invalid-path',
      ]);
      assert.equal(intervals.mock.callCount(), 0);
      assert.equal(writes.mock.callCount(), 0);
    });
  }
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

it('removes the temporary file when replacing the destination fails', async t => {
  const root = await tempDir(t);
  const path = join(root, 'view.json');
  await mkdir(path);
  await assert.rejects(writeSessionViewFile(path, { v: 1 }), { code: 'EISDIR' });
  assert.deepEqual(await readdir(root), ['view.json']);
});

it('cleans up only old view temporary files whose owners are gone', async t => {
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  const files = ['view.json.101.0123456789ab.tmp', 'view.json.102.0123456789ab.tmp', 'view.json.101.abcdef012345.tmp'];
  for (const [index, file] of files.entries()) {
    const path = join(root, file);
    const time = new Date(index === 2 ? START : START - 600_001);
    await writeFile(path, 'example');
    await utimes(path, time, time);
  }
  const kill = t.mock.fn((pid, signal) => {
    assert.equal(signal, 0);
    if (pid === 101) throw Object.assign(new Error('example missing owner'), { code: 'ESRCH' });
  });
  await cleanupStaleSessionViewTmpFiles(
    { mode: 'on', viewFile }, [],
    { now: () => START, pid: 200, kill },
  );
  assert.deepEqual((await readdir(root)).sort(), files.slice(1).sort());
  assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]).sort(), [101, 102]);
});

it('skips view temporary file cleanup for disabled, invalid and reserved paths', async t => {
  const root = await tempDir(t);
  const viewFile = join(root, 'view.json');
  const stale = 'view.json.101.0123456789ab.tmp';
  const stalePath = join(root, stale);
  const old = new Date(START - 600_001);
  await writeFile(stalePath, 'example');
  await utimes(stalePath, old, old);
  const readdirSpy = t.mock.fn(readdir);
  const options = { now: () => START, pid: 200, readdir: readdirSpy };
  await cleanupStaleSessionViewTmpFiles({ mode: 'off', viewFile }, [], options);
  await cleanupStaleSessionViewTmpFiles({ mode: 'on', viewFile: 'view.json' }, [], options);
  await cleanupStaleSessionViewTmpFiles({ mode: 'on', viewFile }, [viewFile], options);
  assert.equal(readdirSpy.mock.callCount(), 0);
  assert.deepEqual(await readdir(root), [stale]);
});
