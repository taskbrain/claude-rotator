import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import * as filesystem from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, normalize, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { claudeKeychainServiceName } from '../src/claude-keychain.js';
import { runCli } from '../src/cli.js';
import * as api from '../src/seat-swap.js';
import { URGENCY_THRESHOLD } from '../src/account-urgency.js';
import * as stores from '../src/seat-swap-store.js';
import * as safety from '../src/seat-swap-safety.js';
import { runSeatCli } from '../src/seat-swap-cli.js';
import { detectProxyEnv, officialLane, previousService, vaultService } from '../src/seat-swap-config.js';

const QUARANTINE = 'claude-rotator-seat:quarantine-';
const noSettings = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };

// Every test works on a temporary home, temporary lane and in-memory store.
// `laneMode` selects a configured directory (default), the official default
// lane of the temporary home, or the temporary home's `.claude` directory.
async function setup(t, { laneMode = 'dir' } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'seat-swap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const alpha = join(root, 'alpha');
  const beta = join(root, 'beta');
  for (const dir of [home, state, alpha, beta]) await mkdir(dir, { mode: 0o700 });
  const lane = laneMode === 'default' ? home : laneMode === 'claude-dir' ? join(home, '.claude') : join(root, 'lane');
  if (lane !== home) await mkdir(lane, { mode: 0o700 });
  const laneConfig = laneMode === 'default' ? {} : { configDir: lane };
  const laneService = laneMode === 'default' ? 'Claude Code-credentials' : claudeKeychainServiceName(lane);
  const now = 2_000_000_000_000;
  // Credentials are constructed in memory; only display metadata goes to disk.
  const marker = ['sk-ant-oat01', 'SENTINEL', randomUUID()].join('-');
  const credential = (label, expiresAt = now + 7_200_000) => JSON.stringify({
    claudeAiOauth: { accessToken: `${marker}-${label}`, refreshToken: `${marker}-refresh-${label}`, expiresAt },
  });
  const values = { alpha: credential('alpha'), beta: credential('beta') };
  const metadata = label => ({ oauthAccount: { displayName: label, emailAddress: `${label}@example.test`, accountUuid: `uuid-${label}` }, keep: { nested: true } });
  for (const [dir, label] of [[lane, 'alpha'], [alpha, 'alpha'], [beta, 'beta']]) {
    await writeFile(join(dir, '.claude.json'), JSON.stringify(metadata(label)), { mode: 0o600 });
  }
  const services = {
    lane: laneService,
    source: { alpha: claudeKeychainServiceName(alpha), beta: claudeKeychainServiceName(beta) },
    vault: { alpha: 'claude-rotator-seat:alpha', beta: 'claude-rotator-seat:beta' },
  };
  const config = {
    authMode: 'seat-swap',
    seatSwap: {
      lane: laneConfig,
      accounts: { alpha: { sourceDir: alpha }, beta: { sourceDir: beta } },
      initialAccount: 'alpha', acct: 'trial-user', stateDir: state,
    },
  };
  const seat = config.seatSwap;
  const configPath = join(root, 'seat.json');
  const env = { HOME: home, USER: 'trial-user' };
  const store = new stores.MemoryStore();
  store.seed(services.lane, values.alpha);
  store.seed(services.source.alpha, values.alpha);
  store.seed(services.source.beta, values.beta);
  let clock = now;
  const save = () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await save();
  // Fake network: the account a token belongs to is the first word after the
  // marker (`<marker>-beta-refreshed` is beta's).
  const owner = token => String(token).slice(marker.length + 1).split('-')[0];
  const usage = new Map();
  const fake = {
    usage: async token => {
      if (!usage.has(owner(token))) throw new Error('usage unavailable');
      return usage.get(owner(token));
    },
    profile: async token => {
      const label = owner(token);
      if (!['alpha', 'beta'].includes(label)) throw new Error('unknown token');
      return { accountUuid: `uuid-${label}`, email: `${label}@example.test` };
    },
  };
  const run = (command, label, extra = {}) => api.runSeatOperation({
    configPath, env, command, label, apply: true, storeFactory: () => store, home, readSettings: noSettings,
    fetchUsage: token => fake.usage(token), fetchProfile: token => fake.profile(token),
    now: () => clock, sleep: async ms => { clock += ms; }, testTiming: { watchMs: 20, pollMs: 5 }, ...extra,
  });
  const prepare = async () => { await run('import', 'alpha'); await run('import', 'beta'); };
  const ledgerPath = join(state, 'ledger.json');
  const logPath = join(state, 'events.jsonl');
  const ledger = async () => JSON.parse(await readFile(ledgerPath, 'utf8'));
  const laneValue = () => store.entries.get(services.lane).value;
  const latest = new Map(Object.entries(values));
  const oauthOf = raw => { try { return JSON.parse(raw).claudeAiOauth; } catch { return undefined; } };
  const latestRetained = label => [...store.entries].some(([service, item]) => {
    if (service !== services.lane && !service.startsWith('claude-rotator-seat:')) return false;
    const held = oauthOf(item.value);
    return held !== undefined && isDeepStrictEqual(held, oauthOf(latest.get(label)));
  });
  const assertLatestPreserved = (labels = ['alpha', 'beta']) => {
    for (const label of labels) assert.equal(latestRetained(label), true, `latest value retained for ${label}`);
  };
  const disk = async () => {
    const result = [];
    for (const dir of [state, lane]) {
      for (const file of await readdir(dir)) {
        if ((await lstat(join(dir, file))).isFile()) result.push(await readFile(join(dir, file), 'utf8'));
      }
    }
    return result.join('\n');
  };
  const vaultEntry = label => JSON.parse(store.entries.get(services.vault[label]).value);
  const setVault = (label, raw) => {
    store.entries.get(services.vault[label]).value = JSON.stringify({ claudeAiOauth: oauthOf(raw), oauthAccount: metadata(label).oauthAccount });
  };
  services.previous = { alpha: 'claude-rotator-seat:previous-alpha', beta: 'claude-rotator-seat:previous-beta' };
  return { root, home, lane, state, config, seat, configPath, env, store, values, marker, credential, services,
    run, save, prepare, ledger, ledgerPath, logPath, laneValue, disk, now, metadata, latest, latestRetained,
    assertLatestPreserved, usage, fake, oauthOf, vaultEntry, setVault, setClock: value => { clock = value; }, clock: () => clock };
}

const quarantined = s => [...s.store.entries].filter(([service]) => service.startsWith(QUARANTINE));

// --- enabling, configuration and paths ---------------------------------------

for (const [field, below, boundary] of [['marginMs', 1_799_999, 1_800_000], ['watchMs', 59_999, 60_000], ['pollMs', 999, 1000]]) {
  test(`seat CLI refuses ${field} below the fixed safety minimum before storage access`, async t => {
    const s = await setup(t); const output = [];
    s.seat[field] = below; await s.save();
    const result = await runSeatCli(['import', '--account', 'alpha', '--config', s.configPath], {
      env: s.env, run: options => s.run(options.command, options.label, { ...options }),
      write: value => output.push(value), error: value => output.push(value),
    });
    assert.equal(result, 1);
    assert.equal(output.some(line => JSON.parse(line).code === 'INVALID_CONFIG'), true);
    assert.equal(s.store.calls.length, 0);
    assert.deepEqual(await readdir(s.state), []);
    s.seat[field] = boundary; await s.save();
    assert.equal((await s.run('import', 'alpha', { apply: false })).dryRun, true);
  });
}

test('short timing and home injection cannot be selected with CLI flags or the real-store path', async t => {
  const s = await setup(t);
  assert.equal(await runSeatCli(['status', '--test-timing', '1', '--config', s.configPath], {
    env: s.env, write: () => {}, error: () => {},
  }), 1);
  await assert.rejects(s.run('status', undefined, { storeFactory: undefined }), { code: 'INVALID_CONFIG' });
  await assert.rejects(api.runSeatOperation({ configPath: s.configPath, env: s.env, command: 'status', home: s.home }),
    { code: 'INVALID_CONFIG' });
});

test('proxy mode, a missing authMode and a missing config do nothing', async t => {
  const s = await setup(t);
  for (const mode of ['proxy', undefined]) {
    s.config.authMode = mode; await s.save();
    for (const [command, label] of [['status'], ['import', 'alpha'], ['switch', 'beta'], ['next']]) {
      await assert.rejects(s.run(command, label), { code: 'DISABLED' });
    }
  }
  s.config.authMode = 'something-else'; await s.save();
  await assert.rejects(s.run('status'), { code: 'INVALID_CONFIG' });
  await assert.rejects(s.run('status', undefined, { configPath: undefined }), { code: 'CONFIG_REQUIRED' });
  assert.equal(s.store.calls.length, 0);
  assert.deepEqual(await readdir(s.state), []);
});

test('the seat CLI reads the config path from the environment when no flag is given', async t => {
  const s = await setup(t);
  const seen = [];
  const env = { ...s.env, CLAUDE_ROTATOR_SEAT_CONFIG: s.configPath };
  assert.equal(await runSeatCli(['status'], { env, run: async options => { seen.push(options.configPath); return {}; },
    write: () => {}, error: () => {} }), 0);
  assert.equal(await runSeatCli(['status', '--config', '/elsewhere.json'], { env, run: async options => { seen.push(options.configPath); return {}; },
    write: () => {}, error: () => {} }), 0);
  assert.deepEqual(seen, [s.configPath, '/elsewhere.json']);
});

test('claude-rotator seat is dispatched to the seat CLI only', async t => {
  const calls = [];
  const code = await runCli(['seat', 'status', '--config', '/x.json'], {
    env: {}, write: () => {}, error: () => {},
    runSeatCli: async (args, options) => { calls.push({ args, env: options.env }); return 0; },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [{ args: ['status', '--config', '/x.json'], env: {} }]);
});

test('disabled operation refuses through the CLI without storage access or writes', async t => {
  const s = await setup(t);
  s.config.authMode = 'proxy'; await s.save();
  const output = [];
  const result = await runSeatCli(['import', '--account', 'alpha', '--apply', '--config', s.configPath], {
    env: s.env, run: options => s.run(options.command, options.label, options),
    write: value => output.push(value), error: value => output.push(value),
  });
  assert.equal(result, 1);
  assert.equal(JSON.parse(output[0]).code, 'DISABLED');
  assert.equal(s.store.calls.length, 0);
  assert.deepEqual(await readdir(s.state), []);
});

test('dry run returns only a value-free plan and never creates state or reads credentials', async t => {
  const s = await setup(t);
  for (const [command, label, extra] of [['import', 'alpha', {}], ['switch', 'beta', {}], ['next', undefined, {}], ['switch', undefined, { auto: true }]]) {
    const result = await s.run(command, label, { apply: false, ...extra });
    assert.equal(result.dryRun, true);
    assert.equal(JSON.stringify(result).includes(s.marker), false);
  }
  assert.deepEqual(await readdir(s.state), []);
  assert.equal(s.store.calls.length, 0);
});

const invalidCases = {
  'source in the lane': s => { s.seat.accounts.beta = { sourceDir: s.lane }; },
  'duplicate source': s => { s.seat.accounts.beta = { sourceDir: s.seat.accounts.alpha.sourceDir }; },
  'lane source for a non-initial account': s => { s.seat.accounts.beta = { source: 'lane' }; },
  'missing USER': s => { delete s.env.USER; },
  'mismatched USER': s => { s.env.USER = 'different-user'; },
  'HOME different from the user home': s => { s.env.HOME = s.root; },
  'lane below the official config tree': async s => {
    const dir = join(s.home, '.claude', 'nested'); await mkdir(dir, { recursive: true });
    s.seat.lane = { configDir: dir };
  },
  'lane inside the proxy config tree': async s => {
    const dir = join(s.home, '.config', 'claude-rotator', 'lane'); await mkdir(dir, { recursive: true });
    s.seat.lane = { configDir: dir };
  },
  'source inside the official config tree': async s => {
    const dir = join(s.home, '.claude', 'source'); await mkdir(dir, { recursive: true });
    s.seat.accounts.beta = { sourceDir: dir };
  },
  'state inside the proxy config tree': s => { s.seat.stateDir = join(s.home, '.config', 'claude-rotator'); },
  'state is the lane': s => { s.seat.stateDir = s.lane; },
  'source display file linked to the home display file': async s => {
    await rm(join(s.seat.accounts.alpha.sourceDir, '.claude.json'));
    await symlink(join(s.home, '.claude.json'), join(s.seat.accounts.alpha.sourceDir, '.claude.json'));
  },
  'symlink directory': async s => {
    const alias = join(s.root, 'alias'); await symlink(s.lane, alias);
    s.seat.lane = { configDir: alias };
  },
  'symlink lane metadata': async s => {
    await rm(join(s.lane, '.claude.json')); await symlink(join(s.home, '.claude.json'), join(s.lane, '.claude.json'));
  },
  'home as a configured lane': s => { s.seat.lane = { configDir: s.home }; },
  'relative directory': s => { s.seat.lane.configDir = 'relative'; },
  'unsafe account label': s => { s.seat.accounts['quarantine-1'] = { sourceDir: join(s.root, 'q') }; },
  'single account': s => { delete s.seat.accounts.beta; },
  'invalid margin': s => { s.seat.marginMs = 0; },
  'invalid observation interval': s => { s.seat.pollMs = 0; },
  'invalid selection order': s => { s.seat.selection = { order: 'fastest' }; },
  'non-boolean acceptRefresh': s => { s.seat.acceptRefresh = 'yes'; },
  'unknown model family': s => { s.seat.selection = { modelFamily: 'opus' }; },
  'reserved previous- account label': s => { s.seat.accounts['previous-x'] = { sourceDir: join(s.root, 'q') }; },
  'state directory readable by others': async s => { await chmod(s.state, 0o755); },
};
for (const [name, change] of Object.entries(invalidCases)) {
  test(`validation refuses ${name} before storage access or writes`, async t => {
    const s = await setup(t);
    await change(s); await s.save();
    await assert.rejects(s.run('import', 'alpha'));
    assert.equal(s.store.calls.length, 0);
    assert.deepEqual(await readdir(s.state), []);
  });
}

test('acceptRefresh is on unless the config turns it off', async t => {
  const s = await setup(t);
  await s.prepare(); await s.run('switch', 'beta');
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  assert.deepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
});

// --- official lanes ---------------------------------------------------------

function spyFs(s) {
  const touched = [];
  const fs = Object.fromEntries(['lstat', 'realpath', 'open', 'rename', 'unlink', 'mkdir', 'rmdir', 'utimes'].map(method => [method, async (...args) => {
    touched.push(resolve(String(args[0])));
    if (method === 'rename') touched.push(resolve(String(args[1])));
    return filesystem[method](...args);
  }]));
  return { fs, touched };
}

test('the default official lane is the home display file and the unsuffixed Keychain item', async t => {
  const s = await setup(t, { laneMode: 'default' });
  await mkdir(join(s.home, '.claude'), { mode: 0o700 });
  await writeFile(join(s.home, '.claude', 'settings.json'), '{}', { mode: 0o600 });
  const { fs, touched } = spyFs(s);
  await s.run('import', 'alpha', { fs }); await s.run('import', 'beta', { fs });
  for (const label of ['beta', 'alpha', 'beta']) {
    assert.equal((await s.run('switch', label, { fs })).status, 'switched');
    assert.equal(s.laneValue(), s.values[label]);
    assert.deepEqual(JSON.parse(await readFile(join(s.home, '.claude.json'), 'utf8')), s.metadata(label));
  }
  assert.equal(s.store.calls.some(call => call.service === 'Claude Code-credentials'), true);
  // Nothing below ~/.claude was reached; in the home only the display file
  // and this tool's own temporary files were.
  assert.equal(touched.some(path => path === join(s.home, '.claude') || path.startsWith(join(s.home, '.claude') + '/')), false);
  const inHome = touched.filter(path => path.startsWith(s.home + '/'));
  assert.equal(inHome.every(path => path === join(s.home, '.claude.json') || path === join(s.home, '.claude.json.lock')
    || /\/\.claude-rotator-seat-[0-9a-f-]{36}\.tmp$/.test(path)), true);
  assert.equal(inHome.includes(join(s.home, '.claude.json.lock')), true);
  assert.deepEqual((await readdir(s.home)).sort(), ['.claude', '.claude.json']);
  assert.deepEqual(await readdir(join(s.home, '.claude')), ['settings.json']);
  s.assertLatestPreserved();
});

test('a configuration directory of ~/.claude is an official lane, and nothing else in it is touched', async t => {
  const s = await setup(t, { laneMode: 'claude-dir' });
  await writeFile(join(s.lane, 'settings.json'), '{}', { mode: 0o600 });
  const { fs, touched } = spyFs(s);
  await s.run('import', 'alpha', { fs }); await s.run('import', 'beta', { fs });
  assert.equal((await s.run('switch', 'beta', { fs })).status, 'switched');
  assert.equal(s.services.lane, claudeKeychainServiceName(join(s.home, '.claude')));
  assert.equal(s.laneValue(), s.values.beta);
  const allowed = path => path === s.lane || path === join(s.lane, '.claude.json') || path === join(s.lane, '.claude.json.lock')
    || /\/\.claude-rotator-seat-[0-9a-f-]{36}\.tmp$/.test(path);
  assert.equal(touched.filter(path => path.startsWith(s.lane + '/') || path === s.lane).every(allowed), true);
  assert.deepEqual((await readdir(s.lane)).sort(), ['.claude.json', 'settings.json']);
  const files = safety.createFileAccess(s.env, { home: s.home, lane: officialLane(s.lane, s.home) });
  assert.throws(() => files.check(join(s.lane, 'settings.json')), { code: 'UNSAFE_PATH' });
  assert.throws(() => files.check(join(s.lane, 'projects', 'x.jsonl')), { code: 'UNSAFE_PATH' });
  assert.throws(() => files.check(join(s.home, '.claude.json')), { code: 'UNSAFE_PATH' });
});

test('the lane exception allows only the configured display file and this tool\'s temporary files', async t => {
  const s = await setup(t);
  const home = s.home;
  const lane = officialLane(null, home);
  const files = safety.createFileAccess(s.env, { home, lane });
  assert.equal(files.check(join(home, '.claude.json')), join(home, '.claude.json'));
  assert.equal(files.check(join(home, `.claude-rotator-seat-${randomUUID()}.tmp`)).startsWith(home), true);
  for (const path of [join(home, '.claude'), join(home, '.claude', 'settings.json'), join(home, '.claude', '.claude.json'),
    join(home, '.config', 'claude-rotator', 'config.json'), join(userInfo().homedir, '.claude.json'),
    join(home, '.claude', `.claude-rotator-seat-${randomUUID()}.tmp`)]) {
    assert.throws(() => files.check(path), { code: 'UNSAFE_PATH' }, path);
  }
  // Without an enabled lane the display file is protected like the rest.
  assert.throws(() => safety.createFileAccess(s.env, { home }).check(join(home, '.claude.json')), { code: 'UNSAFE_PATH' });
});

test('a replaced display file keeps its permission bits', async t => {
  const s = await setup(t);
  await chmod(join(s.lane, '.claude.json'), 0o644);
  await s.prepare(); await s.run('switch', 'beta');
  assert.equal((await lstat(join(s.lane, '.claude.json'))).mode & 0o777, 0o644);
});

// --- namespaces -------------------------------------------------------------

test('vault items never share a name with proxy accounts or official items', () => {
  for (const id of ['a', 'current', 'claude-rotator', 'Claude', 'x_1', 'A-b']) {
    const name = vaultService(id);
    assert.equal(name, `claude-rotator-seat:${id}`);
    assert.equal(name.startsWith('claude-rotator:'), false);
    assert.notEqual(name, `claude-rotator:${id}`);
    assert.equal(name.startsWith('Claude Code-credentials'), false);
  }
  assert.throws(() => vaultService('quarantine-1'), { code: 'INVALID_CONFIG' });
  assert.throws(() => vaultService('a:b'), { code: 'INVALID_CONFIG' });
  for (const service of ['claude-rotator:a', 'claude-rotator-seat:a:b', 'other', 'Claude Code-credentials-XYZ']) {
    assert.throws(() => stores.writeRequest(service, 'user', 'x'), { code: 'INVALID_CONFIG' });
  }
  assert.doesNotThrow(() => stores.writeRequest('claude-rotator-seat:a', 'user', 'x'));
  assert.throws(() => vaultService('previous-a'), { code: 'INVALID_CONFIG' });
  assert.equal(previousService('a'), 'claude-rotator-seat:previous-a');
});

test('every store item a switch touches is a lane, source, vault or quarantine item', async t => {
  const s = await setup(t); await s.prepare();
  await s.run('switch', 'beta'); await s.run('status');
  const allowed = new Set([s.services.lane, ...Object.values(s.services.source), ...Object.values(s.services.vault), ...Object.values(s.services.previous)]);
  for (const call of s.store.calls) assert.equal(allowed.has(call.service) || call.service.startsWith(QUARANTINE), true, call.service);
  assert.equal(s.store.calls.some(call => call.service.startsWith('claude-rotator:')), false);
});

// --- proxy environment ------------------------------------------------------

test('a proxy override in settings.json or the environment refuses import and switch before storage access', async t => {
  const s = await setup(t); await s.prepare(); s.store.calls.length = 0;
  const withProxy = async () => JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: s.marker } });
  await assert.rejects(s.run('switch', 'beta', { readSettings: withProxy }), { code: 'PROXY_ENV_ACTIVE' });
  await assert.rejects(s.run('switch', 'beta', { env: { ...s.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } }), { code: 'PROXY_ENV_ACTIVE' });
  await assert.rejects(s.run('switch', 'beta', { readSettings: async () => '{not json' }), { code: 'PROXY_ENV_ACTIVE' });
  assert.equal(s.store.calls.length, 0);
  const status = await s.run('status', undefined, { readSettings: withProxy });
  assert.equal(status.proxyEnv.active, true);
  assert.deepEqual(status.proxyEnv.settings, ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']);
  assert.equal(JSON.stringify(status).includes(s.marker), false);
  assert.equal(JSON.stringify(status).includes('127.0.0.1'), false);
  const plan = await s.run('switch', 'beta', { apply: false, readSettings: withProxy });
  assert.equal(plan.proxyEnv.active, true);
});

test('proxy detection reads the lane settings file and reports key names only', async () => {
  const read = [];
  const lane = officialLane('/lane-dir', '/home-dir');
  const result = await detectProxyEnv(lane, { CLAUDE_CODE_OAUTH_TOKEN: 'secret-value' }, {
    readFile: async path => { read.push(path); return JSON.stringify({ env: { OTHER: '1' } }); },
  });
  assert.deepEqual(read, ['/lane-dir/settings.json']);
  assert.deepEqual(result, { active: true, settings: [], environment: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  assert.equal((await detectProxyEnv(officialLane(null, '/home-dir'), {}, { readFile: noSettings })).active, false);
  assert.equal(officialLane(null, '/home-dir').settingsPath, '/home-dir/.claude/settings.json');
});

// --- selection --------------------------------------------------------------

const usageAt = (weekly, weeklyReset, five = 0.1, fiveReset = null) => ({
  seven_day: { utilization: weekly, resets_at: new Date(weeklyReset).toISOString() },
  five_hour: { utilization: five, resets_at: new Date(fiveReset ?? weeklyReset - 1).toISOString() },
});

test('next proposes by the proxy order: earliest weekly reset first among accounts with room', async t => {
  const s = await setup(t); await s.prepare();
  s.usage.set('alpha', usageAt(0.3, s.now + 3 * 86_400_000, 0.1, s.now + 3_600_000));
  s.usage.set('beta', usageAt(0.5, s.now + 86_400_000, 0.1, s.now + 3_600_000));
  const before = s.store.calls.length;
  const result = await s.run('next');
  assert.equal(result.status, 'proposal');
  assert.equal(result.current, 'alpha');
  assert.equal(result.proposed, 'beta');
  assert.equal(result.switchNeeded, true);
  assert.equal(s.store.calls.slice(before).some(call => call.operation === 'write'), false);
  assert.equal(JSON.stringify(result).includes(s.marker), false);
  assert.equal((await s.ledger()).laneAccount, 'alpha');
});

test('next never proposes an account at the limit or with unknown usage', async t => {
  const s = await setup(t); await s.prepare();
  s.usage.set('alpha', usageAt(0.3, s.now + 3 * 86_400_000, 0.1, s.now + 3_600_000));
  s.usage.set('beta', usageAt(1, s.now + 86_400_000, 0.1, s.now + 3_600_000));
  let result = await s.run('next');
  assert.equal(result.proposed, 'alpha');
  assert.equal(result.switchNeeded, false);
  assert.equal(result.accounts.find(row => row.account === 'beta').exclusionReason, 'weekly-stop');
  s.usage.set('beta', usageAt(0.2, s.now + 86_400_000, 0.99, s.now + 3_600_000));
  result = await s.run('next');
  assert.equal(result.accounts.find(row => row.account === 'beta').exclusionReason, 'five-hour-stop');
  s.usage.clear();
  result = await s.run('next');
  assert.equal(result.proposed, null);
  assert.equal(result.accounts.every(row => row.usage === 'unavailable' && !row.eligible), true);
});

test('an expired stored access token is reported, not used for a usage request', async t => {
  const s = await setup(t, {}); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  s.setVault('beta', s.credential('beta', s.now - 1));
  const tokens = [];
  const result = await s.run('next', undefined, { fetchUsage: async token => { tokens.push(token); return usageAt(0.1, s.now + 86_400_000); } });
  assert.equal(tokens.length, 1);
  assert.equal(result.accounts.find(row => row.account === 'beta').usage, 'access-expired');
  assert.equal(result.proposed, 'alpha');
});

test('switch --auto switches to the proposal, or leaves the lane alone', async t => {
  const s = await setup(t); await s.prepare();
  s.usage.set('alpha', usageAt(0.3, s.now + 3 * 86_400_000, 0.1, s.now + 3_600_000));
  s.usage.set('beta', usageAt(0.5, s.now + 86_400_000, 0.1, s.now + 3_600_000));
  const switched = await s.run('switch', undefined, { auto: true });
  assert.equal(switched.status, 'switched');
  assert.equal(switched.label, 'beta');
  assert.equal(s.laneValue(), s.values.beta);
  const unchanged = await s.run('switch', undefined, { auto: true });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal((await s.ledger()).laneAccount, 'beta');
  // With the lane account's usage unreadable, the account saved on the way
  // out (alpha) is judged by that saved reading.
  s.usage.clear();
  const fallback = await s.run('switch', undefined, { auto: true });
  assert.deepEqual([fallback.status, fallback.label], ['switched', 'alpha']);
  s.assertLatestPreserved();
});

test('switch needs exactly one of --to and --auto, and next needs an import', async t => {
  const s = await setup(t);
  await assert.rejects(s.run('switch', undefined), { code: 'INVALID_COMMAND' });
  await assert.rejects(s.run('switch', 'beta', { auto: true }), { code: 'INVALID_COMMAND' });
  await assert.rejects(s.run('import', undefined), { code: 'INVALID_COMMAND' });
  await assert.rejects(s.run('next', 'beta'), { code: 'INVALID_COMMAND' });
  await assert.rejects(s.run('next'), { code: 'INITIAL_IMPORT_REQUIRED' });
  assert.equal(await runSeatCli(['next', '--auto', '--config', s.configPath], { env: s.env, write: () => {}, error: () => {} }), 1);
});

test('next refuses to use the network inside a test runner without an injected request', async t => {
  const s = await setup(t); await s.prepare();
  await assert.rejects(s.run('next', undefined, { fetchUsage: undefined }), { code: 'TEST_CONTEXT' });
});

// --- switching (carried over from the prototype) ----------------------------

test('five round trips preserve credentials, logical ownership, generations, and unrelated metadata', async t => {
  const s = await setup(t); await s.prepare();
  for (let i = 0; i < 5; i++) {
    for (const label of ['beta', 'alpha']) {
      const result = await s.run('switch', label);
      assert.equal(result.status, 'switched');
      assert.equal(s.laneValue() === s.values[label], true);
      const ledger = await s.ledger();
      assert.equal(ledger.laneAccount, label);
      for (const account of ['alpha', 'beta']) {
        assert.equal(ledger.accounts[account].owner, account === label ? 'lane' : `vault:${s.services.vault[account]}`);
        assert.equal(ledger.accounts[account].sourceConsumed, true);
      }
      const metadata = JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8'));
      assert.deepEqual(metadata, s.metadata(label));
      s.assertLatestPreserved();
    }
  }
  assert.equal((await s.ledger()).accounts.alpha.generation, 11);
  assert.equal((await s.ledger()).accounts.beta.generation, 11);
  for (const file of await readdir(s.state)) assert.equal((await lstat(join(s.state, file))).mode & 0o777, 0o600);
  assert.equal((await s.disk()).includes(s.marker), false);
});

test('consumed sources are never read again, including by status and repeated import', async t => {
  const s = await setup(t); await s.prepare(); s.store.calls.length = 0;
  await assert.rejects(s.run('import', 'beta'));
  await s.run('status'); await s.run('switch', 'beta');
  assert.equal(s.store.calls.some(call => call.operation === 'read' && Object.values(s.services.source).includes(call.service)), false);
});

test('status exposes only ledger and existence/update metadata', async t => {
  const s = await setup(t); await s.prepare(); s.store.calls.length = 0;
  const result = await s.run('status');
  assert.equal(result.status, 'status');
  assert.equal(result.authMode, 'seat-swap');
  assert.equal(s.store.calls.every(call => call.operation === 'attributes'), true);
  assert.equal(JSON.stringify(result).includes('displayName'), false);
});

test('lane change during outgoing backup aborts before lane overwrite', async t => {
  const s = await setup(t); await s.prepare();
  const changed = s.credential('external');
  s.store.before = (operation, service) => {
    if (operation === 'write' && service === s.services.vault.alpha) {
      s.latest.set('alpha', changed); s.store.seed(s.services.lane, changed);
    }
  };
  await assert.rejects(s.run('switch', 'beta'), { code: 'LANE_CONFLICT' });
  assert.equal(s.laneValue() === changed, true);
  assert.equal((await s.ledger()).laneAccount, 'alpha');
  assert.equal((await s.run('status')).status, 'blocked');
  s.assertLatestPreserved();
});

for (const oldSnapshot of [false, true]) {
  test(`watch quarantines ${oldSnapshot ? 'old snapshot' : 'outgoing refreshed generation'} without rollback`, async t => {
    const s = await setup(t); await s.prepare();
    const changed = oldSnapshot ? s.values.alpha : s.credential('alpha-next');
    let triggered = false;
    await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
      if (!triggered) { triggered = true; s.latest.set('alpha', changed); s.store.seed(s.services.lane, changed); }
    } }), { code: 'UNEXPECTED_LANE_WRITE' });
    assert.equal(s.laneValue() === changed, true);
    const quarantine = quarantined(s);
    assert.equal(quarantine.length, 1);
    assert.equal(quarantine[0][1].value === changed, true);
    const ledger = await s.ledger();
    assert.equal(ledger.reviewRequired, true);
    assert.equal(ledger.accounts.alpha.needsReview, true);
    assert.equal(ledger.accounts.beta.needsReview, true);
    await assert.rejects(s.run('switch', 'alpha'), { code: 'HUMAN_REVIEW' });
    assert.equal((await s.disk()).includes(s.marker), false);
    s.assertLatestPreserved();
  });
}

test('post-watch unexpected attribute change refuses the next switch', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  const changed = s.credential('delayed');
  s.latest.set('beta', changed); s.store.seed(s.services.lane, changed);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved();
});

for (const expiresAt of [null, 2_000_000_000_000 + 1000]) {
  for (const target of ['lane', 'incoming']) {
    test(`refuses ${target} with ${expiresAt === null ? 'missing' : 'near'} expiry before any write`, async t => {
      // An expired incoming access token is allowed only with acceptRefresh.
      const s = await setup(t); s.seat.acceptRefresh = false; await s.save(); await s.prepare();
      const raw = s.credential('expiry', expiresAt);
      if (target === 'lane') {
        s.store.entries.get(s.services.lane).value = raw;
        s.setVault('alpha', raw);
      } else s.setVault('beta', raw);
      s.store.calls.length = 0;
      await assert.rejects(s.run('switch', 'beta'), { code: 'EXPIRY_UNSAFE' });
      assert.equal(s.store.calls.some(call => call.operation === 'write'), false);
    });
  }
}

test('active and stale locks both require manual clearance', async t => {
  const s = await setup(t); await s.prepare();
  for (const pid of [process.pid, 99999999]) {
    await writeFile(join(s.state, 'seat.lock'), JSON.stringify({ pid, startedAt: 1 }));
    await assert.rejects(s.run('switch', 'beta'), { code: 'LOCKED' });
    const diagnosis = await s.run('status');
    assert.deepEqual([diagnosis.status, diagnosis.reasons, diagnosis.lock], ['blocked', ['locked'], { pid, alive: pid === process.pid }]);
    await assert.rejects(s.run('next'), { code: 'LOCKED' });
    await rm(join(s.state, 'seat.lock'));
    s.assertLatestPreserved();
  }
});

test('metadata mutation while saving credentials is preserved and stops the switch', async t => {
  const s = await setup(t); await s.prepare();
  const changed = JSON.stringify({ oauthAccount: { displayName: 'changed' }, keep: { nested: false } });
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.lane) await writeFile(join(s.lane, '.claude.json'), changed);
  };
  await assert.rejects(s.run('switch', 'beta'), { code: 'METADATA_CONFLICT' });
  assert.equal(await readFile(join(s.lane, '.claude.json'), 'utf8'), changed);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'HUMAN_REVIEW' });
  s.assertLatestPreserved();
});

test('with acceptRefresh a concurrent rewrite of other display fields is merged, keeping those fields', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  let rewrites = 0;
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.lane && rewrites++ === 0) {
      const file = join(s.lane, '.claude.json');
      const data = JSON.parse(await readFile(file, 'utf8')); data.cachedNumber = 7;
      await writeFile(file, JSON.stringify(data), { mode: 0o600 });
    }
  };
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  const data = JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8'));
  assert.deepEqual(data.oauthAccount, s.metadata('beta').oauthAccount);
  assert.equal(data.cachedNumber, 7);
  assert.deepEqual(data.keep, { nested: true });
  assert.equal((await s.ledger()).reviewRequired, false);
});

test('with acceptRefresh a concurrent display change to another identity still stops the switch', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  const changed = JSON.stringify(s.metadata('someone'));
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.lane) await writeFile(join(s.lane, '.claude.json'), changed);
  };
  await assert.rejects(s.run('switch', 'beta'), { code: 'METADATA_CONFLICT' });
  assert.equal(await readFile(join(s.lane, '.claude.json'), 'utf8'), changed);
  assert.equal((await s.run('status')).status, 'blocked');
  s.assertLatestPreserved();
});

test('real store throws in the test context before any invocation', () => {
  assert.throws(() => new stores.MacOSStore({}), { code: 'TEST_CONTEXT' });
});

test('CLI catches arbitrary store errors without exposing credentials in either stream', async t => {
  const s = await setup(t); await s.prepare();
  const output = [];
  s.store.before = () => { throw new Error(s.marker); };
  const code = await runSeatCli(['switch', '--to', 'beta', '--apply', '--config', s.configPath], {
    env: s.env, run: options => s.run(options.command, options.label, options),
    write: value => output.push(value), error: value => output.push(value),
  });
  assert.equal(code, 1);
  assert.equal(output.join('').includes(s.marker), false);
  assert.equal((await s.disk()).includes(s.marker), false);
  s.assertLatestPreserved();
});

test('initial account may consume the existing lane as its source', async t => {
  const s = await setup(t);
  s.seat.accounts.alpha = { source: 'lane' };
  await s.save(); await s.prepare();
  await s.run('switch', 'beta'); await s.run('switch', 'alpha');
  assert.equal(s.laneValue() === s.values.alpha, true);
});

test('attribute change during the final confirmation still quarantines the observed value', async t => {
  const s = await setup(t); await s.prepare();
  const changed = s.credential('racing-generation');
  let armed = false;
  s.store.before = (operation, service) => {
    if (armed && operation === 'read' && service === s.services.lane) {
      armed = false; s.latest.set('alpha', changed); s.store.seed(service, changed);
    }
  };
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => { armed = true; } }), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal(quarantined(s).some(([, item]) => item.value === changed), true);
  assert.equal(s.laneValue() === changed, true);
  s.assertLatestPreserved();
});

test('interactive write request keeps both plaintext and encoded credentials out of argv', async t => {
  const s = await setup(t);
  for (const service of [s.services.lane, 'Claude Code-credentials', 'claude-rotator-seat:alpha']) {
    const request = stores.writeRequest(service, 'trial-user', s.values.alpha);
    assert.deepEqual(request.args, ['-i']);
    assert.equal(JSON.stringify(request.args).includes(s.marker), false);
    assert.equal(request.input.includes(s.marker), false);
    assert.equal(request.input.includes(Buffer.from(s.values.alpha).toString('hex')), true);
  }
  assert.throws(() => stores.writeRequest('other-vault-alpha', 'trial-user', s.values.alpha));
  assert.throws(() => stores.writeRequest(s.services.lane, 'bad"user', s.values.alpha));
});

test('metadata attribute parser uses only the modification timestamp', () => {
  const timestamp = '20330518033320Z';
  const metadata = `attributes:\n    "mdat"<timedate>=0x${Buffer.from(timestamp + '\0').toString('hex')}  "${timestamp}\\000"\n`;
  assert.deepEqual(stores.parseAttributes(metadata), { exists: true, updatedAt: timestamp });
  assert.throws(() => stores.parseAttributes('unparseable'));
});

for (const stage of api.STAGES) {
  test(`unfinished ${stage} journal refuses every operation on restart`, async t => {
    const s = await setup(t); await s.prepare();
    const entry = { complete: false, stage, laneService: s.services.lane };
    await writeFile(join(s.state, 'journal.json'), JSON.stringify(entry), { mode: 0o600 });
    s.store.calls.length = 0;
    for (const [command, label] of [['import', 'alpha'], ['switch', 'beta'], ['next']]) {
      await assert.rejects(s.run(command, label), { code: 'HUMAN_REVIEW' });
    }
    assert.equal(s.store.calls.length, 0);
    const diagnosis = await s.run('status');
    assert.equal(diagnosis.status, 'blocked');
    assert.deepEqual(diagnosis.reasons, ['unfinished-journal']);
    assert.equal(diagnosis.journal.stage, stage);
    assert.equal(diagnosis.laneAccount, 'alpha');
    assert.equal(s.store.calls.every(call => call.operation === 'attributes'), true);
    assert.equal(s.laneValue() === s.values.alpha, true);
    s.assertLatestPreserved();
  });
}

for (const stage of ['backup-outgoing', 'compare-lane', 'write-lane', 'verify-lane', 'watch-lane', 'commit-ledger']) {
  test(`injected storage failure at ${stage} leaves a blocking journal and no secret diagnostics`, async t => {
    const s = await setup(t); await s.prepare();
    let stopped = false;
    s.store.before = async () => {
      const record = JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8'));
      if (!stopped && !record.complete && record.stage === stage) { stopped = true; throw new Error(s.marker); }
    };
    try { await s.run('switch', 'beta'); assert.fail('injected failure did not stop'); }
    catch (error) { assert.equal(error.message.includes(s.marker), false); }
    assert.equal(stopped, true);
    s.store.before = null;
    for (const [command, label] of [['import', 'alpha'], ['switch', 'alpha']]) {
      await assert.rejects(s.run(command, label), { code: 'HUMAN_REVIEW' });
    }
    const diagnosis = await s.run('status');
    assert.equal(diagnosis.status, 'blocked');
    assert.equal(diagnosis.journal.stage, stage);
    assert.equal(diagnosis.lock, null);
    assert.equal((await s.disk()).includes(s.marker), false);
    s.assertLatestPreserved();
  });
}

test('CLI success output, persisted state, and sanitized JSON parse errors contain no credentials or display data', async t => {
  const s = await setup(t); await s.prepare();
  s.usage.set('alpha', usageAt(0.3, s.now + 3 * 86_400_000));
  s.usage.set('beta', usageAt(0.5, s.now + 86_400_000));
  const output = [];
  const streams = { write: value => output.push(value), error: value => output.push(value) };
  for (const args of [['status'], ['next', '--apply'], ['switch', '--to', 'beta', '--apply']]) {
    assert.equal(await runSeatCli([...args, '--config', s.configPath], {
      ...streams, env: s.env, run: options => s.run(options.command, options.label, options),
    }), 0);
  }
  s.store.entries.get(s.services.vault.alpha).value = `{${s.marker}`;
  await assert.rejects(s.run('switch', 'alpha'), error => !error.message.includes(s.marker));
  const exposed = output.join('\n') + await s.disk();
  assert.equal(exposed.includes(s.marker), false);
  assert.equal(output.join('').includes('displayName'), false);
  assert.equal(output.join('').includes('oauthAccount'), false);
  assert.equal(output.join('').includes('@example.test'), false);
});

test('initial import refuses display mutation after the initial lane comparison', async t => {
  const s = await setup(t);
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.vault.alpha) {
      await writeFile(join(s.lane, '.claude.json'), JSON.stringify(s.metadata('unexpected')));
    }
  };
  await assert.rejects(s.run('import', 'alpha'), { code: 'METADATA_CONFLICT' });
  assert.equal((await s.run('status')).status, 'blocked');
  // Only the initial account has entered helper ownership at this point.
  s.assertLatestPreserved(['alpha']);
});

test('changing HOME does not permit the OS home or its protected trees', async t => {
  const s = await setup(t);
  const realHome = userInfo().homedir;
  let protectedCalls = 0;
  const fs = Object.fromEntries(['lstat', 'realpath', 'open', 'rename', 'unlink'].map(method => [method, async (...args) => {
    const candidate = resolve(String(args[0]));
    const suffix = relative(realHome, candidate);
    if ((suffix === '' || (!suffix.startsWith('../') && suffix !== '..')) && !candidate.startsWith(s.root)) {
      protectedCalls++;
      throw new Error('filesystem fake refused a protected home path');
    }
    return filesystem[method](...args);
  }]));
  for (const dir of [join(realHome, '.claude', 'nested'), join(realHome, '.config', 'claude-rotator')]) {
    s.seat.lane = { configDir: dir }; await s.save();
    await assert.rejects(s.run('import', 'alpha', { fs }), { code: 'UNSAFE_PATH' });
  }
  s.seat.lane = { configDir: s.lane }; s.seat.accounts.beta = { sourceDir: join(realHome, '.claude') }; await s.save();
  await assert.rejects(s.run('import', 'alpha', { fs }), { code: 'UNSAFE_PATH' });
  assert.equal(protectedCalls, 0);
  assert.equal(s.store.calls.length, 0);
  assert.deepEqual(await readdir(s.state), []);
});

test('lexically protected paths make zero filesystem calls after normalization', async t => {
  const s = await setup(t);
  let calls = 0;
  const fs = Object.fromEntries(['lstat', 'realpath', 'open', 'rename', 'unlink'].map(method => [method, async () => {
    calls++;
    throw new Error('filesystem fake must never be reached');
  }]));
  const files = safety.createFileAccess(s.env, { fs, home: s.home });
  for (const home of [userInfo().homedir, s.home]) {
    const protectedPaths = [join(home, '.claude'), join(home, '.claude', 'settings.json'),
      join(home, '.claude.json'), join(home, '.config', 'claude-rotator', 'config.json'),
      join(home, '.config', 'claude-rotator', 'state.json'), `${home}/unused/../.claude/settings.json`];
    for (const path of protectedPaths) {
      assert.throws(() => files.check(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.directory(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.fileInfo(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.readText(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.atomicWrite(path, '{}'), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.open(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(files.unlink(path), { code: 'UNSAFE_PATH' });
      await assert.rejects(s.run('status', undefined, { configPath: path, fs }), { code: 'UNSAFE_PATH' });
      assert.equal(calls, 0);
    }
  }
});

test('canonical recheck refuses a lexically safe path resolving to protected metadata', async t => {
  const s = await setup(t);
  const path = join(s.root, 'safe-name');
  let opens = 0;
  const fs = {
    lstat: async candidate => candidate === path
      ? { isFile: () => true, isSymbolicLink: () => false, uid: process.getuid(), nlink: 1, mode: 0o600 }
      : { isDirectory: () => true, isSymbolicLink: () => false, uid: process.getuid() },
    realpath: async candidate => candidate === path ? join(userInfo().homedir, '.claude.json') : normalize(candidate),
    open: async () => { opens++; throw new Error('must not open canonical target'); },
  };
  const files = safety.createFileAccess(s.env, { fs });
  await assert.rejects(files.readText(path), { code: 'UNSAFE_PATH' });
  assert.equal(opens, 0);
});

test('status refuses a journal begun during attribute collection without writing', async t => {
  const s = await setup(t); await s.prepare();
  let injected = false;
  s.store.before = async operation => {
    if (!injected && operation === 'attributes') {
      injected = true;
      await writeFile(join(s.state, 'journal.json'), JSON.stringify({ complete: false }), { mode: 0o600 });
    }
  };
  await assert.rejects(s.run('status'), { code: 'HUMAN_REVIEW' });
  s.assertLatestPreserved();
});

test('status refuses an overlapping completed switch instead of mixing generations', async t => {
  const s = await setup(t); await s.prepare();
  let injected = false;
  s.store.before = async operation => {
    if (!injected && operation === 'attributes') { injected = true; await s.run('switch', 'beta'); }
  };
  await assert.rejects(s.run('status'), { code: 'LANE_CONFLICT' });
  s.assertLatestPreserved();
});

test('outgoing display drift is rejected before overwriting its correct vault snapshot', async t => {
  const s = await setup(t); await s.prepare();
  const previous = s.store.entries.get(s.services.vault.alpha).value;
  await writeFile(join(s.lane, '.claude.json'), JSON.stringify(s.metadata('unexpected')));
  await assert.rejects(s.run('switch', 'beta'), { code: 'METADATA_CONFLICT' });
  assert.equal(s.store.entries.get(s.services.vault.alpha).value === previous, true);
  s.assertLatestPreserved();
});

const laneNear = async (t, accept, remainingMs) => {
  const s = await setup(t);
  s.seat.acceptRefresh = accept; await s.save();
  const raw = s.credential('alpha-near', s.now + remainingMs);
  s.store.seed(s.services.lane, raw);
  s.store.seed(s.services.source.alpha, raw);
  s.latest.set('alpha', raw);
  await s.prepare();
  return s;
};

test('acceptRefresh refuses to overwrite a lane credential inside the refresh guard window before any write', async t => {
  const s = await laneNear(t, true, 2_700_000);
  s.store.calls.length = 0;
  await assert.rejects(s.run('switch', 'beta'), { code: 'EXPIRY_UNSAFE' });
  assert.equal(s.store.calls.some(call => call.operation === 'write'), false);
  s.assertLatestPreserved();
});

test('without acceptRefresh the guard window is the plain margin only', async t => {
  const s = await laneNear(t, false, 2_700_000);
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
});

test('the guard is checked again after the outgoing backup and refuses before the lane is written', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  let clock = s.now;
  s.store.before = (operation, service) => {
    if (operation === 'write' && service === s.services.vault.alpha) clock = s.now + 7_200_000 - 1_800_000;
  };
  s.store.calls.length = 0;
  await assert.rejects(s.run('switch', 'beta', { now: () => clock }), { code: 'EXPIRY_UNSAFE' });
  assert.equal(s.store.calls.some(call => call.operation === 'write' && call.service === s.services.lane), false);
  s.assertLatestPreserved();
});

test('an update visible to the store immediately before writing is quarantined without overwrite', async t => {
  const s = await setup(t); await s.prepare();
  const latest = s.credential('alpha-before-write');
  s.store.before = (operation, service) => {
    if (operation === 'write' && service === s.services.lane) {
      s.latest.set('alpha', latest); s.store.seed(service, latest);
    }
  };
  await assert.rejects(s.run('switch', 'beta'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal(s.laneValue() === latest, true);
  s.assertLatestPreserved();
});

test('an extra attribute update between the write receipt and confirmation is treated as an unexpected write even with the expected value', async t => {
  const s = await setup(t); await s.prepare();
  const write = s.store.write.bind(s.store);
  s.store.write = async (service, value, options) => {
    const receipt = await write(service, value, options);
    if (service === s.services.lane) s.store.seed(service, value);
    return receipt;
  };
  await assert.rejects(s.run('switch', 'beta'), { code: 'UNEXPECTED_LANE_WRITE' });
  s.assertLatestPreserved();
});

for (const remove of [false, true]) {
  test(`quarantine preserves the detection value when the lane is ${remove ? 'deleted' : 'updated again'} before quarantine`, async t => {
    const s = await setup(t); await s.prepare();
    const detected = s.credential('alpha-detected');
    const laterValue = s.credential('alpha-later');
    let triggered = false; let intervened = false;
    const fs = { ...filesystem, rename: async (from, to) => {
      if (to === join(s.state, 'journal.json')) {
        const entry = JSON.parse(await readFile(from, 'utf8'));
        if (entry.stage === 'quarantine' && !intervened) {
          intervened = true;
          if (remove) s.store.entries.delete(s.services.lane);
          else { s.latest.set('alpha', laterValue); s.store.seed(s.services.lane, laterValue); }
        }
      }
      return filesystem.rename(from, to);
    } };
    await assert.rejects(s.run('switch', 'beta', { fs, sleep: async () => {
      if (!triggered) {
        triggered = true; s.latest.set('alpha', detected); s.store.seed(s.services.lane, detected);
      }
    } }), { code: 'UNEXPECTED_LANE_WRITE' });
    assert.equal(intervened, true);
    const isolated = quarantined(s);
    assert.equal(isolated.some(([, item]) => item.value === detected), true);
    assert.equal(isolated.length, remove ? 1 : 2);
    if (!remove) assert.equal(isolated.some(([, item]) => item.value === laterValue), true);
    else assert.equal(s.store.entries.has(s.services.lane), false);
    await assert.rejects(s.run('switch', 'alpha'), { code: 'HUMAN_REVIEW' });
    assert.equal((await s.disk()).includes(s.marker), false);
    s.assertLatestPreserved();
  });
}

test('same-second write-back is caught at switch start by comparing the current lane owner vault', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  s.store.fixedUpdatedAt = s.store.entries.get(s.services.lane).updatedAt;
  const latest = s.credential('beta-same-second');
  s.latest.set('beta', latest); s.store.seed(s.services.lane, latest);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  assert.equal(quarantined(s).some(([, item]) => item.value === latest), true);
  s.assertLatestPreserved();
});

test('watch polls attributes only and the final confirmation still reads the value', async t => {
  const s = await setup(t); await s.prepare();
  const pollCalls = []; const finalCalls = [];
  s.store.before = async (operation, service) => {
    const entry = JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8'));
    if (service === s.services.lane && entry.stage === 'watch-lane') pollCalls.push(operation);
    if (service === s.services.lane && entry.stage === 'commit-ledger') finalCalls.push(operation);
  };
  await s.run('switch', 'beta');
  assert.equal(pollCalls.length, 4);
  assert.equal(pollCalls.every(operation => operation === 'attributes'), true);
  assert.equal(finalCalls.filter(operation => operation === 'read').length, 1);
  s.assertLatestPreserved();
});

test('same-second mutation hidden from watch attributes is caught by the final value comparison', async t => {
  const s = await setup(t); await s.prepare();
  s.store.fixedUpdatedAt = s.store.entries.get(s.services.lane).updatedAt;
  const latest = s.credential('alpha-same-second-watch');
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
    if (!changed) { changed = true; s.latest.set('alpha', latest); s.store.seed(s.services.lane, latest); }
  } }), { code: 'UNEXPECTED_LANE_WRITE' });
  s.assertLatestPreserved();
});

test('status reports timestamp mismatch as a boolean without reading credentials', async t => {
  const s = await setup(t); await s.prepare();
  assert.equal((await s.run('status')).laneTimestampMismatch, false);
  s.store.seed(s.services.lane, s.values.alpha); s.store.calls.length = 0;
  const result = await s.run('status');
  assert.equal(result.laneTimestampMismatch, true);
  assert.equal(s.store.calls.every(call => call.operation === 'attributes'), true);
  s.assertLatestPreserved();
});

test('without acceptRefresh a later generation in the lane is treated as an unexpected write and kept', async t => {
  const s = await setup(t); s.seat.acceptRefresh = false; await s.save(); await s.prepare(); await s.run('switch', 'beta');
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved();
});

test('acceptRefresh saves the official client refresh back to the outgoing vault and returns it later', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  await s.prepare(); await s.run('switch', 'beta');
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  const result = await s.run('switch', 'alpha');
  assert.equal(result.status, 'switched');
  assert.deepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
  assert.equal(s.laneValue(), s.values.alpha);
  assert.equal((await readFile(s.logPath, 'utf8')).includes('refresh-accepted'), true);
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  assert.equal(s.laneValue(), refreshed);
  assert.equal((await s.ledger()).reviewRequired, false);
  s.assertLatestPreserved();
  assert.equal((await s.disk()).includes(s.marker), false);
});

test('acceptRefresh still quarantines a lane value that is not a later generation', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  await s.prepare(); await s.run('switch', 'beta');
  const older = s.credential('beta-older', s.now + 3_600_000);
  s.latest.set('beta', older); s.store.seed(s.services.lane, older);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved();
});

test('acceptRefresh refuses when the lane display identity is not the outgoing account', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  await s.prepare(); await s.run('switch', 'beta');
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.store.seed(s.services.lane, refreshed);
  await writeFile(join(s.lane, '.claude.json'), JSON.stringify({ oauthAccount: { displayName: 'someone-else' }, keep: { nested: true } }), { mode: 0o600 });
  await assert.rejects(s.run('switch', 'alpha'), { code: 'METADATA_CONFLICT' });
});

test('a stored account whose access token expired in the vault is refused without acceptRefresh and allowed with it', async t => {
  const farFuture = 100_000_000;
  const prepared = async accept => {
    const s = await setup(t);
    const alphaLong = s.credential('alpha-long', s.now + farFuture);
    s.store.seed(s.services.lane, alphaLong);
    s.store.seed(s.services.source.alpha, alphaLong);
    s.seat.acceptRefresh = accept; await s.save();
    await s.prepare();
    return s;
  };
  const refused = await prepared(false);
  await assert.rejects(refused.run('switch', 'beta', { now: () => refused.now + 20_000_000 }), { code: 'EXPIRY_UNSAFE' });
  const allowed = await prepared(true);
  assert.equal((await allowed.run('switch', 'beta', { now: () => allowed.now + 20_000_000 })).status, 'switched');
});

test('credentials that carry an overflow marker are refused at import', async t => {
  const s = await setup(t);
  const split = JSON.stringify({ claudeAiOauth: { accessToken: `${s.marker}-split`, refreshToken: `${s.marker}-split-refresh`,
    expiresAt: s.now + 7_200_000, keychainOverflow: { slot: 1 } } });
  s.store.seed(s.services.lane, split);
  s.store.seed(s.services.source.alpha, split);
  await assert.rejects(s.run('import', 'alpha'), { code: 'OVERFLOW_UNSUPPORTED' });
});

const typedCredential = (s, label, expiresAt, subscriptionType) => JSON.stringify({ claudeAiOauth: {
  accessToken: `${s.marker}-${label}`, refreshToken: `${s.marker}-refresh-${label}`, expiresAt, subscriptionType } });

test('acceptRefresh refuses a lane value whose subscription type differs from the outgoing account', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  const betaMax = typedCredential(s, 'beta', s.now + 7_200_000, 'max');
  s.store.seed(s.services.source.beta, betaMax); s.latest.set('beta', betaMax);
  await s.prepare(); await s.run('switch', 'beta');
  const foreign = typedCredential(s, 'beta-refreshed', s.now + 9_000_000, 'pro');
  s.latest.set('beta', foreign); s.store.seed(s.services.lane, foreign);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved(['beta']);
});

test('acceptRefresh accepts a later generation whose subscription type matches', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  const betaMax = typedCredential(s, 'beta', s.now + 7_200_000, 'max');
  s.store.seed(s.services.source.beta, betaMax); s.latest.set('beta', betaMax);
  await s.prepare(); await s.run('switch', 'beta');
  const refreshed = typedCredential(s, 'beta-refreshed', s.now + 9_000_000, 'max');
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  s.assertLatestPreserved();
});

test('acceptRefresh refuses a lane value that reuses a token stored for the other account', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  await s.prepare(); await s.run('switch', 'beta');
  const reused = JSON.stringify({ claudeAiOauth: { accessToken: `${s.marker}-beta-new`,
    refreshToken: `${s.marker}-refresh-alpha`, expiresAt: s.now + 9_000_000 } });
  s.latest.set('beta', reused); s.store.seed(s.services.lane, reused);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved(['beta']);
});

async function expiredIncoming(t) {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save();
  const alphaLong = s.credential('alpha-long', s.now + 100_000_000);
  s.store.seed(s.services.lane, alphaLong);
  s.store.seed(s.services.source.alpha, alphaLong);
  s.latest.set('alpha', alphaLong);
  await s.prepare();
  const later = () => s.now + 20_000_000;
  const switchWith = (changes, label = 'beta') => {
    let step = 0;
    return s.run('switch', label, { now: later, sleep: async () => {
      const value = changes[step++];
      if (value !== undefined) { s.latest.set('beta', value); s.store.seed(s.services.lane, value); }
    } });
  };
  return { s, switchWith, later };
}

test('acceptRefresh takes the incoming account refresh during the watch and keeps its stored copy equal to the lane', async t => {
  const { s, switchWith, later } = await expiredIncoming(t);
  const refreshed = s.credential('beta-refreshed', s.now + 120_000_000);
  assert.equal((await switchWith([refreshed])).status, 'switched');
  assert.equal(s.laneValue(), refreshed);
  assert.deepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
  assert.equal((await readFile(s.logPath, 'utf8')).includes('watch-refresh-accepted'), true);
  assert.equal((await s.ledger()).reviewRequired, false);
  assert.equal((await s.run('switch', 'alpha', { now: later })).status, 'switched');
  s.assertLatestPreserved();
  assert.equal((await s.disk()).includes(s.marker), false);
});

test('a second change during the watch is treated as an unexpected write even after one accepted refresh', async t => {
  const { s, switchWith } = await expiredIncoming(t);
  const first = s.credential('beta-first', s.now + 120_000_000);
  const second = s.credential('beta-second', s.now + 130_000_000);
  await assert.rejects(switchWith([first, second]), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
});

test('a change during the watch that reuses the outgoing account token is an unexpected write', async t => {
  const { s, switchWith } = await expiredIncoming(t);
  const outgoing = s.vaultEntry('alpha').claudeAiOauth;
  const sameAsOutgoing = JSON.stringify({ claudeAiOauth: { ...outgoing,
    accessToken: `${s.marker}-beta-newer`, expiresAt: s.now + 120_000_000 } });
  await assert.rejects(switchWith([sameAsOutgoing]), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
});

test('a change during the watch is treated as an unexpected write when the incoming account did not need a refresh', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
    if (!changed) { changed = true; s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed); }
  } }), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.equal((await s.ledger()).reviewRequired, true);
});

test('a change during the watch that carries an overflow marker is quarantined', async t => {
  const { s, switchWith } = await expiredIncoming(t);
  const split = JSON.stringify({ claudeAiOauth: { accessToken: `${s.marker}-beta-split`,
    refreshToken: `${s.marker}-refresh-beta-split`, expiresAt: s.now + 120_000_000, keychainOverflow: { slot: 1 } } });
  await assert.rejects(switchWith([split]), { code: 'OVERFLOW_UNSUPPORTED' });
  assert.equal((await s.ledger()).reviewRequired, true);
});

test('a change during the watch is treated as an unexpected write and leaves the stored copy alone when the display identity is not the incoming account', async t => {
  const { s, later } = await expiredIncoming(t);
  const refreshed = s.credential('beta-refreshed', s.now + 120_000_000);
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { now: later, sleep: async () => {
    if (changed) return;
    changed = true; s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
    await writeFile(join(s.lane, '.claude.json'), JSON.stringify({ oauthAccount: { displayName: 'someone-else' }, keep: { nested: true } }), { mode: 0o600 });
  } }), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.notDeepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
  assert.equal((await s.ledger()).reviewRequired, true);
});

test('acceptRefresh tolerates the official client rewriting other display-file fields during the watch', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  let changed = false;
  const result = await s.run('switch', 'beta', { sleep: async () => {
    if (changed) return; changed = true;
    const file = join(s.lane, '.claude.json');
    const data = JSON.parse(await readFile(file, 'utf8')); data.cachedUsageUtilization = { fiveHour: 0 }; data.oauthAccount.extra = 1;
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
  } });
  assert.equal(result.status, 'switched');
  assert.equal((await s.ledger()).reviewRequired, false);
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  assert.equal(s.vaultEntry('beta').oauthAccount.extra, 1);
  s.assertLatestPreserved();
});

test('acceptRefresh refuses a display identity that kept only the display name', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
    if (changed) return; changed = true;
    await writeFile(join(s.lane, '.claude.json'), JSON.stringify({ oauthAccount: { displayName: 'beta' }, keep: { nested: true } }), { mode: 0o600 });
  } }), { code: 'METADATA_CONFLICT' });
});

test('acceptRefresh still refuses when the display identity changes during the watch', async t => {
  const s = await setup(t); s.seat.acceptRefresh = true; await s.save(); await s.prepare();
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
    if (changed) return; changed = true;
    await writeFile(join(s.lane, '.claude.json'), JSON.stringify({ oauthAccount: { displayName: 'someone-else' }, keep: { nested: true } }), { mode: 0o600 });
  } }), { code: 'METADATA_CONFLICT' });
});

test('without acceptRefresh any display-file change during the watch is refused', async t => {
  const s = await setup(t); s.seat.acceptRefresh = false; await s.save(); await s.prepare();
  let changed = false;
  await assert.rejects(s.run('switch', 'beta', { sleep: async () => {
    if (changed) return; changed = true;
    const file = join(s.lane, '.claude.json');
    const data = JSON.parse(await readFile(file, 'utf8')); data.cachedUsageUtilization = { fiveHour: 0 };
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
  } }), { code: 'METADATA_CONFLICT' });
});

test('the event log keeps a bounded number of lines', async t => {
  const s = await setup(t); await s.prepare();
  const lines = Array.from({ length: 2100 }, (_, i) => JSON.stringify({ event: 'old', at: i })).join('\n') + '\n';
  await writeFile(s.logPath, lines, { mode: 0o600 });
  await s.run('switch', 'beta');
  const kept = (await readFile(s.logPath, 'utf8')).trim().split('\n');
  assert.equal(kept.length, 2000);
  assert.equal(JSON.parse(kept.at(-1)).event, 'completed');
});

// --- review round 1 ----------------------------------------------------------

// 1. Ownership of a refreshed token is confirmed with the server.
test('a refresh the server attributes to another account is quarantined and the vault keeps its copy', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  const before = s.vaultEntry('beta');
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  const asked = [];
  s.fake.profile = async token => { asked.push(token === s.oauthOf(refreshed).accessToken); return { accountUuid: 'uuid-alpha', email: 'alpha@example.test' }; };
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.deepEqual(asked, [true]);
  assert.deepEqual(s.vaultEntry('beta'), before);
  assert.equal(quarantined(s).some(([, item]) => item.value === refreshed), true);
  assert.equal((await s.ledger()).reviewRequired, true);
  s.assertLatestPreserved();
});

for (const [name, profile, code] of [['fails', async () => { throw new Error('network down'); }, 'PROFILE_UNAVAILABLE'],
  ['has no identity', async () => ({ accountUuid: null, email: null }), 'PROFILE_UNAVAILABLE'],
  ['matches only by e-mail of another account', async () => ({ accountUuid: null, email: 'alpha@example.test' }), 'UNEXPECTED_LANE_WRITE']]) {
  test(`a refresh whose profile request ${name} is not accepted`, async t => {
    const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
    const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
    s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
    s.fake.profile = profile;
    await assert.rejects(s.run('switch', 'alpha'), { code });
    assert.notDeepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
    s.assertLatestPreserved();
    // A server that could not be asked leaves nothing to review: the same
    // switch goes through once the server answers.
    if (code === 'PROFILE_UNAVAILABLE') {
      assert.equal(quarantined(s).length, 0);
      assert.equal((await s.run('status')).status, 'status');
      s.fake.profile = async () => ({ accountUuid: 'uuid-beta' });
      assert.equal((await s.run('switch', 'alpha')).status, 'switched');
      assert.deepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
    }
  });
}

test('an accepted refresh keeps the overwritten vault copy as the previous generation', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  const before = s.store.entries.get(s.services.vault.beta).value;
  const refreshed = s.credential('beta-refreshed', s.now + 9_000_000);
  s.latest.set('beta', refreshed); s.store.seed(s.services.lane, refreshed);
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  assert.equal(s.store.entries.get(s.services.previous.beta).value, before);
  assert.deepEqual(s.vaultEntry('beta').claudeAiOauth, s.oauthOf(refreshed));
});

test('a refresh during the watch that the server attributes to another account is quarantined', async t => {
  const { s, switchWith } = await expiredIncoming(t);
  const refreshed = s.credential('beta-refreshed', s.now + 120_000_000);
  s.fake.profile = async () => ({ accountUuid: 'uuid-alpha' });
  const stored = s.vaultEntry('beta');
  await assert.rejects(switchWith([refreshed]), { code: 'UNEXPECTED_LANE_WRITE' });
  assert.deepEqual(s.vaultEntry('beta'), stored);
});

// 2. The display file lock shared with the official client.
test('a display file lock held by someone else stops the switch before anything is written', async t => {
  const s = await setup(t); await s.prepare();
  const lockDir = join(s.lane, '.claude.json.lock');
  await mkdir(lockDir);
  // Even an old lock is not taken over.
  const old = new Date(s.now - 3_600_000); await filesystem.utimes(lockDir, old, old);
  const journalBefore = await readFile(join(s.state, 'journal.json'), 'utf8');
  s.store.calls.length = 0;
  await assert.rejects(s.run('switch', 'beta'), { code: 'DISPLAY_LOCK_BUSY' });
  assert.equal(s.store.calls.some(call => call.operation === 'write'), false);
  assert.equal(await readFile(join(s.state, 'journal.json'), 'utf8'), journalBefore);
  assert.equal((await lstat(lockDir)).isDirectory(), true);
  assert.equal((await s.run('status')).status, 'status');
  await rm(lockDir, { recursive: true });
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
});

test('the display file lock is held from before the lane write until the display file is replaced', async t => {
  const s = await setup(t); await s.prepare();
  const lockDir = join(s.lane, '.claude.json.lock');
  const seen = [];
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.lane) seen.push(await lstat(lockDir).then(stat => stat.isDirectory(), () => false));
  };
  let renamedUnderLock = null;
  const fs = { ...filesystem, rename: async (from, to) => {
    if (to === join(s.lane, '.claude.json')) renamedUnderLock = await lstat(lockDir).then(() => true, () => false);
    return filesystem.rename(from, to);
  } };
  assert.equal((await s.run('switch', 'beta', { fs })).status, 'switched');
  assert.deepEqual(seen, [true]);
  assert.equal(renamedUnderLock, true);
  await assert.rejects(lstat(lockDir), { code: 'ENOENT' });
});

test('the display file lock is released when the switch stops after taking it', async t => {
  const s = await setup(t); await s.prepare();
  s.store.before = async (operation, service) => {
    if (operation === 'write' && service === s.services.lane) throw new Error('store failed');
  };
  await assert.rejects(s.run('switch', 'beta'));
  await assert.rejects(lstat(join(s.lane, '.claude.json.lock')), { code: 'ENOENT' });
});

// 3. Import refuses before its first journal entry.
for (const [name, change, code] of [
  ['an overflow marker', s => {
    const split = JSON.stringify({ claudeAiOauth: { ...s.oauthOf(s.values.beta), keychainOverflow: { slot: 1 } } });
    s.store.seed(s.services.source.beta, split);
  }, 'OVERFLOW_UNSUPPORTED'],
  ['a missing source item', s => { s.store.entries.delete(s.services.source.beta); }, 'MISSING_ITEM'],
  ['a near expiry', s => { s.store.seed(s.services.source.beta, s.credential('beta', s.now + 1000)); }, 'EXPIRY_UNSAFE'],
  ['a malformed source display file', async s => { await writeFile(join(s.seat.accounts.beta.sourceDir, '.claude.json'), '{}'); }, 'OPERATION_FAILED'],
]) {
  test(`import refused for ${name} leaves every command usable`, async t => {
    const s = await setup(t); await s.run('import', 'alpha');
    await change(s);
    await assert.rejects(s.run('import', 'beta'), { code });
    assert.equal(JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8')).complete, true);
    assert.equal((await s.run('status')).status, 'status');
  });
}

test('an initial import refused for a mismatch leaves no journal', async t => {
  const s = await setup(t);
  s.store.seed(s.services.source.alpha, s.credential('alpha-other'));
  await assert.rejects(s.run('import', 'alpha'), { code: 'INITIAL_MISMATCH' });
  assert.deepEqual(await readdir(s.state), []);
});

// 4. A refreshed lane makes a later import ask for a sync, not quarantine.
test('import after the lane refreshed asks for resolve instead of quarantining, and resolve brings it in', async t => {
  const s = await setup(t); await s.run('import', 'alpha');
  const refreshed = s.credential('alpha-refreshed', s.now + 9_000_000);
  s.latest.set('alpha', refreshed); s.store.seed(s.services.lane, refreshed);
  await assert.rejects(s.run('import', 'beta'), { code: 'LANE_SYNC_REQUIRED' });
  assert.equal(quarantined(s).length, 0);
  assert.equal((await s.run('status')).status, 'status');
  assert.equal((await s.run('resolve', 'alpha')).status, 'resolved');
  assert.deepEqual(s.vaultEntry('alpha').claudeAiOauth, s.oauthOf(refreshed));
  assert.equal((await s.run('import', 'beta')).status, 'imported');
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  s.assertLatestPreserved();
});

// 5. Diagnosis and recovery.
test('an interrupt during the watch releases the lock, keeps the journal, and resolve recovers', async t => {
  const s = await setup(t); await s.prepare();
  const signals = new EventEmitter();
  let first = true;
  await assert.rejects(s.run('switch', 'beta', { signals, sleep: async () => {
    if (first) { first = false; signals.emit('SIGINT'); }
  } }), { code: 'INTERRUPTED' });
  assert.equal(signals.listenerCount('SIGINT'), 0);
  await assert.rejects(lstat(join(s.state, 'seat.lock')), { code: 'ENOENT' });
  const diagnosis = await s.run('status');
  assert.equal(diagnosis.status, 'blocked');
  assert.equal(diagnosis.journal.stage, 'watch-lane');
  assert.equal(diagnosis.journal.account, 'beta');
  assert.equal(diagnosis.laneAccount, 'alpha');
  assert.equal(diagnosis.lock, null);
  assert.equal(JSON.stringify(diagnosis).includes(s.marker), false);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'HUMAN_REVIEW' });
  // The lane holds beta now; naming alpha is refused by the server check.
  await assert.rejects(s.run('resolve', 'alpha'), { code: 'IDENTITY_MISMATCH' });
  assert.equal((await s.run('status')).status, 'blocked');
  const plan = await s.run('resolve', 'beta', { apply: false });
  assert.equal(plan.dryRun, true);
  assert.equal((await s.run('resolve', 'beta')).status, 'resolved');
  const ledger = await s.ledger();
  assert.equal(ledger.laneAccount, 'beta');
  assert.equal(ledger.accounts.beta.owner, 'lane');
  assert.equal((await s.run('status')).status, 'status');
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  s.assertLatestPreserved();
});

test('resolve after a stop between the lane write and the display write restores the display identity', async t => {
  const s = await setup(t); await s.prepare();
  let stopped = false;
  s.store.before = async () => {
    const record = JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8'));
    if (!stopped && !record.complete && record.stage === 'verify-lane') { stopped = true; throw new Error('stop'); }
  };
  await assert.rejects(s.run('switch', 'beta'));
  s.store.before = null;
  assert.equal(s.laneValue(), s.values.beta);
  assert.deepEqual(JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8')).oauthAccount, s.metadata('alpha').oauthAccount);
  const result = await s.run('resolve', 'beta');
  assert.deepEqual([result.status, result.displayReplaced], ['resolved', true]);
  const data = JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8'));
  assert.deepEqual(data.oauthAccount, s.metadata('beta').oauthAccount);
  assert.deepEqual(data.keep, { nested: true });
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
});

test('resolve clears a quarantine review once the server confirms the lane account', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  const changed = s.credential('beta-odd', s.now + 7_200_000);
  s.latest.set('beta', changed); s.store.seed(s.services.lane, changed);
  await assert.rejects(s.run('switch', 'alpha'), { code: 'UNEXPECTED_LANE_WRITE' });
  const diagnosis = await s.run('status');
  assert.deepEqual(diagnosis.needsReview.sort(), ['alpha', 'beta']);
  assert.equal(diagnosis.quarantines.length, 1);
  assert.equal((await s.run('resolve', 'beta')).status, 'resolved');
  const ledger = await s.ledger();
  assert.equal(ledger.reviewRequired, false);
  assert.equal(ledger.quarantines.length, 1);
  assert.equal(Object.values(ledger.accounts).some(entry => entry.needsReview), false);
});

test('resolve removes a lock only when its process is gone', async t => {
  const s = await setup(t); await s.prepare();
  await writeFile(join(s.state, 'seat.lock'), JSON.stringify({ pid: process.pid, startedAt: 1 }));
  await assert.rejects(s.run('resolve', 'alpha'), { code: 'LOCKED' });
  await writeFile(join(s.state, 'seat.lock'), JSON.stringify({ pid: 99999999, startedAt: 1 }));
  assert.equal((await s.run('status')).lock.alive, false);
  assert.equal((await s.run('resolve', 'alpha')).status, 'resolved');
  await assert.rejects(lstat(join(s.state, 'seat.lock')), { code: 'ENOENT' });
});

test('resolve refuses an expired lane token and an account that was never imported', async t => {
  const s = await setup(t); await s.run('import', 'alpha');
  await assert.rejects(s.run('resolve', 'beta'), { code: 'INITIAL_IMPORT_REQUIRED' });
  await assert.rejects(s.run('resolve', 'alpha', { now: () => s.now + 9_000_000 }), { code: 'EXPIRY_UNSAFE' });
  assert.equal(JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8')).complete, true);
});

test('status reports an unreadable ledger instead of refusing', async t => {
  const s = await setup(t); await s.prepare();
  await writeFile(s.ledgerPath, '{', { mode: 0o600 });
  const diagnosis = await s.run('status');
  assert.deepEqual([diagnosis.status, diagnosis.reasons], ['blocked', ['unreadable-ledger']]);
});

test('the seat CLI passes --lane-account to resolve only', async t => {
  const seen = [];
  const run = async options => { seen.push([options.command, options.label]); return {}; };
  const quiet = { env: {}, run, write: () => {}, error: () => {} };
  assert.equal(await runSeatCli(['resolve', '--lane-account', 'beta', '--config', '/c.json'], quiet), 0);
  assert.equal(await runSeatCli(['switch', '--lane-account', 'beta', '--config', '/c.json'], quiet), 1);
  assert.deepEqual(seen, [['resolve', 'beta']]);
});

// 6. Non-ASCII values and hexadecimal `security` output.
class HexOutputStore extends stores.MemoryStore {
  async read(service) {
    const value = await super.read(service);
    return stores.decodeSecurityOutput(/[^\x20-\x7e]/.test(value) ? Buffer.from(value, 'utf8').toString('hex') + '\n' : value + '\n');
  }
}

test('non-ASCII display names and lane members survive hexadecimal security output', async t => {
  const s = await setup(t);
  const store = new HexOutputStore();
  for (const [service, item] of s.store.entries) store.entries.set(service, { ...item });
  store.sequence = s.store.sequence;
  const named = label => ({ ...s.metadata(label), oauthAccount: { ...s.metadata(label).oauthAccount, displayName: `名前-${label}-é` } });
  for (const [dir, label] of [[s.lane, 'alpha'], [s.seat.accounts.alpha.sourceDir, 'alpha'], [s.seat.accounts.beta.sourceDir, 'beta']]) {
    await writeFile(join(dir, '.claude.json'), JSON.stringify(named(label)), { mode: 0o600 });
  }
  const laneWithExtra = JSON.stringify({ ...JSON.parse(s.values.alpha), mcpOAuth: { server: 'サーバー' } });
  store.seed(s.services.lane, laneWithExtra); store.seed(s.services.source.alpha, laneWithExtra);
  const run = (command, label) => s.run(command, label, { storeFactory: () => store });
  await run('import', 'alpha'); await run('import', 'beta');
  for (const service of Object.values(s.services.vault)) assert.match(store.entries.get(service).value, /^[\x20-\x7e]*$/);
  assert.equal((await run('switch', 'beta')).status, 'switched');
  assert.equal((await run('switch', 'alpha')).status, 'switched');
  const lane = JSON.parse(store.entries.get(s.services.lane).value);
  assert.deepEqual(lane.mcpOAuth, { server: 'サーバー' });
  assert.deepEqual(lane.claudeAiOauth, s.oauthOf(s.values.alpha));
  assert.equal(JSON.parse(store.entries.get(s.services.vault.beta).value).oauthAccount.displayName, '名前-beta-é');
  assert.equal(JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8')).oauthAccount.displayName, '名前-alpha-é');
});

test('security output is decoded only when it is hexadecimal JSON', () => {
  const value = JSON.stringify({ a: 'é' });
  assert.equal(stores.decodeSecurityOutput(Buffer.from(value).toString('hex') + '\n'), value);
  assert.equal(stores.decodeSecurityOutput('{"a":1}\n'), '{"a":1}');
  assert.equal(stores.decodeSecurityOutput('abcd\n'), 'abcd');
  assert.equal(safety.asciiJson({ a: 'é名' }), '{"a":"\\u00e9\\u540d"}');
  assert.deepEqual(JSON.parse(safety.asciiJson({ a: 'é名😀' })), { a: 'é名😀' });
});

// 7. Only `claudeAiOauth` moves.
test('other members of the lane item stay in the lane and never enter a vault', async t => {
  const s = await setup(t);
  const withExtra = (raw, extra) => JSON.stringify({ ...JSON.parse(raw), mcpOAuth: extra });
  s.store.seed(s.services.lane, withExtra(s.values.alpha, { token: 'one' }));
  s.store.seed(s.services.source.alpha, withExtra(s.values.alpha, { token: 'one' }));
  await s.prepare();
  assert.equal('mcpOAuth' in s.vaultEntry('alpha'), false);
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  assert.deepEqual(JSON.parse(s.laneValue()), { claudeAiOauth: s.oauthOf(s.values.beta), mcpOAuth: { token: 'one' } });
  // A change to the other member alone is not a lane write.
  s.store.seed(s.services.lane, withExtra(s.values.beta, { token: 'two' }));
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  assert.deepEqual(JSON.parse(s.laneValue()), { claudeAiOauth: s.oauthOf(s.values.alpha), mcpOAuth: { token: 'two' } });
  assert.equal('mcpOAuth' in s.vaultEntry('beta'), false);
  assert.equal((await s.ledger()).reviewRequired, false);
});

test('a change to other lane members during the watch is followed, not quarantined', async t => {
  const s = await setup(t); await s.prepare();
  let changed = false;
  const result = await s.run('switch', 'beta', { sleep: async () => {
    if (changed) return; changed = true;
    s.store.seed(s.services.lane, JSON.stringify({ ...JSON.parse(s.laneValue()), mcpOAuth: { token: 'new' } }));
  } });
  assert.equal(result.status, 'switched');
  assert.equal((await s.ledger()).updatedAt, s.store.entries.get(s.services.lane).updatedAt);
  assert.equal((await s.run('switch', 'alpha')).status, 'switched');
  assert.deepEqual(JSON.parse(s.laneValue()).mcpOAuth, { token: 'new' });
});

// 8. No candidate, and usage saved on the way out.
test('next and switch --auto report no-candidate with a non-zero exit when nothing can be proposed', async t => {
  const s = await setup(t); await s.prepare();
  assert.equal((await s.run('next')).status, 'no-candidate');
  const auto = await s.run('switch', undefined, { auto: true });
  assert.deepEqual([auto.status, auto.proposed], ['no-candidate', null]);
  assert.equal((await s.ledger()).laneAccount, 'alpha');
  const output = [];
  assert.equal(await runSeatCli(['switch', '--auto', '--apply', '--config', s.configPath], {
    env: s.env, run: options => s.run(options.command, options.label, options), write: value => output.push(value), error: () => {},
  }), 2);
  assert.equal(JSON.parse(output[0]).status, 'no-candidate');
});

test('the outgoing account usage is saved and used while its stored access token is expired', async t => {
  const s = await setup(t);
  const betaLong = s.credential('beta', s.now + 36_000_000);
  s.store.seed(s.services.source.beta, betaLong); s.latest.set('beta', betaLong);
  await s.prepare();
  s.usage.set('alpha', usageAt(0.4, s.now + 2 * 86_400_000, 0.2, s.now + 3_600_000));
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  const saved = (await s.ledger()).usage.alpha;
  assert.equal(Number.isSafeInteger(saved.observedAt), true);
  assert.equal(saved.quota.unified7d, 0.4);
  // Later: alpha's stored access token has expired; beta is nearly used up.
  const later = s.now + 3 * 3_600_000;
  s.usage.set('beta', usageAt(URGENCY_THRESHOLD, s.now + 86_400_000, 0.1, later + 3_600_000));
  const result = await s.run('next', undefined, { now: () => later });
  assert.equal(result.accounts.find(row => row.account === 'beta').exclusionReason, 'weekly-stop');
  const alpha = result.accounts.find(row => row.account === 'alpha');
  assert.deepEqual([alpha.usage, alpha.eligible, alpha.observedAt], ['last-known', true, saved.observedAt]);
  assert.equal(alpha.fiveHourUsed, 0);
  assert.equal(result.proposed, 'alpha');
  // After alpha's weekly window resets while it sits in the vault, its weekly
  // use counts as empty and the window moves on by a week.
  const resetAt = s.now + 2 * 86_400_000;
  const afterReset = await s.run('next', undefined, { now: () => resetAt + 1 });
  const alphaAfter = afterReset.accounts.find(row => row.account === 'alpha');
  assert.deepEqual([alphaAfter.usage, alphaAfter.eligible, alphaAfter.weeklyUsed, alphaAfter.weeklyResetAt],
    ['last-known', true, 0, resetAt + 7 * 86_400_000]);
  assert.equal(afterReset.proposed, 'alpha');
});

test('a saved reading at the limit is not proposed', async t => {
  const s = await setup(t);
  const betaLong = s.credential('beta', s.now + 36_000_000);
  s.store.seed(s.services.source.beta, betaLong); s.latest.set('beta', betaLong);
  await s.prepare();
  s.usage.set('alpha', usageAt(URGENCY_THRESHOLD, s.now + 2 * 86_400_000));
  await s.run('switch', 'beta');
  s.usage.delete('alpha'); s.usage.set('beta', usageAt(0.5, s.now + 86_400_000));
  const result = await s.run('next', undefined, { now: () => s.now + 3 * 3_600_000 });
  assert.equal(result.accounts.find(row => row.account === 'alpha').exclusionReason, 'weekly-stop');
  assert.equal(result.proposed, 'beta');
});

// 9. Keychain failures.
test('a Keychain failure keeps its own code, and watch reads are retried a bounded number of times', async t => {
  for (const failures of [2, 3]) {
    const s = await setup(t); await s.prepare();
    let left = failures;
    s.store.before = async (operation, service) => {
      const entry = JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8'));
      if (left > 0 && operation === 'attributes' && service === s.services.lane && entry.stage === 'watch-lane') {
        left--; throw new safety.SeatSwapError('KEYCHAIN_FAILED');
      }
    };
    if (failures < 3) assert.equal((await s.run('switch', 'beta')).status, 'switched');
    else await assert.rejects(s.run('switch', 'beta'), { code: 'KEYCHAIN_FAILED' });
  }
  const s = await setup(t); await s.prepare();
  s.store.before = async () => { throw new safety.SeatSwapError('KEYCHAIN_FAILED'); };
  await assert.rejects(s.run('status'), { code: 'KEYCHAIN_FAILED' });
});

// 10. Model-specific weekly limits.
test('selection.modelFamily adds that family\'s weekly limit to the 99% line', async t => {
  const s = await setup(t); await s.prepare();
  const fable = { ...usageAt(0.3, s.now + 86_400_000), scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: URGENCY_THRESHOLD, resets_at: new Date(s.now + 86_400_000).toISOString() }] };
  s.usage.set('alpha', usageAt(0.3, s.now + 3 * 86_400_000));
  s.usage.set('beta', fable);
  assert.equal((await s.run('next')).proposed, 'beta');
  s.seat.selection = { modelFamily: 'fable' }; await s.save();
  const result = await s.run('next');
  assert.equal(result.modelFamily, 'fable');
  assert.equal(result.accounts.find(row => row.account === 'beta').exclusionReason, 'scoped-weekly-stop');
  assert.equal(result.proposed, 'alpha');
});

// --- review round 2 ----------------------------------------------------------

const journalAt = async s => JSON.parse(await readFile(join(s.state, 'journal.json'), 'utf8'));
const withTopOverflow = raw => JSON.stringify({ ...JSON.parse(raw), keychainOverflow: { slot: 1 } });

// 1. Only the checked state lock is removed, and its name is never vacated.
const deadLock = JSON.stringify({ pid: 99999999, startedAt: 1 });

test('resolve does not remove a state lock that changed after the dead one was read', async t => {
  const s = await setup(t); await s.prepare();
  const lockPath = join(s.state, 'seat.lock');
  await writeFile(lockPath, deadLock, { mode: 0o600 });
  const live = JSON.stringify({ pid: process.pid, startedAt: 2, nonce: 'other-run' });
  const fs = { ...filesystem, open: async (path, flags, ...rest) => {
    const handle = await filesystem.open(path, flags, ...rest);
    if (path === `${lockPath}.reclaim`) await writeFile(lockPath, live, { mode: 0o600 });
    return handle;
  } };
  await assert.rejects(s.run('resolve', 'alpha', { fs }), { code: 'LOCKED' });
  assert.equal(await readFile(lockPath, 'utf8'), live);
  assert.deepEqual((await readdir(s.state)).filter(name => name.startsWith('seat.lock.')), []);
});

test('while a dead state lock is reclaimed its name stays taken, so other runs are refused', async t => {
  const s = await setup(t); await s.prepare();
  const lockPath = join(s.state, 'seat.lock');
  await writeFile(lockPath, deadLock, { mode: 0o600 });
  const during = [];
  const fs = { ...filesystem, unlink: async path => {
    if (path === lockPath && during.length === 0) {
      during.push(await readFile(lockPath, 'utf8'));
      // A normal acquirer and a second reclaimer arrive in the middle.
      during.push(await s.run('switch', 'beta').then(() => 'switched', error => error.code));
      during.push(await s.run('resolve', 'alpha').then(() => 'resolved', error => error.code));
    }
    return filesystem.unlink(path);
  } };
  assert.equal((await s.run('resolve', 'alpha', { fs })).status, 'resolved');
  assert.deepEqual(during, [deadLock, 'LOCKED', 'LOCKED']);
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
  assert.deepEqual((await readdir(s.state)).filter(name => name.startsWith('seat.lock')), []);
});

test('a reclaim lock left behind stops resolve with the state lock untouched', async t => {
  const s = await setup(t); await s.prepare();
  const lockPath = join(s.state, 'seat.lock');
  await writeFile(lockPath, deadLock, { mode: 0o600 });
  await writeFile(`${lockPath}.reclaim`, JSON.stringify({ pid: 99999999 }), { mode: 0o600 });
  await assert.rejects(s.run('resolve', 'alpha'), { code: 'LOCKED' });
  assert.equal(await readFile(lockPath, 'utf8'), deadLock);
});

test('two resolves of the same dead state lock leave one lock holder at a time', async t => {
  const s = await setup(t); await s.prepare();
  const lockPath = join(s.state, 'seat.lock');
  await writeFile(lockPath, JSON.stringify({ pid: 99999999, startedAt: 1 }), { mode: 0o600 });
  const results = await Promise.allSettled([s.run('resolve', 'alpha'), s.run('resolve', 'alpha')]);
  assert.equal(results.some(result => result.status === 'fulfilled' && result.value.status === 'resolved'), true);
  for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'LOCKED');
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
  assert.deepEqual((await readdir(s.state)).filter(name => name.startsWith('seat.lock.')), []);
  assert.equal((await s.run('status')).status, 'status');
});

// 2. The display file lock must still be ours when the display file is written.
for (const [name, change, after] of [
  ['taken over by someone else', async dir => {
    await filesystem.rmdir(dir); await mkdir(dir);
    const other = new Date(1_000_000); await filesystem.utimes(dir, other, other);
  }, 'kept'],
  ['removed', async dir => { await filesystem.rmdir(dir); }, 'absent'],
]) {
  test(`a display file lock ${name} before the display write stops with DISPLAY_LOCK_LOST`, async t => {
    const s = await setup(t); await s.prepare();
    const lockDir = join(s.lane, '.claude.json.lock');
    let done = false;
    s.store.before = async (operation, service) => {
      if (!done && operation === 'write' && service === s.services.lane) { done = true; await change(lockDir); }
    };
    await assert.rejects(s.run('switch', 'beta'), { code: 'DISPLAY_LOCK_LOST' });
    assert.deepEqual(JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8')).oauthAccount, s.metadata('alpha').oauthAccount);
    if (after === 'kept') assert.equal((await lstat(lockDir)).mtimeMs, 1_000_000);
    else await assert.rejects(lstat(lockDir), { code: 'ENOENT' });
    assert.equal((await journalAt(s)).stage, 'write-metadata');
    // The stop is recoverable: the lane holds beta.
    if (after === 'kept') await filesystem.rmdir(lockDir);
    s.store.before = null;
    assert.equal((await s.run('resolve', 'beta')).status, 'resolved');
    assert.deepEqual(JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8')).oauthAccount, s.metadata('beta').oauthAccount);
  });
}

test('a failed display file lock refresh stops before the display write and removes only its own lock', async t => {
  const s = await setup(t); await s.prepare();
  const lockDir = join(s.lane, '.claude.json.lock');
  let broken = false;
  const fs = { ...filesystem, utimes: async (...args) => {
    if (broken) throw Object.assign(new Error('refresh failed'), { code: 'EIO' });
    return filesystem.utimes(...args);
  } };
  s.store.before = async (operation, service) => { if (operation === 'write' && service === s.services.lane) broken = true; };
  await assert.rejects(s.run('switch', 'beta', { fs }), { code: 'DISPLAY_LOCK_LOST' });
  assert.deepEqual(JSON.parse(await readFile(join(s.lane, '.claude.json'), 'utf8')).oauthAccount, s.metadata('alpha').oauthAccount);
  await assert.rejects(lstat(lockDir), { code: 'ENOENT' });
});

// 3. A display file lock left by this tool's stopped run.
async function leftDisplayLock(t, { pid = 99999999, recorded = true, ageMs = 60_000 } = {}) {
  const s = await setup(t); await s.prepare();
  s.store.before = async () => {
    const record = await journalAt(s);
    if (!record.complete && record.stage === 'verify-lane') throw new Error('stop');
  };
  await assert.rejects(s.run('switch', 'beta'));
  s.store.before = null;
  const lockDir = join(s.lane, '.claude.json.lock');
  // As if the process had died while holding the lock.
  await mkdir(lockDir);
  const at = new Date(s.clock() - ageMs); await filesystem.utimes(lockDir, at, at);
  const record = await journalAt(s);
  assert.equal(record.displayLock, true);
  await writeFile(join(s.state, 'journal.json'), JSON.stringify({ ...record, pid, displayLock: recorded }), { mode: 0o600 });
  return { s, lockDir };
}

test('status reports a stale display file lock its own dead run recorded, and resolve goes on once it is removed by hand', async t => {
  const { s, lockDir } = await leftDisplayLock(t);
  const diagnosis = await s.run('status');
  assert.equal(diagnosis.status, 'blocked');
  assert.deepEqual([diagnosis.journal.displayLockHeld, diagnosis.journal.alive], [true, false]);
  assert.equal(diagnosis.displayLock.stale, true);
  assert.equal(diagnosis.displayLock.ageMs >= 60_000, true);
  await assert.rejects(s.run('resolve', 'beta'), { code: 'DISPLAY_LOCK_BUSY' });
  assert.equal((await lstat(lockDir)).isDirectory(), true);
  await filesystem.rmdir(lockDir);
  const result = await s.run('resolve', 'beta');
  assert.deepEqual([result.status, result.displayReplaced], ['resolved', true]);
  assert.equal((await s.run('status')).displayLock, null);
});

for (const [name, options] of [['a fresh lock', { ageMs: 1000 }], ['a lock whose run is alive', { pid: process.pid }],
  ['a lock the journal does not record', { recorded: false }]]) {
  test(`resolve never removes a display file lock: ${name}`, async t => {
    const { s, lockDir } = await leftDisplayLock(t, options);
    const fs = { ...filesystem, rename: async (from, to) => {
      assert.notEqual(from, lockDir);
      return filesystem.rename(from, to);
    } };
    await assert.rejects(s.run('resolve', 'beta', { fs }), { code: 'DISPLAY_LOCK_BUSY' });
    assert.equal((await lstat(lockDir)).isDirectory(), true);
  });
}

// The display file lock is confirmed after the temporary file is ready and
// the file has been compared, right before the rename.
const temporaryIn = (s, path) => typeof path === 'string' && resolve(path, '..') === resolve(s.lane)
  && path.split('/').at(-1).startsWith(safety.TEMPORARY_PREFIX);
for (const command of ['switch', 'resolve']) {
  for (const [name, change] of [
    ['taken over', async dir => {
      await filesystem.rmdir(dir); await mkdir(dir);
      const other = new Date(1_000_000); await filesystem.utimes(dir, other, other);
    }],
    ['refresh failing', null],
  ]) {
    test(`${command} stops with DISPLAY_LOCK_LOST when the display lock is ${name} after the temporary file is created`, async t => {
      let s;
      if (command === 'switch') { s = await setup(t); await s.prepare(); }
      else {
        s = await setup(t); await s.prepare();
        s.store.before = async () => {
          const record = await journalAt(s);
          if (!record.complete && record.stage === 'verify-lane') throw new Error('stop');
        };
        await assert.rejects(s.run('switch', 'beta'));
        s.store.before = null;
      }
      const lockDir = join(s.lane, '.claude.json.lock');
      const display = join(s.lane, '.claude.json');
      const before = await readFile(display, 'utf8');
      let broken = false;
      let renamedDisplay = false;
      const fs = { ...filesystem,
        open: async (path, ...rest) => {
          const handle = await filesystem.open(path, ...rest);
          if (!broken && temporaryIn(s, path)) {
            broken = true;
            if (change) await change(lockDir);
          }
          return handle;
        },
        utimes: async (...args) => {
          if (broken && !change) throw Object.assign(new Error('refresh failed'), { code: 'EIO' });
          return filesystem.utimes(...args);
        },
        rename: async (from, to) => {
          if (to === display) renamedDisplay = true;
          return filesystem.rename(from, to);
        },
      };
      await assert.rejects(s.run(command, 'beta', { fs }), { code: 'DISPLAY_LOCK_LOST' });
      assert.equal(broken, true);
      assert.equal(renamedDisplay, false);
      assert.equal(await readFile(display, 'utf8'), before);
      assert.deepEqual((await readdir(s.lane)).filter(name => name.startsWith(safety.TEMPORARY_PREFIX)), []);
      if (change) assert.equal((await lstat(lockDir)).mtimeMs, 1_000_000);
      else await assert.rejects(lstat(lockDir), { code: 'ENOENT' });
    });
  }
}

// 4. Overflow markers at the top of the lane item stop every path.
test('a top-level overflow marker in the lane is refused before anything is written', async t => {
  const s = await setup(t); await s.prepare();
  s.store.seed(s.services.lane, withTopOverflow(s.values.alpha));
  s.store.calls.length = 0;
  await assert.rejects(s.run('switch', 'beta'), { code: 'OVERFLOW_UNSUPPORTED' });
  assert.equal(s.store.calls.some(call => call.operation === 'write'), false);
  await assert.rejects(s.run('resolve', 'alpha'), { code: 'OVERFLOW_UNSUPPORTED' });
  const t2 = await setup(t); await t2.run('import', 'alpha');
  t2.store.seed(t2.services.lane, withTopOverflow(t2.values.alpha));
  await assert.rejects(t2.run('import', 'beta'), { code: 'OVERFLOW_UNSUPPORTED' });
});

for (const stage of ['compare-lane', 'write-lane']) {
  test(`a top-level overflow marker that appears at ${stage} stops before the lane write`, async t => {
    const s = await setup(t); await s.prepare();
    let done = false;
    s.store.before = async (operation, service) => {
      if (done || service !== s.services.lane) return;
      const record = await journalAt(s);
      if (!record.complete && record.stage === stage) { done = true; s.store.seed(s.services.lane, withTopOverflow(s.values.alpha)); }
    };
    await assert.rejects(s.run('switch', 'beta'), { code: 'OVERFLOW_UNSUPPORTED' });
    assert.equal(JSON.parse(s.laneValue()).claudeAiOauth.accessToken, s.oauthOf(s.values.alpha).accessToken);
  });
}

test('a top-level overflow marker during the watch or at the final check is quarantined', async t => {
  for (const when of ['watch', 'final']) {
    const s = await setup(t); await s.prepare();
    let done = false;
    const mark = () => { done = true; s.store.seed(s.services.lane, withTopOverflow(s.laneValue())); };
    const sleep = async () => { if (when === 'watch' && !done) mark(); };
    s.store.before = async (operation, service) => {
      if (when !== 'final' || done || service !== s.services.lane) return;
      const record = await journalAt(s);
      if (!record.complete && record.stage === 'commit-ledger') mark();
    };
    await assert.rejects(s.run('switch', 'beta', { sleep }), { code: 'OVERFLOW_UNSUPPORTED' });
    assert.equal((await s.ledger()).reviewRequired, true);
    assert.equal(quarantined(s).length > 0, true);
  }
});

// 5. Saved usage belongs to accounts in the vault only.
test('an account entering the lane loses its saved usage, and one leaving without a reading has none', async t => {
  const s = await setup(t); await s.prepare();
  s.usage.set('alpha', usageAt(0.4, s.now + 2 * 86_400_000));
  await s.run('switch', 'beta');
  assert.equal((await s.ledger()).usage.alpha.quota.unified7d, 0.4);
  s.usage.clear();
  await s.run('switch', 'alpha');
  assert.deepEqual((await s.ledger()).usage, {});
});

test('the lane account is never judged by a saved reading', async t => {
  const s = await setup(t); await s.prepare(); await s.run('switch', 'beta');
  const ledger = await s.ledger();
  ledger.usage = { beta: { observedAt: s.now, quota: { unified7d: 0.1, unified7dReset: s.now + 86_400_000, unified5h: null, unified5hReset: null, weeklyScoped: [] } } };
  await writeFile(s.ledgerPath, JSON.stringify(ledger), { mode: 0o600 });
  s.usage.clear();
  const result = await s.run('next');
  assert.equal(result.accounts.find(row => row.account === 'beta').usage, 'unavailable');
});

// 7. A server that cannot be asked is a plain refusal before any write.
test('resolve refuses with PROFILE_UNAVAILABLE when the server cannot be asked', async t => {
  const s = await setup(t); await s.prepare();
  s.fake.profile = async () => { throw Object.assign(new Error('429'), { status: 429 }); };
  await assert.rejects(s.run('resolve', 'alpha'), { code: 'PROFILE_UNAVAILABLE' });
  assert.equal((await s.run('status')).status, 'status');
});
