import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { AccountUrgency, URGENCY_THRESHOLD } from './account-urgency.js';
import { fetchProfile as defaultFetchProfile, fetchUsage as defaultFetchUsage } from './oauth.js';
import { applyUsagePayload, emptyQuota, scopeMatchesModelFamily } from './quota.js';
import { detectProxyEnv, loadSeatLanes, QUARANTINE_PATTERN, QUARANTINE_PREFIX } from './seat-swap-config.js';
import { asciiJson, fail, json, METADATA_MAX_BYTES, object, safeError } from './seat-swap-safety.js';
import { inTestContext, MacOSStore, MemoryStore } from './seat-swap-store.js';

// The official client refreshes its own lane credential at about its expiry.
// A switch that overwrites the lane inside that window could drop the
// refreshed value, so with acceptRefresh the outgoing lane credential must have
// more than this much life left (the store comparison cannot close the last
// gap alone).
export const OUTGOING_REFRESH_GUARD_MS = 3_600_000;
// Attempts to replace `oauthAccount` when the official client rewrites other
// fields of the display file between our read and our rename.
const METADATA_ATTEMPTS = 3;
const LOG_MAX_LINES = 2000;
// The display file lock is the official client's: a directory next to the
// file whose modification time its holder refreshes. It is never taken over
// here, only waited for.
const DISPLAY_LOCK_REFRESH_MS = 1000;
const DISPLAY_LOCK_WAIT_MS = 100;
const DISPLAY_LOCK_ATTEMPTS = 50;
// A display file lock older than this is reported as stale by `status` (the
// official client treats a lock as stale after the same time). It is never
// removed automatically: a stale lock can be taken over by the official
// client at any moment, and an empty lock directory cannot be told apart
// from its replacement before it is removed.
const DISPLAY_LOCK_STALE_MS = 10_000;
const WEEK_MS = 7 * 24 * 3_600_000;
// Attribute reads during the watch are retried this many times on a Keychain
// failure before the switch stops.
const WATCH_READ_ATTEMPTS = 3;
const WATCH_RETRY_MS = 250;
const HOUR_MS = 3_600_000;
const MAX_SWITCH_HISTORY = 16;

export const STAGES = Object.freeze(['import-read', 'import-vault', 'import-commit',
  'backup-outgoing', 'compare-lane', 'write-lane', 'verify-lane', 'write-metadata',
  'watch-lane', 'quarantine', 'review-ledger', 'commit-ledger', 'resolve', 'finish']);
export const COMMANDS = Object.freeze(['status', 'import', 'switch', 'next', 'resolve']);

// The lane Keychain item is a JSON object. Only its `claudeAiOauth` member is
// this tool's business: it is the only part that is compared, moved, accepted
// as a refresh and kept in the vault. Every other member stays in the lane
// with whatever value it has when the lane is written.
function credential(raw) {
  const parsed = json(raw);
  if (!object(parsed) || !object(parsed.claudeAiOauth)) fail('OPERATION_FAILED');
  return { parsed, oauth: parsed.claudeAiOauth };
}

function tryCredential(raw) {
  if (typeof raw !== 'string') return null;
  try { return credential(raw); } catch { return null; }
}

function laneWith(raw, oauth) {
  const { parsed } = credential(raw);
  return asciiJson({ ...parsed, claudeAiOauth: oauth });
}

function tokens(oauth) {
  if (!object(oauth) || typeof oauth.accessToken !== 'string' || !oauth.accessToken
    || typeof oauth.refreshToken !== 'string' || !oauth.refreshToken || !Number.isSafeInteger(oauth.expiresAt)) fail('EXPIRY_UNSAFE');
  return oauth;
}

function expiry(oauth, now, margin, { allowExpiredAccess = false } = {}) {
  const data = tokens(oauth);
  if (!allowExpiredAccess && data.expiresAt <= now + margin) fail('EXPIRY_UNSAFE');
}

// A credential that carries an overflow marker is split across more than one
// item. Only the single main item is moved, so it refuses instead of moving
// half of it.
function overflowed({ parsed, oauth }) {
  return parsed.keychainOverflow != null || oauth.keychainOverflow != null;
}

function refuseOverflow(raw) {
  if (overflowed(credential(raw))) fail('OVERFLOW_UNSUPPORTED');
}

// A later generation of the same stored account: a different access token
// that expires later, the fields a refresh does not change, and no token that
// is stored for another account. The server is asked separately (`ownership`).
function acceptableRefresh(next, baseline, others) {
  try {
    if (next.keychainOverflow != null) return false;
    const after = tokens(next);
    const before = tokens(baseline);
    return after.accessToken !== before.accessToken && after.expiresAt > before.expiresAt
      && ['subscriptionType', 'rateLimitTier', 'scopes'].every(key => after[key] === undefined || before[key] === undefined
        || isDeepStrictEqual(after[key], before[key]))
      && !others.some(other => other.accessToken === after.accessToken || other.refreshToken === after.refreshToken);
  } catch { return false; }
}

// A stable identifier (account UUID or e-mail) must be present on both sides
// and equal; one present on only one side, or different, is a mismatch. The
// display name is compared only when both sides have it.
export function sameIdentity(left, right) {
  if (!object(left) || !object(right)) return false;
  const stable = ['accountUuid', 'emailAddress'];
  for (const key of stable) {
    if ((typeof left[key] === 'string' || typeof right[key] === 'string') && left[key] !== right[key]) return false;
  }
  if (!stable.some(key => typeof left[key] === 'string' && typeof right[key] === 'string')) return false;
  return !(typeof left.displayName === 'string' && typeof right.displayName === 'string') || left.displayName === right.displayName;
}

// Whose account a token belongs to, asked of the server with the token itself:
// 'match', 'mismatch' (the server named another account) or 'unavailable'
// (no answer, or an answer without an identity). The account UUID decides when
// both sides have one; otherwise the e-mail. Nothing of the answer is kept.
async function ownership(oauth, account, fetchProfile) {
  let profile;
  try { profile = await fetchProfile(tokens(oauth).accessToken); } catch (error) {
    if (safeError(error).code === 'TEST_CONTEXT') throw error;
    return 'unavailable';
  }
  if (!object(profile) || !object(account)) return 'unavailable';
  if (typeof profile.accountUuid === 'string' && profile.accountUuid && typeof account.accountUuid === 'string') {
    return profile.accountUuid === account.accountUuid ? 'match' : 'mismatch';
  }
  if (typeof profile.email === 'string' && profile.email !== '' && typeof account.emailAddress === 'string') {
    return profile.email.toLowerCase() === account.emailAddress.toLowerCase() ? 'match' : 'mismatch';
  }
  return 'unavailable';
}

function later(left, right) {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) return Number(left) > Number(right);
  return left > right;
}

function display(raw) {
  const data = json(raw);
  if (!object(data) || !object(data.oauthAccount)) fail('OPERATION_FAILED');
  return data;
}

function vault(raw) {
  const data = json(raw);
  if (!object(data) || !object(data.claudeAiOauth) || !object(data.oauthAccount)) fail('OPERATION_FAILED');
  return data;
}

const vaultPayload = (oauth, oauthAccount) => asciiJson({ claudeAiOauth: oauth, oauthAccount });

async function attributes(store, service) {
  const result = await store.attributes(service);
  if (!object(result) || typeof result.exists !== 'boolean'
    || (result.exists ? typeof result.updatedAt !== 'string' || !/^[0-9TZ:.+-]{1,32}$/.test(result.updatedAt) : result.updatedAt !== null)) fail('OPERATION_FAILED');
  return { exists: result.exists, updatedAt: result.updatedAt };
}

async function stableRead(store, service, allowChange = false) {
  const before = await attributes(store, service);
  if (!before.exists) {
    if (allowChange) return { value: null, updatedAt: null, changed: true };
    fail('MISSING_ITEM');
  }
  let value;
  try { value = await store.read(service); } catch (error) {
    if (allowChange && safeError(error).code === 'MISSING_ITEM') return { value: null, updatedAt: null, changed: true };
    throw error;
  }
  const after = await attributes(store, service);
  if (typeof value !== 'string' || value.length > 1024 * 1024) fail('OPERATION_FAILED');
  const changed = before.updatedAt !== after.updatedAt || !after.exists;
  if (changed && !allowChange) fail('LANE_CONFLICT');
  return { value, updatedAt: after.updatedAt, changed };
}

function emptyLedger(config) {
  return { version: 1, laneService: config.lane.service, laneAccount: config.initialAccount,
    updatedAt: null, reviewRequired: false, accounts: {}, quarantines: [], usage: {}, switches: [] };
}

// When the last switches of a lane happened (newest last), for the watch's
// minimum stay and hourly cap. Times only.
function switchHistory(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SWITCH_HISTORY || !value.every(Number.isSafeInteger)) fail('HUMAN_REVIEW');
  return [...value];
}

const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// The usage last observed for an account, kept so that an account whose
// stored access token has expired can still be judged by it.
function savedQuota(quota) {
  if (!object(quota)) return null;
  return {
    unified7d: finite(quota.unified7d), unified7dReset: finite(quota.unified7dReset),
    unified5h: finite(quota.unified5h), unified5hReset: finite(quota.unified5hReset),
    weeklyScoped: Array.isArray(quota.weeklyScoped) ? quota.weeklyScoped.slice(0, 16).filter(object).map(limit => ({
      key: typeof limit.key === 'string' ? limit.key.slice(0, 64) : 'scoped',
      label: typeof limit.label === 'string' ? limit.label.slice(0, 64) : 'scoped',
      utilization: finite(limit.utilization), resetAt: finite(limit.resetAt),
    })) : [],
  };
}

/**
 * The ledger as one lane sees it: `laneAccount`, `owner: "lane" | "vault:…"`
 * and the review flags of that lane. The single-lane form keeps this shape on
 * disk (version 1). With `lanes`, the file is one shared ledger (version 2)
 * and an account held by another lane appears here as being in its vault;
 * `busyAccounts` keeps it out of this lane.
 */
async function readLedger(config) {
  if (config.multi) return laneView(config, await readShared(config));
  const raw = await config.files.readText(config.ledgerPath, { optional: true, privateFile: true });
  if (raw === null) return null;
  return singleLedger(config, json(raw));
}

async function writeLedger(config, ledger) {
  if (!config.multi) return config.files.atomicWrite(config.ledgerPath, JSON.stringify(ledger));
  // Only called under the state lock, so nothing else changes the file in between.
  const shared = await readShared(config) ?? { version: 2, accounts: {}, lanes: {}, quarantines: [], usage: {} };
  const laneId = config.laneId;
  const needsReview = [];
  for (const [id, entry] of Object.entries(ledger.accounts)) {
    const before = shared.accounts[id]?.owner;
    const elsewhere = typeof before === 'string' && before.startsWith('lane:') && before !== `lane:${laneId}`;
    shared.accounts[id] = { owner: entry.owner === 'lane' ? `lane:${laneId}` : elsewhere ? before : entry.owner,
      generation: entry.generation, sourceConsumed: true, sourceOwner: 'source-consumed',
      sourceService: entry.sourceService, vaultService: entry.vaultService };
    if (ledger.usage[id]) shared.usage[id] = ledger.usage[id];
    else delete shared.usage[id];
    // A review mark of this lane never lands on an account another lane is
    // using: that lane would otherwise be blocked by this lane's stop.
    if (entry.needsReview && !elsewhere) needsReview.push(id);
  }
  shared.lanes[laneId] = { laneService: ledger.laneService, laneAccount: ledger.laneAccount, updatedAt: ledger.updatedAt,
    reviewRequired: ledger.reviewRequired, switches: ledger.switches, needsReview };
  // Quarantine records are only ever added. A lane's first save starts from
  // an empty list, so the shared list is kept and new records are appended.
  shared.quarantines = [...shared.quarantines,
    ...ledger.quarantines.filter(entry => !shared.quarantines.some(kept => kept.service === entry.service))];
  // The result is checked like a ledger that is read: one account per lane,
  // no account in two lanes. A violation is never written.
  await config.files.atomicWrite(config.ledgerPath, JSON.stringify(sharedLedger(config, shared)));
}

async function readShared(config) {
  const raw = await config.files.readText(config.ledgerPath, { optional: true, privateFile: true });
  if (raw === null) return null;
  const data = json(raw);
  if (object(data) && data.version === 1) return migrateLedger(config, data);
  return sharedLedger(config, data);
}

/**
 * A single-lane ledger read with a `lanes` configuration becomes the entry of
 * the lane with the same Keychain item. Only names, counters and times are
 * moved; it is written in the shared form the next time the ledger is saved.
 * An unfinished single-lane journal must be resolved first.
 */
async function migrateLedger(config, data) {
  const lane = config.siblings.find(sibling => sibling.laneService === data.laneService);
  if (!lane) fail('HUMAN_REVIEW');
  const legacy = await config.files.readText(config.legacyJournalPath, { optional: true, privateFile: true });
  if (legacy !== null && json(legacy)?.complete !== true) fail('HUMAN_REVIEW');
  const accounts = object(data.accounts) ? data.accounts : {};
  const shared = { version: 2, accounts: {}, quarantines: data.quarantines, usage: data.usage ?? {},
    lanes: { [lane.laneId]: { laneService: data.laneService, laneAccount: data.laneAccount, updatedAt: data.updatedAt,
      reviewRequired: data.reviewRequired, switches: data.switches,
      needsReview: Object.keys(accounts).filter(id => object(accounts[id]) && accounts[id].needsReview === true) } } };
  for (const [id, entry] of Object.entries(accounts)) {
    if (!object(entry)) fail('HUMAN_REVIEW');
    shared.accounts[id] = { owner: entry.owner === 'lane' ? `lane:${lane.laneId}` : entry.owner, generation: entry.generation,
      sourceConsumed: entry.sourceConsumed, sourceOwner: entry.sourceOwner, sourceService: entry.sourceService, vaultService: entry.vaultService };
  }
  return sharedLedger(config, shared);
}

function sharedLedger(config, data) {
  if (!object(data) || data.version !== 2 || !object(data.accounts) || !object(data.lanes)
    || !Array.isArray(data.quarantines) || !object(data.usage)) fail('HUMAN_REVIEW');
  const lanes = new Map(config.siblings.map(sibling => [sibling.laneId, sibling]));
  const result = { version: 2, accounts: {}, lanes: {}, quarantines: [], usage: {} };
  for (const [id, entry] of Object.entries(data.accounts)) {
    const account = Object.hasOwn(config.allAccounts, id) ? config.allAccounts[id] : null;
    if (!account || !object(entry) || typeof entry.owner !== 'string'
      || !(entry.owner === `vault:${account.vaultService}` || (entry.owner.startsWith('lane:') && lanes.has(entry.owner.slice(5))))
      || !Number.isSafeInteger(entry.generation) || entry.generation < 1 || entry.sourceConsumed !== true
      || entry.sourceOwner !== 'source-consumed' || entry.sourceService !== account.sourceService
      || entry.vaultService !== account.vaultService) fail('HUMAN_REVIEW');
    result.accounts[id] = { owner: entry.owner, generation: entry.generation, sourceConsumed: true,
      sourceOwner: 'source-consumed', sourceService: account.sourceService, vaultService: account.vaultService };
  }
  for (const [laneId, entry] of Object.entries(data.lanes)) {
    const lane = lanes.get(laneId);
    if (!lane || !object(entry) || entry.laneService !== lane.laneService || typeof entry.reviewRequired !== 'boolean'
      || typeof entry.updatedAt !== 'string' || !/^[0-9TZ:.+-]{1,32}$/.test(entry.updatedAt)
      || !lane.accountIds.includes(entry.laneAccount) || result.accounts[entry.laneAccount]?.owner !== `lane:${laneId}`
      || !Array.isArray(entry.needsReview) || entry.needsReview.some(id => typeof id !== 'string' || !Object.hasOwn(result.accounts, id))) fail('HUMAN_REVIEW');
    result.lanes[laneId] = { laneService: entry.laneService, laneAccount: entry.laneAccount, updatedAt: entry.updatedAt,
      reviewRequired: entry.reviewRequired, needsReview: [...new Set(entry.needsReview)], switches: switchHistory(entry.switches) };
  }
  // An account is in at most one lane, and only in the lane that names it.
  for (const [id, entry] of Object.entries(result.accounts)) {
    if (entry.owner.startsWith('lane:') && result.lanes[entry.owner.slice(5)]?.laneAccount !== id) fail('HUMAN_REVIEW');
  }
  result.quarantines = quarantineList(data.quarantines);
  for (const [id, entry] of Object.entries(data.usage)) {
    if (!Object.hasOwn(result.accounts, id) || !object(entry) || !Number.isSafeInteger(entry.observedAt)) fail('HUMAN_REVIEW');
    result.usage[id] = { observedAt: entry.observedAt, quota: savedQuota(entry.quota) };
  }
  return result;
}

function laneView(config, shared) {
  const entry = shared?.lanes[config.laneId];
  if (!entry) return null;
  const view = { version: 1, laneService: entry.laneService, laneAccount: entry.laneAccount, updatedAt: entry.updatedAt,
    reviewRequired: entry.reviewRequired, accounts: {}, quarantines: shared.quarantines.map(item => ({ ...item })),
    usage: {}, switches: [...entry.switches] };
  for (const id of Object.keys(config.accounts)) {
    const account = shared.accounts[id];
    if (!account) continue;
    view.accounts[id] = { owner: account.owner === `lane:${config.laneId}` ? 'lane' : `vault:${account.vaultService}`,
      generation: account.generation, sourceConsumed: true, sourceOwner: 'source-consumed',
      needsReview: entry.needsReview.includes(id), sourceService: account.sourceService, vaultService: account.vaultService };
    if (shared.usage[id]) view.usage[id] = { ...shared.usage[id] };
  }
  return view;
}

/**
 * Accounts this lane must not take: each other lane's account, the accounts
 * that lane has marked for review, the starting account of a lane that was
 * never imported (it is still in that lane), and the account named by an
 * unfinished operation of another lane. An unreadable journal of another
 * lane makes all of that lane's accounts busy. Read under the state lock
 * before a lane is written, so two lanes never take the same account.
 */
async function busyAccounts(config) {
  const busy = new Set();
  if (!config.multi) return busy;
  const shared = await readShared(config);
  // This lane's own account is never busy because of another lane's marks.
  const own = shared?.lanes[config.laneId]?.laneAccount;
  for (const sibling of config.siblings) {
    if (sibling.laneId === config.laneId) continue;
    const entry = shared?.lanes[sibling.laneId];
    if (entry) {
      busy.add(entry.laneAccount);
      for (const id of entry.needsReview) if (id !== own) busy.add(id);
    } else busy.add(sibling.initialAccount);
    let journal = null;
    try {
      const raw = await config.files.readText(sibling.journalPath, { optional: true, privateFile: true });
      if (raw !== null) {
        journal = json(raw);
        if (!object(journal) || typeof journal.complete !== 'boolean' || journal.laneService !== sibling.laneService) fail('HUMAN_REVIEW');
      }
    } catch {
      for (const id of sibling.accountIds) busy.add(id);
      continue;
    }
    if (journal && journal.complete !== true && typeof journal.label === 'string') busy.add(journal.label);
  }
  return busy;
}

function quarantineList(entries) {
  return entries.map(entry => {
    if (!object(entry) || !QUARANTINE_PATTERN.test(entry.service) || !Number.isSafeInteger(entry.at)) fail('HUMAN_REVIEW');
    return { service: entry.service, at: entry.at };
  });
}

function singleLedger(config, data) {
  if (!object(data) || data.version !== 1 || data.laneService !== config.lane.service
    || !Object.hasOwn(config.accounts, data.laneAccount) || typeof data.reviewRequired !== 'boolean'
    || typeof data.updatedAt !== 'string' || !/^[0-9TZ:.+-]{1,32}$/.test(data.updatedAt)
    || !object(data.accounts) || !Array.isArray(data.quarantines)
    || (data.usage !== undefined && !object(data.usage))) fail('HUMAN_REVIEW');
  const result = { version: 1, laneService: data.laneService, laneAccount: data.laneAccount,
    updatedAt: data.updatedAt, reviewRequired: data.reviewRequired, accounts: {}, quarantines: [], usage: {},
    switches: switchHistory(data.switches) };
  for (const [id, entry] of Object.entries(data.accounts)) {
    const account = config.accounts[id];
    if (!Object.hasOwn(config.accounts, id) || !account || !object(entry) || !['lane', `vault:${account.vaultService}`].includes(entry.owner)
      || !Number.isSafeInteger(entry.generation) || entry.generation < 1 || entry.sourceConsumed !== true
      || entry.sourceOwner !== 'source-consumed' || typeof entry.needsReview !== 'boolean'
      || entry.sourceService !== account.sourceService || entry.vaultService !== account.vaultService) fail('HUMAN_REVIEW');
    result.accounts[id] = { owner: entry.owner, generation: entry.generation,
      sourceConsumed: true, sourceOwner: 'source-consumed', needsReview: entry.needsReview,
      sourceService: account.sourceService, vaultService: account.vaultService };
  }
  if (result.accounts[result.laneAccount]?.owner !== 'lane'
    || Object.values(result.accounts).filter(entry => entry.owner === 'lane').length !== 1) fail('HUMAN_REVIEW');
  result.quarantines = quarantineList(data.quarantines);
  for (const [id, entry] of Object.entries(data.usage || {})) {
    if (!Object.hasOwn(result.accounts, id) || !object(entry) || !Number.isSafeInteger(entry.observedAt)) fail('HUMAN_REVIEW');
    result.usage[id] = { observedAt: entry.observedAt, quota: savedQuota(entry.quota) };
  }
  return result;
}

async function readJournal(config) {
  const raw = await config.files.readText(config.journalPath, { optional: true, privateFile: true });
  if (raw === null) return null;
  const entry = json(raw);
  if (!object(entry) || typeof entry.complete !== 'boolean' || entry.laneService !== config.lane.service) fail('HUMAN_REVIEW');
  return entry;
}

async function pending(config) {
  const entry = await readJournal(config);
  if (entry !== null && entry.complete !== true) fail('HUMAN_REVIEW');
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

async function readLock(config) {
  const raw = await config.files.readText(config.lockPath, { optional: true });
  if (raw === null) return null;
  try {
    const entry = JSON.parse(raw);
    if (object(entry) && Number.isSafeInteger(entry.pid)) return { pid: entry.pid, alive: processAlive(entry.pid), raw };
  } catch {}
  return { pid: null, alive: null, raw };
}

const publicLock = held => (held ? { pid: held.pid, alive: held.alive } : null);

/**
 * Removes the state lock only when its process is gone, and only the lock
 * that was checked. The lock name is never vacated while it may be in use:
 * a separate reclaim lock (`seat.lock.reclaim`, O_EXCL) is taken first, so
 * only one reclaimer at a time looks at the lock; the lock is read again under
 * it and unlinked only if it still holds what was read and its process is
 * still gone. A normal acquirer cannot replace an existing lock (O_EXCL), so
 * nothing else can change it in between. A reclaim lock left behind stops
 * everything with LOCKED until a person removes it.
 */
async function removeDeadLock(config) {
  const { open, unlink } = config.files;
  const held = await readLock(config);
  if (held === null) return;
  if (held.alive !== false) fail('LOCKED');
  const reclaimPath = `${config.lockPath}.reclaim`;
  let handle;
  try {
    handle = await open(reclaimPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') fail('LOCKED');
    throw error;
  }
  try {
    try { await handle.writeFile(JSON.stringify({ pid: process.pid })); await handle.sync(); } finally { await handle.close(); }
    const again = await readLock(config);
    if (again === null) return;
    if (again.raw !== held.raw || again.alive !== false) fail('LOCKED');
    await unlink(config.lockPath);
  } finally {
    await unlink(reclaimPath).catch(() => {});
  }
}

async function lock(config, now) {
  const { fileInfo, open, readText, unlink } = config.files;
  await fileInfo(config.lockPath, { optional: true });
  let handle;
  try {
    handle = await open(config.lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') fail('LOCKED');
    throw error;
  }
  const content = JSON.stringify({ pid: process.pid, startedAt: now(), nonce: randomUUID() });
  try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
  // Stale locks are never stolen by switch or import; `resolve` removes one
  // only when its process is gone.
  return async () => {
    if (await readText(config.lockPath) !== content) fail('HUMAN_REVIEW');
    await unlink(config.lockPath);
  };
}

const displayLockPath = config => `${config.lane.metadataPath}.lock`;

/**
 * The display file lock the official client uses (a `.lock` directory beside
 * `.claude.json`, kept fresh by its holder). It is taken before the lane
 * credential is written and released after the display file is replaced, so a
 * failure to take it happens before anything is written. A lock held by
 * someone else, fresh or stale, is waited for and never taken over.
 *
 * The holder remembers the modification time it last set. `confirm` (called
 * by atomicWrite after the temporary file is ready and the file has been
 * compared, right before the rename) and `release` check that the lock is
 * still there with that time; a failed refresh, a missing lock or another
 * time means the lock is no longer ours: DISPLAY_LOCK_LOST, and the display
 * file is not written. A directory with another time is never removed.
 */
async function displayLock(config, { sleep, now }) {
  const path = displayLockPath(config);
  const { lockInfo, mkdir, rmdir, touch } = config.files;
  for (let attempt = 1; ; attempt++) {
    try { await mkdir(path); break; } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (attempt >= DISPLAY_LOCK_ATTEMPTS) fail('DISPLAY_LOCK_BUSY');
      await sleep(DISPLAY_LOCK_WAIT_MS);
    }
  }
  let mtime = null;
  let lost = false;
  let held = true;
  const refresh = async () => {
    await touch(path, new Date(now()));
    const info = await lockInfo(path);
    if (!info) fail('DISPLAY_LOCK_LOST');
    mtime = info.mtimeMs;
  };
  const mine = async () => {
    const info = await lockInfo(path);
    return info !== null && info.mtimeMs === mtime;
  };
  try { await refresh(); } catch {
    held = false;
    await rmdir(path).catch(() => {});
    fail('DISPLAY_LOCK_LOST');
  }
  let beat = Promise.resolve();
  const timer = setInterval(() => {
    beat = beat.then(async () => {
      if (!held || lost) return;
      try { if (await mine()) await refresh(); else lost = true; } catch { lost = true; }
    });
  }, DISPLAY_LOCK_REFRESH_MS);
  timer.unref?.();
  return {
    async confirm() {
      await beat;
      try {
        if (lost || !await mine()) lost = true;
        else await refresh();
      } catch { lost = true; }
      if (lost) fail('DISPLAY_LOCK_LOST');
    },
    async release({ quiet = false } = {}) {
      if (!held) return;
      held = false;
      clearInterval(timer);
      await beat;
      // A lock that still carries our time is ours to remove even after a
      // failed refresh; anything else is left alone.
      let ours = false;
      try { ours = await mine(); } catch {}
      if (ours) {
        await rmdir(path).catch(error => { if (error?.code !== 'ENOENT') throw error; });
        return;
      }
      if (!quiet) fail('DISPLAY_LOCK_LOST');
    },
  };
}


function planFor(command, auto) {
  if (command === 'import') return ['read-source-once', 'save-vault', 'consume-source'];
  if (command === 'next') return ['read-stored-credentials', 'fetch-usage', 'rank'];
  if (command === 'resolve') return ['read-lane', 'confirm-owner-with-server', 'save-vault', 'replace-display-if-needed', 'reset-ledger'];
  return [...(auto ? ['read-stored-credentials', 'fetch-usage', 'rank'] : []),
    'backup', 'compare', 'replace-lane', 'replace-display', 'observe', 'commit'];
}

const network = (injected, fallback) => {
  if (injected) return injected;
  return async (...args) => {
    if (inTestContext()) fail('TEST_CONTEXT');
    return fallback(...args);
  };
};

// A row for an account judged by its saved usage. No one uses an account
// while it sits in the vault, so the saved reading stands until its windows
// reset, and a window that has reset since counts as empty: a weekly window
// moves on by whole weeks, a five-hour window simply reads 0.
function lastKnownRow(id, saved, now, { modelFamily, fiveHourWindow }) {
  const source = saved?.quota;
  if (!source || !Number.isFinite(source.unified7d) || !Number.isFinite(source.unified7dReset)) return null;
  const quota = { ...source };
  if (quota.unified7dReset <= now) {
    quota.unified7d = 0;
    quota.unified7dReset += (Math.floor((now - quota.unified7dReset) / WEEK_MS) + 1) * WEEK_MS;
  }
  const fiveHour = Number.isFinite(quota.unified5h) && Number.isFinite(quota.unified5hReset) && quota.unified5hReset > now ? quota.unified5h : 0;
  const scoped = quota.weeklyScoped.filter(limit => Number.isFinite(limit.utilization) && Number.isFinite(limit.resetAt)
    && limit.resetAt > now && scopeMatchesModelFamily(limit, modelFamily, true));
  const remainingFraction = Math.max(0, Math.min(...[quota.unified7d, ...scoped.map(limit => limit.utilization)].map(used => URGENCY_THRESHOLD - used)));
  const exclusionReason = quota.unified7d >= URGENCY_THRESHOLD ? 'weekly-stop'
    : fiveHourWindow && fiveHour >= URGENCY_THRESHOLD ? 'five-hour-stop'
      : scoped.some(limit => limit.utilization >= URGENCY_THRESHOLD) ? 'scoped-weekly-stop' : null;
  return {
    accountId: id, eligible: exclusionReason === null, exclusionReason, recoveryOnly: false,
    peak: Math.max(quota.unified7d, fiveHourWindow ? fiveHour : 0, ...scoped.map(limit => limit.utilization)),
    weekly: { usedFraction: quota.unified7d, resetAt: quota.unified7dReset },
    ...(fiveHourWindow ? { fiveHour: { usedFraction: fiveHour, resetAt: fiveHour > 0 ? quota.unified5hReset : null } } : {}),
    remainingFraction, requiredPace: Math.max(0, URGENCY_THRESHOLD - quota.unified7d) / ((quota.unified7dReset - now) / 3_600_000),
  };
}

/**
 * Usage of every imported account through the existing usage endpoint, ranked
 * by the proxy's own order (account-urgency). An account whose stored access
 * token has expired is judged by the usage saved when it last left the lane,
 * until that weekly window resets. An account with no usable reading is never
 * proposed; one at or above the 99% line is excluded.
 */
async function propose({ config, ledger, store, now, fetchUsage, busy = new Set(), threshold = null }) {
  const { order, fiveHourWindow, modelFamily } = config.selection;
  const urgency = new AccountUrgency({ mode: 'shadow', now, order, fiveHourWindow });
  const ids = Object.keys(ledger.accounts).sort();
  const usage = {};
  const observed = {};
  const peaks = {};
  const rows = [];
  for (const id of ids) {
    // Another lane's account is neither read nor asked about.
    if (busy.has(id)) {
      usage[id] = 'other-lane';
      rows.push({ ...urgency.metrics(id, false, modelFamily, []), eligible: false, exclusionReason: 'other-lane' });
      continue;
    }
    let oauth = null;
    try {
      oauth = id === ledger.laneAccount
        ? credential((await stableRead(store, config.lane.service)).value).oauth
        : vault((await stableRead(store, config.accounts[id].vaultService)).value).claudeAiOauth;
      tokens(oauth);
    } catch (error) {
      if (safeError(error).code === 'KEYCHAIN_FAILED') throw error;
      oauth = null;
    }
    if (oauth && oauth.expiresAt > now() + 60_000) {
      try {
        const quota = applyUsagePayload(emptyQuota(), await fetchUsage(oauth.accessToken));
        urgency.observe(id, quota, 'poll');
        observed[id] = { observedAt: now(), quota: savedQuota(quota) };
        peaks[id] = peakOf(observed[id].quota, now(), config.selection);
        usage[id] = 'observed';
        rows.push(urgency.metrics(id, false, modelFamily, quota.weeklyScoped || []));
        continue;
      } catch (error) {
        if (safeError(error).code === 'TEST_CONTEXT') throw error;
        usage[id] = 'unavailable';
      }
    } else usage[id] = oauth ? 'access-expired' : 'unavailable';
    // The lane account is in use, so a saved reading never speaks for it.
    const saved = id === ledger.laneAccount ? null : lastKnownRow(id, ledger.usage?.[id], now(), { modelFamily, fiveHourWindow });
    if (saved) { usage[id] = 'last-known'; peaks[id] = saved.peak; rows.push(saved); }
    else rows.push(urgency.metrics(id, false, modelFamily, []));
  }
  // The watch's threshold also applies to the accounts it may move to.
  if (threshold !== null) {
    for (const row of rows) {
      if (row.eligible && Number.isFinite(peaks[row.accountId]) && peaks[row.accountId] >= threshold) {
        row.eligible = false; row.exclusionReason = 'threshold';
      }
    }
  }
  const ranked = urgency.rank(rows);
  const proposed = ranked[0]?.accountId ?? null;
  return {
    current: ledger.laneAccount, proposed, order: urgency.order, modelFamily: modelFamily ?? 'other', observed, peaks,
    switchNeeded: proposed !== null && proposed !== ledger.laneAccount,
    accounts: rows.map(row => ({ account: row.accountId, usage: usage[row.accountId],
      ...(usage[row.accountId] === 'last-known' ? { observedAt: ledger.usage[row.accountId].observedAt } : {}),
      eligible: row.eligible, exclusionReason: row.exclusionReason,
      weeklyUsed: row.weekly.usedFraction, weeklyResetAt: row.weekly.resetAt,
      ...(row.fiveHour ? { fiveHourUsed: row.fiveHour.usedFraction, fiveHourResetAt: row.fiveHour.resetAt } : {}) })),
  };
}

const publicProposal = ({ observed: _observed, peaks: _peaks, ...proposal }) => proposal;

const rounded = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

// The highest use among the windows that count: the common weekly window,
// the five-hour window (with selection.fiveHourWindow) and the weekly window
// of selection.modelFamily. Windows that have reset do not count.
function peakOf(quota, now, { fiveHourWindow, modelFamily }) {
  if (!quota || !Number.isFinite(quota.unified7d)) return null;
  const used = [quota.unified7d];
  if (fiveHourWindow && Number.isFinite(quota.unified5h) && Number.isFinite(quota.unified5hReset) && quota.unified5hReset > now) used.push(quota.unified5h);
  for (const limit of quota.weeklyScoped) {
    if (Number.isFinite(limit.utilization) && Number.isFinite(limit.resetAt) && limit.resetAt > now
      && scopeMatchesModelFamily(limit, modelFamily, true)) used.push(limit.utilization);
  }
  return Math.max(...used);
}

/**
 * What one watch cycle does for a lane: stay while the lane account is below
 * the threshold or its use cannot be read; otherwise move to the proposal,
 * unless the lane switched less than `minDwellMs` ago, has reached
 * `maxSwitchesPerHour`, or nothing can be proposed.
 */
function decide(proposal, ledger, policy, now) {
  const used = proposal.peaks[ledger.laneAccount] ?? null;
  const base = { from: ledger.laneAccount, used: rounded(used) };
  if (used === null) return { ...base, decision: 'usage-unavailable' };
  if (used < policy.threshold) return { ...base, decision: 'below-threshold' };
  const last = ledger.switches.at(-1);
  if (last !== undefined && now - last < policy.minDwellMs) return { ...base, decision: 'dwell' };
  if (ledger.switches.filter(at => now - at < HOUR_MS).length >= policy.maxSwitchesPerHour) return { ...base, decision: 'hourly-limit' };
  if (proposal.proposed === null || proposal.proposed === ledger.laneAccount) return { ...base, decision: 'no-candidate' };
  return { ...base, decision: 'switch', account: proposal.proposed };
}

/**
 * Seat swap: move per-account copies in and out of the official client's own
 * login (lane) instead of routing the client through the proxy. Everything is
 * refused unless the explicit config sets `authMode: "seat-swap"`. Without
 * `apply`, import, switch, next and resolve only return a plan: no store item
 * is created, no value is read and no file is written.
 */
export async function runSeatOperation({ configPath, env = process.env, command, label, apply = false, auto = false,
  laneId, watchCycle = false, storeFactory, now = Date.now, sleep = setTimeout, fs, testTiming, home, readSettings,
  fetchUsage, fetchProfile, signals = process } = {}) {
  try {
    // Injection points that loosen safety exist only for the in-memory store.
    if ((testTiming !== undefined || home !== undefined) && typeof storeFactory !== 'function') fail('INVALID_CONFIG');
    if (!COMMANDS.includes(command) || (command === 'switch' && auto === (label !== undefined))
      || (command !== 'switch' && auto) || (['status', 'next'].includes(command) && label !== undefined)
      || (['import', 'resolve'].includes(command) && label === undefined)
      || (laneId !== undefined && typeof laneId !== 'string')
      || (watchCycle && !(apply && (command === 'next' || auto)))) fail('INVALID_COMMAND');
    const lanes = await loadSeatLanes(configPath, env, { fs, home });
    if (laneId !== undefined && !lanes.some(lane => lane.laneId === laneId)) fail('INVALID_COMMAND');
    const options = { env, command, label, apply, auto, watchCycle, storeFactory, now, sleep, testTiming, readSettings,
      fetchUsage, fetchProfile, signals };
    // `status` without --lane describes every lane; everything else needs
    // one lane when there are several.
    if (laneId === undefined && lanes.length > 1) {
      if (command !== 'status') fail('LANE_REQUIRED');
      const results = [];
      for (const config of lanes) results.push({ laneId: config.laneId, ...await laneOperation(config, options) });
      return { status: 'lanes', lanes: results };
    }
    const config = laneId === undefined ? lanes[0] : lanes.find(lane => lane.laneId === laneId);
    const result = await laneOperation(config, options);
    return config.multi ? { laneId: config.laneId, ...result } : result;
  } catch (error) { throw safeError(error); }
}

async function laneOperation(config, { env, command, label, apply, auto, watchCycle, storeFactory, now, sleep, testTiming,
  readSettings, fetchUsage, fetchProfile, signals }) {
  try {
    const timing = { marginMs: config.marginMs, watchMs: config.watchMs, pollMs: config.pollMs, ...testTiming };
    if (![timing.marginMs, timing.watchMs, timing.pollMs].every(value => Number.isSafeInteger(value) && value > 0)
      || timing.pollMs > timing.watchMs || timing.watchMs >= timing.marginMs) fail('INVALID_CONFIG');
    const { readText, fileInfo, atomicWrite } = config.files;
    if (label !== undefined && !Object.hasOwn(config.accounts, label)) fail('INVALID_COMMAND');
    const usageRequest = network(fetchUsage, defaultFetchUsage);
    const profileRequest = network(fetchProfile, defaultFetchProfile);
    const readProxyEnv = () => detectProxyEnv(config.lane, env, readSettings ? { readFile: readSettings } : {});
    const proxyEnv = await readProxyEnv();
    const openStore = () => {
      const store = storeFactory ? storeFactory(config) : new MacOSStore(config);
      if (testTiming !== undefined && !(store instanceof MemoryStore)) fail('INVALID_CONFIG');
      return store;
    };

    if (command === 'status') return await status({ config, openStore, proxyEnv, now });
    const policy = watchCycle ? config.auto : null;
    if (watchCycle && !policy?.enabled) fail('DISABLED');

    if (command === 'resolve') {
      // Resolve is for a stopped state: it reads the ledger structure but not
      // its review flags, and an unfinished journal does not block it.
      const ledger = await readLedger(config);
      if (!ledger?.accounts[label]) fail('INITIAL_IMPORT_REQUIRED');
      if (!apply) return { status: 'planned', dryRun: true, command, label, steps: planFor(command), proxyEnv };
    } else {
      await pending(config);
      const ledger = await readLedger(config);
      if (ledger?.reviewRequired || Object.values(ledger?.accounts || {}).some(entry => entry.needsReview)) fail('HUMAN_REVIEW');
      if (!apply) {
        return { status: 'planned', dryRun: true, command, ...(label !== undefined ? { label } : {}),
          ...(auto ? { auto: true } : {}), steps: planFor(command, auto), proxyEnv };
      }
    }
    // With an override in the lane's settings.json or in the environment, the
    // official client still uses this lane's stored login for its own requests
    // (usage, profile, connectors), but inference goes through the override:
    // the proxy replaces the credential. That login is the person's own,
    // shared with the proxy, so moving another account into it would not
    // change the account used for inference; it would only overwrite the
    // person's login. Every command that writes, and `next`, refuses.
    if (proxyEnv.active) fail('PROXY_ENV_ACTIVE');
    const store = openStore();

    let ledger = await readLedger(config);
    let proposal = null;
    if (command === 'next') {
      if (!ledger) fail('INITIAL_IMPORT_REQUIRED');
      if (await fileInfo(config.lockPath, { optional: true })) fail('LOCKED');
      proposal = await propose({ config, ledger, store, now, fetchUsage: usageRequest, busy: await busyAccounts(config),
        threshold: policy?.threshold ?? null });
      await pending(config);
      if (!isDeepStrictEqual(ledger, await readLedger(config))) fail('LANE_CONFLICT');
      if (policy) {
        const decision = decide(proposal, ledger, policy, now());
        return { ...decision, status: decision.decision === 'switch' ? 'would-switch' : decision.decision, ...publicProposal(proposal) };
      }
      if (proposal.proposed === null) return { status: 'no-candidate', ...publicProposal(proposal) };
      return { status: 'proposal', ...publicProposal(proposal) };
    }

    // Only a lock whose process is gone is removed, and only by resolve.
    if (command === 'resolve') await removeDeadLock(config);
    const release = await lock(config, now);
    // An interrupt stops the operation at the next stage boundary or watch
    // interval: the lock is released and the journal is left unfinished.
    let interrupted = false;
    const onSignal = () => { interrupted = true; };
    signals.on?.('SIGINT', onSignal); signals.on?.('SIGTERM', onSignal);
    const stopIfInterrupted = () => { if (interrupted) fail('INTERRUPTED'); };
    let displayHold = null;
    try {
      if (command !== 'resolve') await pending(config);
      ledger = await readLedger(config);
      if (command !== 'resolve' && ledger?.reviewRequired) fail('HUMAN_REVIEW');
      // Checked again under the lock: an override may have appeared since.
      if ((await readProxyEnv()).active) fail('PROXY_ENV_ACTIVE');
      // Chosen under the lock, so two lanes can never pick the same account.
      const busy = await busyAccounts(config);
      let decision = null;
      if (auto) {
        if (!ledger) fail('INITIAL_IMPORT_REQUIRED');
        proposal = await propose({ config, ledger, store, now, fetchUsage: usageRequest, busy, threshold: policy?.threshold ?? null });
        if (policy) {
          decision = decide(proposal, ledger, policy, now());
          if (decision.decision !== 'switch') return { ...decision, status: decision.decision, ...publicProposal(proposal) };
          label = decision.account;
        } else {
          if (proposal.proposed === null) return { status: 'no-candidate', ...publicProposal(proposal) };
          if (!proposal.switchNeeded) return { status: 'unchanged', ...publicProposal(proposal) };
          label = proposal.proposed;
        }
      }
      if (busy.has(label)) fail('ACCOUNT_BUSY');
      const operationId = randomUUID();
      const journal = async (stage, complete = false) => {
        if (!complete) stopIfInterrupted();
        // `pid` and `displayLock` let resolve recognise a display file lock
        // this run left behind.
        await atomicWrite(config.journalPath, JSON.stringify({ operationId, command, label,
          laneService: config.lane.service, stage, complete, at: now(), pid: process.pid, displayLock: displayHold !== null }));
      };
      const log = async event => {
        const previous = await readText(config.logPath, { optional: true, privateFile: true }) || '';
        const lines = (previous + JSON.stringify({ event, at: now(), label, ...(config.multi ? { lane: config.laneId } : {}) }) + '\n').split('\n').filter(Boolean);
        await atomicWrite(config.logPath, lines.slice(-LOG_MAX_LINES).join('\n') + '\n');
      };
      const saveLedger = () => writeLedger(config, ledger);
      const finish = async () => { await journal('finish'); await log('completed'); await journal('finish', true); };
      const readMetadata = path => readText(path, { maxBytes: METADATA_MAX_BYTES });
      const verifiedWrite = async (service, value) => {
        await store.write(service, value);
        if (await store.read(service) !== value) fail('VERIFY_FAILED');
      };
      // Overwriting an account's vault item first keeps what it held in that
      // account's single `previous-` item.
      const writeVault = async (id, payload) => {
        const current = await stableRead(store, config.accounts[id].vaultService, true);
        if (current.value !== null && current.value !== payload) await verifiedWrite(config.accounts[id].previousService, current.value);
        await verifiedWrite(config.accounts[id].vaultService, payload);
      };
      const quarantine = async (errorCode, ids, detected) => {
        if (detected === undefined) detected = await stableRead(store, config.lane.service, true);
        await journal('quarantine');
        const preserved = new Set();
        const preserve = async snapshot => {
          if (snapshot.value === null || preserved.has(snapshot.value)) return;
          if (typeof snapshot.value !== 'string' || snapshot.value.length > 1024 * 1024) fail('OPERATION_FAILED');
          let service;
          for (let suffix = 0; suffix < 1000; suffix++) {
            service = `${QUARANTINE_PREFIX}${String(now()).padStart(13, '0')}${String(suffix).padStart(3, '0')}`;
            if (!(await attributes(store, service)).exists) break;
            if (suffix === 999) fail('VAULT_OCCUPIED');
          }
          await verifiedWrite(service, snapshot.value);
          ledger.quarantines.push({ service, at: now() });
          preserved.add(snapshot.value);
        };
        await preserve(detected);
        await preserve(await stableRead(store, config.lane.service, true));
        ledger.reviewRequired = true;
        for (const id of ids) if (ledger.accounts[id]) ledger.accounts[id].needsReview = true;
        await journal('review-ledger'); await saveLedger(); await log('review-required');
        fail(errorCode);
      };
      const otherOauths = async excluded => {
        const result = [];
        for (const other of Object.keys(ledger.accounts)) {
          if (other !== excluded) result.push(vault((await stableRead(store, config.accounts[other].vaultService)).value).claudeAiOauth);
        }
        return result;
      };
      const account = config.accounts[label];

      if (command === 'resolve') {
        // A person has looked at the stopped state and says which account the
        // lane holds. The server must agree before anything is written.
        const lane = await stableRead(store, config.lane.service);
        refuseOverflow(lane.value);
        const laneOauth = credential(lane.value).oauth;
        expiry(laneOauth, now(), 0);
        const stored = vault((await stableRead(store, account.vaultService)).value);
        const owner = await ownership(laneOauth, stored.oauthAccount, profileRequest);
        if (owner === 'unavailable') fail('PROFILE_UNAVAILABLE');
        if (owner !== 'match') fail('IDENTITY_MISMATCH');
        const metadata = display(await readMetadata(config.lane.metadataPath));
        const displayMatches = sameIdentity(metadata.oauthAccount, stored.oauthAccount);
        if (!displayMatches) displayHold = await displayLock(config, { sleep, now });
        await journal('resolve');
        await writeVault(label, vaultPayload(laneOauth, displayMatches ? metadata.oauthAccount : stored.oauthAccount));
        if (!displayMatches) {
          const currentRaw = await readMetadata(config.lane.metadataPath);
          const replacement = JSON.stringify({ ...display(currentRaw), oauthAccount: stored.oauthAccount }, null, 2) + '\n';
          await atomicWrite(config.lane.metadataPath, replacement, { expected: currentRaw, maxBytes: METADATA_MAX_BYTES,
            beforeRename: () => displayHold.confirm() });
          await displayHold.release(); displayHold = null;
        }
        const previousOwner = ledger.laneAccount;
        for (const [id, entry] of Object.entries(ledger.accounts)) {
          entry.owner = id === label ? 'lane' : `vault:${config.accounts[id].vaultService}`;
          entry.needsReview = false;
          if (id === label || id === previousOwner) entry.generation++;
        }
        ledger.laneAccount = label; ledger.updatedAt = lane.updatedAt; ledger.reviewRequired = false;
        delete ledger.usage[label];
        await saveLedger(); await log('resolved'); await finish();
        // A person has looked at the lane: the watch may take it up again.
        await config.files.unlink(config.watchStopPath).catch(error => { if (error?.code !== 'ENOENT') throw error; });
        return { status: 'resolved', label, displayReplaced: !displayMatches };
      }

      if (command === 'import') {
        // Everything that only reads comes before the first journal entry, so
        // a refusal here leaves nothing to review.
        if (ledger?.accounts[label]?.sourceConsumed) fail('SOURCE_CONSUMED');
        // An account whose source is another lane is imported through that lane.
        if (account.sourceMetadataPath === null) fail('ACCOUNT_BUSY');
        if (!ledger && label !== config.initialAccount) fail('INITIAL_IMPORT_REQUIRED');
        if (ledger) {
          // The lane must still hold what the ledger's lane account has in the
          // vault. A refresh since then is brought in with `resolve` (or the
          // next switch); it is not a reason to quarantine.
          const lane = tryCredential((await stableRead(store, config.lane.service)).value);
          if (lane && overflowed(lane)) fail('OVERFLOW_UNSUPPORTED');
          const owner = vault((await stableRead(store, config.accounts[ledger.laneAccount].vaultService)).value);
          if (!lane || !isDeepStrictEqual(lane.oauth, owner.claudeAiOauth)) fail('LANE_SYNC_REQUIRED');
        }
        if ((await attributes(store, account.vaultService)).exists) fail('VAULT_OCCUPIED');
        const source = await stableRead(store, account.sourceService);
        const sourceMetadata = display(await readMetadata(account.sourceMetadataPath));
        refuseOverflow(source.value);
        const sourceOauth = credential(source.value).oauth;
        expiry(sourceOauth, now(), timing.marginMs);
        let initialLane;
        let initialMetadataRaw;
        if (!ledger) {
          initialLane = await stableRead(store, config.lane.service);
          initialMetadataRaw = await readMetadata(config.lane.metadataPath);
          if (!isDeepStrictEqual(credential(initialLane.value).oauth, sourceOauth)
            || !isDeepStrictEqual(display(initialMetadataRaw).oauthAccount, sourceMetadata.oauthAccount)) fail('INITIAL_MISMATCH');
        }
        await journal('import-read');
        if (!ledger) { ledger = emptyLedger(config); ledger.updatedAt = initialLane.updatedAt; }
        await journal('import-vault');
        await verifiedWrite(account.vaultService, vaultPayload(sourceOauth, sourceMetadata.oauthAccount));
        const sourceAfter = await stableRead(store, account.sourceService);
        if (!isDeepStrictEqual(credential(sourceAfter.value).oauth, sourceOauth) || sourceAfter.updatedAt !== source.updatedAt
          || !isDeepStrictEqual(display(await readMetadata(account.sourceMetadataPath)).oauthAccount, sourceMetadata.oauthAccount)) fail('LANE_CONFLICT');
        if (initialLane) {
          const laneAfter = await stableRead(store, config.lane.service);
          if (laneAfter.value !== initialLane.value || laneAfter.updatedAt !== initialLane.updatedAt) fail('LANE_CONFLICT');
          if (await readMetadata(config.lane.metadataPath) !== initialMetadataRaw) fail('METADATA_CONFLICT');
        }
        ledger.accounts[label] = { owner: label === ledger.laneAccount ? 'lane' : `vault:${account.vaultService}`,
          generation: 1, sourceConsumed: true, sourceOwner: 'source-consumed', needsReview: false,
          sourceService: account.sourceService, vaultService: account.vaultService };
        await journal('import-commit'); await saveLedger(); await finish();
        return { status: 'imported', label, sourceConsumed: true };
      }

      if (!ledger || !ledger.accounts[label] || ledger.accounts[label].owner !== `vault:${account.vaultService}`) fail('INITIAL_IMPORT_REQUIRED');
      const outgoingLabel = ledger.laneAccount;
      const outgoing = config.accounts[outgoingLabel];
      const lane = await stableRead(store, config.lane.service, true);
      const outgoingSnapshot = vault((await stableRead(store, outgoing.vaultService)).value);
      const laneCredential = lane.changed ? null : tryCredential(lane.value);
      if (!laneCredential) await quarantine('UNEXPECTED_LANE_WRITE', Object.keys(ledger.accounts), lane);
      // Nothing has been written yet: an overflow marker anywhere in the lane
      // item is refused before any other judgement.
      if (overflowed(laneCredential)) fail('OVERFLOW_UNSUPPORTED');
      const laneOauth = laneCredential.oauth;
      // A lane that still holds the outgoing account's `claudeAiOauth` is as
      // expected, whatever else in the item changed. A different value is
      // accepted only with acceptRefresh, as a later generation of the
      // outgoing account that the server confirms is that account's. A server
      // that cannot be asked right now is a refusal, not a quarantine: nothing
      // has been written and the switch can simply be retried. Only a server
      // that names another account quarantines.
      let refreshed = false;
      if (!isDeepStrictEqual(laneOauth, outgoingSnapshot.claudeAiOauth)) {
        const candidate = config.acceptRefresh && later(lane.updatedAt, ledger.updatedAt)
          && acceptableRefresh(laneOauth, outgoingSnapshot.claudeAiOauth, await otherOauths(outgoingLabel));
        if (!candidate) await quarantine('UNEXPECTED_LANE_WRITE', Object.keys(ledger.accounts), lane);
        const owner = await ownership(laneOauth, outgoingSnapshot.oauthAccount, profileRequest);
        if (owner === 'unavailable') fail('PROFILE_UNAVAILABLE');
        if (owner !== 'match') await quarantine('UNEXPECTED_LANE_WRITE', Object.keys(ledger.accounts), lane);
        refreshed = true;
      }
      const incoming = await stableRead(store, account.vaultService);
      const saved = vault(incoming.value);
      const metadataPath = config.lane.metadataPath;
      const metadataRaw = await readMetadata(metadataPath);
      const metadata = display(metadataRaw);
      // With acceptRefresh the official client may rewrite other fields of the
      // display file at any time, so only the identity fields must still match.
      const outgoingDisplay = current => (config.acceptRefresh ? sameIdentity(current.oauthAccount, outgoingSnapshot.oauthAccount)
        : isDeepStrictEqual(current.oauthAccount, outgoingSnapshot.oauthAccount));
      if (!outgoingDisplay(metadata)) fail('METADATA_CONFLICT');
      if (saved.claudeAiOauth.keychainOverflow != null) fail('OVERFLOW_UNSUPPORTED');
      const incomingOptions = { allowExpiredAccess: config.acceptRefresh };
      const laneGuardMs = config.acceptRefresh ? Math.max(timing.marginMs, OUTGOING_REFRESH_GUARD_MS) : timing.marginMs;
      expiry(laneOauth, now(), laneGuardMs); expiry(saved.claudeAiOauth, now(), timing.marginMs, incomingOptions);
      // The outgoing account's usage is kept for when its stored access token
      // has expired. A failed reading changes nothing.
      let outgoingUsage = proposal?.observed?.[outgoingLabel] ?? null;
      if (!outgoingUsage && (fetchUsage || !inTestContext())) {
        try {
          const quota = applyUsagePayload(emptyQuota(), await usageRequest(laneOauth.accessToken));
          outgoingUsage = { observedAt: now(), quota: savedQuota(quota) };
        } catch {}
      }
      displayHold = await displayLock(config, { sleep, now });
      await journal('backup-outgoing');
      if (refreshed) await log('refresh-accepted');
      await writeVault(outgoingLabel, vaultPayload(laneOauth, metadata.oauthAccount));
      await journal('compare-lane');
      const compared = tryCredential((await stableRead(store, config.lane.service)).value);
      if (compared && overflowed(compared)) fail('OVERFLOW_UNSUPPORTED');
      if (!compared || !isDeepStrictEqual(compared.oauth, laneOauth)) fail('LANE_CONFLICT');
      if (!outgoingDisplay(display(await readMetadata(metadataPath)))) fail('METADATA_CONFLICT');
      const incomingAfter = await stableRead(store, account.vaultService);
      if (incomingAfter.value !== incoming.value || incomingAfter.updatedAt !== incoming.updatedAt) fail('LANE_CONFLICT');
      // Everything that is not a store read or write happens before the final
      // comparison, so the last gap is only the store's own compare-then-write.
      // The journal is written first and the guard is checked after it with a
      // fresh clock reading, so a slow journal write cannot push the lane into
      // the guard window unnoticed.
      await journal('write-lane');
      expiry(laneOauth, now(), laneGuardMs); expiry(saved.claudeAiOauth, now(), timing.marginMs, incomingOptions);
      // Best effort: the official client does not share the store's last gap.
      const finalCompare = await stableRead(store, config.lane.service);
      if (overflowed(credential(finalCompare.value))) fail('OVERFLOW_UNSUPPORTED');
      if (!isDeepStrictEqual(credential(finalCompare.value).oauth, laneOauth)) fail('LANE_CONFLICT');
      const laneValue = laneWith(finalCompare.value, saved.claudeAiOauth);
      const receipt = await store.write(config.lane.service, laneValue, { expectedUpdatedAt: finalCompare.updatedAt });
      await journal('verify-lane');
      const written = await stableRead(store, config.lane.service, true);
      if (!object(receipt) || typeof receipt.written !== 'boolean') fail('OPERATION_FAILED');
      if (!receipt.written || receipt.beforeUpdatedAt !== finalCompare.updatedAt || receipt.updatedAt !== written.updatedAt
        || written.changed || written.value !== laneValue) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], written);
      await log('display-transition-started');
      await journal('write-metadata');
      // Only `oauthAccount` is replaced; every other key is kept. The rename is
      // conditional on the file still holding what was just read. With
      // acceptRefresh a concurrent rewrite is read again (a bounded number of
      // times) as long as it still shows the outgoing identity; without it, any
      // change stops the switch.
      let replacement;
      for (let attempt = 1; ; attempt++) {
        const currentRaw = attempt === 1 ? metadataRaw : await readMetadata(metadataPath);
        const current = display(currentRaw);
        if (attempt > 1 && !sameIdentity(current.oauthAccount, outgoingSnapshot.oauthAccount)) fail('METADATA_CONFLICT');
        current.oauthAccount = saved.oauthAccount;
        replacement = JSON.stringify(current, null, 2) + '\n';
        try {
          await atomicWrite(metadataPath, replacement, { expected: currentRaw, maxBytes: METADATA_MAX_BYTES,
            beforeRename: () => displayHold.confirm() });
          break;
        } catch (error) {
          if (!config.acceptRefresh || safeError(error).code !== 'METADATA_CONFLICT' || attempt >= METADATA_ATTEMPTS) throw error;
        }
      }
      if (config.acceptRefresh ? !sameIdentity(display(await readMetadata(metadataPath)).oauthAccount, saved.oauthAccount)
        : await readMetadata(metadataPath) !== replacement) fail('METADATA_CONFLICT');
      await displayHold.release(); displayHold = null;
      await log('display-transition-finished');
      await journal('watch-lane');
      // With acceptRefresh the incoming value may move forward once during the
      // watch: an account stored with an expired access token is refreshed by
      // the official client on its first request.
      const incomingNeedsRefresh = config.acceptRefresh && tokens(saved.claudeAiOauth).expiresAt <= now() + timing.marginMs;
      let current = { oauth: saved.claudeAiOauth, updatedAt: written.updatedAt };
      let refreshedInWatch = false;
      const watchAttributes = async () => {
        for (let attempt = 1; ; attempt++) {
          try { return await attributes(store, config.lane.service); } catch (error) {
            if (safeError(error).code !== 'KEYCHAIN_FAILED' || attempt >= WATCH_READ_ATTEMPTS) throw error;
            await sleep(WATCH_RETRY_MS);
          }
        }
      };
      // A fixed number of intervals: an injected clock cannot disable observation.
      for (let remaining = timing.watchMs; remaining > 0;) {
        const interval = Math.min(remaining, timing.pollMs);
        await sleep(interval); remaining -= interval;
        stopIfInterrupted();
        const observed = await watchAttributes();
        if (observed.exists && observed.updatedAt === current.updatedAt) continue;
        const detected = await stableRead(store, config.lane.service, true);
        const detectedCredential = detected.changed ? null : tryCredential(detected.value);
        if (detectedCredential && overflowed(detectedCredential)) await quarantine('OVERFLOW_UNSUPPORTED', [outgoingLabel, label], detected);
        // A rewrite that left `claudeAiOauth` alone is not a lane write.
        if (detectedCredential && isDeepStrictEqual(detectedCredential.oauth, current.oauth)) {
          current = { ...current, updatedAt: detected.updatedAt };
          continue;
        }
        if (!(incomingNeedsRefresh && !refreshedInWatch && detectedCredential
          && acceptableRefresh(detectedCredential.oauth, current.oauth, await otherOauths(label))
          && await ownership(detectedCredential.oauth, saved.oauthAccount, profileRequest) === 'match')) {
          await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], detected);
        }
        // The display identity must still be the incoming account's before
        // its stored copy is replaced.
        const displayNow = display(await readMetadata(metadataPath)).oauthAccount;
        if (!sameIdentity(displayNow, saved.oauthAccount)) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], detected);
        await writeVault(label, vaultPayload(detectedCredential.oauth, displayNow));
        current = { oauth: detectedCredential.oauth, updatedAt: detected.updatedAt };
        refreshedInWatch = true;
        await log('watch-refresh-accepted');
      }
      await journal('commit-ledger');
      const final = await stableRead(store, config.lane.service, true);
      const finalCredential = final.changed ? null : tryCredential(final.value);
      if (finalCredential && overflowed(finalCredential)) await quarantine('OVERFLOW_UNSUPPORTED', [outgoingLabel, label], final);
      if (!finalCredential || !isDeepStrictEqual(finalCredential.oauth, current.oauth)) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], final);
      if (config.acceptRefresh) {
        const displayFinal = display(await readMetadata(metadataPath)).oauthAccount;
        if (!sameIdentity(displayFinal, saved.oauthAccount)) fail('METADATA_CONFLICT');
        if (refreshedInWatch) await writeVault(label, vaultPayload(current.oauth, displayFinal));
      } else if (await readMetadata(metadataPath) !== replacement) fail('METADATA_CONFLICT');
      ledger.accounts[outgoingLabel].owner = `vault:${outgoing.vaultService}`;
      ledger.accounts[outgoingLabel].generation++;
      ledger.accounts[label].owner = 'lane'; ledger.accounts[label].generation++;
      ledger.laneAccount = label; ledger.updatedAt = final.updatedAt;
      ledger.switches = [...ledger.switches, now()].slice(-MAX_SWITCH_HISTORY);
      // A saved reading belongs to an account in the vault only: the one that
      // enters the lane loses it, and the one that leaves keeps a reading only
      // if one was taken now.
      delete ledger.usage[label];
      if (outgoingUsage) ledger.usage[outgoingLabel] = outgoingUsage;
      else delete ledger.usage[outgoingLabel];
      await saveLedger(); await finish();
      return { status: 'switched', label, verified: true, observed: true, ...(proposal ? { from: proposal.current, auto: true } : {}),
        ...(decision ? { decision: 'switch', used: decision.used } : {}) };
    } finally {
      signals.off?.('SIGINT', onSignal); signals.off?.('SIGTERM', onSignal);
      try { if (displayHold) await displayHold.release({ quiet: true }); } finally { await release(); }
    }
  } catch (error) { throw safeError(error); }
}

/**
 * Why `seat watch` stopped switching this lane (a fixed code and a time), or
 * null. An unreadable record counts as a stop. `resolve` removes it.
 */
export async function readWatchStop(config) {
  let raw;
  try { raw = await config.files.readText(config.watchStopPath, { optional: true, privateFile: true }); } catch {
    return { code: 'UNREADABLE', at: null };
  }
  if (raw === null) return null;
  try {
    const entry = JSON.parse(raw);
    if (object(entry) && typeof entry.code === 'string' && /^[A-Z_]{1,32}$/.test(entry.code)) {
      return { code: entry.code, at: Number.isSafeInteger(entry.at) ? entry.at : null };
    }
  } catch {}
  return { code: 'UNREADABLE', at: null };
}

/**
 * Read-only. A healthy state returns the ledger and item attributes. A stopped
 * state (unfinished journal, review flags, a lock, an unreadable ledger) is
 * described instead of refused: the stage, the account the ledger places in
 * the lane, item modification times and whether the lock's process is alive.
 */
async function status({ config, openStore, proxyEnv, now }) {
  const { fileInfo } = config.files;
  const reasons = [];
  let journal = null;
  try {
    const entry = await readJournal(config);
    if (entry && entry.complete !== true) {
      reasons.push('unfinished-journal');
      journal = { stage: STAGES.includes(entry.stage) ? entry.stage : 'unknown',
        command: COMMANDS.includes(entry.command) ? entry.command : 'unknown',
        account: typeof entry.label === 'string' && Object.hasOwn(config.accounts, entry.label) ? entry.label : null,
        at: Number.isSafeInteger(entry.at) ? entry.at : null,
        pid: Number.isSafeInteger(entry.pid) ? entry.pid : null,
        alive: Number.isSafeInteger(entry.pid) ? processAlive(entry.pid) : null,
        displayLockHeld: entry.displayLock === true };
    }
  } catch { reasons.push('unreadable-journal'); }
  // The display file lock is the official client's too; it is only reported.
  let displayLockState = null;
  try {
    const info = await config.files.lockInfo(displayLockPath(config));
    if (info) displayLockState = { ageMs: Math.max(0, now() - info.mtimeMs), stale: now() - info.mtimeMs > DISPLAY_LOCK_STALE_MS };
  } catch { displayLockState = { ageMs: null, stale: null }; }
  let ledger = null;
  try { ledger = await readLedger(config); } catch { reasons.push('unreadable-ledger'); }
  if (ledger?.reviewRequired || Object.values(ledger?.accounts || {}).some(entry => entry.needsReview)) reasons.push('review-required');
  let held = null;
  try { held = await readLock(config); } catch { held = { pid: null, alive: null }; }
  if (held) reasons.push('locked');
  const store = openStore();
  const items = [];
  for (const service of [config.lane.service, ...Object.values(config.accounts).flatMap(account => [account.sourceService, account.vaultService, account.previousService]),
    ...(ledger?.quarantines || []).map(entry => entry.service)]) {
    if (items.some(item => item.service === service)) continue;
    items.push({ service, ...await attributes(store, service) });
  }
  const laneTimestampMismatch = ledger !== null && (!items[0].exists || items[0].updatedAt !== ledger.updatedAt);
  const base = { authMode: config.authMode, lane: { service: config.lane.service, official: true }, items, laneTimestampMismatch, proxyEnv,
    auto: config.auto?.enabled === true, watchStop: await readWatchStop(config) };
  if (reasons.length > 0) {
    return { status: 'blocked', reasons, journal, lock: publicLock(held), displayLock: displayLockState,
      laneAccount: ledger?.laneAccount ?? null, reviewRequired: ledger?.reviewRequired ?? null,
      needsReview: Object.entries(ledger?.accounts || {}).filter(([, entry]) => entry.needsReview).map(([id]) => id),
      quarantines: ledger?.quarantines ?? [], ...base };
  }
  // A healthy reading must not mix two operations' states.
  await pending(config);
  if (await fileInfo(config.lockPath, { optional: true })) fail('LOCKED');
  if (!isDeepStrictEqual(ledger, await readLedger(config))) fail('LANE_CONFLICT');
  return { status: 'status', ledger, displayLock: displayLockState, ...base };
}
