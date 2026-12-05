import { types } from 'node:util';
import { requestEffortFromBody } from './usage-observation.js';

const MAX_CACHED_MODEL_LENGTH = 256;
const factsByBody = new WeakMap();
const unreadableBodyFacts = Object.freeze({
  model: null, requestEffort: null, userTurnBoundary: false, sessionId: null,
});

export const MAX_SESSION_KEY_LENGTH = 128;

// 制御文字・改行・空白・カンマ結合された重複ヘッダを鍵にしない。
const SESSION_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

/**
 * セッション鍵を正規化する。
 * 受理しない値は `null` を返すだけで、要求を拒否も記録もしない。
 *
 * @param {unknown} raw ヘッダまたは本文から取り出した値。
 * @returns {string|null} 正規化された鍵。使えなければ `null`。
 */
export function normalizeSessionKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SESSION_KEY_LENGTH) return null;
  return SESSION_KEY_PATTERN.test(trimmed) ? trimmed : null;
}

export function isPlainBodyBuffer(body) {
  // Proxy の処理は呼び出し側に任せ、型の判定でトラップを呼ばない。
  return types.isUint8Array(body) && Object.getPrototypeOf(body) === Buffer.prototype
    && !Object.hasOwn(body, 'toString') && !Object.hasOwn(body, 'valueOf');
}

// 本文の Buffer ごとに判定に使う値だけを覚える。解析した木は転送中に保持しない。
// 作成した Buffer の中身は書き換えず、本文を差し替えるときは新しい Buffer を使う。
export function requestBodyFacts(body, { modelOnly } = {}) {
  const cacheable = isPlainBodyBuffer(body);
  const cached = cacheable ? factsByBody.get(body) : undefined;
  if (cached && (cached.requestEffort !== undefined || modelOnly?.(cached.model))) return cached;
  // model だけを覚えた本文で残りの値が必要になったら、解析し直す。
  const facts = readBodyFacts(body, cached ? undefined : modelOnly);
  if (cacheable && (facts.model?.length ?? 0) <= MAX_CACHED_MODEL_LENGTH) factsByBody.set(body, facts);
  return facts;
}

function readBodyFacts(body, modelOnly) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return unreadableBodyFacts;
  }
  const model = typeof parsed?.model === 'string' ? parsed.model : null;
  if (modelOnly?.(model)) return Object.freeze({ model });

  const rawSessionId = sessionIdFromParsedBody(parsed);
  let sessionId = normalizeSessionKey(rawSessionId);
  // 空白を除いた短い鍵が、元の長い文字列を参照し続けないようにする。
  if (sessionId !== null && sessionId !== rawSessionId) sessionId = Buffer.from(sessionId, 'ascii').toString('ascii');
  return Object.freeze({
    model,
    requestEffort: Object.freeze(requestEffortFromBody(parsed)),
    userTurnBoundary: isParsedUserTurnBoundary(parsed),
    sessionId,
  });
}

// ツール結果は同じ発話の続き。判定できない本文では口座を移さない。
export function isParsedUserTurnBoundary(body) {
  try {
    const last = body?.messages?.at(-1);
    if (last?.role !== 'user') return false;
    if (typeof last.content === 'string') return last.content.length > 0;
    return Array.isArray(last.content) && last.content.length > 0
      && last.content.every(block => ['text', 'image', 'document'].includes(block?.type));
  } catch { return false; }
}

export function sessionIdFromParsedBody(body) {
  if (!body || typeof body !== 'object') return null;
  const userId = body.metadata?.user_id;
  // `user_id` は JSON を文字列にしたもの。構造体で来た場合も読む。
  let parsed = userId;
  if (typeof userId === 'string') {
    try {
      parsed = JSON.parse(userId);
    } catch {
      return null;
    }
  }
  const sessionId = parsed && typeof parsed === 'object' ? parsed.session_id : null;
  return typeof sessionId === 'string' ? sessionId : null;
}
