import * as defaultFs from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { URGENCY_THRESHOLD } from './account-urgency.js';
import { claudeKeychainServiceName, DEFAULT_CLAUDE_KEYCHAIN_SERVICE } from './claude-keychain.js';
import { CLAUDE_PROVIDER_OVERRIDE_ENV_VARS } from './claude-provider-env.js';
import { absolute, createFileAccess, fail, homesFor, inside, json, object, protectedRoots } from './seat-swap-safety.js';

export const SEAT_CONFIG_ENV = 'CLAUDE_ROTATOR_SEAT_CONFIG';
export const AUTH_MODES = Object.freeze(['proxy', 'seat-swap']);
// Per-account copies live in their own namespace. The proxy stores accounts as
// `claude-rotator:<id>` and the official client as `Claude Code-credentials*`;
// neither can be spelled with this prefix.
export const VAULT_PREFIX = 'claude-rotator-seat:';
export const QUARANTINE_PREFIX = `${VAULT_PREFIX}quarantine-`;
export const QUARANTINE_PATTERN = /^claude-rotator-seat:quarantine-\d{16}$/;
// One earlier copy of each account's vault item, kept when it is overwritten.
export const PREVIOUS_PREFIX = `${VAULT_PREFIX}previous-`;
const RESERVED_ID_PREFIXES = ['quarantine-', 'previous-'];
const reservedId = id => RESERVED_ID_PREFIXES.some(prefix => id.startsWith(prefix));
export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;

export const MIN_MARGIN_MS = 1_800_000;
export const MIN_WATCH_MS = 60_000;
export const MIN_POLL_MS = 1000;

export const LANE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
// The single-lane form is one lane with this id.
export const SINGLE_LANE_ID = 'default';
const MAX_LANES = 16;
// `auto` (seat watch) defaults and limits.
export const AUTO_DEFAULTS = Object.freeze({ threshold: URGENCY_THRESHOLD, minDwellMs: 1_800_000, maxSwitchesPerHour: 2,
  backoffBaseMs: 60_000, backoffMaxMs: 1_800_000, pollMs: 300_000 });
export const MIN_AUTO_POLL_MS = 60_000;
const MIN_BACKOFF_MS = 1000;
export const MAX_SWITCHES_PER_HOUR = 12;

// Variables that make the official client use something other than its own
// stored login: the proxy's base URL and token, other credentials, and other
// providers. Only their presence is ever looked at.
export const OVERRIDE_ENV_KEYS = Object.freeze(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', ...CLAUDE_PROVIDER_OVERRIDE_ENV_VARS]);

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const validConfigs = new WeakSet();

export function assertConfig(config) {
  if (!validConfigs.has(config)) fail('INVALID_CONFIG');
}

export function vaultService(accountId) {
  if (!ACCOUNT_ID_PATTERN.test(accountId || '') || reservedId(accountId)) fail('INVALID_CONFIG');
  return `${VAULT_PREFIX}${accountId}`;
}

export function previousService(accountId) {
  vaultService(accountId);
  return `${PREVIOUS_PREFIX}${accountId}`;
}

export function seatConfigPath({ configPath, env = process.env } = {}) {
  return configPath || env[SEAT_CONFIG_ENV] || null;
}

/**
 * The official lane: where the official client keeps its login. Without a
 * configuration directory it is `~/.claude.json` and the Keychain item
 * `Claude Code-credentials`; with one (CLAUDE_CONFIG_DIR) it is that
 * directory's `.claude.json` and the suffixed item name the client derives.
 */
export function officialLane(configDir, home) {
  if (configDir == null) {
    return Object.freeze({ configDir: null, dir: home, metadataPath: join(home, '.claude.json'),
      service: DEFAULT_CLAUDE_KEYCHAIN_SERVICE, settingsPath: join(home, '.claude', 'settings.json') });
  }
  absolute(configDir);
  return Object.freeze({ configDir, dir: configDir, metadataPath: join(configDir, '.claude.json'),
    service: claudeKeychainServiceName(configDir), settingsPath: join(configDir, 'settings.json') });
}

/**
 * Reads only the configured file. `authMode` must be "seat-swap"; "proxy" (the
 * default) refuses with DISABLED before anything else is inspected. The
 * proxy's own config.json is never read: its directory is a protected root.
 *
 * Returns one frozen configuration per lane. The single-lane form
 * (`seatSwap.lane` + `seatSwap.initialAccount`) is one lane named "default";
 * `seatSwap.lanes` lists several lanes that share the account definitions,
 * the state directory, its lock and its ledger.
 */
export async function loadSeatLanes(configPath, env, { fs = defaultFs, home } = {}) {
  if (!configPath) fail('CONFIG_REQUIRED');
  if (!env.USER || !env.HOME) fail('INVALID_CONFIG');
  const userHome = home === undefined ? resolve(userInfo().homedir) : resolve(absolute(home));
  if (resolve(absolute(env.HOME)) !== userHome) fail('INVALID_CONFIG');
  const reader = createFileAccess(env, { fs, home: userHome });
  reader.check(configPath);
  if (inside(configPath, packageRoot)) fail('UNSAFE_PATH');
  const data = json(await reader.readText(configPath));
  if (!object(data)) fail('INVALID_CONFIG');
  const authMode = data.authMode ?? 'proxy';
  if (!AUTH_MODES.includes(authMode)) fail('INVALID_CONFIG');
  if (authMode !== 'seat-swap') fail('DISABLED');
  const raw = data.seatSwap;
  if (!object(raw) || !object(raw.accounts) || !/^[A-Za-z0-9_.-]{1,64}$/.test(raw.acct || '') || raw.acct !== env.USER
    || typeof raw.stateDir !== 'string') fail('INVALID_CONFIG');
  const { multi, specs } = laneSpecs(raw);
  const homes = homesFor(env, userHome);
  // A configuration directory is only an official lane outside this tool's
  // own trees, and never the home directory itself.
  const { roots } = protectedRoots(env, homes);
  const lanes = specs.map(spec => {
    if (spec.configDir !== null && typeof spec.configDir !== 'string') fail('INVALID_CONFIG');
    const lane = officialLane(spec.configDir, userHome);
    // `~/.claude` itself is allowed (CLAUDE_CONFIG_DIR may name it); nothing below it is.
    if (lane.configDir !== null && (homes.includes(lane.configDir)
      || roots.some(root => inside(lane.configDir, root) && !(root.endsWith('/.claude') && lane.configDir === root)))) fail('UNSAFE_PATH');
    return { spec, lane, files: createFileAccess(env, { fs, home: userHome, lane }) };
  });
  const laneDirs = lanes.map(item => item.lane.dir);
  if (new Set(laneDirs).size !== laneDirs.length) fail('INVALID_CONFIG');

  const ids = Object.keys(raw.accounts);
  if (ids.length < 2 || ids.some(id => !ACCOUNT_ID_PATTERN.test(id) || reservedId(id)
    || ['__proto__', 'constructor', 'prototype'].includes(id))
    || specs.some(spec => !ids.includes(spec.initialAccount))) fail('INVALID_CONFIG');
  const stateDir = raw.stateDir;
  for (const { files } of lanes) files.check(stateDir);
  if (inside(stateDir, packageRoot) || laneDirs.includes(stateDir)) fail('UNSAFE_PATH');
  const accounts = {};
  const sourceDirs = [];
  for (const id of ids) {
    const entry = raw.accounts[id];
    if (!object(entry)) fail('INVALID_CONFIG');
    if (entry.source === 'lane') {
      // The lane itself is the source of the account that starts in it.
      const owner = lanes.find(item => item.spec.initialAccount === id);
      if (!owner || entry.sourceDir !== undefined) fail('INVALID_CONFIG');
      accounts[id] = Object.freeze({ sourceDir: null, sourceLane: owner.spec.id, sourceMetadataPath: owner.lane.metadataPath,
        sourceService: owner.lane.service, vaultService: vaultService(id), previousService: previousService(id) });
      continue;
    }
    if (entry.source !== undefined || typeof entry.sourceDir !== 'string') fail('INVALID_CONFIG');
    const dir = entry.sourceDir;
    for (const { files } of lanes) files.check(dir);
    if (laneDirs.includes(dir) || dir === stateDir || homes.includes(dir)) fail('INVALID_CONFIG');
    sourceDirs.push(dir);
    accounts[id] = Object.freeze({ sourceDir: dir, sourceLane: null, sourceMetadataPath: join(dir, '.claude.json'),
      sourceService: claudeKeychainServiceName(dir), vaultService: vaultService(id), previousService: previousService(id) });
  }
  if (new Set(sourceDirs).size !== sourceDirs.length) fail('INVALID_CONFIG');
  const services = [...lanes.map(item => item.lane.service), ...sourceDirs.map(dir => claudeKeychainServiceName(dir))];
  if (new Set(services).size !== services.length) fail('INVALID_CONFIG');

  if (raw.acceptRefresh !== undefined && typeof raw.acceptRefresh !== 'boolean') fail('INVALID_CONFIG');
  const selection = raw.selection ?? {};
  if (!object(selection) || (selection.order !== undefined && !['reset-first', 'required-pace'].includes(selection.order))
    || (selection.fiveHourWindow !== undefined && typeof selection.fiveHourWindow !== 'boolean')
    || (selection.modelFamily !== undefined && selection.modelFamily !== null && selection.modelFamily !== 'fable')) fail('INVALID_CONFIG');
  const timing = { marginMs: raw.marginMs ?? MIN_MARGIN_MS, watchMs: raw.watchMs ?? 120_000, pollMs: raw.pollMs ?? 1000 };
  if (![timing.marginMs, timing.watchMs, timing.pollMs].every(value => Number.isSafeInteger(value) && value > 0)
    || timing.marginMs < MIN_MARGIN_MS || timing.watchMs < MIN_WATCH_MS || timing.pollMs < MIN_POLL_MS
    || timing.watchMs >= timing.marginMs || timing.pollMs > timing.watchMs) fail('INVALID_CONFIG');

  // Every lane has its own journal; the lock, the ledger and the logs are shared.
  const journalPath = id => join(stateDir, multi ? `journal.${id}.json` : 'journal.json');
  const siblings = Object.freeze(lanes.map(({ spec, lane }) => Object.freeze({ laneId: spec.id, laneService: lane.service,
    initialAccount: spec.initialAccount, accountIds: Object.freeze([...spec.accounts]), journalPath: journalPath(spec.id) })));
  const shared = {
    authMode, acceptRefresh: raw.acceptRefresh !== false, acct: raw.acct, stateDir, multi, siblings,
    allAccounts: Object.freeze(accounts),
    ledgerPath: join(stateDir, 'ledger.json'), logPath: join(stateDir, 'events.jsonl'), lockPath: join(stateDir, 'seat.lock'),
    legacyJournalPath: multi ? join(stateDir, 'journal.json') : null,
    watchLockPath: join(stateDir, 'watch.lock'), watchLogPath: join(stateDir, 'watch-events.jsonl'), ...timing,
    selection: Object.freeze({ order: selection.order ?? 'reset-first', fiveHourWindow: selection.fiveHourWindow !== false,
      modelFamily: selection.modelFamily ?? null }),
  };
  const views = lanes.map(({ spec, lane, files }) => {
    // An account whose source is another lane can only be imported there.
    const viewAccounts = {};
    for (const id of spec.accounts) {
      const account = accounts[id];
      viewAccounts[id] = account.sourceLane !== null && account.sourceLane !== spec.id
        ? Object.freeze({ ...account, sourceMetadataPath: null }) : account;
    }
    return { ...shared, laneId: spec.id, lane, accounts: Object.freeze(viewAccounts), initialAccount: spec.initialAccount,
      auto: spec.auto, journalPath: journalPath(spec.id),
      watchStopPath: join(stateDir, multi ? `watch-stop.${spec.id}.json` : 'watch-stop.json'), files };
  });
  const stateFiles = [shared.ledgerPath, shared.logPath, shared.watchLogPath, ...siblings.map(item => item.journalPath),
    ...views.map(view => view.watchStopPath), ...(multi ? [shared.legacyJournalPath] : [])];
  // Every derived path is checked lexically before any directory is inspected.
  for (const { files, lane } of lanes) {
    for (const path of [...stateFiles, shared.lockPath, shared.watchLockPath, lane.metadataPath]) files.check(path);
  }
  for (const view of views) {
    for (const account of Object.values(view.accounts)) if (account.sourceMetadataPath) view.files.check(account.sourceMetadataPath);
  }
  const files = lanes[0].files;
  // The state directory holds the ledger and journal; only its owner may enter it.
  await files.directory(stateDir, { privateDir: true });
  for (const item of lanes) await item.files.directory(item.lane.dir);
  for (const dir of sourceDirs) await files.directory(dir);
  for (const item of lanes) await item.files.fileInfo(item.lane.metadataPath);
  for (const view of views) {
    for (const account of Object.values(view.accounts)) if (account.sourceMetadataPath) await view.files.fileInfo(account.sourceMetadataPath);
  }
  for (const path of stateFiles) await files.fileInfo(path, { optional: true, privateFile: true });
  return views.map(view => {
    const config = Object.freeze(view);
    validConfigs.add(config);
    return config;
  });
}

const LANE_KEYS = ['id', 'lane', 'accounts', 'initialAccount', 'auto'];

function laneSpecs(raw) {
  if (raw.lanes === undefined) {
    if (raw.lane !== undefined && !object(raw.lane)) fail('INVALID_CONFIG');
    return { multi: false, specs: [{ id: SINGLE_LANE_ID, configDir: raw.lane?.configDir ?? null,
      accounts: Object.keys(raw.accounts), initialAccount: raw.initialAccount, auto: autoPolicy(raw.auto) }] };
  }
  if (raw.lane !== undefined || raw.initialAccount !== undefined || raw.auto !== undefined
    || !Array.isArray(raw.lanes) || raw.lanes.length < 1 || raw.lanes.length > MAX_LANES) fail('INVALID_CONFIG');
  const specs = raw.lanes.map(entry => {
    if (!object(entry) || Object.keys(entry).some(key => !LANE_KEYS.includes(key)) || !LANE_ID_PATTERN.test(entry.id || '')
      || !object(entry.lane) || !Array.isArray(entry.accounts) || entry.accounts.length < 2
      || entry.accounts.some(id => typeof id !== 'string' || !Object.hasOwn(raw.accounts, id))
      || new Set(entry.accounts).size !== entry.accounts.length || !entry.accounts.includes(entry.initialAccount)) fail('INVALID_CONFIG');
    return { id: entry.id, configDir: entry.lane.configDir ?? null, accounts: [...entry.accounts],
      initialAccount: entry.initialAccount, auto: autoPolicy(entry.auto) };
  });
  // Two lanes never share an id, a directory or a starting account.
  for (const key of ['id', 'configDir', 'initialAccount']) {
    if (new Set(specs.map(spec => spec[key])).size !== specs.length) fail('INVALID_CONFIG');
  }
  return { multi: true, specs };
}

/**
 * The `auto` block of a lane, with defaults. It is only read by `seat watch`.
 * A threshold above the 99% line is a configuration error: the watch never
 * lets an account run past the line the proxy itself stops at.
 */
function autoPolicy(raw) {
  if (raw === undefined) return null;
  if (!object(raw) || typeof raw.enabled !== 'boolean'
    || Object.keys(raw).some(key => key !== 'enabled' && !Object.hasOwn(AUTO_DEFAULTS, key))) fail('INVALID_CONFIG');
  const policy = { enabled: raw.enabled, ...AUTO_DEFAULTS };
  for (const key of Object.keys(AUTO_DEFAULTS)) if (raw[key] !== undefined) policy[key] = raw[key];
  const { threshold, minDwellMs, maxSwitchesPerHour, backoffBaseMs, backoffMaxMs, pollMs } = policy;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > URGENCY_THRESHOLD
    || !Number.isSafeInteger(minDwellMs) || minDwellMs < 0
    || !Number.isSafeInteger(maxSwitchesPerHour) || maxSwitchesPerHour < 1 || maxSwitchesPerHour > MAX_SWITCHES_PER_HOUR
    || !Number.isSafeInteger(backoffBaseMs) || backoffBaseMs < MIN_BACKOFF_MS
    || !Number.isSafeInteger(backoffMaxMs) || backoffMaxMs < backoffBaseMs
    || !Number.isSafeInteger(pollMs) || pollMs < MIN_AUTO_POLL_MS) fail('INVALID_CONFIG');
  return Object.freeze(policy);
}

/**
 * Whether the official client would bypass its own login: an override key in
 * the lane's settings.json `env`, or in this process's environment. Only key
 * presence is read; no value is kept or returned. settings.json is read with
 * its own read-only call because the guarded file access never reaches it.
 * An unreadable or malformed settings file counts as present.
 */
export async function detectProxyEnv(lane, env, { readFile = defaultFs.readFile } = {}) {
  const environment = OVERRIDE_ENV_KEYS.filter(key => Object.hasOwn(env, key) && env[key] !== '');
  let settings = [];
  try {
    const raw = await readFile(lane.settingsPath, 'utf8');
    if (typeof raw !== 'string' || raw.length > 4 * 1024 * 1024) throw new Error('unreadable');
    const parsed = JSON.parse(raw);
    const block = object(parsed) ? parsed.env : undefined;
    if (block !== undefined && !object(block)) throw new Error('unreadable');
    settings = OVERRIDE_ENV_KEYS.filter(key => object(block) && Object.hasOwn(block, key));
  } catch (error) {
    if (error?.code !== 'ENOENT') settings = ['unreadable'];
  }
  return { active: environment.length > 0 || settings.length > 0, settings, environment };
}
