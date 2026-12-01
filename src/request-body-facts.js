import { requestEffortFromBody } from './usage-observation.js';

const factsByBody = new WeakMap();
const unreadableBodyFacts = Object.freeze({
  model: null, requestEffort: null, userTurnBoundary: false, sessionId: null,
});

// 本文の Buffer ごとに判定に使う値だけを覚える。解析した木は転送中に保持しない。
export function requestBodyFacts(body) {
  const cached = factsByBody.get(body);
  if (cached) return cached;
  const facts = readBodyFacts(body);
  if (Buffer.isBuffer(body)) factsByBody.set(body, facts);
  return facts;
}

function readBodyFacts(body) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return unreadableBodyFacts;
  }
  return {
    model: typeof parsed?.model === 'string' ? parsed.model : null,
    requestEffort: requestEffortFromBody(parsed),
    userTurnBoundary: isParsedUserTurnBoundary(parsed),
    sessionId: sessionIdFromParsedBody(parsed),
  };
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
