import { createHash } from 'node:crypto';

// 枠ヘッダ（anthropic-ratelimit-*）の無い上流 429 が同じ口座で続いたときの上限と、
// Fable の利用量照会（reactive confirmation）の回数の上限。
//
// 枠ヘッダの無い 429 は要求固有の拒否でありうるので、1回では口座を止めない（proxy-server.js の
// holdRateLimitedAccount）。ただし同じ口座で成功を挟まず続くときは口座側の事情とみなし、短く止める。
// 状態はプロキシのメモリ内だけに置き、保存しない（再起動で消えてよい）。
// 口座は id で引く（POST /internal/reload は同じ口座でも新しいオブジェクトに作り直すため）。

export const UNATTRIBUTED_RATE_LIMIT_MODES = Object.freeze(['observe', 'on', 'off']);

export const UNATTRIBUTED_RATE_LIMIT_DEFAULTS = Object.freeze({
  // 数える窓。これより古いものは数えない。
  windowMs: 180_000,
  // A（広がり）: 成功を挟まず4回以上・2セッション以上・最初から最後まで5秒以上。
  // 5秒以上は、同じ秒に重なる起動直後の要求の束（1セッション）を除くため。
  spread: Object.freeze({ count: 4, sessions: 2, spanMs: 5_000 }),
  // B（持続）: 成功を挟まず6回以上・最初から最後まで60秒以上（セッション数は問わない）。
  sustained: Object.freeze({ count: 6, spanMs: 60_000 }),
  // 止める秒数: retry-after（無ければ30秒）を10〜60秒に丸める。
  holdDefaultSeconds: 30,
  holdMinSeconds: 10,
  holdMaxSeconds: 60,
  // 前の停止の解除から10分以内に再び成立したら倍。上限300秒（キャッシュの5分に合わせる）。
  repeatWithinMs: 600_000,
  holdCeilingSeconds: 300,
});

export const REACTIVE_CONFIRM_LIMITS = Object.freeze({
  // 同じ口座・同じトークンで「枯渇でない」と確かめた結果を覚える長さ。
  notExhaustedMs: 60_000,
  // 照会の失敗・時間切れを覚える長さ。
  failureMs: 30_000,
  // 口座ごとの、新しい照会の開始の上限（直近1時間）。進行中の照会に合流するのは数えない。
  perHour: 12,
});

/**
 * config.json の `unattributedRateLimitCap` を読む。無い・読めない値は `observe`（判定だけ記録して止めない）。
 * @param {unknown} raw
 * @returns {{ mode: 'observe' | 'on' | 'off' }}
 */
export function normalizeUnattributedRateLimitCap(raw) {
  const mode = raw && typeof raw === 'object' ? raw.mode : undefined;
  return { mode: UNATTRIBUTED_RATE_LIMIT_MODES.includes(mode) ? mode : 'observe' };
}

/**
 * retry-after を秒で読む（秒数か HTTP 日時）。読めなければ null。
 * @param {unknown} value
 * @param {number} nowMs
 */
export function parseRetryAfterSeconds(value, nowMs) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw == null) return null;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  // 秒の整数でなければ HTTP 日時（IMF-fixdate。例: Tue, 01 Dec 2026 00:00:20 GMT）だけを受ける。
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return null;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * 口座ごとに、枠ヘッダの無い 429 を数える。
 * @param {{ now: () => number, limits?: typeof UNATTRIBUTED_RATE_LIMIT_DEFAULTS }} options
 */
export function createUnattributedRateLimitTracker({ now, limits = UNATTRIBUTED_RATE_LIMIT_DEFAULTS }) {
  const states = new Map();
  const stateOf = accountId => {
    let state = states.get(accountId);
    if (!state) {
      state = { events: [], epoch: 0, lastHold: null };
      states.set(accountId, state);
    }
    return state;
  };
  return {
    /** 429 の見出しを受け取った時点の印（時刻と、成功と成立で進む世代）。照会を待ってから数えるときに使う。 */
    snapshot(account) {
      return { at: now(), epoch: stateOf(account.id).epoch };
    },
    /** 同じ口座の /v1/messages の 2xx。数え直す。 */
    success(account) {
      const state = stateOf(account.id);
      state.events = [];
      state.epoch += 1;
    },
    /**
     * 枠ヘッダの無い 429 を1件数える。条件が成立したら判定を返し、数を0に戻す。
     * snapshot を渡すと、その時刻で数え、見出しの後に成功があった（世代が進んだ）429 は数えない。
     * 止めた（commitHold）ときだけ、次の倍の計算に使う履歴を残す。
     * @returns {null | { rule: 'A' | 'B', count: number, sessions: number, spanSeconds: number, holdSeconds: number }}
     */
    record(account, { session = null, retryAfterSeconds = null, snapshot = null } = {}) {
      const state = stateOf(account.id);
      if (snapshot && snapshot.epoch !== state.epoch) return null;
      const at = snapshot ? snapshot.at : now();
      state.events.push({ at, session: session || 'none' });
      state.events.sort((left, right) => left.at - right.at);
      // 窓は判定する今から数える（照会を待って遅れて数える 429 でも、180秒より古いものは入れない）。
      const current = now();
      state.events = state.events.filter(event => current - event.at <= limits.windowMs);
      if (state.events.length === 0) return null;
      const latest = state.events[state.events.length - 1].at;
      const count = state.events.length;
      const sessions = new Set(state.events.map(event => event.session)).size;
      const spanMs = latest - state.events[0].at;
      let rule = null;
      if (count >= limits.spread.count && sessions >= limits.spread.sessions && spanMs >= limits.spread.spanMs) rule = 'A';
      else if (count >= limits.sustained.count && spanMs >= limits.sustained.spanMs) rule = 'B';
      if (!rule) return null;
      const base = clamp(
        Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : limits.holdDefaultSeconds,
        limits.holdMinSeconds,
        limits.holdMaxSeconds,
      );
      let holdSeconds = base;
      if (state.lastHold) {
        const sinceRelease = now() - state.lastHold.endsAt;
        if (sinceRelease < 0) holdSeconds = Math.max(base, state.lastHold.seconds);
        else if (sinceRelease <= limits.repeatWithinMs) {
          holdSeconds = Math.min(limits.holdCeilingSeconds, Math.max(base, state.lastHold.seconds * 2));
        }
      }
      // 成立で数え直す。成立より前に見出しを受け取った 429 も、新しい並びに入れない。
      state.events = [];
      state.epoch += 1;
      return { rule, count, sessions, spanSeconds: Math.round(spanMs / 1000), holdSeconds };
    },
    /** reload の後、残す口座の id だけを残す（上流の口座が替わった・消えた id は捨てる）。 */
    retain(keep) {
      for (const id of states.keys()) if (!keep(id)) states.delete(id);
    },
    /** 実際に止めた。解除の時刻を、次の倍の計算に使う。 */
    commitHold(account, holdSeconds) {
      stateOf(account.id).lastHold = { endsAt: now() + holdSeconds * 1000, seconds: holdSeconds };
    },
  };
}

/** トークンの生の値を持たないための指紋（メモリ内の鍵だけに使う）。 */
export function credentialKey(accessToken) {
  return createHash('sha256').update(String(accessToken)).digest('hex').slice(0, 16);
}

/**
 * Fable の利用量照会の回数を抑える。トークンごとに結果を覚えるので、トークンが替われば覚えた結果は使わない。
 * @param {{ now: () => number, limits?: typeof REACTIVE_CONFIRM_LIMITS }} options
 */
export function createReactiveConfirmLimiter({ now, limits = REACTIVE_CONFIRM_LIMITS }) {
  const memory = new Map();
  const starts = new Map();
  const memoryOf = accountId => {
    let byToken = memory.get(accountId);
    if (!byToken) {
      byToken = new Map();
      memory.set(accountId, byToken);
    }
    return byToken;
  };
  return {
    /** 照会しない理由（照会してよければ null）。joinable は進行中の照会に合流できるとき。 */
    blockReason(account, accessToken, { joinable = false } = {}) {
      const at = now();
      const byToken = memoryOf(account.id);
      for (const [key, entry] of byToken) if (at >= entry.until) byToken.delete(key);
      const remembered = byToken.get(credentialKey(accessToken));
      if (remembered) return remembered.reason;
      if (joinable) return null;
      const recent = (starts.get(account.id) || []).filter(time => at - time < 3_600_000);
      starts.set(account.id, recent);
      return recent.length >= limits.perHour ? 'hourly-limit' : null;
    },
    /** reload の後、残す口座の id だけを残す。 */
    retain(keep) {
      for (const id of memory.keys()) if (!keep(id)) memory.delete(id);
      for (const id of starts.keys()) if (!keep(id)) starts.delete(id);
    },
    /** 新しい照会を始めた。 */
    started(account) {
      const list = starts.get(account.id) || [];
      list.push(now());
      starts.set(account.id, list);
    },
    /** 照会の結果を覚える。'not-exhausted' は60秒、'failed'・'undecided'（判定できない結果）は30秒。'exhausted' は覚えない。 */
    remember(account, accessToken, result) {
      const byToken = memoryOf(account.id);
      const key = credentialKey(accessToken);
      if (result === 'not-exhausted') byToken.set(key, { until: now() + limits.notExhaustedMs, reason: 'recent-not-exhausted' });
      else if (result === 'failed') byToken.set(key, { until: now() + limits.failureMs, reason: 'recent-failure' });
      else if (result === 'undecided') byToken.set(key, { until: now() + limits.failureMs, reason: 'recent-undecided' });
      else byToken.delete(key);
    },
  };
}
