import * as defaultFs from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
 */
export async function loadSeatConfig(configPath, env, { fs = defaultFs, home } = {}) {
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
  if (!object(raw) || !object(raw.accounts) || (raw.lane !== undefined && !object(raw.lane))
    || !/^[A-Za-z0-9_.-]{1,64}$/.test(raw.acct || '') || raw.acct !== env.USER
    || typeof raw.stateDir !== 'string') fail('INVALID_CONFIG');
  const laneConfigDir = raw.lane?.configDir ?? null;
  if (laneConfigDir !== null && typeof laneConfigDir !== 'string') fail('INVALID_CONFIG');
  const lane = officialLane(laneConfigDir, userHome);
  // A configuration directory is only an official lane outside this tool's
  // own trees, and never the home directory itself.
  const { roots } = protectedRoots(env, homesFor(env, userHome));
  // `~/.claude` itself is allowed (CLAUDE_CONFIG_DIR may name it); nothing below it is.
  if (lane.configDir !== null && (homesFor(env, userHome).includes(lane.configDir)
    || roots.some(root => inside(lane.configDir, root) && !(root.endsWith('/.claude') && lane.configDir === root)))) fail('UNSAFE_PATH');
  const files = createFileAccess(env, { fs, home: userHome, lane });

  const ids = Object.keys(raw.accounts);
  if (ids.length < 2 || ids.some(id => !ACCOUNT_ID_PATTERN.test(id) || reservedId(id)
    || ['__proto__', 'constructor', 'prototype'].includes(id))
    || !ids.includes(raw.initialAccount)) fail('INVALID_CONFIG');
  const stateDir = raw.stateDir;
  files.check(stateDir);
  if (inside(stateDir, packageRoot) || stateDir === lane.dir) fail('UNSAFE_PATH');
  const accounts = {};
  const sourceDirs = [];
  for (const id of ids) {
    const entry = raw.accounts[id];
    if (!object(entry)) fail('INVALID_CONFIG');
    if (entry.source === 'lane') {
      if (id !== raw.initialAccount || entry.sourceDir !== undefined) fail('INVALID_CONFIG');
      accounts[id] = Object.freeze({ sourceDir: null, sourceMetadataPath: lane.metadataPath,
        sourceService: lane.service, vaultService: vaultService(id), previousService: previousService(id) });
      continue;
    }
    if (entry.source !== undefined || typeof entry.sourceDir !== 'string') fail('INVALID_CONFIG');
    const dir = entry.sourceDir;
    files.check(dir);
    if (dir === lane.dir || dir === stateDir || homesFor(env, userHome).includes(dir)) fail('INVALID_CONFIG');
    sourceDirs.push(dir);
    accounts[id] = Object.freeze({ sourceDir: dir, sourceMetadataPath: join(dir, '.claude.json'),
      sourceService: claudeKeychainServiceName(dir), vaultService: vaultService(id), previousService: previousService(id) });
  }
  if (new Set(sourceDirs).size !== sourceDirs.length) fail('INVALID_CONFIG');
  const services = [lane.service, ...sourceDirs.map(dir => claudeKeychainServiceName(dir))];
  if (new Set(services).size !== services.length) fail('INVALID_CONFIG');

  if (raw.acceptRefresh !== undefined && typeof raw.acceptRefresh !== 'boolean') fail('INVALID_CONFIG');
  const selection = raw.selection ?? {};
  if (!object(selection) || (selection.order !== undefined && !['reset-first', 'required-pace'].includes(selection.order))
    || (selection.fiveHourWindow !== undefined && typeof selection.fiveHourWindow !== 'boolean')
    || (selection.modelFamily !== undefined && selection.modelFamily !== null && selection.modelFamily !== 'fable')) fail('INVALID_CONFIG');
  const config = {
    authMode, acceptRefresh: raw.acceptRefresh !== false,
    lane, accounts: Object.freeze(accounts), initialAccount: raw.initialAccount, acct: raw.acct, stateDir,
    ledgerPath: join(stateDir, 'ledger.json'), logPath: join(stateDir, 'events.jsonl'),
    journalPath: join(stateDir, 'journal.json'), lockPath: join(stateDir, 'seat.lock'),
    marginMs: raw.marginMs ?? MIN_MARGIN_MS, watchMs: raw.watchMs ?? 120_000, pollMs: raw.pollMs ?? 1000,
    selection: Object.freeze({ order: selection.order ?? 'reset-first', fiveHourWindow: selection.fiveHourWindow !== false,
      modelFamily: selection.modelFamily ?? null }),
    files,
  };
  if (![config.marginMs, config.watchMs, config.pollMs].every(value => Number.isSafeInteger(value) && value > 0)
    || config.marginMs < MIN_MARGIN_MS || config.watchMs < MIN_WATCH_MS || config.pollMs < MIN_POLL_MS
    || config.watchMs >= config.marginMs || config.pollMs > config.watchMs) fail('INVALID_CONFIG');
  for (const path of [config.ledgerPath, config.logPath, config.journalPath, config.lockPath]) files.check(path);
  // Every derived path is checked lexically before any directory is inspected.
  files.check(lane.metadataPath);
  for (const account of Object.values(accounts)) files.check(account.sourceMetadataPath);
  // The state directory holds the ledger and journal; only its owner may enter it.
  await files.directory(stateDir, { privateDir: true });
  await files.directory(lane.dir);
  for (const dir of sourceDirs) await files.directory(dir);
  await files.fileInfo(lane.metadataPath);
  for (const account of Object.values(accounts)) await files.fileInfo(account.sourceMetadataPath);
  for (const path of [config.ledgerPath, config.logPath, config.journalPath]) await files.fileInfo(path, { optional: true, privateFile: true });
  Object.freeze(config);
  validConfigs.add(config);
  return config;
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
