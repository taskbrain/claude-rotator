import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { AccountUrgency } from './account-urgency.js';
import { fetchUsage as defaultFetchUsage } from './oauth.js';
import { applyUsagePayload, emptyQuota } from './quota.js';
import { detectProxyEnv, loadSeatConfig, QUARANTINE_PATTERN, QUARANTINE_PREFIX } from './seat-swap-config.js';
import { fail, json, METADATA_MAX_BYTES, object, safeError } from './seat-swap-safety.js';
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

export const STAGES = Object.freeze(['import-read', 'import-vault', 'import-commit',
  'backup-outgoing', 'compare-lane', 'write-lane', 'verify-lane', 'write-metadata',
  'watch-lane', 'quarantine', 'review-ledger', 'commit-ledger', 'finish']);
export const COMMANDS = Object.freeze(['status', 'import', 'switch', 'next']);

function oauthData(raw) {
  const parsed = json(raw);
  return { parsed, data: parsed?.claudeAiOauth ?? parsed };
}

function expiry(raw, now, margin, { allowExpiredAccess = false } = {}) {
  const { data } = oauthData(raw);
  if (!object(data) || typeof data.accessToken !== 'string' || !data.accessToken
    || typeof data.refreshToken !== 'string' || !data.refreshToken
    || !Number.isSafeInteger(data.expiresAt) || (!allowExpiredAccess && data.expiresAt <= now + margin)) fail('EXPIRY_UNSAFE');
}

// A stored credential that carries an overflow marker is split across more
// than one item. Only the single main item is moved, so it refuses instead of
// moving half of it.
function refuseOverflow(raw) {
  const { parsed, data } = oauthData(raw);
  if ((object(parsed) && parsed.keychainOverflow != null) || (object(data) && data.keychainOverflow != null)) fail('OVERFLOW_UNSUPPORTED');
}

function tokenFields(raw) {
  const { data } = oauthData(raw);
  if (!object(data) || typeof data.accessToken !== 'string' || !data.accessToken
    || typeof data.refreshToken !== 'string' || !data.refreshToken || !Number.isSafeInteger(data.expiresAt)) fail('OPERATION_FAILED');
  return data;
}

// A later generation of the same stored account: a different access token
// that expires later.
function isForwardRefresh(nextRaw, previousRaw) {
  const next = tokenFields(nextRaw);
  const previous = tokenFields(previousRaw);
  return next.accessToken !== previous.accessToken && next.expiresAt > previous.expiresAt;
}

// Fields a refresh does not change. Fields missing on either side are not compared.
function sameAccountShape(nextRaw, previousRaw) {
  const next = tokenFields(nextRaw);
  const previous = tokenFields(previousRaw);
  return ['subscriptionType', 'rateLimitTier', 'scopes']
    .every(key => next[key] === undefined || previous[key] === undefined || isDeepStrictEqual(next[key], previous[key]));
}

// A value that reuses a token of another stored account is that account's.
function reusesOtherToken(nextRaw, otherRaws) {
  const next = tokenFields(nextRaw);
  return otherRaws.some(raw => {
    const other = tokenFields(raw);
    return other.accessToken === next.accessToken || other.refreshToken === next.refreshToken;
  });
}

// Whose lineage a token belongs to cannot be proven without using it. This
// only accepts a value that moves forward from the baseline, keeps the
// account's own fields, and reuses no other stored token.
function acceptableRefresh(nextRaw, baselineRaw, otherRaws) {
  try {
    refuseOverflow(nextRaw);
    return isForwardRefresh(nextRaw, baselineRaw) && sameAccountShape(nextRaw, baselineRaw)
      && !reusesOtherToken(nextRaw, otherRaws);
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

function later(left, right) {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) return Number(left) > Number(right);
  return left > right;
}

function oauth(raw) {
  const data = json(raw);
  if (!object(data) || !object(data.oauthAccount)) fail('OPERATION_FAILED');
  return data;
}

function vault(raw) {
  const data = json(raw);
  if (!object(data) || typeof data.credential !== 'string' || !object(data.oauthAccount)) fail('OPERATION_FAILED');
  return data;
}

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
    updatedAt: null, reviewRequired: false, accounts: {}, quarantines: [] };
}

async function readLedger(config) {
  const raw = await config.files.readText(config.ledgerPath, { optional: true, privateFile: true });
  if (raw === null) return null;
  const data = json(raw);
  if (!object(data) || data.version !== 1 || data.laneService !== config.lane.service
    || !Object.hasOwn(config.accounts, data.laneAccount) || typeof data.reviewRequired !== 'boolean'
    || typeof data.updatedAt !== 'string' || !/^[0-9TZ:.+-]{1,32}$/.test(data.updatedAt)
    || !object(data.accounts) || !Array.isArray(data.quarantines)) fail('HUMAN_REVIEW');
  const result = { version: 1, laneService: data.laneService, laneAccount: data.laneAccount,
    updatedAt: data.updatedAt, reviewRequired: data.reviewRequired, accounts: {}, quarantines: [] };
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
  for (const entry of data.quarantines) {
    if (!object(entry) || !QUARANTINE_PATTERN.test(entry.service) || !Number.isSafeInteger(entry.at)) fail('HUMAN_REVIEW');
    result.quarantines.push({ service: entry.service, at: entry.at });
  }
  return result;
}

async function pending(config) {
  const raw = await config.files.readText(config.journalPath, { optional: true, privateFile: true });
  if (raw !== null) {
    const entry = json(raw);
    if (!object(entry) || entry.complete !== true || entry.laneService !== config.lane.service) fail('HUMAN_REVIEW');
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
  // Stale locks are never stolen. An operator must inspect both lock and journal.
  return async () => {
    if (await readText(config.lockPath) !== content) fail('HUMAN_REVIEW');
    await unlink(config.lockPath);
  };
}

function planFor(command, auto) {
  if (command === 'import') return ['read-source-once', 'save-vault', 'consume-source'];
  if (command === 'next') return ['read-stored-credentials', 'fetch-usage', 'rank'];
  return [...(auto ? ['read-stored-credentials', 'fetch-usage', 'rank'] : []),
    'backup', 'compare', 'replace-lane', 'replace-display', 'observe', 'commit'];
}

/**
 * Usage of every imported account through the existing usage endpoint, ranked
 * by the proxy's own order (account-urgency). An account whose stored access
 * token has expired, or whose usage cannot be read, is unknown and never
 * proposed; an account at or above the 97% line is excluded by the ranking.
 */
async function propose({ config, ledger, store, now, fetchUsage }) {
  const urgency = new AccountUrgency({ mode: 'shadow', now, order: config.selection.order,
    fiveHourWindow: config.selection.fiveHourWindow });
  const ids = Object.keys(ledger.accounts).sort();
  const usage = {};
  const quotas = {};
  for (const id of ids) {
    const raw = id === ledger.laneAccount
      ? (await stableRead(store, config.lane.service)).value
      : vault((await stableRead(store, config.accounts[id].vaultService)).value).credential;
    let token;
    try { token = tokenFields(raw); } catch { usage[id] = 'unavailable'; continue; }
    if (token.expiresAt <= now() + 60_000) { usage[id] = 'access-expired'; continue; }
    try {
      const quota = applyUsagePayload(emptyQuota(), await fetchUsage(token.accessToken));
      quotas[id] = quota;
      urgency.observe(id, quota, 'poll');
      usage[id] = 'observed';
    } catch { usage[id] = 'unavailable'; }
  }
  const rows = ids.map(id => urgency.metrics(id, false, null, quotas[id]?.weeklyScoped || []));
  const ranked = urgency.rank(rows);
  const proposed = ranked[0]?.accountId ?? null;
  return {
    current: ledger.laneAccount, proposed, order: urgency.order,
    switchNeeded: proposed !== null && proposed !== ledger.laneAccount,
    accounts: rows.map(row => ({ account: row.accountId, usage: usage[row.accountId],
      eligible: row.eligible, exclusionReason: row.exclusionReason,
      weeklyUsed: row.weekly.usedFraction, weeklyResetAt: row.weekly.resetAt,
      ...(row.fiveHour ? { fiveHourUsed: row.fiveHour.usedFraction, fiveHourResetAt: row.fiveHour.resetAt } : {}) })),
  };
}

/**
 * Seat swap: move per-account copies in and out of the official client's own
 * login (lane) instead of routing the client through the proxy. Everything is
 * refused unless the explicit config sets `authMode: "seat-swap"`. Without
 * `apply`, import, switch and next only return a plan: no store item is
 * created, no value is read and no file is written.
 */
export async function runSeatOperation({ configPath, env = process.env, command, label, apply = false, auto = false,
  storeFactory, now = Date.now, sleep = setTimeout, fs, testTiming, home, readSettings, fetchUsage } = {}) {
  try {
    // Injection points that loosen safety exist only for the in-memory store.
    if ((testTiming !== undefined || home !== undefined) && typeof storeFactory !== 'function') fail('INVALID_CONFIG');
    if (!COMMANDS.includes(command) || (command === 'switch' && auto === (label !== undefined))
      || (command !== 'switch' && auto) || (['status', 'next'].includes(command) && label !== undefined)
      || (command === 'import' && label === undefined)) fail('INVALID_COMMAND');
    const config = await loadSeatConfig(configPath, env, { fs, home });
    const timing = { marginMs: config.marginMs, watchMs: config.watchMs, pollMs: config.pollMs, ...testTiming };
    if (![timing.marginMs, timing.watchMs, timing.pollMs].every(value => Number.isSafeInteger(value) && value > 0)
      || timing.pollMs > timing.watchMs || timing.watchMs >= timing.marginMs) fail('INVALID_CONFIG');
    const { readText, fileInfo, atomicWrite } = config.files;
    if (label !== undefined && !Object.hasOwn(config.accounts, label)) fail('INVALID_COMMAND');
    await pending(config);
    let ledger = await readLedger(config);
    if (ledger?.reviewRequired || Object.values(ledger?.accounts || {}).some(entry => entry.needsReview)) fail('HUMAN_REVIEW');
    const proxyEnv = await detectProxyEnv(config.lane, env, readSettings ? { readFile: readSettings } : {});
    if (command !== 'status' && !apply) {
      return { status: 'planned', dryRun: true, command, ...(label !== undefined ? { label } : {}),
        ...(auto ? { auto: true } : {}), steps: planFor(command, auto), proxyEnv };
    }
    // The official client bypasses its stored login while an override is set,
    // so moving that login would change nothing it uses.
    if (['import', 'switch'].includes(command) && proxyEnv.active) fail('PROXY_ENV_ACTIVE');
    const store = storeFactory ? storeFactory(config) : new MacOSStore(config);
    if (testTiming !== undefined && !(store instanceof MemoryStore)) fail('INVALID_CONFIG');
    if (command === 'status') {
      if (await fileInfo(config.lockPath, { optional: true })) fail('LOCKED');
      const items = [];
      for (const service of [config.lane.service, ...Object.values(config.accounts).flatMap(account => [account.sourceService, account.vaultService]),
        ...(ledger?.quarantines || []).map(entry => entry.service)]) {
        if (items.some(item => item.service === service)) continue;
        items.push({ service, ...await attributes(store, service) });
      }
      await pending(config);
      if (await fileInfo(config.lockPath, { optional: true })) fail('LOCKED');
      if (!isDeepStrictEqual(ledger, await readLedger(config))) fail('LANE_CONFLICT');
      const laneTimestampMismatch = ledger !== null && (!items[0].exists || items[0].updatedAt !== ledger.updatedAt);
      return { status: 'status', authMode: config.authMode, lane: { service: config.lane.service, official: true },
        ledger, items, laneTimestampMismatch, proxyEnv };
    }
    let proposal = null;
    if (command === 'next' || auto) {
      if (!ledger) fail('INITIAL_IMPORT_REQUIRED');
      if (!fetchUsage && inTestContext()) fail('TEST_CONTEXT');
      if (await fileInfo(config.lockPath, { optional: true })) fail('LOCKED');
      proposal = await propose({ config, ledger, store, now, fetchUsage: fetchUsage || defaultFetchUsage });
      await pending(config);
      if (!isDeepStrictEqual(ledger, await readLedger(config))) fail('LANE_CONFLICT');
      if (command === 'next') return { status: 'proposal', ...proposal };
      if (!proposal.switchNeeded) return { status: 'unchanged', ...proposal };
      label = proposal.proposed;
    }
    const release = await lock(config, now);
    try {
      await pending(config);
      ledger = await readLedger(config);
      if (ledger?.reviewRequired) fail('HUMAN_REVIEW');
      const operationId = randomUUID();
      const journal = async (stage, complete = false) => {
        await atomicWrite(config.journalPath, JSON.stringify({ operationId, command, label,
          laneService: config.lane.service, stage, complete, at: now() }));
      };
      const log = async event => {
        const previous = await readText(config.logPath, { optional: true, privateFile: true }) || '';
        const lines = (previous + JSON.stringify({ event, at: now(), label }) + '\n').split('\n').filter(Boolean);
        await atomicWrite(config.logPath, lines.slice(-LOG_MAX_LINES).join('\n') + '\n');
      };
      const saveLedger = () => atomicWrite(config.ledgerPath, JSON.stringify(ledger));
      const finish = async () => { await journal('finish'); await log('completed'); await journal('finish', true); };
      const readMetadata = path => readText(path, { maxBytes: METADATA_MAX_BYTES });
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
          await store.write(service, snapshot.value);
          if (await store.read(service) !== snapshot.value) fail('VERIFY_FAILED');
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
      const checkExpectedLane = async () => {
        const current = await attributes(store, config.lane.service);
        if (!current.exists || current.updatedAt !== ledger.updatedAt) {
          await quarantine('LANE_CHANGED', Object.keys(ledger.accounts));
        }
      };
      const account = config.accounts[label];
      if (command === 'import') {
        if (ledger?.accounts[label]?.sourceConsumed) fail('SOURCE_CONSUMED');
        if (!ledger && label !== config.initialAccount) fail('INITIAL_IMPORT_REQUIRED');
        if (ledger) await checkExpectedLane();
        if ((await attributes(store, account.vaultService)).exists) fail('VAULT_OCCUPIED');
        await journal('import-read');
        const source = await stableRead(store, account.sourceService);
        const sourceMetadata = oauth(await readMetadata(account.sourceMetadataPath));
        refuseOverflow(source.value);
        expiry(source.value, now(), timing.marginMs);
        let initialLane;
        let initialMetadataRaw;
        if (!ledger) {
          initialLane = await stableRead(store, config.lane.service);
          initialMetadataRaw = await readMetadata(config.lane.metadataPath);
          const laneMetadata = oauth(initialMetadataRaw);
          if (initialLane.value !== source.value || !isDeepStrictEqual(laneMetadata.oauthAccount, sourceMetadata.oauthAccount)) fail('INITIAL_MISMATCH');
          ledger = emptyLedger(config); ledger.updatedAt = initialLane.updatedAt;
        }
        await journal('import-vault');
        const payload = JSON.stringify({ credential: source.value, oauthAccount: sourceMetadata.oauthAccount });
        await store.write(account.vaultService, payload);
        if (await store.read(account.vaultService) !== payload) fail('VERIFY_FAILED');
        const sourceAfter = await stableRead(store, account.sourceService);
        if (sourceAfter.value !== source.value || sourceAfter.updatedAt !== source.updatedAt
          || !isDeepStrictEqual(oauth(await readMetadata(account.sourceMetadataPath)).oauthAccount, sourceMetadata.oauthAccount)) fail('LANE_CONFLICT');
        if (initialLane) {
          const laneAfter = await stableRead(store, config.lane.service);
          if (laneAfter.value !== initialLane.value || laneAfter.updatedAt !== initialLane.updatedAt) fail('LANE_CONFLICT');
          if (await readMetadata(config.lane.metadataPath) !== initialMetadataRaw) fail('METADATA_CONFLICT');
        } else await checkExpectedLane();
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
      // With acceptRefresh, a lane value that is a later generation of the
      // outgoing account is the official client's own refresh and is saved
      // back. Anything else is treated as an unexpected write.
      const otherCredentials = async excluded => {
        const result = [];
        for (const other of Object.keys(ledger.accounts)) {
          if (other !== excluded) result.push(vault((await stableRead(store, config.accounts[other].vaultService)).value).credential);
        }
        return result;
      };
      let refreshed = false;
      if (config.acceptRefresh && !lane.changed && lane.value !== null
        && lane.value !== outgoingSnapshot.credential && later(lane.updatedAt, ledger.updatedAt)) {
        refreshed = acceptableRefresh(lane.value, outgoingSnapshot.credential, await otherCredentials(outgoingLabel));
      }
      if (!refreshed) {
        if (lane.changed || lane.value !== outgoingSnapshot.credential) await quarantine('UNEXPECTED_LANE_WRITE', Object.keys(ledger.accounts), lane);
        if (lane.updatedAt !== ledger.updatedAt) await quarantine('LANE_CHANGED', [outgoingLabel], lane);
      }
      const incoming = await stableRead(store, account.vaultService);
      const saved = vault(incoming.value);
      const metadataPath = config.lane.metadataPath;
      const metadataRaw = await readMetadata(metadataPath);
      const metadata = oauth(metadataRaw);
      // With acceptRefresh the official client may rewrite other fields of the
      // display file at any time, so only the identity fields must still match.
      if (config.acceptRefresh ? !sameIdentity(metadata.oauthAccount, outgoingSnapshot.oauthAccount)
        : !isDeepStrictEqual(metadata.oauthAccount, outgoingSnapshot.oauthAccount)) fail('METADATA_CONFLICT');
      refuseOverflow(lane.value); refuseOverflow(saved.credential);
      const incomingOptions = { allowExpiredAccess: config.acceptRefresh };
      const laneGuardMs = config.acceptRefresh ? Math.max(timing.marginMs, OUTGOING_REFRESH_GUARD_MS) : timing.marginMs;
      expiry(lane.value, now(), laneGuardMs); expiry(saved.credential, now(), timing.marginMs, incomingOptions);
      await journal('backup-outgoing');
      if (refreshed) await log('refresh-accepted');
      const backup = JSON.stringify({ credential: lane.value, oauthAccount: metadata.oauthAccount });
      await store.write(outgoing.vaultService, backup);
      if (await store.read(outgoing.vaultService) !== backup) fail('VERIFY_FAILED');
      await journal('compare-lane');
      const compared = await stableRead(store, config.lane.service);
      if (compared.value !== lane.value || compared.updatedAt !== lane.updatedAt) fail('LANE_CONFLICT');
      if (config.acceptRefresh ? !sameIdentity(oauth(await readMetadata(metadataPath)).oauthAccount, outgoingSnapshot.oauthAccount)
        : await readMetadata(metadataPath) !== metadataRaw) fail('METADATA_CONFLICT');
      const incomingAfter = await stableRead(store, account.vaultService);
      if (incomingAfter.value !== incoming.value || incomingAfter.updatedAt !== incoming.updatedAt) fail('LANE_CONFLICT');
      // Everything that is not a store read or write happens before the final
      // comparison, so the last gap is only the store's own compare-then-write.
      // The journal is written first and the guard is checked after it with a
      // fresh clock reading, so a slow journal write cannot push the lane into
      // the guard window unnoticed.
      await journal('write-lane');
      expiry(lane.value, now(), laneGuardMs); expiry(saved.credential, now(), timing.marginMs, incomingOptions);
      // Best effort: the official client does not share this lock.
      const finalCompare = await stableRead(store, config.lane.service);
      if (finalCompare.value !== lane.value || finalCompare.updatedAt !== lane.updatedAt) fail('LANE_CONFLICT');
      const receipt = await store.write(config.lane.service, saved.credential, { expectedUpdatedAt: finalCompare.updatedAt });
      await journal('verify-lane');
      const written = await stableRead(store, config.lane.service, true);
      if (!object(receipt) || typeof receipt.written !== 'boolean') fail('OPERATION_FAILED');
      if (!receipt.written || receipt.beforeUpdatedAt !== finalCompare.updatedAt || receipt.updatedAt !== written.updatedAt
        || written.changed || written.value !== saved.credential) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], written);
      await log('display-transition-started');
      await journal('write-metadata');
      // Only `oauthAccount` is replaced; every other key is kept. The rename is
      // conditional on the file still holding what was just read. With
      // acceptRefresh a concurrent rewrite by the official client is read again
      // (a bounded number of times) as long as it still shows the outgoing
      // identity; without it, any change stops the switch.
      let replacement;
      for (let attempt = 1; ; attempt++) {
        const currentRaw = attempt === 1 ? metadataRaw : await readMetadata(metadataPath);
        const current = oauth(currentRaw);
        if (attempt > 1 && !sameIdentity(current.oauthAccount, outgoingSnapshot.oauthAccount)) fail('METADATA_CONFLICT');
        current.oauthAccount = saved.oauthAccount;
        replacement = JSON.stringify(current, null, 2) + '\n';
        try {
          await atomicWrite(metadataPath, replacement, { expected: currentRaw, maxBytes: METADATA_MAX_BYTES });
          break;
        } catch (error) {
          if (!config.acceptRefresh || safeError(error).code !== 'METADATA_CONFLICT' || attempt >= METADATA_ATTEMPTS) throw error;
        }
      }
      if (config.acceptRefresh ? !sameIdentity(oauth(await readMetadata(metadataPath)).oauthAccount, saved.oauthAccount)
        : await readMetadata(metadataPath) !== replacement) fail('METADATA_CONFLICT');
      await log('display-transition-finished');
      await journal('watch-lane');
      // With acceptRefresh the incoming value may move forward once during the
      // watch: an account stored with an expired access token is refreshed by
      // the official client on its first request.
      const incomingNeedsRefresh = config.acceptRefresh && tokenFields(saved.credential).expiresAt <= now() + timing.marginMs;
      let current = { value: saved.credential, updatedAt: written.updatedAt };
      let refreshedInWatch = false;
      // Keep the incoming account's stored copy equal to the lane so the next
      // switch sees no difference.
      const syncCopy = async (credential, oauthAccount) => {
        const copy = JSON.stringify({ credential, oauthAccount });
        await store.write(account.vaultService, copy);
        if (await store.read(account.vaultService) !== copy) fail('VERIFY_FAILED');
      };
      // A fixed number of intervals: an injected clock cannot disable observation.
      for (let remaining = timing.watchMs; remaining > 0;) {
        const interval = Math.min(remaining, timing.pollMs);
        await sleep(interval); remaining -= interval;
        const observed = await attributes(store, config.lane.service);
        if (!observed.exists || observed.updatedAt !== current.updatedAt) {
          const detected = await stableRead(store, config.lane.service, true);
          if (!(incomingNeedsRefresh && !refreshedInWatch && !detected.changed && detected.value !== null
            && acceptableRefresh(detected.value, current.value, await otherCredentials(label)))) {
            await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], detected);
          }
          // The display identity must still be the incoming account's before
          // its stored copy is replaced.
          const displayNow = oauth(await readMetadata(metadataPath)).oauthAccount;
          if (!sameIdentity(displayNow, saved.oauthAccount)) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], detected);
          await syncCopy(detected.value, displayNow);
          current = { value: detected.value, updatedAt: detected.updatedAt };
          refreshedInWatch = true;
          await log('watch-refresh-accepted');
        }
      }
      await journal('commit-ledger');
      const final = await stableRead(store, config.lane.service, true);
      if (final.changed || final.value !== current.value || final.updatedAt !== current.updatedAt) await quarantine('UNEXPECTED_LANE_WRITE', [outgoingLabel, label], final);
      if (config.acceptRefresh) {
        const displayFinal = oauth(await readMetadata(metadataPath)).oauthAccount;
        if (!sameIdentity(displayFinal, saved.oauthAccount)) fail('METADATA_CONFLICT');
        if (refreshedInWatch) await syncCopy(current.value, displayFinal);
      } else if (await readMetadata(metadataPath) !== replacement) fail('METADATA_CONFLICT');
      ledger.accounts[outgoingLabel].owner = `vault:${outgoing.vaultService}`;
      ledger.accounts[outgoingLabel].generation++;
      ledger.accounts[label].owner = 'lane'; ledger.accounts[label].generation++;
      ledger.laneAccount = label; ledger.updatedAt = final.updatedAt;
      await saveLedger(); await finish();
      return { status: 'switched', label, verified: true, observed: true, ...(proposal ? { from: proposal.current, auto: true } : {}) };
    } finally { await release(); }
  } catch (error) { throw safeError(error); }
}
