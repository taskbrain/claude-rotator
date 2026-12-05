import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { loadSeatLanes } from './seat-swap-config.js';
import { processAlive, readWatchStop, runSeatOperation } from './seat-swap.js';
import { fail, safeError } from './seat-swap-safety.js';

// Refusals that leave nothing to review: the lane is tried again after a wait.
// Anything else stops the lane until `resolve`. A refusal after the first
// journal entry leaves the journal unfinished, which the status check right
// after the failure (and every later cycle) sees as a stop.
// A configuration that is being edited, a lane whose `auto` was just turned
// off and a lane that was not imported yet are refused before anything is
// read from the store, so they are retried too.
export const RETRYABLE_CODES = Object.freeze(['EXPIRY_UNSAFE', 'PROFILE_UNAVAILABLE', 'DISPLAY_LOCK_BUSY', 'LOCKED',
  'KEYCHAIN_FAILED', 'LANE_CONFLICT', 'METADATA_CONFLICT', 'ACCOUNT_BUSY', 'OPERATION_FAILED',
  'INVALID_CONFIG', 'CONFIG_REQUIRED', 'DISABLED', 'INITIAL_IMPORT_REQUIRED']);
const LOG_MAX_LINES = 2000;
const MIN_WAIT_MS = 1000;

/**
 * `claude-rotator seat watch`: for every lane whose `auto.enabled` is true,
 * one cycle every `auto.pollMs` reads the lane account's usage and, at or
 * above `auto.threshold`, moves the lane to the next account the way
 * `switch --auto` does, under the same lock and checks. Without `apply` it
 * reads and reports what it would do and writes nothing. It never refreshes
 * a token: the only network requests are the usage and profile requests the
 * switch itself makes.
 *
 * Each cycle prints one value-free JSON line per lane and, with `apply`,
 * appends it to `watch-events.jsonl`. A lane that needs a person is stopped
 * (`watch-stop*.json`, shown by `seat status`) until `resolve`; the other
 * lanes go on. SIGINT or SIGTERM lets the operation in progress finish and
 * stops before the next one; a second signal interrupts that operation the
 * way it interrupts `switch`.
 */
export async function runSeatWatch({ configPath, env = process.env, apply = false, once = false, laneId,
  run = runSeatOperation, now = Date.now, sleep = delay, signals = process, write = line => process.stdout.write(line),
  storeFactory, fs, home, readSettings, fetchUsage, fetchProfile, testTiming, operationSleep } = {}) {
  try {
    if (laneId !== undefined && typeof laneId !== 'string') fail('INVALID_COMMAND');
    const lanes = await loadSeatLanes(configPath, env, { fs, home });
    if (laneId !== undefined && !lanes.some(lane => lane.laneId === laneId)) fail('INVALID_COMMAND');
    const targets = lanes.filter(lane => lane.auto?.enabled && (laneId === undefined || lane.laneId === laneId));
    if (targets.length === 0) fail('DISABLED');
    const files = targets[0].files;
    const releaseLock = apply ? await watchLock(targets[0], now) : async () => {};

    const controller = new AbortController();
    const operationSignals = new EventEmitter();
    let stopping = false;
    const onSignal = name => {
      if (stopping) operationSignals.emit(name);
      stopping = true;
      controller.abort();
    };
    const onInt = () => onSignal('SIGINT');
    const onTerm = () => onSignal('SIGTERM');
    signals.on?.('SIGINT', onInt); signals.on?.('SIGTERM', onTerm);

    const common = { configPath, env, storeFactory, fs, home, readSettings, fetchUsage, fetchProfile, testTiming,
      ...(operationSleep ? { sleep: operationSleep } : {}), now };
    const state = new Map(targets.map(lane => [lane.laneId, { failures: 0, nextAt: 0, stopped: null }]));
    let stoppedAny = false;

    const record = async event => {
      write(JSON.stringify(event) + '\n');
      if (!apply) return;
      const previous = await files.readText(targets[0].watchLogPath, { optional: true, privateFile: true }) || '';
      const lines = (previous + JSON.stringify(event) + '\n').split('\n').filter(Boolean);
      await files.atomicWrite(targets[0].watchLogPath, lines.slice(-LOG_MAX_LINES).join('\n') + '\n');
    };
    // After a refusal: is the lane now in a state a person has to look at?
    // A state lock whose process is gone is one (only `resolve` removes it).
    const blocked = async lane => {
      try {
        const result = await run({ ...common, laneId: lane.laneId, command: 'status' });
        return result.status === 'blocked' && (result.reasons.some(reason => reason !== 'locked') || result.lock?.alive === false);
      } catch { return false; }
    };

    try {
      for (let cycle = 1; ; cycle++) {
        for (const lane of targets) {
          if (stopping) break;
          const laneState = state.get(lane.laneId);
          if (now() < laneState.nextAt) continue;
          const base = { at: now(), lane: lane.laneId, cycle, plan: !apply };
          if (apply) {
            const marker = await readWatchStop(lane);
            if (marker) {
              if (!laneState.stopped) await record({ ...base, decision: 'stopped', used: null, from: null, account: null, code: marker.code });
              laneState.stopped = marker; stoppedAny = true;
              laneState.nextAt = now() + lane.auto.pollMs;
              continue;
            }
            laneState.stopped = null;
          } else if (laneState.stopped) {
            laneState.nextAt = now() + lane.auto.pollMs;
            continue;
          }

          let result = null;
          let code = null;
          try {
            result = await run({ ...common, laneId: lane.laneId, command: apply ? 'switch' : 'next', auto: apply,
              apply: true, watchCycle: true, signals: operationSignals });
          } catch (error) { code = safeError(error).code; }

          let decision;
          if (code === null) {
            decision = result.status;
            laneState.failures = 0;
            laneState.nextAt = now() + lane.auto.pollMs;
          } else if (RETRYABLE_CODES.includes(code) && !(apply && await blocked(lane))) {
            decision = 'retry';
            laneState.failures++;
            laneState.nextAt = now() + Math.min(lane.auto.backoffMaxMs,
              lane.auto.backoffBaseMs * 2 ** Math.min(laneState.failures - 1, 30));
          } else {
            decision = 'stopped';
            laneState.stopped = { code, at: now() };
            laneState.nextAt = now() + lane.auto.pollMs;
            stoppedAny = true;
            if (apply) await files.atomicWrite(lane.watchStopPath, JSON.stringify(laneState.stopped));
          }
          await record({ ...base, decision, used: result?.used ?? null, from: result?.from ?? null,
            account: result?.status === 'switched' ? result.label : result?.account ?? null, code });
        }
        // Without --apply a stopped lane stays stopped for this run.
        if (once || stopping || (!apply && targets.every(lane => state.get(lane.laneId).stopped))) break;
        const next = Math.min(...targets.map(lane => state.get(lane.laneId).nextAt));
        await sleep(Math.max(MIN_WAIT_MS, next - now()), undefined, { signal: controller.signal }).catch(() => {});
        if (stopping) break;
      }
    } finally {
      signals.off?.('SIGINT', onInt); signals.off?.('SIGTERM', onTerm);
      await releaseLock();
    }
    return { stopped: stoppedAny };
  } catch (error) { throw safeError(error); }
}

/**
 * One watch per state directory (`watch.lock`, created exclusively). A lock
 * whose process is gone is replaced; one held by a live process refuses with
 * LOCKED. The lock only keeps the watch's own records to one writer: every
 * switch is decided and written under the state lock anyway.
 */
async function watchLock(config, now) {
  const { open, readText, unlink } = config.files;
  const path = config.watchLockPath;
  const content = JSON.stringify({ pid: process.pid, startedAt: now(), nonce: randomUUID() });
  for (let attempt = 1; ; attempt++) {
    let handle;
    try {
      handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt > 1) fail(error?.code === 'EEXIST' ? 'LOCKED' : 'OPERATION_FAILED');
      const held = await readText(path, { optional: true });
      let pid = null;
      try { pid = JSON.parse(held)?.pid ?? null; } catch {}
      if (held !== null && (!Number.isSafeInteger(pid) || processAlive(pid))) fail('LOCKED');
      if (held !== null && await readText(path, { optional: true }) === held) await unlink(path).catch(() => {});
      continue;
    }
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
    return async () => {
      if (await readText(path, { optional: true }) === content) await unlink(path);
    };
  }
}
