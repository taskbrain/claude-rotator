import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { claudeKeychainServiceName } from '../src/claude-keychain.js';
import { URGENCY_THRESHOLD } from '../src/account-urgency.js';
import * as api from '../src/seat-swap.js';
import * as stores from '../src/seat-swap-store.js';
import { runSeatCli } from '../src/seat-swap-cli.js';
import { RETRYABLE_CODES, runSeatWatch } from '../src/seat-swap-watch.js';

const noSettings = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
const DAY = 86_400_000;
const usageAt = (weekly, weeklyReset, five = 0.1, fiveReset = null) => ({
  seven_day: { utilization: weekly, resets_at: new Date(weeklyReset).toISOString() },
  five_hour: { utilization: five, resets_at: new Date(fiveReset ?? weeklyReset - 1).toISOString() },
});

// A temporary home, temporary lanes and an in-memory store. `lanes: true`
// gives two lanes, A (alpha, beta, delta) and B (gamma, delta, epsilon),
// sharing delta; otherwise one lane with alpha and beta in the single-lane
// form (`defaultLane` puts it in the temporary home's default place).
async function setup(t, { lanes = true, defaultLane = false, auto = {} } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'seat-lanes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const state = join(root, 'state');
  await mkdir(home, { mode: 0o700 }); await mkdir(state, { mode: 0o700 });
  const now = 2_000_000_000_000;
  const marker = ['sk-ant-oat01', 'SENTINEL', randomUUID()].join('-');
  const credential = (label, expiresAt = now + DAY) => JSON.stringify({
    claudeAiOauth: { accessToken: `${marker}-${label}`, refreshToken: `${marker}-refresh-${label}`, expiresAt },
  });
  const metadata = label => ({ oauthAccount: { displayName: label, emailAddress: `${label}@example.test`, accountUuid: `uuid-${label}` } });
  const store = new stores.MemoryStore();
  const writeMeta = (dir, label) => writeFile(join(dir, '.claude.json'), JSON.stringify(metadata(label)), { mode: 0o600 });
  const laneDirs = {};
  const services = { lane: {}, vault: {} };
  const labels = lanes ? ['alpha', 'beta', 'gamma', 'delta', 'epsilon'] : ['alpha', 'beta'];
  for (const label of labels) services.vault[label] = `claude-rotator-seat:${label}`;
  const accounts = {};
  for (const label of lanes ? ['beta', 'delta', 'epsilon'] : ['beta']) {
    const dir = join(root, label);
    await mkdir(dir, { mode: 0o700 }); await writeMeta(dir, label);
    store.seed(claudeKeychainServiceName(dir), credential(label));
    accounts[label] = { sourceDir: dir };
  }
  const makeLane = async (id, label) => {
    const dir = defaultLane ? home : join(root, `lane-${id}`);
    if (!defaultLane) await mkdir(dir, { mode: 0o700 });
    await writeMeta(dir, label);
    laneDirs[id] = dir;
    services.lane[id] = defaultLane ? 'Claude Code-credentials' : claudeKeychainServiceName(dir);
    store.seed(services.lane[id], credential(label));
    accounts[label] = { source: 'lane' };
    return defaultLane ? {} : { configDir: dir };
  };
  const seat = { acct: 'trial-user', stateDir: state, accounts };
  if (lanes) {
    seat.lanes = [
      { id: 'A', lane: await makeLane('A', 'alpha'), accounts: ['alpha', 'beta', 'delta'], initialAccount: 'alpha', auto: { enabled: true, ...auto } },
      { id: 'B', lane: await makeLane('B', 'gamma'), accounts: ['gamma', 'delta', 'epsilon'], initialAccount: 'gamma', auto: { enabled: true, ...auto } },
    ];
  } else {
    seat.lane = await makeLane('default', 'alpha');
    seat.initialAccount = 'alpha';
    seat.auto = { enabled: true, ...auto };
  }
  const config = { authMode: 'seat-swap', seatSwap: seat };
  const configPath = join(root, 'seat.json');
  const save = () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await save();
  const env = { HOME: home, USER: 'trial-user' };
  let clock = now;
  const usage = new Map();
  const owner = token => String(token).slice(marker.length + 1).split('-')[0];
  const fake = {
    usage: async token => {
      if (!usage.has(owner(token))) throw new Error('usage unavailable');
      return usage.get(owner(token));
    },
    profile: async token => {
      const label = owner(token);
      if (!labels.includes(label)) throw new Error('unknown token');
      return { accountUuid: `uuid-${label}`, email: `${label}@example.test` };
    },
  };
  const injections = () => ({
    configPath, env, storeFactory: () => store, home, readSettings: noSettings,
    fetchUsage: token => fake.usage(token), fetchProfile: token => fake.profile(token),
    now: () => clock, testTiming: { watchMs: 20, pollMs: 5 },
  });
  const run = (command, label, extra = {}) => api.runSeatOperation({
    ...injections(), command, label, apply: true, sleep: async ms => { clock += ms; }, ...extra,
  });
  const output = [];
  const signals = new EventEmitter();
  const watch = (extra = {}) => runSeatWatch({
    ...injections(), apply: true, once: true, signals, operationSleep: async ms => { clock += ms; },
    sleep: async ms => { clock += ms; }, write: line => output.push(JSON.parse(line)), ...extra,
  });
  const prepare = async () => {
    if (!lanes) { await run('import', 'alpha'); await run('import', 'beta'); return; }
    for (const label of ['alpha', 'beta', 'delta']) await run('import', label, { laneId: 'A' });
    for (const label of ['gamma', 'epsilon']) await run('import', label, { laneId: 'B' });
  };
  const ledger = async () => JSON.parse(await readFile(join(state, 'ledger.json'), 'utf8'));
  const laneValue = id => store.entries.get(services.lane[id]).value;
  const writes = () => store.calls.filter(call => call.operation === 'write');
  const stateFiles = async () => {
    const result = {};
    for (const file of await readdir(state)) result[file] = await readFile(join(state, file), 'utf8');
    return result;
  };
  return { root, home, state, config, seat, configPath, save, env, store, credential, marker, services, laneDirs, usage, fake,
    run, watch, output, signals, prepare, ledger, laneValue, writes, stateFiles, now,
    clock: () => clock, setClock: value => { clock = value; } };
}

const high = s => usageAt(0.995, s.now + 3 * DAY);
const low = (s, days = 2) => usageAt(0.2, s.now + days * DAY);

// --- configuration ------------------------------------------------------------

test('lane and lanes together, and duplicate lane ids, directories or starting accounts, are configuration errors', async t => {
  const s = await setup(t);
  const lanes = structuredClone(s.seat.lanes);
  for (const change of [
    seat => { seat.lane = {}; },
    seat => { seat.initialAccount = 'alpha'; },
    seat => { seat.lanes[1].id = 'A'; },
    seat => { seat.lanes[1].lane = { configDir: s.laneDirs.A }; },
    seat => { seat.lanes[1].initialAccount = 'delta'; seat.lanes[0].initialAccount = 'delta'; },
    seat => { seat.lanes[1].accounts = ['gamma']; },
    seat => { seat.lanes[1].accounts = ['gamma', 'unknown']; },
    seat => { seat.lanes[1].unknown = true; },
  ]) {
    s.seat.lanes = structuredClone(lanes); delete s.seat.lane; delete s.seat.initialAccount;
    change(s.seat); await s.save();
    await assert.rejects(s.run('status'), { code: 'INVALID_CONFIG' });
  }
  assert.equal(s.store.calls.length, 0);
});

test('auto.threshold above the 99% line, and out-of-range watch timings, are configuration errors', async t => {
  const s = await setup(t);
  for (const auto of [{ threshold: URGENCY_THRESHOLD + 0.001 }, { threshold: 1 }, { threshold: 0 }, { pollMs: 59_999 },
    { maxSwitchesPerHour: 0 }, { backoffBaseMs: 10_000, backoffMaxMs: 9_999 }, { minDwellMs: -1 }, { typo: 1 }]) {
    s.seat.lanes[0].auto = { enabled: true, ...auto }; await s.save();
    await assert.rejects(s.run('status'), { code: 'INVALID_CONFIG' }, JSON.stringify(auto));
  }
  s.seat.lanes[0].auto = { enabled: true, threshold: URGENCY_THRESHOLD, pollMs: 60_000 }; await s.save();
  assert.equal((await s.run('status')).status, 'lanes');
});

test('with several lanes, every command but status needs --lane, and an unknown lane is refused', async t => {
  const s = await setup(t);
  for (const [command, label] of [['import', 'alpha'], ['switch', 'beta'], ['next'], ['resolve', 'alpha']]) {
    await assert.rejects(s.run(command, label), { code: 'LANE_REQUIRED' });
    await assert.rejects(s.run(command, label, { apply: false }), { code: 'LANE_REQUIRED' });
  }
  await assert.rejects(s.run('switch', undefined, { auto: true }), { code: 'LANE_REQUIRED' });
  await assert.rejects(s.run('status', undefined, { laneId: 'C' }), { code: 'INVALID_COMMAND' });
  const status = await s.run('status');
  assert.deepEqual([status.status, status.lanes.map(lane => lane.laneId)], ['lanes', ['A', 'B']]);
  assert.equal(s.writes().length, 0);
  const errors = [];
  assert.equal(await runSeatCli(['next', '--apply', '--config', s.configPath], { env: s.env,
    run: options => s.run(options.command, options.label, options), write: () => {}, error: value => errors.push(value) }), 1);
  assert.equal(JSON.parse(errors[0]).code, 'LANE_REQUIRED');
});

test('the single-lane form accepts --lane default and nothing else', async t => {
  const s = await setup(t, { lanes: false }); await s.prepare();
  assert.equal((await s.run('status', undefined, { laneId: 'default' })).status, 'status');
  await assert.rejects(s.run('status', undefined, { laneId: 'A' }), { code: 'INVALID_COMMAND' });
});

// --- ledger compatibility -----------------------------------------------------

test('a single-lane ledger keeps its form, and moves into the shared ledger when the config lists lanes', async t => {
  const s = await setup(t, { lanes: false }); await s.prepare();
  const single = await s.ledger();
  assert.equal(single.version, 1);
  assert.deepEqual(single.switches, []);
  // The same lane, now written as the only entry of `lanes`.
  s.seat.lanes = [{ id: 'main', lane: s.seat.lane, accounts: ['alpha', 'beta'], initialAccount: 'alpha' }];
  delete s.seat.lane; delete s.seat.initialAccount; delete s.seat.auto; await s.save();
  const status = await s.run('status');
  assert.deepEqual([status.laneId, status.status, status.ledger.laneAccount], ['main', 'status', 'alpha']);
  assert.equal((await s.ledger()).version, 1);
  s.usage.set('alpha', low(s, 3)); s.usage.set('beta', low(s, 1));
  assert.equal((await s.run('switch', 'beta')).status, 'switched');
  const shared = await s.ledger();
  assert.equal(shared.version, 2);
  assert.deepEqual(shared.lanes.main.laneAccount, 'beta');
  assert.deepEqual([shared.accounts.alpha.owner, shared.accounts.beta.owner], ['vault:claude-rotator-seat:alpha', 'lane:main']);
  assert.equal(JSON.stringify(shared).includes(s.marker), false);
  assert.equal(JSON.stringify(shared).includes('@example.test'), false);
});

test('an unfinished single-lane journal stops the move into the shared ledger', async t => {
  const s = await setup(t, { lanes: false }); await s.prepare();
  await writeFile(join(s.state, 'journal.json'), JSON.stringify({ complete: false, laneService: s.services.lane.default }), { mode: 0o600 });
  s.seat.lanes = [{ id: 'main', lane: s.seat.lane, accounts: ['alpha', 'beta'], initialAccount: 'alpha' }];
  delete s.seat.lane; delete s.seat.initialAccount; delete s.seat.auto; await s.save();
  await assert.rejects(s.run('switch', 'beta'), { code: 'HUMAN_REVIEW' });
});

// --- exclusion between lanes ----------------------------------------------------

test('an account shared by two lanes is imported once and is never in both lanes', async t => {
  const s = await setup(t); await s.prepare();
  await assert.rejects(s.run('import', 'delta', { laneId: 'B' }), { code: 'SOURCE_CONSUMED' });
  assert.equal((await s.run('switch', 'delta', { laneId: 'A' })).status, 'switched');
  // B sees delta as busy: not proposed, not switched to.
  s.usage.set('gamma', low(s)); s.usage.set('epsilon', low(s, 3)); s.usage.set('delta', low(s, 1));
  const next = await s.run('next', undefined, { laneId: 'B' });
  const row = next.accounts.find(item => item.account === 'delta');
  assert.deepEqual([row.usage, row.eligible, row.exclusionReason], ['other-lane', false, 'other-lane']);
  assert.notEqual(next.proposed, 'delta');
  await assert.rejects(s.run('switch', 'delta', { laneId: 'B' }), { code: 'ACCOUNT_BUSY' });
  await assert.rejects(s.run('resolve', 'delta', { laneId: 'B' }), { code: 'ACCOUNT_BUSY' });
  const shared = await s.ledger();
  assert.deepEqual([shared.lanes.A.laneAccount, shared.lanes.B.laneAccount], ['delta', 'gamma']);
  // Once A gives delta back, B may take it.
  assert.equal((await s.run('switch', 'alpha', { laneId: 'A' })).status, 'switched');
  assert.equal((await s.run('switch', 'delta', { laneId: 'B' })).status, 'switched');
  assert.equal(s.laneValue('B'), s.credential('delta'));
});

test('the starting account of a lane that was never imported is busy for the other lanes', async t => {
  const s = await setup(t);
  // Lane B starts with epsilon, an account with a source directory of its
  // own, and lane A lists it too. Lane B was never imported, so epsilon is
  // still in lane B.
  const dir = join(s.root, 'gamma-source');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'uuid-gamma', emailAddress: 'gamma@example.test' } }), { mode: 0o600 });
  s.seat.accounts.gamma = { sourceDir: dir };
  s.seat.lanes[1].initialAccount = 'epsilon';
  s.seat.lanes[0].accounts = ['alpha', 'beta', 'epsilon']; await s.save();
  await s.run('import', 'alpha', { laneId: 'A' });
  const reads = s.store.calls.length;
  await assert.rejects(s.run('import', 'epsilon', { laneId: 'A' }), { code: 'ACCOUNT_BUSY' });
  assert.equal(s.store.calls.slice(reads).some(call => call.operation === 'read'), false);
});

test('a quarantine in one lane never marks the account another lane is using', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  assert.equal((await s.run('switch', 'delta', { laneId: 'B' })).status, 'switched');
  // Lane A stops on an unexpected write while lane B uses delta.
  s.store.seed(s.services.lane.A, s.credential('zeta'));
  s.usage.set('zeta', high(s)); s.usage.set('beta', low(s, 1));
  await assert.rejects(s.run('switch', undefined, { auto: true, laneId: 'A', watchCycle: true }), { code: 'UNEXPECTED_LANE_WRITE' });
  const shared = await s.ledger();
  assert.deepEqual(shared.lanes.A.needsReview.sort(), ['alpha', 'beta']);
  // Lane B still reads delta's usage and moves on when it is near the limit.
  s.usage.set('delta', high(s)); s.usage.set('epsilon', low(s, 1)); s.usage.set('gamma', low(s, 2));
  s.setClock(s.clock() + 3_600_000);
  const moved = await s.run('switch', undefined, { auto: true, laneId: 'B', watchCycle: true });
  assert.deepEqual([moved.status, moved.from, moved.used >= 0.99], ['switched', 'delta', true]);
  assert.notEqual(moved.label, 'delta');
  assert.equal((await s.run('switch', 'delta', { laneId: 'B' })).status, 'switched');
  assert.equal((await s.run('resolve', 'delta', { laneId: 'B' })).status, 'resolved');
});

test('the first import of another lane keeps the quarantine records of the shared ledger', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } });
  for (const label of ['alpha', 'beta']) await s.run('import', label, { laneId: 'A' });
  s.store.seed(s.services.lane.A, s.credential('zeta'));
  await assert.rejects(s.run('switch', 'beta', { laneId: 'A' }), { code: 'UNEXPECTED_LANE_WRITE' });
  const kept = (await s.ledger()).quarantines;
  assert.equal(kept.length > 0, true);
  await s.run('import', 'gamma', { laneId: 'B' });
  assert.deepEqual((await s.ledger()).quarantines, kept);
  const status = await s.run('status', undefined, { laneId: 'A' });
  assert.deepEqual(status.quarantines, kept);
});

test('two lanes choosing at the same time never take the same account', async t => {
  const s = await setup(t, { auto: { threshold: 0.9, minDwellMs: 0 } }); await s.prepare();
  // Both lane accounts are over the threshold; delta is the only account with room.
  s.usage.set('alpha', high(s)); s.usage.set('gamma', high(s));
  s.usage.set('beta', high(s)); s.usage.set('epsilon', high(s)); s.usage.set('delta', low(s));
  const both = await Promise.allSettled(['A', 'B'].map(laneId => s.run('switch', undefined, { auto: true, laneId, watchCycle: true })));
  const switched = both.filter(item => item.status === 'fulfilled' && item.value.status === 'switched');
  assert.equal(switched.length, 1);
  assert.equal(switched[0].value.label, 'delta');
  const other = both.find(item => item !== switched[0]);
  assert.ok(other.status === 'rejected' ? other.reason.code === 'LOCKED' : other.value.status === 'no-candidate');
  // Run again in turn: the second lane finds nothing.
  const results = [];
  for (const laneId of ['A', 'B']) results.push(await s.run('switch', undefined, { auto: true, laneId, watchCycle: true }));
  const shared = await s.ledger();
  assert.equal(Object.values(shared.lanes).filter(lane => lane.laneAccount === 'delta').length, 1);
  assert.equal(results.filter(result => result.status === 'switched').length, 0);
});

// --- watch: deciding --------------------------------------------------------------

test('watch switches a lane at or above the threshold and leaves one below it alone', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', usageAt(0.9, s.now + 3 * DAY)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  s.usage.set('gamma', usageAt(0.89, s.now + 3 * DAY)); s.usage.set('epsilon', low(s, 1));
  const result = await s.watch();
  assert.equal(result.stopped, false);
  const [a, b] = s.output;
  assert.deepEqual([a.lane, a.decision, a.from, a.account, a.used, a.code], ['A', 'switched', 'alpha', 'beta', 0.9, null]);
  assert.deepEqual([b.lane, b.decision, b.account, b.used], ['B', 'below-threshold', null, 0.89]);
  assert.equal(s.laneValue('A'), s.credential('beta'));
  assert.equal(s.laneValue('B'), s.credential('gamma'));
  const shared = await s.ledger();
  assert.equal(shared.lanes.A.switches.length, 1);
  const events = (await readFile(join(s.state, 'watch-events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.decision), ['switched', 'below-threshold']);
});

test('watch never moves to an account at or above the threshold, and with no candidate does nothing', async t => {
  const s = await setup(t, { auto: { threshold: 0.8 } }); await s.prepare();
  s.usage.set('alpha', usageAt(0.85, s.now + 3 * DAY));
  s.usage.set('beta', usageAt(0.8, s.now + DAY)); s.usage.set('delta', usageAt(0.5, s.now + 2 * DAY));
  await s.watch({ laneId: 'A' });
  assert.deepEqual([s.output[0].decision, s.output[0].account], ['switched', 'delta']);
  s.output.length = 0;
  s.setClock(s.clock() + 3_600_000);
  s.usage.set('delta', usageAt(0.95, s.now + 2 * DAY)); s.usage.set('alpha', usageAt(0.85, s.now + 3 * DAY));
  const before = s.writes().length;
  const ledgerBefore = await s.ledger();
  await s.watch({ laneId: 'A' });
  assert.deepEqual([s.output[0].decision, s.output[0].from, s.output[0].account], ['no-candidate', 'delta', null]);
  assert.equal(s.writes().length, before);
  assert.deepEqual(await s.ledger(), ledgerBefore);
});

test('watch keeps the minimum stay and the hourly cap', async t => {
  const s = await setup(t, { auto: { threshold: 0.9, minDwellMs: 600_000, maxSwitchesPerHour: 1 } }); await s.prepare();
  const cycle = () => s.run('switch', undefined, { auto: true, laneId: 'A', watchCycle: true });
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  assert.equal((await cycle()).status, 'switched');
  s.usage.set('beta', high(s)); s.usage.set('alpha', low(s, 1));
  assert.equal((await cycle()).status, 'dwell');
  s.setClock(s.clock() + 600_000);
  assert.equal((await cycle()).status, 'hourly-limit');
  s.setClock(s.clock() + 3_600_000);
  const later = await cycle();
  assert.deepEqual([later.status, later.label], ['switched', 'alpha']);
});

test('watch without --apply reports what it would do and writes nothing', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  s.usage.set('gamma', low(s)); s.usage.set('epsilon', low(s));
  const files = await s.stateFiles();
  const writes = s.writes().length;
  await s.watch({ apply: false });
  assert.deepEqual(s.output.map(event => [event.lane, event.decision, event.account, event.plan]),
    [['A', 'would-switch', 'beta', true], ['B', 'below-threshold', null, true]]);
  assert.equal(s.writes().length, writes);
  assert.deepEqual(await s.stateFiles(), files);
  assert.equal(s.laneValue('A'), s.credential('alpha'));
});

test('a lane whose account usage cannot be read is left alone', async t => {
  const s = await setup(t, { auto: { threshold: 0.5 } }); await s.prepare();
  s.usage.set('beta', low(s)); s.usage.set('delta', low(s));
  await s.watch({ laneId: 'A' });
  assert.deepEqual([s.output[0].decision, s.output[0].used], ['usage-unavailable', null]);
  assert.equal(s.laneValue('A'), s.credential('alpha'));
});

// --- watch: failures ----------------------------------------------------------------

// Runs the watch loop (not --once) until `cycles` waits have passed.
const loop = (s, cycles, extra = {}) => {
  let waits = 0;
  return s.watch({ once: false, sleep: async ms => {
    s.setClock(s.clock() + ms);
    if (++waits >= cycles) s.signals.emit('SIGTERM');
    await extra.onWait?.(waits);
  }, ...extra });
};

test('EXPIRY_UNSAFE skips the cycle and the lane is tried again later', async t => {
  const s = await setup(t, { auto: { threshold: 0.9, backoffBaseMs: 60_000 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  // The lane account has less than the one-hour refresh guard left.
  const near = s.credential('alpha', s.now + 50 * 60_000);
  s.store.seed(s.services.lane.A, near);
  s.store.entries.get(s.services.vault.alpha).value = JSON.stringify({ claudeAiOauth: JSON.parse(near).claudeAiOauth,
    oauthAccount: { displayName: 'alpha', emailAddress: 'alpha@example.test', accountUuid: 'uuid-alpha' } });
  await loop(s, 2, { laneId: 'A', onWait: waits => {
    // The official client refreshes the lane before the next try.
    if (waits === 1) s.store.seed(s.services.lane.A, JSON.stringify({ claudeAiOauth: {
      accessToken: `${s.marker}-alpha-refreshed`, refreshToken: `${s.marker}-refresh-alpha-2`, expiresAt: s.now + DAY } }));
  } });
  assert.deepEqual(s.output.map(event => [event.decision, event.code]), [['retry', 'EXPIRY_UNSAFE'], ['switched', null]]);
  assert.equal(s.output[1].at - s.output[0].at >= 60_000, true);
  assert.equal((await s.run('status', undefined, { laneId: 'A' })).watchStop, null);
});

test('PROFILE_UNAVAILABLE backs off exponentially', async t => {
  const s = await setup(t, { auto: { threshold: 0.9, backoffBaseMs: 100_000, backoffMaxMs: 300_000, pollMs: 60_000 } });
  await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  // A refresh in the lane needs the profile check, and the server cannot be asked.
  s.store.seed(s.services.lane.A, JSON.stringify({ claudeAiOauth: {
    accessToken: `${s.marker}-alpha-refreshed`, refreshToken: `${s.marker}-refresh-alpha-2`, expiresAt: s.now + 2 * DAY } }));
  s.fake.profile = async () => { throw new Error('unavailable'); };
  await loop(s, 8, { laneId: 'A' });
  const tries = s.output.filter(event => event.decision === 'retry');
  assert.equal(tries.every(event => event.code === 'PROFILE_UNAVAILABLE'), true);
  const gaps = tries.slice(1).map((event, index) => event.at - tries[index].at);
  assert.deepEqual(gaps.slice(0, 3), [100_000, 200_000, 300_000]);
  assert.equal(s.laneValue('A').includes('alpha-refreshed'), true);
  assert.equal(RETRYABLE_CODES.includes('PROFILE_UNAVAILABLE'), true);
});

test('a quarantine stops only that lane until resolve; the other lane goes on', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  s.usage.set('gamma', high(s)); s.usage.set('epsilon', low(s, 1));
  // Something else wrote a login of no stored account into lane A.
  s.store.seed(s.services.lane.A, s.credential('zeta'));
  s.usage.set('zeta', high(s));
  const result = await s.watch();
  assert.equal(result.stopped, true);
  assert.deepEqual(s.output.map(event => [event.lane, event.decision, event.code]),
    [['A', 'stopped', 'UNEXPECTED_LANE_WRITE'], ['B', 'switched', null]]);
  assert.equal(s.laneValue('B'), s.credential('epsilon'));
  const status = await s.run('status', undefined, { laneId: 'A' });
  assert.equal(status.status, 'blocked');
  assert.ok(status.reasons.includes('review-required'));
  assert.deepEqual(status.watchStop.code, 'UNEXPECTED_LANE_WRITE');
  // A later watch leaves A stopped and records the stop once more for the new run.
  s.output.length = 0;
  s.setClock(s.clock() + 3_600_000);
  await s.watch();
  assert.deepEqual(s.output.map(event => [event.lane, event.decision]), [['A', 'stopped'], ['B', 'below-threshold']]);
  // resolve clears the stop.
  s.store.seed(s.services.lane.A, s.credential('alpha'));
  assert.equal((await s.run('resolve', 'alpha', { laneId: 'A' })).status, 'resolved');
  assert.equal((await s.run('status', undefined, { laneId: 'A' })).watchStop, null);
});

test('an unfinished journal of one lane stops that lane; the other lane does not take its accounts', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  await writeFile(join(s.state, 'journal.A.json'), JSON.stringify({ complete: false, laneService: s.services.lane.A,
    command: 'switch', label: 'delta', stage: 'write-lane' }), { mode: 0o600 });
  s.usage.set('gamma', high(s)); s.usage.set('delta', low(s, 1)); s.usage.set('epsilon', usageAt(0.3, s.now + 3 * DAY));
  await s.watch();
  assert.deepEqual(s.output.map(event => [event.lane, event.decision, event.code, event.account]),
    [['A', 'stopped', 'HUMAN_REVIEW', null], ['B', 'switched', null, 'epsilon']]);
});

// --- coexisting with the proxy ----------------------------------------------------------

test('the default lane with only ANTHROPIC_BASE_URL in settings.json is never written', async t => {
  const s = await setup(t, { lanes: false, defaultLane: true }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s));
  const read = [];
  const baseUrlOnly = async path => { read.push(path); return JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } }); };
  const before = s.writes().length;
  for (const [command, label, extra] of [['import', 'beta', {}], ['switch', 'beta', {}], ['switch', undefined, { auto: true }],
    ['next', undefined, {}], ['resolve', 'alpha', {}]]) {
    await assert.rejects(s.run(command, label, { readSettings: baseUrlOnly, ...extra }), { code: 'PROXY_ENV_ACTIVE' }, command);
  }
  const plan = await s.watch({ apply: false, once: false, readSettings: baseUrlOnly });
  assert.equal(plan.stopped, true);
  s.output.length = 0;
  const result = await s.watch({ readSettings: baseUrlOnly });
  assert.equal(result.stopped, true);
  assert.deepEqual([s.output[0].decision, s.output[0].code], ['stopped', 'PROXY_ENV_ACTIVE']);
  assert.equal(s.writes().length, before);
  assert.equal(s.store.calls.some(call => call.service === 'Claude Code-credentials' && call.operation === 'write'), false);
  assert.equal(read.every(path => path === join(s.home, '.claude', 'settings.json')), true);
  assert.equal(s.laneValue('default'), s.credential('alpha'));
  const status = await s.run('status', undefined, { readSettings: baseUrlOnly });
  assert.deepEqual(status.proxyEnv.settings, ['ANTHROPIC_BASE_URL']);
});

test('an override that appears after the first check is caught under the lock before any write', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  let reads = 0;
  const appears = async () => {
    if (++reads === 1) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } });
  };
  const before = s.writes().length;
  await s.watch({ laneId: 'A', readSettings: appears });
  assert.deepEqual([s.output[0].decision, s.output[0].code], ['stopped', 'PROXY_ENV_ACTIVE']);
  assert.equal(s.writes().length, before);
});

// --- watch: what it touches ------------------------------------------------------------

test('watch never calls the token endpoint and its output carries no token or e-mail', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  s.usage.set('gamma', low(s)); s.usage.set('epsilon', low(s));
  const original = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async url => { fetched.push(String(url)); throw new Error('no network in tests'); };
  t.after(() => { globalThis.fetch = original; });
  const asked = [];
  const record = kind => token => { asked.push(kind); return kind === 'usage' ? s.fake.usage(token) : s.fake.profile(token); };
  await s.watch({ fetchUsage: record('usage'), fetchProfile: record('profile') });
  assert.equal(s.output[0].decision, 'switched');
  assert.deepEqual(fetched, []);
  assert.deepEqual([...new Set(asked)].sort(), ['usage']);
  const written = JSON.stringify(s.output) + JSON.stringify(await s.stateFiles());
  assert.equal(written.includes(s.marker), false);
  assert.equal(written.includes('@example.test'), false);
  // Only the usage and profile requests are imported by seat swap.
  for (const file of ['src/seat-swap.js', 'src/seat-swap-watch.js']) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    const imports = source.split('\n').filter(line => line.startsWith('import') && line.includes('oauth'));
    assert.equal(imports.every(line => !/refresh/i.test(line)), true, file);
  }
});

test('SIGTERM lets the switch in progress finish and stops at the cycle boundary', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1)); s.usage.set('delta', low(s, 2));
  s.usage.set('gamma', high(s)); s.usage.set('epsilon', low(s, 1));
  let sent = false;
  const usage = async token => {
    if (!sent) { sent = true; s.signals.emit('SIGTERM'); }
    return s.fake.usage(token);
  };
  let waited = 0;
  const result = await s.watch({ once: false, fetchUsage: usage, sleep: async () => { waited++; } });
  assert.equal(result.stopped, false);
  assert.equal(waited, 0);
  assert.deepEqual(s.output.map(event => [event.lane, event.decision]), [['A', 'switched']]);
  const journal = JSON.parse(await readFile(join(s.state, 'journal.A.json'), 'utf8'));
  assert.equal(journal.complete, true);
  assert.equal(s.laneValue('B'), s.credential('gamma'));
  await assert.rejects(readFile(join(s.state, 'watch.lock')), { code: 'ENOENT' });
});

test('one watch per state directory; a lock whose process is gone is replaced', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  const lockPath = join(s.state, 'watch.lock');
  await writeFile(lockPath, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  await assert.rejects(s.watch(), { code: 'LOCKED' });
  await writeFile(lockPath, JSON.stringify({ pid: 99999999 }), { mode: 0o600 });
  await s.watch();
  await assert.rejects(readFile(lockPath), { code: 'ENOENT' });
});

test('a state lock left by a run that is gone stops the lane instead of being retried forever', async t => {
  const s = await setup(t, { auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s, 1));
  await writeFile(join(s.state, 'seat.lock'), JSON.stringify({ pid: 99999999, startedAt: 1 }), { mode: 0o600 });
  await s.watch({ laneId: 'A' });
  assert.deepEqual([s.output[0].decision, s.output[0].code], ['stopped', 'LOCKED']);
});

test('watch refuses when no lane has auto enabled, and the CLI passes --lane and --once', async t => {
  const s = await setup(t);
  for (const lane of s.seat.lanes) lane.auto = { enabled: false };
  await s.save();
  await assert.rejects(s.watch(), { code: 'DISABLED' });
  const seen = [];
  assert.equal(await runSeatCli(['watch', '--once', '--lane', 'B', '--config', s.configPath], { env: s.env,
    watch: async options => { seen.push(options); return { stopped: true }; }, write: () => {}, error: () => {} }), 1);
  assert.deepEqual([seen[0].once, seen[0].laneId, seen[0].apply], [true, 'B', false]);
  assert.equal(await runSeatCli(['next', '--once', '--config', s.configPath], { env: s.env, write: () => {}, error: () => {} }), 1);
  const passed = [];
  await runSeatCli(['switch', '--to', 'beta', '--lane', 'A', '--config', s.configPath], { env: s.env,
    run: async options => { passed.push(options.laneId); return { status: 'planned' }; }, write: () => {}, error: () => {} });
  assert.deepEqual(passed, ['A']);
});

test('the single-lane form with seatSwap.auto is watched as lane "default"', async t => {
  const s = await setup(t, { lanes: false, auto: { threshold: 0.9 } }); await s.prepare();
  s.usage.set('alpha', high(s)); s.usage.set('beta', low(s));
  await s.watch();
  assert.deepEqual([s.output[0].lane, s.output[0].decision, s.output[0].account], ['default', 'switched', 'beta']);
  assert.equal((await s.ledger()).version, 1);
  assert.equal((await s.ledger()).switches.length, 1);
});
