// `claude-rotator relogin`: signs one registered account in again through the
// official `claude auth login --claudeai` flow, inside a throwaway
// CLAUDE_CONFIG_DIR, so the everyday Claude Code login (`~/.claude.json` and
// the default Keychain item `Claude Code-credentials`) is left alone.
//
// Secrets read here (the new OAuth credential) stay in memory. They are never
// written to argv, the environment, logs, files or error messages; errors are
// reduced to a kind and, where there is one, an HTTP status number.
import { execFile, spawn as spawnChild } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { isDeepStrictEqual, promisify } from 'node:util';

import {
  isAuthExpiredReason,
  isCredentialRefreshCooldown,
  requiresRelogin,
} from './account-manager.js';
import { parseClaudeCredentials } from './claude-credentials.js';
import { claudeKeychainServiceName, DEFAULT_CLAUDE_KEYCHAIN_SERVICE } from './claude-keychain.js';
import { getConfigPath, proxyBaseUrl } from './config.js';
import { writeJsonFile } from './json-file.js';
import {
  isMissingKeychainItem,
  readLinuxCredentialFile,
  wipeLinuxCredentialFile,
} from './native-claude-refresher.js';
import { fetchProfile } from './oauth.js';
import {
  appDataDir,
  backupDir,
  claudeSettingsPath,
  installStatePath,
} from './paths.js';
import { createSecretStore } from './secret-store.js';

const execFileAsync = promisify(execFile);

/**
 * Claude Code versions whose `auth login` was checked on a real machine to
 * keep its credential inside the given CLAUDE_CONFIG_DIR. Only versions
 * verified that way belong here: `{ version: 'x.y.z', prefillEmail: boolean }`.
 * A version that is not listed stops relogin before a browser is opened.
 */
export const VERIFIED_CLAUDE_CODE_VERSIONS = Object.freeze([
  Object.freeze({ version: '2.1.345', prefillEmail: true }),
]);

export const RELOGIN_EXIT = Object.freeze({
  RECOVERED: 0,
  REFUSED: 1,
  IDENTITY_MISMATCH: 2,
  CONFIG_CHANGED: 3,
  ABORTED: 4,
  SAVED_UNVERIFIED: 10,
  SAVED_NOT_RELOADED: 11,
  NORMAL_LOGIN_CHANGED: 12,
  PARTIAL_WRITE: 13,
  RESTART_REQUIRED: 14,
});

export const RELOGIN_TIERS = Object.freeze({
  CERTAIN: 'certain',
  PROBABLE: 'probable',
  TEMPORARY: 'temporary',
  NORMAL: 'normal',
  UNKNOWN: 'unknown',
});

export const CREDENTIAL_MODE_FEATURE = 'credential-mode';

const CURRENT_ACCOUNT_ID = 'current';
const DEFAULT_TIMEOUT_SECONDS = 600;
const STALE_GRACE_MS = 10 * 60_000;
const KILL_GRACE_MS = 10_000;
const STATUS_WAIT_MS = 60_000;
const STATUS_POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 120_000;
const KEYCHAIN_DELETE_ATTEMPTS = 5;
const BACKUP_KEEP = 5;
const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;
const OWNER_FILE = '.relogin-owner';
const LOCK_FILE = '.run.lock';
const TEMP_SERVICE_RE = /^Claude Code-credentials-[0-9a-f]{8}$/;
const EMAIL_RE = /^[^\s@-][^\s@]*@[^\s@]+\.[^\s@]+$/;
// Run folders are named `<first 16 hex of sha256(id)>-<16 random hex>`, so any
// registered id (an email address, for example) can be signed in again.
const RUN_DIR_RE = /^[0-9a-f]{16}-[0-9a-f]{16}$/;
const RECLAIM_DIR = '.run.lock.reclaim';
const RECLAIM_STALE_MS = 60_000;
const BACKUP_RE = /^config\.json\.relogin-\d{8}-\d{6}(?:-\d+)?\.bak$/;
const NORMAL_LOGIN_IDENTITY_KEYS = Object.freeze(['accountUuid', 'organizationUuid', 'emailAddress']);
const CHILD_ENV_INHERITED = Object.freeze(['PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL', 'TERM']);

class ReloginStop extends Error {
  constructor(message, exitCode = RELOGIN_EXIT.REFUSED) {
    super(message);
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// Tiers and the command to run next
// ---------------------------------------------------------------------------

/**
 * Sorts an account's `unavailableReason` (as `/internal/status` reports it)
 * into how sure we are that only a new login brings it back.
 */
export function reloginTier(reason) {
  if (!reason || typeof reason !== 'object') return RELOGIN_TIERS.NORMAL;
  if (requiresRelogin({ errorReason: reason })) return RELOGIN_TIERS.CERTAIN;
  if (isAuthExpiredReason(reason)) return RELOGIN_TIERS.PROBABLE;
  if (
    isCredentialRefreshCooldown(reason)
    || reason.statusCode === 401
    || reason.statusCode === 403
  ) {
    return RELOGIN_TIERS.TEMPORARY;
  }
  return RELOGIN_TIERS.NORMAL;
}

/** The command to run next for an account in the given tier, or null. */
export function reloginCommandFor(id, tier) {
  const target = typeof id === 'string' && id.length > 0 ? ` ${id}` : '';
  if (tier === RELOGIN_TIERS.CERTAIN || tier === RELOGIN_TIERS.PROBABLE) {
    return `claude-rotator relogin${target}`;
  }
  if (tier === RELOGIN_TIERS.TEMPORARY) return `claude-rotator relogin${target} --force`;
  return null;
}

// ---------------------------------------------------------------------------
// Credential mode (does the running server read the everyday login directly?)
// ---------------------------------------------------------------------------

/**
 * Reads the credential-mode fields of a `/internal/health` body. Returns null
 * when the server does not advertise them (an older server) or the body is not
 * what is expected, so the caller falls back to the estimate.
 */
export function parseCredentialModeHealth(body) {
  if (!body || typeof body !== 'object') return null;
  if (!Array.isArray(body.features) || !body.features.includes(CREDENTIAL_MODE_FEATURE)) return null;
  if (
    typeof body.allowLiveClaudeCodeCredentials !== 'boolean'
    || typeof body.credentialOwnershipRestartRequired !== 'boolean'
  ) {
    return null;
  }
  return {
    live: body.allowLiveClaudeCodeCredentials,
    restartRequired: body.credentialOwnershipRestartRequired,
    reference: typeof body.credentialReference === 'string' && body.credentialReference.length > 0
      ? body.credentialReference
      : null,
  };
}

/** Where the CLI looks for the everyday login, as the same kind of identifier. */
export function everydayCredentialReference({ platform = process.platform, home = homedir() } = {}) {
  if (platform === 'darwin') return DEFAULT_CLAUDE_KEYCHAIN_SERVICE;
  return join(resolve(home, '.claude'), '.credentials.json');
}

const LIVE_REFUSAL = 'claude-rotator reads the everyday Claude Code login directly in this mode, '
  + 'so a relogin could be overwritten by it. Options: install gateway authentication '
  + '(claude-rotator install; this restarts the server on port 37891), or use the older '
  + 'claude-rotator login steps (these change the everyday Claude Code login).';
const RESTART_PENDING_REFUSAL = 'The server has already decided it must be restarted and is refusing every '
  + 'proxy request with 503. Restart the server first (a restart needs separate approval).';
const MODE_MISMATCH_REFUSAL = 'With the current settings a reload would answer 409 and every proxy request '
  + 'would get 503 until the server restarts. Restart the server first (a restart needs separate approval).';
const RELOAD_STOP_WARNING = 'Warning: the server mode could not be read, so it was estimated from the '
  + 'settings file. If the estimate is wrong, the reload after saving answers 409 (restart_required) and '
  + 'every proxy request gets 503 until the server is restarted. Agreeing here does not avoid that stop.';
const OVERWRITE_WARNING = 'Warning: if the server actually reads the everyday login directly, the saved '
  + 'credential can be overwritten by the everyday login.';

/**
 * Decides, before anything is written or a browser is opened, whether the
 * relogin may go ahead given how the server treats the everyday login.
 *
 * @returns {{action:'proceed'|'refuse'|'confirm', source:'server'|'estimate', message?:string, warnings?:string[]}}
 */
export function decideCredentialMode({ server, settingsLive, cliReference, everydayUuid, targetUuid }) {
  if (server) {
    if (server.restartRequired) return { action: 'refuse', source: 'server', message: RESTART_PENDING_REFUSAL };
    if (server.live !== settingsLive) return { action: 'refuse', source: 'server', message: MODE_MISMATCH_REFUSAL };
    if (!server.live) return { action: 'proceed', source: 'server' };
    const exception = typeof server.reference === 'string'
      && typeof cliReference === 'string'
      && server.reference === cliReference
      && isNonEmptyString(everydayUuid)
      && isNonEmptyString(targetUuid)
      && everydayUuid !== targetUuid;
    if (exception) return { action: 'proceed', source: 'server' };
    return { action: 'refuse', source: 'server', message: LIVE_REFUSAL };
  }
  if (settingsLive) return { action: 'refuse', source: 'estimate', message: LIVE_REFUSAL };
  const relation = !isNonEmptyString(everydayUuid) || !isNonEmptyString(targetUuid)
    ? 'unknown'
    : everydayUuid === targetUuid ? 'same' : 'different';
  const warnings = [RELOAD_STOP_WARNING];
  if (relation !== 'different') warnings.push(OVERWRITE_WARNING);
  return { action: 'confirm', source: 'estimate', relation, warnings };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function reloginUsage() {
  return 'Usage: claude-rotator relogin [<id>] [--check] [--force] [--verify-by-email] [--timeout <seconds>]';
}

/**
 * `claude-rotator relogin ...` (argv without the command word). Returns the
 * exit code; never throws.
 */
export async function runReloginCommand(argv = [], deps = {}) {
  const ctx = createContext(deps);
  let options;
  try {
    options = parseReloginArgs(argv);
  } catch (caught) {
    ctx.error(`${caught.message}\n${reloginUsage()}\n`);
    return RELOGIN_EXIT.REFUSED;
  }
  try {
    if (options.check) return await runCheck(ctx, options);
    if (!options.id) return await runList(ctx, options);
    return await runForAccount(ctx, options);
  } catch (caught) {
    if (caught instanceof ReloginStop) {
      ctx.error(`relogin: ${caught.message}\n`);
      return caught.exitCode;
    }
    ctx.error(`relogin: stopped (${errorKind(caught)})\n`);
    return RELOGIN_EXIT.REFUSED;
  }
}

export function parseReloginArgs(argv) {
  const options = {
    id: null,
    check: false,
    force: false,
    verifyByEmail: false,
    timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--verify-by-email') options.verifyByEmail = true;
    else if (arg === '--timeout') {
      const value = argv[index + 1];
      index += 1;
      if (!/^[1-9][0-9]{0,6}$/.test(value || '')) throw new Error('--timeout needs a whole number of seconds');
      options.timeoutMs = Number(value) * 1000;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (options.id == null) {
      options.id = arg;
    } else {
      throw new Error('Only one account id can be given');
    }
  }
  if (options.check && !options.id) throw new Error('--check needs an account id');
  return options;
}

function createContext(deps) {
  const env = deps.env || process.env;
  const home = deps.home || homedir();
  const platform = deps.platform || process.platform;
  let secretStore = deps.secretStore || null;
  return {
    env,
    home,
    platform,
    write: deps.write || (text => process.stdout.write(text)),
    error: deps.error || (text => process.stderr.write(text)),
    interactive: deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: deps.confirm || defaultConfirm,
    now: deps.now || Date.now,
    pid: deps.pid || process.pid,
    configPath: deps.configPath || getConfigPath(env),
    dataDir: deps.appDataDir || appDataDir(env, home),
    backupDir: deps.backupDir || backupDir(env, home),
    installStatePath: deps.installStatePath || installStatePath(env, home),
    security: deps.security || defaultSecurity,
    spawn: deps.spawn || spawnChild,
    claudeVersion: deps.claudeVersion || defaultClaudeVersion,
    authStatus: deps.authStatus || defaultAuthStatus,
    verifiedVersions: deps.verifiedVersions || VERIFIED_CLAUDE_CODE_VERSIONS,
    secretStore: () => {
      secretStore ||= createSecretStore({ platform, env, home });
      return secretStore;
    },
    fetchProfile: deps.fetchProfile || fetchProfile,
    request: deps.request || null,
    loginOverrideSource: deps.claudeLoginOverrideSource || null,
    sleep: deps.sleep || (ms => new Promise(done => { setTimeout(done, ms); })),
    processAlive: deps.processAlive || defaultProcessAlive,
    getuid: deps.getuid || (() => (typeof process.getuid === 'function' ? process.getuid() : null)),
    signals: deps.signals || process,
    killGraceMs: deps.killGraceMs ?? KILL_GRACE_MS,
    statusWaitMs: deps.statusWaitMs ?? STATUS_WAIT_MS,
    statusPollMs: deps.statusPollMs ?? STATUS_POLL_MS,
  };
}

// ---------------------------------------------------------------------------
// Read-only checks (step 0): nothing is created or written here
// ---------------------------------------------------------------------------

async function readConfigSnapshot(ctx) {
  let raw;
  try {
    raw = await readFile(ctx.configPath);
  } catch (caught) {
    if (caught?.code === 'ENOENT') throw new ReloginStop('no claude-rotator config.json was found');
    throw new ReloginStop(`could not read config.json (${errorKind(caught)})`);
  }
  let config;
  try {
    config = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ReloginStop('config.json is not valid JSON');
  }
  if (!config || typeof config !== 'object' || !Array.isArray(config.accounts)) {
    throw new ReloginStop('config.json has no accounts list');
  }
  return { raw, hash: sha256(raw), config };
}

function targetRow(config, id) {
  const row = config.accounts.find(account => account?.id === id);
  if (!row) throw new ReloginStop(`unknown account id: ${id}`);
  if (id === CURRENT_ACCOUNT_ID || row.credentialSource != null) {
    throw new ReloginStop(`${id} reads the live Claude Code login and cannot be signed in again with relogin`);
  }
  if (row.type !== 'oauth') throw new ReloginStop(`${id} is not an OAuth account`);
  return row;
}

function rowSnapshot(row) {
  return {
    id: row.id,
    name: row.name ?? null,
    accountUuid: row.accountUuid ?? null,
    credentialRevision: row.credentialRevision ?? null,
  };
}

function versionEntry(ctx, version) {
  return ctx.verifiedVersions.find(entry => entry?.version === version) || null;
}

/** Picks the claude executable and its version, and says whether it is verified. */
async function resolveClaude(ctx) {
  for (const entry of ctx.verifiedVersions) {
    if (!/^\d+\.\d+\.\d+$/.test(entry?.version || '')) continue;
    const candidate = join(ctx.home, '.local', 'share', 'claude', 'versions', entry.version);
    let pinned;
    try {
      await access(candidate, fsConstants.X_OK);
      pinned = await realpath(candidate);
    } catch {
      continue; // Not installed at that version; try the next one, then PATH.
    }
    // The file must also report the version its folder name says.
    const reported = await reportedVersion(ctx, pinned);
    if (reported === entry.version) return { path: pinned, version: reported, entry };
    return { path: pinned, version: reported, entry: null, mismatch: entry.version };
  }
  let found = null;
  for (const directory of String(ctx.env.PATH || '').split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, 'claude');
    try {
      await access(candidate, fsConstants.X_OK);
      found = await realpath(candidate);
      break;
    } catch {
      // Keep looking through PATH.
    }
  }
  if (!found) return { path: null, version: null, entry: null };
  const version = await reportedVersion(ctx, found);
  return { path: found, version, entry: version ? versionEntry(ctx, version) : null };
}

async function reportedVersion(ctx, path) {
  try {
    const output = await ctx.claudeVersion(path);
    return String(output || '').match(/^\s*(?:claude\s+)?(\d+\.\d+\.\d+)(?:\s+\(Claude Code\))?\s*$/)?.[1] || null;
  } catch {
    return null;
  }
}

function assertVerifiedClaude(ctx, claude) {
  if (claude.path && claude.entry) return;
  const listed = ctx.verifiedVersions.map(entry => entry.version).join(', ') || '(none yet)';
  const found = claude.mismatch
    ? `the file for ${claude.mismatch} reports version ${claude.version || 'unknown'}`
    : claude.path ? `found version ${claude.version || 'unknown'}` : 'no claude executable was found on PATH';
  throw new ReloginStop(
    `Claude Code is not a version verified for relogin (${found}). Verified versions: ${listed}. `
    + 'Install a verified version, or ask the claude-rotator maintainers to verify this one.',
  );
}

function prefillEmail(row, claude) {
  return claude.entry?.prefillEmail === true && typeof row.name === 'string' && EMAIL_RE.test(row.name)
    ? row.name
    : null;
}

async function settingsLiveMode(ctx) {
  let settingsPath = null;
  try {
    const state = JSON.parse(await readFile(ctx.installStatePath, 'utf8'));
    if (isNonEmptyString(state?.settingsPath)) settingsPath = state.settingsPath;
  } catch (caught) {
    if (caught?.code !== 'ENOENT') throw new ReloginStop('could not read the claude-rotator install state');
  }
  // The env is passed as {} on purpose: the caller's CLAUDE_CONFIG_DIR must not
  // move the file the estimate reads.
  settingsPath ||= claudeSettingsPath(ctx.home, {});
  let settings = {};
  try {
    settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch (caught) {
    if (caught?.code !== 'ENOENT') throw new ReloginStop('could not read the Claude Code settings file');
  }
  const source = ctx.loginOverrideSource || (await import('./cli.js')).claudeLoginOverrideSource;
  return { live: !source(settings || {}, {}), settingsPath };
}

async function readEverydayLogin(ctx) {
  const path = join(ctx.home, '.claude.json');
  // readable: identity fields were found. parsed: the file was read and parsed
  // as JSON, so "no identity fields" is a known fact rather than a read failure.
  const snapshot = { identity: null, accountUuid: null, readable: false, parsed: false, mtimeMs: null, size: null };
  try {
    const raw = await readFile(path, 'utf8');
    const metadata = await stat(path);
    snapshot.mtimeMs = metadata.mtimeMs;
    snapshot.size = metadata.size;
    const account = JSON.parse(raw)?.oauthAccount;
    snapshot.parsed = true;
    if (account && typeof account === 'object') {
      const identity = {};
      for (const key of NORMAL_LOGIN_IDENTITY_KEYS) {
        if (account[key] != null) identity[key] = account[key];
      }
      if (Object.keys(identity).length > 0) {
        snapshot.identity = identity;
        snapshot.accountUuid = isNonEmptyString(account.accountUuid) ? account.accountUuid : null;
        snapshot.readable = true;
      }
    }
  } catch {
    // Missing or unreadable: compared through the fallback below.
  }
  return snapshot;
}

async function readEverydayCredentialPresence(ctx) {
  if (ctx.platform === 'darwin') {
    try {
      const found = await keychainFind(ctx, DEFAULT_CLAUDE_KEYCHAIN_SERVICE);
      return { present: found.found, mdat: found.found ? keychainDate(found.stdout, 'mdat') : null };
    } catch {
      return { present: null, mdat: null };
    }
  }
  try {
    const metadata = await stat(everydayCredentialReference({ platform: ctx.platform, home: ctx.home }));
    return { present: metadata.isFile(), mdat: metadata.mtimeMs };
  } catch {
    return { present: false, mdat: null };
  }
}

/** Who the everyday login is, kept in memory only and never printed. */
async function everydayLoginSnapshot(ctx, claude) {
  const login = await readEverydayLogin(ctx);
  const credential = await readEverydayCredentialPresence(ctx);
  let status = null;
  if (!login.readable && claude?.path) {
    try {
      status = normalizeAuthStatus(await ctx.authStatus(claude.path, ctx));
    } catch {
      status = null;
    }
  }
  return { ...login, credentialPresent: credential.present, credentialMdat: credential.mdat, authStatus: status };
}

/**
 * A change is reported only from values read on both sides: the identity
 * fields differ, the identity fields appeared or disappeared in a file that was
 * parsed on both sides, or the default credential item was there before and is
 * gone. A side that could not be read or parsed makes the identity "not comparable".
 */
export function compareEverydayLogin(before, after) {
  if (before.credentialPresent === true && after.credentialPresent === false) {
    return { changed: true, comparable: true };
  }
  if (before.readable && after.readable) {
    return { changed: !isDeepStrictEqual(before.identity, after.identity), comparable: true };
  }
  if ((before.readable && after.parsed) || (after.readable && before.parsed)) {
    return { changed: true, comparable: true };
  }
  if (!before.readable && !after.readable && before.authStatus != null && after.authStatus != null) {
    return { changed: !isDeepStrictEqual(before.authStatus, after.authStatus), comparable: true };
  }
  return { changed: false, comparable: false };
}

/** For reference only: whether file times, sizes and the item's mdat moved (no values). */
function everydayReferenceLine(before, after) {
  const moved = (a, b) => (a == null || b == null ? 'unknown' : a === b ? 'no' : 'yes');
  return 'note (reference only, not a warning): '
    + `~/.claude.json modified: ${moved(before.mtimeMs, after.mtimeMs)}, `
    + `size changed: ${moved(before.size, after.size)}; `
    + `default credential item modified: ${moved(before.credentialMdat, after.credentialMdat)}`;
}

function normalizeAuthStatus(output) {
  const parsed = JSON.parse(String(output || ''));
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed;
}

// ---------------------------------------------------------------------------
// Server access
// ---------------------------------------------------------------------------

async function serverRequest(ctx, config, method, path, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (ctx.request) return ctx.request(method, path, { config, timeoutMs });
  return defaultRequest(`${proxyBaseUrl(config)}${path}`, method, timeoutMs);
}

function defaultRequest(url, method, timeoutMs) {
  return new Promise((resolveRequest, rejectRequest) => {
    const request = http.request(new URL(url), {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { body = null; }
        resolveRequest({ status: response.statusCode, body });
      });
      response.on('error', rejectRequest);
    });
    request.setTimeout(timeoutMs, () => {
      const error = new Error('request timed out');
      error.code = 'ETIMEDOUT';
      request.destroy(error);
    });
    request.on('error', rejectRequest);
    request.end(method === 'POST' ? '{}' : undefined);
  });
}

function requestNotSent(error) {
  return ['ECONNREFUSED', 'ENOTFOUND', 'EADDRNOTAVAIL', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error?.code);
}

async function readServerMode(ctx, config) {
  try {
    const response = await serverRequest(ctx, config, 'GET', '/internal/health', { timeoutMs: 10_000 });
    if (response.status !== 200) return null;
    return parseCredentialModeHealth(response.body);
  } catch {
    return null;
  }
}

async function readStatusReasons(ctx, config, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  try {
    const response = await serverRequest(ctx, config, 'GET', '/internal/status', { timeoutMs });
    if (response.status !== 200 || !Array.isArray(response.body?.accounts)) return null;
    const reasons = new Map();
    for (const account of response.body.accounts) {
      if (isNonEmptyString(account?.id)) reasons.set(account.id, account.unavailableReason || null);
    }
    return reasons;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Keychain helpers (attributes only unless the secret is the point)
// ---------------------------------------------------------------------------

async function defaultSecurity(args) {
  return execFileAsync('security', args, { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30_000 });
}

async function keychainFind(ctx, service, { secret = false } = {}) {
  try {
    const result = await ctx.security(['find-generic-password', '-s', service, ...(secret ? ['-w'] : [])]);
    return { found: true, stdout: typeof result === 'string' ? result : String(result?.stdout ?? '') };
  } catch (caught) {
    if (isMissingKeychainItem(caught)) return { found: false, stdout: '' };
    const error = new Error('Keychain command failed');
    error.code = 'KEYCHAIN_FAILED';
    throw error;
  }
}

function keychainDate(output, attribute) {
  const pattern = new RegExp(`"${attribute}"<timedate>=(?:0x[0-9A-Fa-f]+\\s+)?"(\\d{4})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(\\d{2})Z`);
  const match = String(output || '').match(pattern);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function assertTemporaryService(service) {
  if (service === DEFAULT_CLAUDE_KEYCHAIN_SERVICE || !TEMP_SERVICE_RE.test(service)) {
    throw new ReloginStop('the temporary Keychain item name is not a relogin name');
  }
}

/**
 * Deletes this run's temporary Keychain item. Only an item created inside
 * [notBefore, notAfter) is deleted. Returns true once the item is confirmed absent.
 */
async function removeTemporaryKeychainItem(ctx, service, { notBefore, notAfter = Infinity }) {
  assertTemporaryService(service);
  const lowerBound = Math.floor(notBefore / 1000) * 1000;
  for (let attempt = 0; attempt < KEYCHAIN_DELETE_ATTEMPTS; attempt += 1) {
    // The attributes are read again before every delete: an item with the same
    // name that was not made inside the window is never deleted.
    const found = await keychainFind(ctx, service);
    if (!found.found) return true;
    const created = keychainDate(found.stdout, 'cdat');
    if (created == null || !Number.isFinite(notBefore) || created < lowerBound || created >= notAfter) {
      return false;
    }
    try {
      await ctx.security(['delete-generic-password', '-s', service]);
    } catch (caught) {
      if (!isMissingKeychainItem(caught)) return false;
    }
  }
  return !(await keychainFind(ctx, service)).found;
}

// ---------------------------------------------------------------------------
// Run directory, lock and cleanup
// ---------------------------------------------------------------------------

function reloginRoot(ctx) {
  return join(ctx.dataDir, 'relogin');
}

async function preparePrivateDirectory(ctx, path) {
  await mkdir(path, { mode: 0o700 }).catch(caught => { if (caught?.code !== 'EEXIST') throw caught; });
  const metadata = await lstat(path);
  const uid = ctx.getuid();
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || (uid != null && metadata.uid !== uid)
    || (metadata.mode & 0o777) !== 0o700
  ) {
    throw new ReloginStop(`${path} must be a private (0700) directory owned by you`);
  }
}

const LOCK_BUSY = 'another relogin is already running';

/**
 * Takes the single-run lock. Returns a release function that removes the lock
 * only while it is still the one this run wrote (same pid, start time and nonce).
 */
async function acquireRunLock(ctx, timeoutMs) {
  const path = join(reloginRoot(ctx), LOCK_FILE);
  const nonce = randomBytes(16).toString('hex');
  const body = `${JSON.stringify({ pid: ctx.pid, startedAt: ctx.now(), timeoutMs, nonce })}\n`;
  const release = async () => {
    try {
      if ((await readFile(path, 'utf8')) === body) await unlink(path);
    } catch {
      // Gone already, or not ours: leave it.
    }
  };
  if (await tryCreateLock(path, body)) return release;
  // Reclaiming a stale lock is serialized through a directory that only one
  // process can create; inside it the lock is judged again before it is removed,
  // and only one `wx` create can then succeed.
  const reclaim = join(reloginRoot(ctx), RECLAIM_DIR);
  if (!(await enterReclaim(ctx, reclaim))) throw new ReloginStop(LOCK_BUSY);
  try {
    if (!(await lockIsStale(ctx, path, timeoutMs))) throw new ReloginStop(LOCK_BUSY);
    await unlink(path).catch(() => {});
    if (await tryCreateLock(path, body)) return release;
    throw new ReloginStop(LOCK_BUSY);
  } finally {
    await rm(reclaim, { recursive: true, force: true }).catch(() => {});
  }
}

async function tryCreateLock(path, body) {
  try {
    await writeFile(path, body, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (caught) {
    if (caught?.code === 'EEXIST') return false;
    throw caught;
  }
}

async function enterReclaim(ctx, reclaim) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(reclaim, { mode: 0o700 });
      return true;
    } catch (caught) {
      if (caught?.code !== 'EEXIST') throw caught;
    }
    // A reclaim left behind by a killed process is given up after a minute.
    const metadata = await lstat(reclaim).catch(() => null);
    if (!metadata || ctx.now() - metadata.mtimeMs < RECLAIM_STALE_MS) return false;
    await rm(reclaim, { recursive: true, force: true }).catch(() => {});
  }
  return false;
}

async function lockIsStale(ctx, path, timeoutMs) {
  let raw;
  let metadata;
  try {
    raw = await readFile(path, 'utf8');
    metadata = await lstat(path);
  } catch (caught) {
    return caught?.code === 'ENOENT';
  }
  let holder = null;
  try { holder = JSON.parse(raw); } catch { holder = null; }
  if (!holder || !Number.isInteger(holder.pid) || !Number.isFinite(holder.startedAt)) {
    // Unreadable content: judged by the file's age against the time limit.
    return ctx.now() - metadata.mtimeMs > timeoutMs + STALE_GRACE_MS;
  }
  const recordedTimeout = Number.isFinite(holder.timeoutMs) ? holder.timeoutMs : timeoutMs;
  return !ctx.processAlive(holder.pid) && ctx.now() - holder.startedAt > recordedTimeout + STALE_GRACE_MS;
}

function runDirectoryTag(id) {
  return sha256(Buffer.from(String(id), 'utf8')).slice(0, 16);
}

async function createRunDirectory(ctx, id) {
  const path = join(reloginRoot(ctx), `${runDirectoryTag(id)}-${randomBytes(8).toString('hex')}`);
  await mkdir(path, { mode: 0o700 });
  const real = await realpath(path);
  return real;
}

async function writeOwner(runDir, owner) {
  await writeFile(join(runDir, OWNER_FILE), `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 });
}

async function wipePlaintextCredential(runDir) {
  await wipeLinuxCredentialFile(join(runDir, '.credentials.json'), open).catch(() => {});
}

/** Removes everything but the owner marker, so a kept folder holds no secret. */
async function keepOnlyOwnerMarker(runDir) {
  let entries = [];
  try { entries = await readdir(runDir); } catch { return; }
  for (const entry of entries) {
    if (entry === OWNER_FILE) continue;
    await rm(join(runDir, entry), { recursive: true, force: true }).catch(() => {});
  }
}

async function removeRunDirectory(ctx, runDir) {
  const root = await realpath(reloginRoot(ctx));
  const name = runDir.slice(root.length + 1);
  if (!runDir.startsWith(`${root}/`) || name.includes('/') || !RUN_DIR_RE.test(name)) return false;
  const metadata = await lstat(runDir).catch(() => null);
  if (!metadata || metadata.isSymbolicLink() || !metadata.isDirectory()) return false;
  try {
    await lstat(join(runDir, OWNER_FILE));
  } catch {
    return false;
  }
  await rm(runDir, { recursive: true, force: true });
  return true;
}

/** Cleanup for this run: plaintext file, Keychain item, then the folder. Returns a list of problems to report. */
async function cleanupRun(ctx, run) {
  const problems = [];
  if (!run?.runDir) return problems;
  await wipePlaintextCredential(run.runDir);
  let keychainClear = true;
  if (ctx.platform === 'darwin') {
    try {
      keychainClear = await removeTemporaryKeychainItem(ctx, run.service, {
        notBefore: run.childStartedAt ?? Number.NaN,
      });
    } catch {
      keychainClear = false;
    }
  }
  if (!keychainClear) {
    await keepOnlyOwnerMarker(run.runDir);
    problems.push(
      'the temporary Keychain item could not be confirmed removed; it may still hold a secret. '
      + 'The next relogin run will try to clean it up.',
    );
    return problems;
  }
  try {
    if (!(await removeRunDirectory(ctx, run.runDir))) problems.push('the temporary folder could not be removed');
  } catch {
    problems.push('the temporary folder could not be removed');
  }
  return problems;
}

/** Cleanup of runs that were killed before their own cleanup. */
async function cleanupStaleRuns(ctx) {
  const root = reloginRoot(ctx);
  const problems = [];
  let entries = [];
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return problems; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_DIR_RE.test(entry.name)) continue;
    const runDir = join(root, entry.name);
    let owner;
    try {
      owner = JSON.parse(await readFile(join(runDir, OWNER_FILE), 'utf8'));
    } catch {
      continue;
    }
    const timeoutMs = Number.isFinite(owner?.timeoutMs) ? owner.timeoutMs : DEFAULT_TIMEOUT_SECONDS * 1000;
    if (
      !Number.isInteger(owner?.pid)
      || ctx.processAlive(owner.pid)
      || !Number.isFinite(owner?.startedAt)
      || ctx.now() - owner.startedAt < timeoutMs + STALE_GRACE_MS
    ) {
      continue;
    }
    try {
      const real = await realpath(runDir);
      const service = claudeKeychainServiceName(real);
      if (service !== owner.service || !TEMP_SERVICE_RE.test(service)) {
        problems.push(`left-over folder ${entry.name} does not match its owner record; it was kept`);
        continue;
      }
      await wipePlaintextCredential(real);
      if (ctx.platform === 'darwin') {
        const clear = await removeTemporaryKeychainItem(ctx, service, {
          notBefore: owner.startedAt,
          notAfter: owner.startedAt + timeoutMs + STALE_GRACE_MS,
        });
        if (!clear) {
          problems.push(`left-over Keychain item of ${entry.name} could not be confirmed removed; it was kept`);
          continue;
        }
      }
      await removeRunDirectory(ctx, real);
    } catch {
      problems.push(`left-over folder ${entry.name} could not be cleaned up; it was kept`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Child process
// ---------------------------------------------------------------------------

export function reloginChildEnvironment({ source = {}, runDir, platform = process.platform, home }) {
  const environment = {};
  for (const name of CHILD_ENV_INHERITED) {
    if (isNonEmptyString(source[name])) environment[name] = source[name];
  }
  return {
    ...environment,
    CLAUDE_CONFIG_DIR: runDir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: runDir,
    DISABLE_AUTOUPDATER: '1',
    XDG_CONFIG_HOME: join(runDir, 'xdg-config'),
    XDG_CACHE_HOME: join(runDir, 'xdg-cache'),
    XDG_DATA_HOME: join(runDir, 'xdg-data'),
    XDG_STATE_HOME: join(runDir, 'xdg-state'),
    TMPDIR: join(runDir, 'tmp'),
    CLAUDE_TMPDIR: join(runDir, 'tmp'),
    // macOS keeps the real HOME so Claude Code can reach the login Keychain.
    HOME: platform === 'darwin' ? home : join(runDir, 'home'),
  };
}

async function prepareChildDirectories(runDir, platform) {
  const names = ['xdg-config', 'xdg-cache', 'xdg-data', 'xdg-state', 'tmp', 'work'];
  if (platform !== 'darwin') names.push('home');
  for (const name of names) await mkdir(join(runDir, name), { mode: 0o700 });
}

/** Runs the official sign-in. Resolves { code, signal, aborted, timedOut }. */
/**
 * Catches SIGINT, SIGTERM and SIGHUP from the moment the lock is taken until the
 * cleanup and the lock release are done, so the parent never dies half-way.
 * While a child runs, a signal is forwarded to it; otherwise the run notes it
 * and stops at the next step boundary with the matching exit code.
 */
function createSignalGuard(ctx) {
  const controller = new AbortController();
  const guard = {
    signal: null,
    forward: null,
    abortSignal: controller.signal,
    interrupted: () => guard.signal != null,
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(name => [name, () => {
    guard.signal ||= name;
    if (guard.forward) guard.forward(name);
    controller.abort();
  }]);
  for (const [name, handler] of handlers) ctx.signals.on(name, handler);
  guard.dispose = () => {
    for (const [name, handler] of handlers) ctx.signals.off(name, handler);
  };
  return guard;
}

function runLoginChild(ctx, { command, args, runDir, timeoutMs, guard }) {
  return new Promise((resolveChild, rejectChild) => {
    let child;
    try {
      child = ctx.spawn(command, args, {
        cwd: join(runDir, 'work'),
        env: reloginChildEnvironment({ source: ctx.env, runDir, platform: ctx.platform, home: ctx.home }),
        stdio: 'inherit',
      });
    } catch {
      rejectChild(new ReloginStop('could not start claude'));
      return;
    }
    let aborted = false;
    let timedOut = false;
    let killTimer = null;
    const escalate = () => {
      if (killTimer) return;
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, ctx.killGraceMs);
    };
    guard.forward = signal => {
      aborted = true;
      try { child.kill(signal); } catch { /* already gone */ }
      escalate();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      escalate();
    }, timeoutMs);
    const finish = (error, result) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      guard.forward = null;
      if (error) rejectChild(error);
      else resolveChild(result);
    };
    child.once('error', () => finish(new ReloginStop('could not start claude')));
    child.once('exit', (code, signal) => finish(null, { code, signal, aborted, timedOut }));
  });
}

// ---------------------------------------------------------------------------
// Importing the new credential (memory only)
// ---------------------------------------------------------------------------

async function importCredential(ctx, run) {
  if (ctx.platform === 'darwin') {
    let found;
    try {
      found = await keychainFind(ctx, run.service, { secret: true });
    } catch {
      throw new ReloginStop('reading the temporary Keychain item failed (Keychain error)');
    }
    if (found.found) {
      try {
        return parseClaudeCredentials(found.stdout.trim());
      } catch {
        throw new ReloginStop('the new login did not produce a valid credential');
      }
    }
  }
  const path = join(run.runDir, '.credentials.json');
  try {
    let metadata;
    try {
      metadata = await lstat(path);
    } catch (caught) {
      if (caught?.code === 'ENOENT') {
        throw new ReloginStop('the login finished, but no credential was found');
      }
      throw caught;
    }
    const uid = ctx.getuid();
    if (
      metadata.isSymbolicLink()
      || !metadata.isFile()
      || (uid != null && metadata.uid !== uid)
      || metadata.size > MAX_CREDENTIAL_FILE_BYTES
    ) {
      throw new ReloginStop('the plaintext credential file is not safe to read');
    }
    try {
      return await readLinuxCredentialFile(path, { openImpl: open, errorCode: 'NATIVE_REFRESH_INVALID_OUTPUT' });
    } catch {
      throw new ReloginStop('the plaintext credential file is not a valid credential');
    }
  } finally {
    await wipePlaintextCredential(run.runDir);
  }
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

function credentialFingerprint(secret) {
  if (secret == null) return null;
  return sha256(Buffer.from(stableJson(secret)));
}

function jstStamp(ms) {
  const date = new Date(ms + 9 * 60 * 60_000);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

async function backupConfig(ctx) {
  await mkdir(ctx.backupDir, { recursive: true, mode: 0o700 });
  const stamp = jstStamp(ctx.now());
  let target = null;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = join(ctx.backupDir, `config.json.relogin-${stamp}${suffix ? `-${suffix}` : ''}.bak`);
    try {
      await copyFile(ctx.configPath, candidate, fsConstants.COPYFILE_EXCL);
      target = candidate;
      break;
    } catch (caught) {
      if (caught?.code !== 'EEXIST') throw caught;
    }
  }
  if (!target) throw new ReloginStop('could not create a config.json backup');
  await chmod(target, 0o600);
  const backups = (await readdir(ctx.backupDir)).filter(name => BACKUP_RE.test(name)).sort();
  for (const name of backups.slice(0, Math.max(0, backups.length - BACKUP_KEEP))) {
    await unlink(join(ctx.backupDir, name)).catch(() => {});
  }
  return target;
}

async function saveCredential(ctx, { id, snapshot, h0, secret, profileUuid }) {
  const current = await readConfigSnapshot(ctx);
  if (current.hash !== h0) {
    throw new ReloginStop('config.json changed after relogin started. Run relogin again.', RELOGIN_EXIT.CONFIG_CHANGED);
  }
  const row = current.config.accounts.find(account => account?.id === id);
  if (!row || !isDeepStrictEqual(rowSnapshot(row), snapshot)) {
    throw new ReloginStop('config.json changed after relogin started. Run relogin again.', RELOGIN_EXIT.CONFIG_CHANGED);
  }
  await backupConfig(ctx);

  const store = ctx.secretStore();
  const previous = await store.get(id);
  const fingerprintBefore = credentialFingerprint(previous);
  const fingerprintNew = credentialFingerprint(secret);
  const revision = randomUUID();
  try {
    await store.replaceLinkedCredentialAndRun(id, secret, async () => {
      const latest = await readConfigSnapshot(ctx);
      if (latest.hash !== h0) throw new Error('config.json changed before it was written');
      latest.config.accounts = latest.config.accounts.map(account => (
        account?.id === id ? { ...account, accountUuid: profileUuid, credentialRevision: revision } : account
      ));
      await writeJsonFile(ctx.configPath, latest.config);
    });
    return { saved: true };
  } catch {
    // Work out how far the write got. The old secret is never put back.
    let after;
    try {
      after = credentialFingerprint(await store.get(id));
    } catch {
      return partialWrite('the saved state is unknown', id);
    }
    if (fingerprintBefore === fingerprintNew) return partialWrite('the saved state is unknown', id);
    if (after === fingerprintBefore) {
      throw new ReloginStop('saving failed; nothing was changed');
    }
    if (after === fingerprintNew) {
      let latestRow = null;
      try {
        latestRow = (await readConfigSnapshot(ctx)).config.accounts.find(account => account?.id === id);
      } catch {
        latestRow = null;
      }
      if (latestRow?.credentialRevision === revision) return { saved: true };
      return partialWrite('the credential is the new one, but the config.json row was not updated', id);
    }
    return partialWrite('the saved state is unknown', id);
  }
}

function partialWrite(what, id) {
  throw new ReloginStop(
    `${what}. Run claude-rotator relogin ${id} --force to sign in again (it overwrites both).`,
    RELOGIN_EXIT.PARTIAL_WRITE,
  );
}

// ---------------------------------------------------------------------------
// Reload and recovery check
// ---------------------------------------------------------------------------

async function reloadAndVerify(ctx, config, id, { interrupted = () => false } = {}) {
  let response;
  try {
    response = await serverRequest(ctx, config, 'POST', '/internal/reload');
  } catch (caught) {
    if (requestNotSent(caught)) {
      return {
        code: RELOGIN_EXIT.SAVED_NOT_RELOADED,
        message: 'Saved, but the server could not be reached, so it is not in effect yet.',
      };
    }
    return {
      code: RELOGIN_EXIT.SAVED_NOT_RELOADED,
      message: 'Saved; whether the reload took effect is unknown. Check /internal/status '
        + '(not claude-rotator status).',
    };
  }
  if (response.status === 409 && response.body?.error?.type === 'restart_required') {
    return {
      code: RELOGIN_EXIT.RESTART_REQUIRED,
      message: 'Saved. The server treats credentials differently from when it started, so it refuses '
        + 'requests until it is restarted. Running relogin again does not fix this. A restart needs '
        + 'separate approval. After the restart, check this account in /internal/status.',
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      code: RELOGIN_EXIT.SAVED_NOT_RELOADED,
      message: `Saved, but the reload was refused (HTTP ${response.status}), so it is not in effect yet.`,
    };
  }

  if (interrupted()) {
    return {
      code: RELOGIN_EXIT.SAVED_UNVERIFIED,
      message: 'Saved and reloaded; interrupted before the account was confirmed as working.',
    };
  }
  let usageOk = false;
  try {
    const refreshed = await serverRequest(ctx, config, 'POST', '/internal/refresh-usage');
    const result = Array.isArray(refreshed.body?.accounts)
      ? refreshed.body.accounts.find(account => account?.account === id)
      : null;
    usageOk = refreshed.status === 200
      && result?.ok === true
      && !result.stale
      && !result.skipped
      && !result.error;
  } catch {
    usageOk = false;
  }
  let cleared = false;
  if (usageOk) {
    // At most statusWaitMs in all: each status request only gets what is left.
    const deadline = ctx.now() + ctx.statusWaitMs;
    for (;;) {
      const remaining = deadline - ctx.now();
      if (remaining <= 0 || interrupted()) break;
      const reasons = await readStatusReasons(ctx, config, { timeoutMs: remaining });
      if (reasons?.has(id) && reasons.get(id) == null) {
        cleared = true;
        break;
      }
      if (ctx.now() >= deadline || interrupted()) break;
      await ctx.sleep(Math.min(ctx.statusPollMs, Math.max(0, deadline - ctx.now())));
    }
  }
  if (usageOk && cleared) return { code: RELOGIN_EXIT.RECOVERED, message: `Recovered: ${id}` };
  return {
    code: RELOGIN_EXIT.SAVED_UNVERIFIED,
    message: 'Saved and reloaded, but the account could not be confirmed as working yet.',
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runCheck(ctx, options) {
  const { config } = await readConfigSnapshot(ctx);
  const row = targetRow(config, options.id);
  const claude = await resolveClaude(ctx);
  const email = prefillEmail(row, claude);
  ctx.write(`account: ${row.id}\n`);
  ctx.write('state: not checked (--check does not ask the server)\n');
  ctx.write(`temporary folder parent: ${reloginRoot(ctx)}\n`);
  ctx.write('temporary Keychain item: "Claude Code-credentials-" + the first 8 hex digits of the sha256 '
    + 'of a new random folder chosen at each run\n');
  ctx.write(`email prefill: ${email ? 'yes' : 'no'}\n`);
  ctx.write(`claude: ${claude.path || '(not found)'} (version ${claude.version || 'unknown'})\n`);
  ctx.write(`verified version: ${claude.entry ? 'yes' : 'no'}\n`);
  return RELOGIN_EXIT.RECOVERED;
}

async function runList(ctx, options) {
  const { config } = await readConfigSnapshot(ctx);
  const reasons = await readStatusReasons(ctx, config);
  if (!reasons) {
    ctx.write('The server could not be reached, so expired accounts cannot be listed. '
      + 'Run claude-rotator relogin <id> --force for the account you want to sign in again.\n');
    return RELOGIN_EXIT.REFUSED;
  }
  const eligible = new Map(config.accounts
    .filter(account => account?.id && account.id !== CURRENT_ACCOUNT_ID && account.credentialSource == null)
    .map(account => [account.id, account]));
  const rows = [];
  for (const [id, reason] of reasons) {
    if (!eligible.has(id)) continue;
    const tier = reloginTier(reason);
    if (tier === RELOGIN_TIERS.NORMAL) continue;
    rows.push({ id, tier, command: reloginCommandFor(id, tier) });
  }
  if (rows.length === 0) {
    ctx.write('No account needs a new login.\n');
    return RELOGIN_EXIT.REFUSED;
  }
  for (const row of rows) ctx.write(`${row.id}\t${row.tier}\tnext: ${row.command}\n`);
  const certain = rows.filter(row => row.tier === RELOGIN_TIERS.CERTAIN);
  if (certain.length !== 1 || !ctx.interactive) return RELOGIN_EXIT.REFUSED;

  const id = certain[0].id;
  const name = eligible.get(id)?.name;
  return runForAccount(ctx, { ...options, id }, {
    listPrompt: `Open the sign-in screen for ${id}${isNonEmptyString(name) ? ` (${name})` : ''}?`,
  });
}

async function runForAccount(ctx, options, { listPrompt = null } = {}) {
  const id = options.id;
  // Step 0: refusals that need only reading.
  const initial = await readConfigSnapshot(ctx);
  const initialRow = targetRow(initial.config, id);
  const claude = await resolveClaude(ctx);
  assertVerifiedClaude(ctx, claude);
  const settings = await settingsLiveMode(ctx);
  const server = await readServerMode(ctx, initial.config);
  const everydayBefore = await everydayLoginSnapshot(ctx, claude);
  const mode = decideCredentialMode({
    server,
    settingsLive: settings.live,
    cliReference: everydayCredentialReference({ platform: ctx.platform, home: ctx.home }),
    everydayUuid: everydayBefore.accountUuid,
    targetUuid: initialRow.accountUuid,
  });
  if (mode.action === 'refuse') throw new ReloginStop(mode.message);

  // Steps 1-3: private parent, single-run lock, snapshot under the lock. From
  // here until the lock is released, signals are caught (see createSignalGuard).
  await mkdir(ctx.dataDir, { recursive: true, mode: 0o700 });
  await preparePrivateDirectory(ctx, reloginRoot(ctx));
  const guard = createSignalGuard(ctx);
  let release = null;
  const progress = { childExited: false, everydayChanged: false, saved: 'no', run: null, cleanupProblems: [] };
  let outcome;
  try {
    release = await acquireRunLock(ctx, options.timeoutMs);
    outcome = await lockedRelogin(ctx, options, {
      id, listPrompt, initial, initialRow, claude, mode, guard, progress, everydayBefore,
    });
  } catch (caught) {
    outcome = caught instanceof ReloginStop
      ? { code: caught.exitCode, message: caught.message }
      : { code: RELOGIN_EXIT.REFUSED, message: `stopped (${errorKind(caught)})` };
  }
  try {
    // The everyday login is compared on every way out once the child has ended:
    // a change outranks every other result.
    if (progress.childExited) {
      const after = await everydayLoginSnapshot(ctx, claude).catch(() => null);
      const comparison = after
        ? compareEverydayLogin(everydayBefore, after)
        : { changed: false, comparable: false };
      if (after) ctx.write(`${everydayReferenceLine(everydayBefore, after)}\n`);
      if (!comparison.comparable) {
        ctx.write('note: the everyday login could not be compared before and after (it could not be read).\n');
      }
      if (comparison.changed || progress.everydayChanged) {
        ctx.error(`relogin: ${outcome.message}\n`);
        ctx.error('relogin: the everyday Claude Code login may have changed. Nothing was changed back automatically.\n');
        ctx.write(`saved: ${progress.saved}\n`);
        outcome = { code: RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, message: null };
      }
    }
    if (outcome.message != null) {
      if (outcome.code === RELOGIN_EXIT.RECOVERED) ctx.write(`${outcome.message}\n`);
      else ctx.error(`relogin: ${outcome.message}\n`);
    }
  } finally {
    const problems = [
      ...progress.cleanupProblems,
      ...(await cleanupRun(ctx, progress.run).catch(() => ['cleanup failed'])),
    ];
    for (const problem of problems) ctx.error(`relogin: cleanup: ${problem}\n`);
    if (release) await release();
    guard.dispose();
  }
  return outcome.code;
}

const INTERRUPTED = 'interrupted; nothing was saved';

/** Everything that happens while the lock is held. Returns { code, message }. */
async function lockedRelogin(ctx, options, {
  id, listPrompt, initial, initialRow, claude, mode, guard, progress, everydayBefore,
}) {
  const stopIfInterrupted = () => {
    if (guard.interrupted()) throw new ReloginStop(INTERRUPTED, RELOGIN_EXIT.ABORTED);
  };
  const locked = await readConfigSnapshot(ctx);
  const row = targetRow(locked.config, id);
  // The mode was judged against the server and row read before the lock. If
  // either changed since, that judgement does not hold for this config.
  if (
    serverEndpoint(locked.config) !== serverEndpoint(initial.config)
    || !sameTargetIdentity(row, initialRow)
  ) {
    throw new ReloginStop('config.json changed while relogin was checking it. Run relogin again.');
  }
  const s0 = rowSnapshot(row);
  const h0 = locked.hash;

  // Step 5: state tier and the one confirmation before the browser.
  const reasons = await readStatusReasons(ctx, locked.config);
  const tier = reasons && reasons.has(id) ? reloginTier(reasons.get(id)) : RELOGIN_TIERS.UNKNOWN;
  const lines = [];
  if (tier === RELOGIN_TIERS.PROBABLE) lines.push(`${id} may not be signed out.`);
  if (tier === RELOGIN_TIERS.TEMPORARY || tier === RELOGIN_TIERS.NORMAL || tier === RELOGIN_TIERS.UNKNOWN) {
    if (!options.force) {
      throw new ReloginStop(
        `${id} is not known to need a new login (state: ${tier}). Use --force to sign in again anyway.`,
      );
    }
    lines.push(
      `${id} is in state "${tier}". Signing in again replaces its credential: sessions tied to ${id} `
      + 'are moved to other accounts, and the server reload can also release other old session ties.',
    );
  }
  if (mode.action === 'confirm') lines.push(...mode.warnings);
  stopIfInterrupted();
  if (listPrompt || lines.length > 0) {
    for (const line of lines) ctx.write(`${line}\n`);
    if (!ctx.interactive) throw new ReloginStop('a confirmation is needed, but this is not a terminal');
    const question = listPrompt || 'Continue?';
    let agreed = false;
    try {
      agreed = await ctx.confirm(`${question} [y/N] `, { signal: guard.abortSignal });
    } catch {
      agreed = false;
    }
    if (!agreed || guard.interrupted()) throw new ReloginStop('cancelled', RELOGIN_EXIT.ABORTED);
  }

  // Step 7: left-overs of earlier killed runs.
  progress.cleanupProblems = await cleanupStaleRuns(ctx);
  stopIfInterrupted();

  // Run folder and temporary Keychain item name.
  const runDir = await createRunDirectory(ctx, id);
  const service = claudeKeychainServiceName(runDir);
  let nameProblem = null;
  try {
    assertTemporaryService(service);
    if (ctx.platform === 'darwin') {
      const existing = await keychainFind(ctx, service).catch(() => null);
      if (!existing) nameProblem = 'the Keychain could not be checked';
      else if (existing.found) nameProblem = 'a Keychain item with the temporary name already exists';
    }
  } catch {
    nameProblem = 'the temporary Keychain item name is not a relogin name';
  }
  if (nameProblem) {
    // The folder was just made and is empty; the Keychain item is not ours.
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
    throw new ReloginStop(nameProblem);
  }
  progress.run = { runDir, service, childStartedAt: null };
  const startedAt = ctx.now();
  await writeOwner(runDir, { pid: ctx.pid, startedAt, service, timeoutMs: options.timeoutMs });
  await prepareChildDirectories(runDir, ctx.platform);
  stopIfInterrupted();

  // The official sign-in.
  const email = prefillEmail(row, claude);
  const args = ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])];
  progress.run.childStartedAt = ctx.now();
  const child = await runLoginChild(ctx, {
    command: claude.path, args, runDir, timeoutMs: options.timeoutMs, guard,
  });
  progress.childExited = true;
  if (child.aborted || child.timedOut || guard.interrupted()) {
    throw new ReloginStop(child.timedOut ? 'timed out waiting for the sign-in' : 'cancelled', RELOGIN_EXIT.ABORTED);
  }
  if (child.code !== 0) throw new ReloginStop('claude auth login did not finish successfully');
  // Compared right after the child as well, so nothing is saved after a change.
  const afterChild = await everydayLoginSnapshot(ctx, claude).catch(() => null);
  if (afterChild && compareEverydayLogin(everydayBefore, afterChild).changed) {
    progress.everydayChanged = true;
    throw new ReloginStop('stopped before saving', RELOGIN_EXIT.NORMAL_LOGIN_CHANGED);
  }

  // Import the new credential and check whose it is.
  const secret = await importCredential(ctx, progress.run);
  if (!secret.refreshToken) throw new ReloginStop('the new login has no refresh token');
  stopIfInterrupted();
  let profile;
  try {
    profile = await ctx.fetchProfile(secret.accessToken);
  } catch (caught) {
    const status = String(caught?.message || '').match(/\((\d{3})\)/)?.[1];
    throw new ReloginStop(`the profile of the new login could not be read${status ? ` (HTTP ${status})` : ''}`);
  }
  stopIfInterrupted();
  if (!isNonEmptyString(profile?.accountUuid)) throw new ReloginStop('the profile of the new login has no account id');
  if (isNonEmptyString(s0.accountUuid)) {
    if (profile.accountUuid !== s0.accountUuid) {
      throw new ReloginStop(`expected: ${id} / actual: a different account. Nothing was saved.`, RELOGIN_EXIT.IDENTITY_MISMATCH);
    }
  } else if (!options.verifyByEmail) {
    throw new ReloginStop(`${id} has no recorded account id. Use --verify-by-email to match it by email instead.`);
  } else if (
    !isNonEmptyString(s0.name)
    || !isNonEmptyString(profile.email)
    || s0.name.toLowerCase() !== profile.email.toLowerCase()
  ) {
    throw new ReloginStop(`expected: ${id} / actual: a different account. Nothing was saved.`, RELOGIN_EXIT.IDENTITY_MISMATCH);
  }
  const duplicate = locked.config.accounts.find(account => (
    account?.id !== id && isNonEmptyString(account?.accountUuid) && account.accountUuid === profile.accountUuid
  ));
  if (duplicate) throw new ReloginStop(`this Claude account is already registered as ${duplicate.id}`);
  if (ctx.interactive) {
    const organization = profile.organizationName
      ? `${profile.organizationName}${profile.organizationType ? ` (${profile.organizationType})` : ''}`
      : 'unknown';
    ctx.write(`Saving to: ${id} / ${s0.name ?? ''} / organization: ${organization}\n`);
  }
  stopIfInterrupted();

  // Save (a signal now waits until the save has finished), reload and check recovery.
  try {
    await saveCredential(ctx, { id, snapshot: s0, h0, secret, profileUuid: profile.accountUuid });
  } catch (caught) {
    if (caught instanceof ReloginStop && caught.exitCode === RELOGIN_EXIT.PARTIAL_WRITE) progress.saved = 'unknown';
    throw caught;
  }
  progress.saved = 'yes';
  if (guard.interrupted()) {
    return {
      code: RELOGIN_EXIT.SAVED_NOT_RELOADED,
      message: 'Saved, but interrupted before the reload, so it is not in effect yet.',
    };
  }
  return reloadAndVerify(ctx, locked.config, id, { interrupted: guard.interrupted });
}

function serverEndpoint(config) {
  try {
    return proxyBaseUrl(config);
  } catch {
    return null;
  }
}

function sameTargetIdentity(a, b) {
  return ['id', 'accountUuid', 'type', 'credentialSource'].every(key => (a?.[key] ?? null) === (b?.[key] ?? null));
}

// ---------------------------------------------------------------------------
// Defaults and small helpers
// ---------------------------------------------------------------------------

async function defaultConfirm(question, { signal } = {}) {
  if (signal?.aborted) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise(resolveAnswer => {
      // Ctrl-C at the prompt, a closed input or a caught signal all mean "no".
      rl.once('SIGINT', () => resolveAnswer(false));
      rl.once('close', () => resolveAnswer(false));
      signal?.addEventListener('abort', () => resolveAnswer(false), { once: true });
      rl.question(question).then(
        answer => resolveAnswer(/^y(es)?$/i.test(answer.trim())),
        () => resolveAnswer(false),
      );
    });
  } finally {
    rl.close();
  }
}

async function defaultClaudeVersion(path) {
  const { stdout } = await execFileAsync(path, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  return stdout;
}

async function defaultAuthStatus(path, ctx) {
  const environment = {};
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG']) {
    if (isNonEmptyString(ctx.env[name])) environment[name] = ctx.env[name];
  }
  const { stdout } = await execFileAsync(path, ['auth', 'status'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: environment,
  });
  return stdout;
}

function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (caught) {
    return caught?.code === 'EPERM';
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function errorKind(error) {
  if (error?.code && /^[A-Z_]+$/.test(String(error.code))) return String(error.code);
  return error?.name || 'Error';
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}
