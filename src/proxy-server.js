import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, join, resolve } from 'node:path';
import { isUserTurnBoundary, urgencyMode, URGENCY_THRESHOLD } from './account-urgency.js';

import {
  commonQuotaEvidence,
  familyQuotaExhaustedOnly,
  isAuthExpiredReason,
  isCommonQuotaExhausted,
  isCredentialRefreshCooldown,
  isQuotaRejectionHold,
  isUnifiedQuotaExhaustion,
  requiresRelogin,
} from './account-manager.js';
import { readCurrentClaudeCredentials } from './claude-credentials.js';
import {
  DEFAULT_USAGE_POLL_INTERVAL_MS,
  DEFAULT_USAGE_REFRESH_CONCURRENCY,
  DEFAULT_USAGE_REFRESH_REQUEST_SPACING_MS,
} from './config.js';
import {
  createSingleFlightTokenRefresher,
  fetchProfile,
  fetchUsage,
  isOAuthOrganizationAccessDenied,
  isOAuthTokenRefreshRateLimit,
  isTokenExpiringSoon,
  OAUTH_BETA_HEADER,
  OAUTH_ORGANIZATION_ACCESS_DENIED,
  OAUTH_ORGANIZATION_ACCESS_DENIED_MESSAGE,
  refreshAccessToken,
} from './oauth.js';
import { createNativeClaudeRefresher } from './native-claude-refresher.js';
import { createRefreshLogFields } from './refresh-log-fields.js';
import { isFableScopeIdentity, parseRateLimitHeaders, scopeMatchesModelFamily } from './quota.js';
import { createQuotaShapeObserver } from './quota-shape-observer.js';
import { requestBodyFacts } from './request-body-facts.js';
import { duplicateRefreshTokenAccountIds } from './secret-store.js';
// 観測整備（PR #42）が sticky から切り出した純関数。実装は `./session-key.js` の
// 1箇所にあり、`./session-affinity.js` はそれを再 export しているだけである。
// 観測側の呼び出しを見分けやすくするため、こちらは別名で束ねたままにする。
import {
  sessionKeyFrom as observationSessionKeyFrom,
  sidHash as observationSidHash,
} from './session-key.js';
import {
  betaHeaderDigest,
  clientVersionFromUserAgent,
  DEFAULT_OBSERVABILITY,
  normalizeObservability,
  observationLogFields,
  parseUsageObservation,
  requestClassFromHeader,
  upstreamAcceptEncoding,
} from './usage-observation.js';
import { buildUsageEvent, createUsageEventWriter, usageFromObservation } from './usage-events.js';
import {
  buildBridgeLogMeta,
  claudeAllUnusable,
  claudeEarliestResetAt,
  claudeQuotaState,
  createGptPoolState,
  DEGRADE_REASON_CREDENTIAL_COOLDOWN,
  DEGRADE_REASON_CREDENTIAL_LOGIN_REQUIRED,
  DEGRADE_REASON_QUOTA_EXHAUSTED,
  formatLogMeta,
  mapClaudeExhaustion,
  mapUpstreamOverloaded,
} from './degrade-state.js';
import {
  DEFAULT_OPENAI_BRIDGE,
  forwardToOpenAiBridge,
  logDegradeMappingConfigNotice,
  resolveOpenAiBridgeSettings,
  shouldRouteToOpenAiBridge,
} from './openai-bridge.js';
import {
  SessionAffinity,
  logSessionAffinityStartupNotice,
  normalizeSessionAffinity,
  sessionKeyFrom,
  sidHash,
} from './session-affinity.js';
import { assertLoopbackProxyHost, isTrustedLocalHttpRequest } from './shared/local-http.js';
import {
  REACTIVE_CONFIRM_LIMITS,
  UNATTRIBUTED_RATE_LIMIT_DEFAULTS,
  createReactiveConfirmLimiter,
  createUnattributedRateLimitTracker,
  normalizeUnattributedRateLimitCap,
  parseRetryAfterSeconds,
} from './unattributed-rate-limit.js';

const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 180000;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_UPSTREAM_CONNECT_RETRIES = 3;
const DEFAULT_UPSTREAM_CONNECT_RETRY_DELAY_MS = 250;
// 受信本文の上限（`config.proxy.maxRequestBodyBytes` で上書きできる）。
// Anthropic の要求サイズ上限は Messages / Token Counting が 32 MB（超過は 413
// `request_too_large`）。その 2 倍の 64 MiB を既定にして、正当な要求は必ず通しつつ、
// 本文を無制限に抱え込む（約 512MiB 超で `Buffer#toString` が投げる）ことを防ぐ。
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
// 上限を超えた後の読み捨ての上限。送信中のクライアントに 413 を届けるには、残りを
// 読み捨ててから閉じる必要がある（読まずに閉じると RST で 413 が捨てられる）。
// 無限には読まない: 捨てる量は既定の上限と同じ 64 MiB まで（loopback なら 1 秒未満）、
// 時間は 10 秒まで。どちらかを超えたら接続を破棄する。
export const DEFAULT_REQUEST_BODY_DRAIN = Object.freeze({
  maxBytes: 64 * 1024 * 1024,
  timeoutMs: 10_000,
});
const REQUEST_BODY_TOO_LARGE = 'REQUEST_BODY_TOO_LARGE';
const REQUEST_AFTER_TOO_LARGE = 'REQUEST_AFTER_TOO_LARGE';
const REACTIVE_QUOTA_CONFIRM_TIMEOUT_MS = 5_000;
const REACTIVE_QUOTA_EXHAUSTION_THRESHOLD = 1;
const REACTIVE_QUOTA_SINGLE_FLIGHT_GRACE_MS = 250;
const SCOPED_USAGE_FIELD_PREFIX = 'scoped_weekly:';
const SCOPED_USAGE_SNAPSHOT_FIELD = 'scoped_weekly:*';
const SCOPED_USAGE_MERGE_FIELD = 'scoped_weekly_merge';
const SCOPED_USAGE_PRESERVE_PREFIX = 'scoped_weekly_preserve:';
const DEFAULT_RESET_CHECK_DELAY_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MIN_USABLE_ACCESS_TOKEN_LIFETIME_MS = 60_000;
// 要求の道の資格情報の読み（3か所）だけが口座のロックを待つ長さ。店の既定より短くし、
// 待ち切れなければ 502 ではなく 429 と Retry-After で試し直しを促す。
const REQUEST_PATH_SECRET_LOCK_WAIT_MS = 45_000;
const SECRET_LOCK_BUSY_RETRY_AFTER_SECONDS = 5;
// 上の読みから来たロックの時間切れだけに付ける印。モジュールの外へは出さない。
const REQUEST_PATH_LOCK_WAIT_EXPIRED = Symbol('request-path-lock-wait-expired');
// バインドが変わってから runtime-state.json へ合流するまでの上限。
// 表そのものは persistState が走るたびに載るので、この時計は「要求の完了を待たない」
// ための予備であり（長時間 SSE・reload 以外の掃除）、新しいファイルは作らない。
const SESSION_AFFINITY_PERSIST_INTERVAL_MS = 5_000;
const SESSION_VIEW_INTERVAL_MS = 3_000;
const STATE_PERSIST_INTERVAL_MS = 5_000;
const guardedUpstreamSockets = new WeakSet();

export function createProxyServer({
  accountManager,
  secretStore,
  credentialAccountsReader = null,
  config,
  reloadAccounts = null,
  reloadOpenAiBridge = null,
  reloadSessionAffinity = null,
  reloadAccountUrgency = null,
  reloadPlanQuota = null,
  reloadFableQuotaCompat = null,
  // Returns the `fiveHourWindow` setting to apply on POST /internal/reload. Not
  // given, the ledger keeps the setting it was built with.
  reloadFiveHourWindow = null,
  reloadObservability = null,
  // `unattributedRateLimitCap`（枠ヘッダの無い 429 が続いたときの上限の mode）を POST /internal/reload で読み直す。
  reloadUnattributedRateLimitCap = null,
  // 試験用の注入口。本番は既定のまま（src/unattributed-rate-limit.js）。
  unattributedRateLimitLimits = UNATTRIBUTED_RATE_LIMIT_DEFAULTS,
  reactiveConfirmLimits = REACTIVE_CONFIRM_LIMITS,
  allowLiveClaudeCodeCredentials = true,
  tokenRefresher = null,
  currentCredentialReader = readCurrentClaudeCredentials,
  currentProfileFetcher = fetchProfile,
  usageFetcher = fetchUsage,
  reactiveQuotaConfirmTimeoutMs = REACTIVE_QUOTA_CONFIRM_TIMEOUT_MS,
  logger = null,
  stateWriter = null,
  // 起動時の復元。`credentialChangedAccountIds` は cli.js が
  // `accountManager.restoreState()` の戻り値をそのまま渡す（資格情報が別物になった口座へのバインドを捨てるため）。
  savedState = null,
  credentialChangedAccountIds = null,
  sessionAffinityPersistIntervalMs = SESSION_AFFINITY_PERSIST_INTERVAL_MS,
  sessionViewWriter = null,
  sessionViewIntervalMs = SESSION_VIEW_INTERVAL_MS,
  sessionViewReservedPaths = [],
  statePersistIntervalMs = STATE_PERSIST_INTERVAL_MS,
  platform = process.platform,
  serviceGeneration = null,
  // live 参照で普段のログインを読む置き場の識別子（macOS は Keychain の service 名、Linux は
  // 資格情報ファイルの絶対パス）。起動時に1回計算した固定値で、秘密ではない。
  // GET /internal/health が返すだけで、読み取りには使わない。渡されなければ health に出さない。
  credentialReference = null,
  // 試験用の注入口。本番は既定（DEFAULT_REQUEST_BODY_DRAIN）のまま。
  requestBodyDrain = DEFAULT_REQUEST_BODY_DRAIN,
  // 日付ごとの usage-events-YYYYMMDD.jsonl の出力先。**明示されたときだけ**書く（本番は src/cli.js の
  // runServer が渡す）。既定を実ディレクトリにすると、これを渡さない既存テストが
  // 実行のたびに実マシンの ~/.config/claude-rotator/usage-events/ へ書いてしまう。
  usageEventsDir = null,
  // 試験用の注入口（書込の停滞・chmod 失敗を再現する writer を渡す）。本番は渡さない。
  usageEventWriter: injectedUsageEventWriter = null,
  // 知らせの見張り（src/alert-watch.js の createAlertWatch の戻り値）。本番は src/cli.js の
  // runServer が渡す。既定は見張り無しで、応答もログも現行とバイト単位で同一になる。
  alertWatch = null,
}) {
  assertLoopbackProxyHost(config.proxy?.host || '127.0.0.1');
  const upstream = config.upstream || 'https://api.anthropic.com';
  const quotaShapeObserver = config.quotaObservation?.enabled === true
    ? createQuotaShapeObserver({ enabled: true, logger, now: () => accountManager.now() })
    : null;
  const usageEventWriter = injectedUsageEventWriter
    || (usageEventsDir ? createUsageEventWriter({ dir: usageEventsDir, logger }) : null);
  const upstreamIdleTimeoutMs = config.proxy?.upstreamIdleTimeoutMs
    ?? config.upstreamIdleTimeoutMs
    ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
  const upstreamConnectTimeoutMs = config.proxy?.upstreamConnectTimeoutMs
    ?? config.upstreamConnectTimeoutMs
    ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS;
  const upstreamConnectRetries = config.proxy?.upstreamConnectRetries
    ?? config.upstreamConnectRetries
    ?? DEFAULT_UPSTREAM_CONNECT_RETRIES;
  const upstreamConnectRetryDelayMs = config.proxy?.upstreamConnectRetryDelayMs
    ?? config.upstreamConnectRetryDelayMs
    ?? DEFAULT_UPSTREAM_CONNECT_RETRY_DELAY_MS;
  const maxRequestBodyBytes = normalizeMaxRequestBodyBytes(config.proxy?.maxRequestBodyBytes, logger);
  // 本文が上限を超えた要求には 413 を `Connection: close` で返すが、閉じるまでの間に同じ接続で
  // 続けて届いた（パイプライン化された）要求も Node は処理関数へ渡す。その要求を上流へ転送しても
  // 応答はクライアントへ届かないので、転送せずに捨てる。一方、上限を超えた要求より先に届いた要求は
  // 今までどおり上流へ転送して応答する（Node は応答を要求の届いた順に出すので、先の要求に応答
  // しないと、後ろの 413 も送られないまま止まる）。
  // 前後を分けるため、処理関数の最初の文（最初の await より前）で要求に到着の番号を振る。処理関数の
  // 同期の部分は Node が要求を解釈した順に走るので、番号は同じ接続の中で届いた順になる。接続には
  // 最初に上限を超えた要求の番号を印として付け（後から上限を超えた要求の番号では上書きしない）、
  // 番号が印より大きい要求だけを捨てる。各要求の処理関数は、先の要求が本文を読み終える前に始まる
  // ことがあるので、この比べ方は処理関数の先頭・本文を読み終えた後・413 を返す前の3か所で行う。
  let requestArrivalCount = 0;
  const requestArrivalOrder = new WeakMap();
  const firstTooLargeOrderBySocket = new WeakMap();
  const arrivedAfterTooLarge = req => {
    const firstTooLarge = req.socket ? firstTooLargeOrderBySocket.get(req.socket) : undefined;
    return firstTooLarge !== undefined && requestArrivalOrder.get(req) > firstTooLarge;
  };
  const readBody = req => readRequestBody(req, maxRequestBodyBytes).then(
    body => {
      if (arrivedAfterTooLarge(req)) throw requestAfterTooLargeError();
      return body;
    },
    error => {
      const order = requestArrivalOrder.get(req);
      if (error?.code === REQUEST_BODY_TOO_LARGE && req.socket && order !== undefined) {
        const firstTooLarge = firstTooLargeOrderBySocket.get(req.socket);
        if (firstTooLarge === undefined || order < firstTooLarge) firstTooLargeOrderBySocket.set(req.socket, order);
      }
      throw error;
    },
  );
  const resolvedTokenRefresher = tokenRefresher || defaultTokenRefresher({
    platform,
    nativeOptions: {
      onCleanupError(error) {
        logger?.(`${new Date().toISOString()} credential-refresh-cleanup result=failed errorType=${error?.code || error?.name || 'unknown'}`);
      },
    },
  });
  // 見張りを呼ぶ唯一の口。見張りの誤り（投げる・拒否する Promise を返す）は握りつぶし、
  // Promise を返しても待たない——見張りが壊れても遅れても、要求は待たされず結果も変わらない。
  const callAlertWatch = (method, ...args) => {
    if (!alertWatch) return undefined;
    try {
      const result = alertWatch[method]?.(...args);
      if (typeof result?.then === 'function') {
        result.then(undefined, () => {});
        return undefined;
      }
      return result;
    } catch {
      return undefined;
    }
  };
  // 台帳へ期限の数を渡す口（status の口座の行の loginExpiry になる）。見張りへ渡すのと同じ数を渡す。
  // 台帳が投げても握りつぶし、要求も更新の結果も変えない。
  const noteLoginExpiry = (context, expiresAt) => {
    try {
      accountManager.noteLoginExpiry?.(alertAccountId(context), expiresAt);
    } catch {
      // 表示の値が1回古いままになるだけで、要求には響かない。
    }
  };
  const refreshLogFields = createRefreshLogFields();
  const coordinatedTokenRefresher = createSingleFlightTokenRefresher(
    refreshTokenWithCredentialSafety,
    {
      // Credential writes and native handoffs are serialized by the secret
      // store. Do not let a completed refresh result cross a later account
      // relink that happens to present the old refresh token.
      retentionMs: 0,
      // 見張りへは口座の id・失敗の分類・更新用の資格情報の期限の数だけを渡す。
      // context と refreshed はトークンを持つので、そのものは渡さない。
      onSuccess({ context, refreshed, rotated }) {
        logger?.(`${new Date().toISOString()} credential-refresh account=${context?.accountId || 'unknown'} result=success rotated=${rotated} expiresAt=${formatCredentialExpiry(refreshed.expiresAt)}${refreshLogFields.success({ context, refreshed })}`);
        // 更新の結果に期限が無いときは、保管庫に残る元の期限（`{ ...currentSecret, ...refreshed }`）を渡す。
        // 期限の数はここで1回だけ計算し、台帳と見張りへ同じ数を渡す。
        const expiresAt = refreshCredentialExpiry(refreshed?.refreshTokenExpiresAt ?? context?.refreshTokenExpiresAt);
        noteLoginExpiry(context, expiresAt);
        callAlertWatch('noteRefreshSucceeded', alertAccountId(context), { refreshCredentialExpiresAt: expiresAt });
      },
      onFailure({ context, error, deferred = false }) {
        const retry = error?.retryAfterMs
          ? ` retryAfterSec=${Math.ceil(error.retryAfterMs / 1000)}`
          : '';
        const retrySource = ['provider', 'fallback', 'fixed'].includes(error?.retryAfterSource)
          ? ` retrySource=${error.retryAfterSource}`
          : '';
        const result = deferred ? 'deferred' : 'failed';
        logger?.(`${new Date().toISOString()} credential-refresh account=${context?.accountId || 'unknown'} result=${result} errorType=${credentialRefreshErrorType(error)}${retry}${retrySource}${refreshLogFields.failure({ context, error, deferred })}`);
        // 古い資格情報で送り続ける間も要求ごとに呼ばれる。同じ状態の重複は見張りが抑える。
        const expiresAt = refreshCredentialExpiry(context?.refreshTokenExpiresAt);
        noteLoginExpiry(context, expiresAt);
        callAlertWatch('noteRefreshFailed', alertAccountId(context), credentialRefreshErrorType(error), {
          refreshCredentialExpiresAt: expiresAt,
        });
      },
    },
  );
  const duplicateRefreshAccountIds = new Set();
  const duplicateRefreshAccounts = new WeakSet();
  let credentialOwnershipRestartRequired = false;
  let operationalStateCheck = Promise.resolve();
  let operationalStateReady = false;

  const usageObservationTracker = createUsageObservationTracker();
  const usageRequestOptions = {
    connectTimeoutMs: upstreamConnectTimeoutMs,
    connectRetries: upstreamConnectRetries,
    connectRetryDelayMs: upstreamConnectRetryDelayMs,
  };
  const usageRefresher = createUsageRefresher({
    accountManager,
    secretStore,
    tokenRefresher: coordinatedTokenRefresher,
    currentCredentialReader,
    currentProfileFetcher,
    usageFetcher,
    usageRequestOptions,
    usageObservationTracker,
    quotaShapeObserver,
    allowLiveClaudeCodeCredentials,
    usageRefreshConcurrency: usagePollingConcurrency(config, accountManager.accounts.length),
    usageRefreshRequestSpacingMs: usagePollingRequestSpacingMs(config),
    beforeRefresh: async () => {
      await operationalStateCheck;
      if (credentialOwnershipRestartRequired) throw credentialOwnershipRestartError();
    },
    duplicateRefreshAccountIds,
    logger,
  });
  // 枠ヘッダの無い 429 が同じ口座で続いたときの上限。mode は observe（判定だけ記録）が既定。
  let unattributedRateLimitCap = normalizeUnattributedRateLimitCap(config.unattributedRateLimitCap);
  const unattributedRateLimit = {
    tracker: createUnattributedRateLimitTracker({ now: () => accountManager.now(), limits: unattributedRateLimitLimits }),
    mode: () => unattributedRateLimitCap.mode,
  };
  const reactiveConfirmLimiter = createReactiveConfirmLimiter({ now: () => accountManager.now(), limits: reactiveConfirmLimits });
  const reactiveQuotaConfirmer = createReactiveQuotaConfirmer({
    accountManager,
    secretStore,
    limiter: reactiveConfirmLimiter,
    currentCredentialReader,
    usageFetcher,
    usageRequestOptions,
    usageObservationTracker,
    quotaShapeObserver,
    allowLiveClaudeCodeCredentials,
    timeoutMs: positiveTimeoutOrDefault(
      reactiveQuotaConfirmTimeoutMs,
      REACTIVE_QUOTA_CONFIRM_TIMEOUT_MS,
    ),
    logger,
  });
  const usageScheduler = createUsageRefreshScheduler({
    config,
    usageRefresher,
    persistState,
  });
  // sticky affinity の表と設定は reload で差し替わるので `let` で持つ。宣言だけを
  // persistState より前に置き、生成は degradeMapping の通知の直後（下）で行う——
  // 起動ログの並びを1行も変えないためである。
  let sessionAffinitySettings = null;
  let sessionAffinity = null;
  // 表が変わってから保存されるまでの繋ぎ。バインドが変わったときだけ
  // 立ち、`lastSeen` の更新では立たない。persistState が走れば下ろす。
  let affinityDirty = false;
  let affinityPersistTimer = null;
  let stateDirty = false;
  let statePersistTimer = null;
  let lastStatePersistAt = -Infinity;
  let serverClosed = false;
  // 応答を送り終えた後も、解凍と使用量の集計が続くことがある。
  const pendingStateRequests = new Map();
  // sid 付与率の母数。要求単位で数える——鍵を抽出できた要求 ÷ この proxy が
  // 転送した要求である。表の `summary()` はセッション単位の集計しか持たないので
  // 要求の数はここで数える。表を作り直すたびに 0 から数え直す。
  let affinityRequestCounts = createAffinityRequestCounts();
  function affinityPersistEnabled() {
    // `mode:"off"` と `persist:false` では節そのものを作らない（未記載構成の
    // runtime-state.json を現行とバイト同一に保つため）。
    return Boolean(sessionAffinity) && sessionAffinitySettings?.persist === true;
  }
  function cancelAffinityPersistTimer() {
    if (!affinityPersistTimer) return;
    clearTimeout(affinityPersistTimer);
    affinityPersistTimer = null;
  }
  function scheduleAffinityPersist() {
    if (!stateWriter || !affinityPersistEnabled()) return;
    affinityDirty = true;
    if (serverClosed) {
      persistState();
      return;
    }
    if (affinityPersistTimer) return;
    affinityPersistTimer = setTimeout(() => {
      affinityPersistTimer = null;
      if (affinityDirty) persistState();
    }, sessionAffinityPersistIntervalMs);
    // 保存の予約でプロセスを生かし続けない（要求が無ければ落ちてよい）。
    affinityPersistTimer.unref?.();
  }
  function cancelStatePersistTimer() {
    if (!statePersistTimer) return;
    clearTimeout(statePersistTimer);
    statePersistTimer = null;
  }
  function scheduleStatePersist(delayMs) {
    stateDirty = true;
    if (statePersistTimer || serverClosed) return;
    statePersistTimer = setTimeout(async () => {
      statePersistTimer = null;
      if (!stateDirty) return;
      let now = lastStatePersistAt;
      try {
        now = accountManager.now();
        await persistState();
      } catch (error) {
        retryStatePersist(now);
        logStatePersistFailure(error);
      }
    }, Math.max(0, Math.min(delayMs, statePersistIntervalMs)));
    statePersistTimer.unref?.();
  }
  function retryStatePersist(now) {
    affinityDirty = affinityPersistEnabled();
    cancelAffinityPersistTimer();
    cancelStatePersistTimer();
    lastStatePersistAt = now;
    scheduleStatePersist(statePersistIntervalMs);
  }
  function logStatePersistFailure(error, strict = false) {
    logger?.(strict || accountManager.quotaRecoveryEnabled()
      ? 'quota_recovery result=persistence-failed' : `state persist failed: ${shortErrorMessage(error)}`);
  }
  let persistTail = Promise.resolve();
  function persistState({ strict = false } = {}) {
    if (!stateWriter) {
      if (strict) return Promise.reject(new Error('Recovery persistence unavailable'));
      return;
    }
    const snapshot = accountManager.exportState();
    // 既存の runtime-state.json へ相乗りする。新しいファイルは作らない。
    if (affinityPersistEnabled()) {
      snapshot.sessionAffinity = sessionAffinity.export();
    }
    affinityDirty = false;
    cancelAffinityPersistTimer();
    stateDirty = false;
    cancelStatePersistTimer();
    lastStatePersistAt = accountManager.now();
    const write = persistTail.then(() => stateWriter(snapshot));
    const settled = write.catch(error => {
      // 後続のスナップショットがあれば、失敗した書き込みの代わりになる。
      if (persistTail === settled) retryStatePersist(accountManager.now());
      logStatePersistFailure(error, strict);
    });
    persistTail = settled;
    return strict ? write : persistTail;
  }
  async function flushState() {
    try {
      const finishing = [];
      for (const [response, pending] of pendingStateRequests) {
        if (response.writableFinished) finishing.push(pending);
      }
      if (finishing.length > 0) await Promise.all(finishing);
      await (stateDirty || affinityDirty ? persistState() : persistTail);
    } catch {
      // 終了処理は保存の成否にかかわらず進める。
    }
  }
  const checkPersistedRefreshIntents = async () => {
    if (await reconcilePersistedRefreshIntents({ accountManager, secretStore, logger })) {
      await persistState();
    }
  };
  const checkInitialCredentialState = async () => {
    replaceSet(
      duplicateRefreshAccountIds,
      await withCredentialSetLock(
        secretStore,
        () => duplicateRefreshTokenAccountIds(accountManager.accounts, secretStore),
      ),
    );
    if (parkDuplicateRefreshTokenAccounts({
      accountManager,
      duplicateRefreshAccountIds,
      duplicateRefreshAccounts,
    })) {
      await persistState();
    }
    await checkPersistedRefreshIntents();
  };
  async function refreshTokenWithCredentialSafety(refreshToken, context = {}) {
    const beforeHandoff = context.beforeHandoff;
    return resolvedTokenRefresher(refreshToken, {
      ...context,
      beforeHandoff: async () => {
        const credentialAccounts = credentialAccountsReader
          ? await credentialAccountsReader()
          : accountManager.accounts;
        if (!Array.isArray(credentialAccounts)) {
          throw new Error('Credential account configuration is invalid');
        }
        const nextDuplicateIds = await duplicateRefreshTokenAccountIds(
          credentialAccounts,
          secretStore,
        );
        replaceSet(duplicateRefreshAccountIds, nextDuplicateIds);
        if (parkDuplicateRefreshTokenAccounts({
          accountManager,
          duplicateRefreshAccountIds,
          duplicateRefreshAccounts,
        })) {
          await persistState();
        }
        if (nextDuplicateIds.has(context.accountId)) {
          throw duplicateRefreshTokenError();
        }
        await beforeHandoff?.();
      },
    });
  }
  operationalStateCheck = checkInitialCredentialState();
  operationalStateCheck.then(() => { operationalStateReady = true; }, () => {});

  // openaiBridge の設定解決結果はここでキャッシュする（起動時に1回、以後は
  // POST /internal/reload のときだけ再計算する）。毎リクエスト resolveOpenAiBridgeSettings()
  // を呼び直すと正規表現の再コンパイルとログの洪水を招く。
  // キャッシュ観測の設定。openaiBridge と同じく、起動時に1回だけ解決して
  // POST /internal/reload のときだけ作り直す。
  let observabilitySettings = normalizeObservability(config.observability);
  let openaiBridgeSettings = resolveOpenAiBridgeSettings(config);
  if (openaiBridgeSettings.warning) {
    logger?.(`${new Date().toISOString()} openai-bridge config-warning ${openaiBridgeSettings.warning}`);
  }
  // degradeMapping の設定通知。reload 時も同じ関数を呼ぶ。
  // degradeMapping を書いていない構成では1行も出ない。
  logDegradeMappingConfigNotice(openaiBridgeSettings, logger);

  // sticky affinity。設定は必ず normalizeSessionAffinity() を通す
  // ——生の config.sessionAffinity を渡すとクランプも未知 mode→off も効かない。
  // `mode:"off"`（既定・未記載構成）では表そのものを作らず forwardWithRotation へも渡さない
  // ので、応答もログも現行とバイト単位で同一になる。起動時の1行（logSessionAffinityStartupNotice）も出ない。
  function createSessionAffinityFor(settings) {
    if (settings.mode === 'off') return null;
    affinityRequestCounts = createAffinityRequestCounts();
    return new SessionAffinity({
      mode: settings.mode,
      idleTtlMs: settings.idleTtlMs,
      maxSessions: settings.maxSessions,
      warmTtlMs: settings.warmTtlMs,
      // 台帳と同じ時計を読む（試験クロックを注入した検証で TTL がずれない）。
      now: () => accountManager.now(),
      logger,
      onChange: scheduleAffinityPersist,
    });
  }
  sessionAffinitySettings = normalizeSessionAffinity(config.sessionAffinity);
  function configureUrgency() {
    const requested = urgencyMode(config.accountUrgency);
    const blocked = requested === 'on' && sessionAffinitySettings.mode !== 'on';
    accountManager.configureAccountUrgency({ mode: blocked ? 'shadow' : requested, order: config.accountUrgency?.order });
    if (accountManager.urgency) accountManager.urgency.activationBlock = blocked ? 'session-affinity-required' : null;
    accountManager.setUrgencyNotifier(notice => alertWatch?.notice?.(notice) === true);
  }
  configureUrgency();
  accountManager.configurePlanQuota(config.planQuota);
  // `fableQuotaCompat` (off unless the section says exactly "on"). It is kept on
  // this server's account ledger, so another server in the same process is not
  // affected. A section with any other mode is read as off and logged once; an
  // absent section or an explicit "off" logs nothing, so the default
  // configuration's log is unchanged. The line is written again only when it
  // changes across reloads.
  let fableQuotaCompatNotice = null;
  function applyFableQuotaCompat() {
    const raw = config.fableQuotaCompat;
    const mode = accountManager.configureFableQuotaCompat(raw);
    const notice = mode === 'on' ? 'fable-quota-compat mode=on'
      : raw != null && raw.mode !== 'off' ? 'fable-quota-compat warning=invalid-mode mode=off' : null;
    if (notice && notice !== fableQuotaCompatNotice) {
      try { logger?.(notice); } catch {}
    }
    fableQuotaCompatNotice = notice;
  }
  applyFableQuotaCompat();
  accountManager.setQuotaRecoveryPersistence(Boolean(stateWriter), usagePollingEnabled(config));
  let pollingWarningShown = false;
  function warnWithoutUsagePolling() {
    const active = accountManager.planQuotaMode === 'on' || accountManager.urgency?.mode === 'on';
    const needsWarning = active && !usagePollingEnabled(config);
    if (needsWarning && !pollingWarningShown) {
      try { logger?.('quota-policy warning=usage-polling-disabled recovery=last-known-weekly'); } catch {}
    }
    pollingWarningShown = needsWarning;
  }
  warnWithoutUsagePolling();
  // 台帳へ渡すのは真偽値1つだけ。`mode:"off"` では現行のまま
  // ——`events` は保存も復元もされず、メモリ上限も効かない。
  accountManager.setEventHistoryEnabled(sessionAffinitySettings.mode !== 'off');
  logSessionAffinityStartupNotice(sessionAffinitySettings, {
    switchThreshold: accountManager.switchThreshold,
    logger,
  });
  sessionAffinity = createSessionAffinityFor(sessionAffinitySettings);
  // 保存済みの表を読み戻す。台帳の復元（cli.js の restoreState）は既に終わっていて、
  // その戻り値が `credentialChangedAccountIds` として届いている——順序を逆にすると資格情報が
  // 別物になった口座へのバインドを残す。節が無いのは「壊れている」ではない
  // ので、その場合は `affinity_restore skipped=` の1行を出さない。
  if (sessionAffinity && sessionAffinitySettings.persist && savedState?.sessionAffinity != null) {
    sessionAffinity.restore(savedState.sessionAffinity, {
      accountManager,
      credentialChangedAccountIds,
    });
  }

  let sessionViewTimer = null;
  let sessionViewClosed = false;
  let sessionViewWrite = null;
  let sessionViewWriteFailed = false;

  function stopSessionViewTimer() {
    if (sessionViewTimer === null) return;
    clearInterval(sessionViewTimer);
    sessionViewTimer = null;
  }

  function configureSessionView() {
    const { viewFile } = sessionAffinitySettings;
    const reserved = viewFile !== null && isSessionViewReservedPath(viewFile, sessionViewReservedPaths);
    if (viewFile === null && config.sessionAffinity?.viewFile != null) {
      logger?.('affinity_view_file warning=invalid-path');
    } else if (reserved) {
      logger?.('affinity_view_file warning=reserved-path');
    }
    if (sessionViewClosed || !sessionViewWriter || !sessionAffinity || viewFile === null || reserved) {
      stopSessionViewTimer();
    } else if (sessionViewTimer === null) {
      sessionViewTimer = setInterval(() => {
        if (!operationalStateReady || sessionViewWrite !== null) return;
        sessionViewWrite = writeSessionView().finally(() => { sessionViewWrite = null; });
      }, sessionViewIntervalMs);
      sessionViewTimer.unref?.();
    }
  }

  async function writeSessionView() {
    let failed = false;
    try {
      const { mode, viewFile } = sessionAffinitySettings;
      const generatedAt = accountManager.now();
      const status = accountManager.getStatus();
      const accounts = Object.fromEntries((status.accounts || []).map(({ id, name, status, quota }) => [id, {
        name: typeof name === 'string' && name.includes('@') ? null : name ?? null,
        // 表示名の最初の `@` より前（`@` が無ければ表示名そのまま）。空になるときと
        // 表示名が文字列でないときは null。
        label: typeof name === 'string' ? name.split('@', 1)[0] || null : null,
        status: status ?? null,
        quota: quota == null ? null : {
          unified7d: quota.unified7d ?? null,
          unified7dReset: quota.unified7dReset ?? null,
          weeklyScoped: (quota.weeklyScoped ?? []).map(limit => ({
            key: limit.key ?? null,
            utilization: limit.utilization ?? null,
            resetAt: limit.resetAt ?? null,
          })),
        },
      }]));
      const sessions = Object.fromEntries(sessionAffinity.viewEntries({ now: generatedAt, families: ['fable'] })
        .map(({ k, ...view }) => [k, view]));
      await sessionViewWriter(viewFile, {
        v: 1,
        generatedAt,
        affinityMode: mode,
        currentAccount: status.currentAccount ?? null,
        accounts,
        sessions,
      });
    } catch {
      failed = true;
    }
    if (failed === sessionViewWriteFailed) return;
    sessionViewWriteFailed = failed;
    try {
      logger?.(`session_view_file result=${failed ? 'write-failed' : 'recovered'}`);
    } catch {}
  }

  // status JSON へ足す `sessionAffinity` 節。組み立てはこの1箇所だけで行い、
  // 台帳の `getStatus()` を返すすべての経路が `statusJson()` を通る。**`mode:"off"` では
  // キー自体を出さない**ので、未記載構成の JSON は現行とバイト同一である。
  function sessionAffinityStatusSection() {
    if (!sessionAffinity || sessionAffinitySettings?.mode === 'off') return null;
    const summary = sessionAffinity.summary();
    const { proxied, keyed } = affinityRequestCounts;
    const newAssignmentOrderFor = modelFamily => accountManager.newAssignmentOrder({
      modelFamily,
      assignStopUtilization: sessionAffinitySettings.assignStopUtilization,
      sessionCounts: summary.warmSessionsByAccount,
    });
    return {
      mode: sessionAffinitySettings.mode,
      sessions: summary.sessions,
      capacity: summary.capacity,
      // 「温かい」の境界そのもの。下の2つの口座別の数をどう読めば
      // よいかがこの値で決まるので、数だけを出して窓を出さない形にはしない。
      warmTtlMs: summary.warmTtlMs,
      // 口座別の合計はセッション総数と一致しない（系統別副バインドで1セッションが
      // 複数の口座に数えられるため）。
      sessionsByAccount: summary.sessionsByAccount,
      // そのうち「最後に触れてから warmTtlMs 以内」＝上流のキャッシュがまだ生きている
      // 見込みの本数。冷えた固定の解放（coldReassignTarget）が効いているかは、
      // この2つの差を見れば分かる。
      warmSessionsByAccount: summary.warmSessionsByAccount,
      switchesByReason: summary.switchesByReason,
      evictionsByReason: summary.evictionsByReason,
      requests: { proxied, keyed },
      sidRate: proxied > 0 ? Math.round((keyed / proxied) * 10_000) / 10_000 : null,
      // 新しいセッションの割り当て順（読み取り専用）。固定が効くのは `on` だけなので、
      // `observe` ではキー自体を出さない。系統と割り当てを止める線は、要求の予約が選ぶ側へ
      // 渡すのと同じ値を渡す。温かい数は、上の `warmSessionsByAccount` に出しているのと
      // 同じ値を渡す（要求の予約は Map で渡すが、ここの入れ物は素のオブジェクト）。
      // 送り先の散らばりを測る2つ（`on` だけ）。`detoursByAccount` は迂回中のセッションの数を
      // 迂回先の口座ごとに数えたもの、`dispersion` は同じセッションの続く要求で、実際に送った
      // 口座が前の要求と変わった割合（直近60分）である。
      ...(sessionAffinitySettings.mode === 'on'
        ? {
          newAssignmentOrder: {
            fable: newAssignmentOrderFor('fable'),
            other: newAssignmentOrderFor(null),
          },
          detoursByAccount: summary.detoursByAccount,
          dispersion: sessionAffinity.dispersion(),
        }
        : {}),
    };
  }
  // GET /internal/session/<sid>[?family=<系統>] の本文。セッション固定の表は書き換えない。
  // 口座の値は /internal/status と同じ getStatus() で読むため、台帳には /internal/status を読んだときと同じ
  // 更新（過ぎた停止期限の解除などの整理、それに伴うイベントの記録、回復確認が有効なときの時計の観測）が起きる。
  // sid は proxy 行の `sid=` と同じ「セッション鍵の SHA-256 先頭12桁」。statusline が
  // stdin の session_id から同じ値を作り、そのセッションを実際に処理している口座の値を読むための口。
  // セッション固定が off・表に無い・期限切れのときは `session: null`（200）を返す。
  function sessionStatusJson(url) {
    const parsed = new URL(url, 'http://claude-rotator.local');
    const sid = parsed.pathname.slice('/internal/session/'.length);
    if (!/^[0-9a-f]{12}$/.test(sid)) {
      return [400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'sid must be 12 lowercase hex characters' },
      }];
    }
    const familyParam = parsed.searchParams.get('family');
    if (familyParam !== null && !/^[a-z0-9-]{1,32}$/.test(familyParam)) {
      return [400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'family must match [a-z0-9-]{1,32}' },
      }];
    }
    const status = accountManager.getStatus();
    const mode = sessionAffinity ? (sessionAffinitySettings?.mode ?? 'off') : 'off';
    const view = sessionAffinity && mode !== 'off'
      ? sessionAffinity.peek(sid, { modelFamily: familyParam })
      : null;
    const byId = new Map((status.accounts || []).map(item => [item.id, item]));
    const accountView = id => {
      if (typeof id !== 'string') return null;
      const item = byId.get(id);
      if (!item) return { id, name: null, status: null, quota: null };
      return { id: item.id, name: item.name ?? null, status: item.status ?? null, quota: item.quota ?? null };
    };
    return [200, {
      sid,
      family: familyParam,
      affinityMode: mode,
      currentAccount: status.currentAccount ?? null,
      currentAccountName: status.currentAccountName ?? null,
      session: view
        ? {
          lastSent: accountView(view.lastSent),
          detour: accountView(view.detour),
          bound: accountView(view.bound),
          home: view.home,
          families: view.families,
          lastSeen: view.lastSeen,
          requests: view.requests,
          switches: view.switches,
        }
        : null,
    }];
  }

  // status JSON の末尾へ足す `alerts` 節。見張りが無い・`alerts` の設定が無いときは
  // キー自体を出さないので、その構成の JSON は現行とバイト同一である。
  function statusJson(status = accountManager.getStatus()) {
    const section = sessionAffinityStatusSection();
    const withAffinity = section ? { ...status, sessionAffinity: section } : status;
    const alerts = callAlertWatch('statusSection');
    return alerts && typeof alerts === 'object' ? { ...withAffinity, alerts } : withAffinity;
  }

  // 見張りの結線。口座の状態が変わるたびに台帳の行を渡し、散らばりは `on` の表から読ませる。
  // 見張りが無ければ何も登録しない。
  if (alertWatch) {
    accountManager.setStateListener((account, details) => callAlertWatch('onAccountState', account, details));
    callAlertWatch('setDispersionSource', () => (
      sessionAffinity && sessionAffinitySettings?.mode === 'on' ? sessionAffinity.dispersion() : null
    ));
  }

  // GPT プール状態。プロセス内メモリだけで持ち、
  // degradeMapping が無効な構成では生成しない（null＝forwardToOpenAiBridge へも渡らず、
  // 応答もログも現行と完全に同一になる）。
  // 設計判断: POST /internal/reload では設定を読み直すだけでなく、学習済みの
  // 状態も破棄して作り直す。ロールバック（無効化→reload→再有効化）で古い unusable が
  // 残ると、実際には回復しているのに最大 gptPoolUnusableTtlMs の間 403 で止めてしまう。
  // 未知（unknown）は「利用可能扱い」なので、破棄は常に安全側へ倒れる。
  const createGptPoolStateFor = settings => (settings.degradeMapping?.enabled === true
    ? createGptPoolState({
      unusableTtlMs: settings.degradeMapping.gptPoolUnusableTtlMs,
      // 層1（GPT プール状態の学習・解除の変更とキャッシュ非学習）は recoveryWaitEnabled の配下に置く。
      // 層1 は 403 書換の条件（GPT プールが unusable か）を通じて応答バイトを変えうる
      // ので、「フラグ off ＝現行とバイト互換」を保つには同じフラグで切る必要がある。
      recoveryWaitEnabled: settings.degradeMapping.recoveryWaitEnabled === true,
    })
    : null);
  let gptPoolState = createGptPoolStateFor(openaiBridgeSettings);

  // 「Claude の口座がもう使えない」として 429 を
  // 書き出す**すべての**経路（P-a〜P-g の7系統）が、書き出す直前に必ずここを通る。
  // 経路ごとの個別書換ロジックは書かない（1か所でも漏れると「ある条件でだけ退避
  // しない」という再現困難な不具合になるため）。
  //
  // degradeMapping が無効な構成では呼び出し側へ渡さない（下の forwardWithRotation
  // の条件つきスプレッド）ので、応答もログも現行とバイト単位で同一になる。
  // ここでも enabled をもう一度見るのは、POST /internal/reload で無効化された直後の
  // 進行中要求が古い判定へ落ちないようにするためである。
  const applyClaudeExhaustionMapping = (candidate, {
    mapPath = null,
    modelFamily = null,
    headersSent = false,
    // 写像後の応答が名乗る理由（`x-claude-rotator-reason`）。
    // 資格情報起因になりうるのは P-d だけなので、そこだけが明示的に分類を渡す。
    // 渡さない経路（上流 429 と局所合成の 429）は既定の quota_exhausted になる。
    reason = null,
  } = {}) => {
    const mapping = openaiBridgeSettings.degradeMapping;
    if (mapping?.enabled !== true || !candidate) return candidate;
    // 判定根拠は accountManager の台帳（isAvailable）であって応答の見た目ではない。
    // GPT 側は学習済みの (pool) 鍵だけを見る。
    const pool = gptPoolState ? gptPoolState.read().pool : null;
    const gptState = pool?.state || 'unknown';
    const allUnusable = claudeAllUnusable(accountManager, modelFamily);
    // 403（恒久拒否）へ昇格してよいかは**共通枠**（modelFamily 無し）で問い直す。
    // scopeMatchesModelFamily() は modelFamily=null のとき Fable 週次サブキャップを
    // 無視するので、「Fable のサブキャップだけが全口座で切れているが共通枠は残って
    // いる」状態はここで false になり、403 ではなく 529 のまま Opus へ退避できる
    // （gpt-* 経路が最初から null で問うているのと同じ根拠）。
    // modelFamily が無い要求では同じ判定なので台帳を二度引かない。
    const commonAllUnusable = allUnusable
      ? (modelFamily ? claudeAllUnusable(accountManager, null) : true)
      : false;
    // 層2（recoveryWaitEnabled のときだけ）: 共通枠の空きを三値で問い直す。判定不能
    // （判定関数が無い・口座0件・判定中の例外）を「空きあり」へ丸めず、待機側へ倒す。
    // 二値の commonAllUnusable は off 経路のためそのまま残す。
    const recoveryWaitEnabled = mapping.recoveryWaitEnabled === true;
    const commonQuota = recoveryWaitEnabled
      ? (allUnusable ? claudeQuotaState(accountManager, null) : 'available')
      : undefined;
    const mapped = mapClaudeExhaustion(candidate, {
      enabled: true,
      mapPath,
      headersSent,
      reason,
      claudeAllUnusable: allUnusable,
      commonFamilyAllUnusable: commonAllUnusable,
      recoveryWaitEnabled,
      commonFamilyQuotaState: commonQuota,
      // 全枯渇の合成 429 を 529 へ写像するか。**既定は写像する**
      // （＝現行）。ここでも設定を読み直すのは上の enabled と同じ理由で、
      // POST /internal/reload の直後に進行中の要求が古い判定へ落ちないようにするため。
      claudeExhaustedTo529: mapping.claudeExhaustedTo529 !== false,
      gptPoolState: gptState,
      bothUnusableStatus: mapping.bothUnusableStatus,
      gptResetAt: pool?.resetAt || null,
      // 403 の本文へ載せる「最早回復時刻」にしか使わない。判定には使わない
      // ので、403 になりうる組み合わせのときだけ台帳を引く。403 の根拠は**共通枠**の
      // 枯渇なので、回復時刻も共通枠（modelFamily 無し）で問う。要求系列で引くと、
      // Fable 週次サブキャップのように共通枠より遠いリセットを表示してしまう。
      claudeResetAt: (commonAllUnusable || commonQuota === 'indeterminate') && gptState === 'unusable'
        ? claudeEarliestResetAt(accountManager, null)
        : null,
    });
    // 痕跡（degradeLog）はここでは書き出さない。呼び出し側が mapped.degradeLog を
    // そのまま recordProxyRequest へ渡し、**その要求の既存の proxy ログ行**へ併記する。
    // 行を増やさないので、写像しなかった要求と
    // degradeMapping を書いていない構成ではログは1文字も変わらない。
    return mapped;
  };

  // Claude 上流（Anthropic）が返した 529 overloaded を 429 ＋
  // Retry-After へ写像する。写像しないときは null を返し、呼び出し側が上流応答を
  // そのまま送る。ここでもスイッチを読み直すのは、POST /internal/reload で無効化した
  // 直後の進行中要求が古い判定へ落ちないようにするためである（上の写像と同じ理由）。
  //
  // 口座台帳へは一切書き込まない。529 overloaded はモデル全体の混雑であって口座固有
  // ではないので、quota 枯渇・throttled・ローテーションのいずれにも波及させない。
  const applyUpstreamOverloadMapping = candidate => {
    const mapping = openaiBridgeSettings.degradeMapping;
    if (mapping?.upstreamOverloadTo429 !== true) return null;
    return mapUpstreamOverloaded(candidate, {
      enabled: true,
      retryAfterSeconds: mapping.upstreamOverloadRetryAfterSeconds,
    });
  };

  // proxy-error の行の path= と error= の間に入れる欄。requestSeq は到着の番号でいつも書き、
  // account（その要求で最後に選んだ口座の id）と sid（結び付けの 12 桁のハッシュ）は値があるときだけ書く。
  const proxyErrorFields = (req, context) => {
    const fields = [`requestSeq=${requestArrivalOrder.get(req)}`];
    if (context?.account) fields.push(`account=${context.account}`);
    if (context?.sid) fields.push(`sid=${context.sid}`);
    return fields.join(' ');
  };

  const server = http.createServer(async (req, res) => {
    requestArrivalOrder.set(req, ++requestArrivalCount);
    // 外側の catch から読めるよう try の前に作る。forwardWithRotation が値を入れる。
    const proxyErrorContext = { account: null, sid: null };
    let requestState;
    let finishStateRequest;
    // 上限を超えた要求より後に同じ接続で届いた要求（本文を読まない要求も含む）。
    if (arrivedAfterTooLarge(req)) {
      req.resume();
      return;
    }
    try {
      if (!isTrustedLocalHttpRequest(req)) {
        sendJson(res, 403, {
          type: 'error',
          error: { type: 'forbidden', message: 'Cross-site proxy requests are not allowed' },
        });
        return;
      }
      // /internal/health must stay a cheap liveness probe: reconciling
      // persisted refresh intents (below) can take up to the account lock's
      // full acquire timeout per account, which would otherwise make
      // install/reinstall's bounded health poll (see waitForMacosHealth)
      // time out and roll back the install whenever any account's lock is
      // briefly held by a concurrent refresh.
      if (req.method === 'GET' && req.url === '/internal/health') {
        sendJson(res, 200, {
          ok: true,
          currentAccount: accountManager.getStatus().currentAccount,
          ...(serviceGeneration ? { serviceGeneration } : {}),
          // 読み取り口の有無。古い版は /internal/session/ を知らず上流へ転送してしまうので、
          // statusline 側はこれを見てから問い合わせる。
          // `credential-mode` は下の3つの欄がある印。どれもメモリ内の値を読むだけで、状態を変えない。
          features: ['session-status', 'credential-mode'],
          unattributedRateLimitCap: unattributedRateLimitCap.mode,
          // 起動時に決めた資格情報の扱い（普段のログインを直接参照するか）。
          allowLiveClaudeCodeCredentials,
          // reload で扱いの変化を検出し、再起動するまで要求を拒否している状態か。
          credentialOwnershipRestartRequired,
          ...(typeof credentialReference === 'string' && credentialReference.length > 0
            ? { credentialReference }
            : {}),
        });
        return;
      }
      await operationalStateCheck;

      if (req.method === 'GET' && req.url === '/internal/status') {
        if (
          !credentialOwnershipRestartRequired
          && usagePollingEnabled(config)
          && !usageScheduler.hasAttempted()
        ) {
          await usageScheduler.refreshNow();
        }
        sendJson(res, 200, statusJson());
        return;
      }

      // 絶対 URI 形式（http://host/internal/session/...）でも同じ判定にする（転送側は解析済みの pathname を使うため）。
      let requestPathname = '';
      try { requestPathname = new URL(req.url, 'http://claude-rotator.local').pathname; } catch { /* 解析できない形は下の既存処理へ */ }
      if (requestPathname.startsWith('/internal/session/')) {
        // GET 以外もここで止め、内部パスを上流へ送らない。
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET');
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        const [statusCode, payload] = sessionStatusJson(req.url);
        sendJson(res, statusCode, payload);
        return;
      }

      if (req.method === 'POST' && req.url === '/internal/switch') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        accountManager.switchTo(body.account);
        await persistState();
        sendJson(res, 200, statusJson());
        return;
      }

      if (req.method === 'POST' && req.url === '/internal/reload') {
        invalidateLiveClaudeCodeCache();
        // この reload が表を変えたか。口座の入れ替えによる退避
        // （evictAccounts / prune）だけでなく、**設定だけを変えた reload**（`on→off` で
        // 表を捨てた・`maxSessions` を縮めて退避した）も対象である。真なら末尾で
        // `persistState()` を1回だけ呼ぶ。
        let affinityTableChanged = false;
        if (reloadAccounts) {
          const reloadResult = normalizeReloadAccountsResult(
            await reloadAccounts(),
            allowLiveClaudeCodeCredentials,
          );
          if (
            credentialOwnershipRestartRequired
            || reloadResult.allowLiveClaudeCodeCredentials !== allowLiveClaudeCodeCredentials
          ) {
            credentialOwnershipRestartRequired = true;
            sendCredentialOwnershipRestartRequired(res, 409);
            return;
          }
          const { accounts } = reloadResult;
          if (reloadResult.validationError) throw reloadResult.validationError;
          const nextDuplicateIds = await withCredentialSetLock(
            secretStore,
            () => duplicateRefreshTokenAccountIds(accounts, secretStore),
          );
          const ownedDuplicateIds = duplicateRefreshErrorAccountIds(accountManager, duplicateRefreshAccounts);
          let duplicateStateChanged = clearResolvedDuplicateRefreshErrors({
            accountManager,
            duplicateRefreshAccountIds: nextDuplicateIds,
            duplicateRefreshAccounts,
          });
          const credentialChangedIds = accountManager.replaceAccounts(accounts);
          // 上限と照会の上限の状態は口座の id で持つ。上流の口座が替わった・消えた id の分は捨てる。
          {
            const knownIds = new Set(accountManager.accounts.map(account => account.id));
            unattributedRateLimit.tracker.retain(id => knownIds.has(id) && !credentialChangedIds.includes(id));
            reactiveConfirmLimiter.retain(id => knownIds.has(id) && !credentialChangedIds.includes(id));
          }
          // `replaceAccounts` の直後に evictAccounts → prune。
          // 台帳に残ったまま資格情報が別物になった口座は戻り値で届き、台帳から
          // 消えた口座は prune 側が拾う。**同じ口座が両方で処理されることはない**
          // ——`replaceAccounts` は残った口座しか報告しないからである。
          const affinityEvicted = sessionAffinity
            ? [
              ...sessionAffinity.evictAccounts(credentialChangedIds, {
                reason: 'credential_changed',
              }),
              ...sessionAffinity.prune({
                knownAccountIds: accountManager.accounts.map(account => account.id),
              }),
            ]
            : [];
          replaceSet(duplicateRefreshAccountIds, nextDuplicateIds);
          duplicateStateChanged = parkDuplicateRefreshTokenAccounts({
            accountManager,
            duplicateRefreshAccountIds,
            duplicateRefreshAccounts,
            ownedDuplicateIds,
          }) || duplicateStateChanged;
          affinityTableChanged = affinityTableChanged || affinityEvicted.length > 0;
          // 表の保存は末尾の1回にまとめる。ここで保存すると、この後の
          // 設定再読込が表をさらに変えたときに2回書くことになる。
          if (duplicateStateChanged) await persistState();
        }
        // 既存の口座再読込に続けて openaiBridge を再読込する。
        // 口座再読込のロジックには一切触れない。
        if (reloadOpenAiBridge) {
          const nextOpenaiBridge = await reloadOpenAiBridge();
          // openaiBridge セクションが無い、または config.json 自体が無い場合
          // （reloadOpenAiBridge が undefined を返す）は既定（オフ）へ戻す。
          // 旧実装は falsy を「変更なし」と誤認し、削除後も古い（有効な）
          // 設定を保持し続けるバグがあった。
          config.openaiBridge = nextOpenaiBridge !== undefined
            ? nextOpenaiBridge
            : { ...DEFAULT_OPENAI_BRIDGE };
          openaiBridgeSettings = resolveOpenAiBridgeSettings(config);
          // 学習済みの GPT プール状態を破棄して作り直す（無効化されたときは
          // 破棄だけを行う）。reload 後は必ず学習前＝unknown から始まる。
          gptPoolState = createGptPoolStateFor(openaiBridgeSettings);
          logger?.(
            `${new Date().toISOString()} openai-bridge reload enabled=${openaiBridgeSettings.enabled} `
            + `url=${openaiBridgeSettings.url}${openaiBridgeSettings.warning ? ` warning="${openaiBridgeSettings.warning}"` : ''}`,
          );
          logDegradeMappingConfigNotice(openaiBridgeSettings, logger);
        }
        // sticky affinity の再読込。設定は必ず
        // `normalizeSessionAffinity()` を通し直す——起動時に1度だけ正規化したものを使い回すと、
        // reload で書き換えた値にクランプも未知 mode→off も効かない。
        // `sessionAffinity` セクションを消した構成は既定（＝off）へ戻す。
        if (reloadSessionAffinity) {
          const nextSessionAffinity = await reloadSessionAffinity();
          config.sessionAffinity = nextSessionAffinity;
          sessionAffinitySettings = normalizeSessionAffinity(config.sessionAffinity);
          if (sessionAffinity) {
            // 直前のモードはインスタンスが覚えている。渡し忘れで
            // 「有効→off」の `affinity_disabled` が消えることがない。
            const applied = sessionAffinity.applySettings(sessionAffinitySettings);
            // 表を捨てた（`on→off`）・容量縮小で退避した、のどちらも「変わった」である。
            affinityTableChanged = affinityTableChanged
              || applied.cleared > 0
              || applied.evicted.length > 0;
            if (sessionAffinitySettings.mode === 'off') {
              sessionAffinity = null;
              cancelAffinityPersistTimer();
              affinityDirty = false;
            }
          } else {
            sessionAffinity = createSessionAffinityFor(sessionAffinitySettings);
          }
          // 台帳の events の扱いも mode に合わせて切り替える。
          accountManager.setEventHistoryEnabled(sessionAffinitySettings.mode !== 'off');
          // sticky affinity の設定通知は degradeMapping と同じ位置・同じ関数で（`mode:"off"` では1行も出ない）。
          logSessionAffinityStartupNotice(sessionAffinitySettings, {
            switchThreshold: accountManager.switchThreshold,
            logger,
          });
          configureSessionView();
        }
        if (reloadAccountUrgency) config.accountUrgency = await reloadAccountUrgency();
        configureUrgency();
        if (reloadPlanQuota) config.planQuota = await reloadPlanQuota();
        accountManager.configurePlanQuota(config.planQuota);
        if (reloadFableQuotaCompat) config.fableQuotaCompat = await reloadFableQuotaCompat();
        applyFableQuotaCompat();
        if (reloadFiveHourWindow) accountManager.configureFiveHourWindow(await reloadFiveHourWindow());
        accountManager.setQuotaRecoveryPersistence(Boolean(stateWriter), usagePollingEnabled(config));
        warnWithoutUsagePolling();
        if (reloadUnattributedRateLimitCap) {
          const previousMode = unattributedRateLimitCap.mode;
          config.unattributedRateLimitCap = await reloadUnattributedRateLimitCap();
          unattributedRateLimitCap = normalizeUnattributedRateLimitCap(config.unattributedRateLimitCap);
          if (unattributedRateLimitCap.mode !== previousMode) {
            logger?.(`${new Date().toISOString()} unattributed-rate-limit-cap mode=${unattributedRateLimitCap.mode} previous=${previousMode}`);
          }
        }
        // キャッシュ観測の再読込。セクションが無い・config.json 自体が無い
        // （reloadObservability が undefined を返す）ときは既定へ戻す。
        // **毎回 normalizeObservability() を通し直すこと。** 起動時の1回きりの
        // 正規化を使い回すと、reload で入ってきた値にクランプが効かない。
        if (reloadObservability) {
          const nextObservability = await reloadObservability();
          config.observability = nextObservability;
          observabilitySettings = normalizeObservability(nextObservability);
        }
        // 知らせの設定（`alerts` 節）は見張りが自分で読み直す。待たない——見張りの遅れで
        // reload の応答を止めない。
        callAlertWatch('reload');
        // Reconcile in the background instead of awaiting it (or replacing
        // the shared operationalStateCheck gate other requests await): each
        // account's reconcile can block on that account's file lock for up
        // to its full acquire timeout, and every other in-flight request
        // (including /internal/status and proxied /v1/messages calls) would
        // otherwise stall behind this single reload until it finishes.
        checkPersistedRefreshIntents().catch(error => {
          logger?.(`${new Date().toISOString()} reload-reconcile result=failed error=${shortErrorMessage(error)}`);
        });
        if (usagePollingEnabled(config)) {
          await usageScheduler.refreshNow({ afterCurrent: true });
        }
        // 表が変わった reload はここで1回だけ保存する。`on→off` では節を落とした
        // 状態で書き直すので、保存ファイルに古い表が残らない。
        if (affinityTableChanged) await persistState();
        if (sessionViewWrite !== null) await sessionViewWrite;
        sendJson(res, 200, statusJson());
        return;
      }

      if (req.method === 'POST' && req.url === '/internal/refresh-usage') {
        if (credentialOwnershipRestartRequired) {
          sendCredentialOwnershipRestartRequired(res, 503);
          return;
        }
        const refreshed = await usageScheduler.refreshNow();
        sendJson(res, 200, { ...refreshed, status: statusJson(refreshed.status) });
        return;
      }

      if (req.method === 'POST' && req.url === '/internal/prepare-resume') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (body.refreshUsage && credentialOwnershipRestartRequired) {
          sendCredentialOwnershipRestartRequired(res, 503);
          return;
        }
        if (body.refreshUsage) await usageScheduler.refreshNow();
        const result = accountManager.prepareResumeTarget();
        await persistState();
        sendJson(res, 200, {
          ...result,
          status: statusJson(),
        });
        return;
      }

      if (credentialOwnershipRestartRequired) {
        sendCredentialOwnershipRestartRequired(res, 503);
        return;
      }

      try {
        configuredUpstreamTarget(req.url, upstream);
      } catch {
        sendJson(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_target', message: 'Invalid request target' },
        });
        return;
      }
      const body = await readBody(req);
      // openaiBridgeSettings はキャッシュ済み（起動時・reload 時にのみ再計算）。
      // config-warning のログもここでは出さず、起動時・reload 時に1回だけ出す。
      const openaiBridgeRouting = shouldRouteToOpenAiBridge(body, openaiBridgeSettings);
      if (openaiBridgeRouting.route) {
        // 経路はここで OpenAI 宛に固定される。以後どのような失敗でも
        // forwardWithRotation()（Anthropic 宛）へは迂回しない。
        await forwardToOpenAiBridge({
          req,
          res,
          body,
          model: openaiBridgeRouting.model,
          settings: openaiBridgeSettings,
          logger,
          // degradeMapping.enabled が真のときだけ渡す（未指定＝現行と同一の経路）。
          ...(gptPoolState ? {
            gptPoolState,
            // 関数で渡すのは、要求の開始時点ではなく bridge の応答ヘッダを受け取った
            // 時点の台帳で判定するためである。
            // gpt-* の要求に Claude の modelFamily は無いので null（＝共通枠）で問う。
            // Fable 週次サブキャップだけの枯渇では「Claude は使える」と判定され、
            // 403 で止めずに 529 のまま Opus へ退避させる。
            claudeAllUnusable: () => claudeAllUnusable(accountManager, null),
            // 三値版。二値版を残したまま隣に足す。引数は共通枠
            // （modelFamily = null）で揃える——二値版の claudeAllUnusable と同じ引数であり、
            // 系列付きにすると二値版と三値版の判定がずれる。
            claudeQuotaState: () => claudeQuotaState(accountManager, null),
            // 403 の本文へ載せる「最早回復時刻」の Claude 側の候補。
            // 全枯渇と判定したときだけ呼ばれる。判定そのものには使わない。
            claudeResetAt: () => claudeEarliestResetAt(accountManager, null),
          } : {}),
        });
        return;
      }
      // 本文が空（HEAD/GET 等）の要求は JSON パース失敗と区別できないため無ログに
      // する。実際に本文があってパースに失敗した場合、または
      // modelPattern コンパイル失敗で分岐が無効化された場合だけを記録する。
      if (
        openaiBridgeRouting.reason === 'parse-error'
        && body.length > 0
        && (openaiBridgeSettings.enabled || openaiBridgeSettings.warning)
      ) {
        logger?.(
          `${new Date().toISOString()} openai-bridge model=- method=${req.method} `
          + `path=${safeRequestPath(req.url)} status=- durationMs=0 outcome=parse-error-fallback`,
        );
      }
      if (usagePollingEnabled(config) && !usageScheduler.hasAttempted()) {
        await usageScheduler.refreshNow();
      }
      if (stateWriter) {
        requestState = {
          currentAccountId: accountManager.getCurrentAccount()?.id,
          accountStopVersion: accountManager.accountStopVersion,
          selectedId: null,
          immediate: false,
          bindingChanged: false,
        };
        const { promise, resolve } = Promise.withResolvers();
        pendingStateRequests.set(res, promise);
        finishStateRequest = resolve;
      }
      await forwardWithRotation({
        req,
        res,
        body,
        upstream,
        accountManager,
        secretStore,
        tokenRefresher: coordinatedTokenRefresher,
        currentCredentialReader,
        currentProfileFetcher,
        reactiveQuotaConfirmer,
        unattributedRateLimit,
        allowLiveClaudeCodeCredentials,
        logger,
        upstreamIdleTimeoutMs,
        quotaShapeObserver,
        upstreamConnectTimeoutMs,
        upstreamConnectRetries,
        upstreamConnectRetryDelayMs,
        // degradeMapping.enabled が真のときだけ渡す（未指定＝現行と完全に同一の経路。
        // exhaustionMapper を渡さない forwardOnce は現行と同一に振る舞う）。
        ...(openaiBridgeSettings.degradeMapping?.enabled === true
          ? { exhaustionMapper: applyClaudeExhaustionMapping }
          : {}),
        // 同じ規律: upstreamOverloadTo429 が真のときだけ渡す。渡さない構成では
        // forwardOnce に分岐が1つも増えず、応答もログも現行とバイト単位で同一になる。
        ...(openaiBridgeSettings.degradeMapping?.upstreamOverloadTo429 === true
          ? { upstreamOverloadMapper: applyUpstreamOverloadMapping }
          : {}),
        // mode:"off" では渡さない（現行と完全に同一の経路）。
        ...(sessionAffinity
          ? { sessionAffinity, sessionAffinitySettings, sessionAffinityCounts: affinityRequestCounts }
          : {}),
        observability: observabilitySettings,
        usageEventWriter,
        proxyErrorContext,
        requestState,
        persistQuotaRecovery: () => persistState({ strict: true }),
      });
    } catch (error) {
      // 上限を超えた要求より後に同じ接続で届いた要求（それ自体が上限を超えたものを含む）。
      // 応答は接続とともに捨てられるので、何も返さない。
      if (error?.code === REQUEST_AFTER_TOO_LARGE) return;
      if (error?.code === REQUEST_BODY_TOO_LARGE && arrivedAfterTooLarge(req)) return;
      if (error?.code === REQUEST_BODY_TOO_LARGE && !res.headersSent) {
        logger?.(`${new Date().toISOString()} proxy-error method=${req.method} path=${safeRequestPath(req.url)} ${proxyErrorFields(req, proxyErrorContext)} error=request_too_large limitBytes=${error.limitBytes}`);
        sendRequestTooLarge(req, res, { ...requestBodyDrain, logger });
        return;
      }
      const message = shortErrorMessage(error);
      logger?.(`${new Date().toISOString()} proxy-error method=${req.method} path=${safeRequestPath(req.url)} ${proxyErrorFields(req, proxyErrorContext)} error=${message}`);
      if (!res.headersSent && error?.[REQUEST_PATH_LOCK_WAIT_EXPIRED] === true) {
        sendSecretLockBusy(res);
      } else if (!res.headersSent) {
        sendJson(res, 502, {
          type: 'error',
          error: { type: 'proxy_error', message },
        });
      } else {
        res.destroy(error);
      }
    } finally {
      if (finishStateRequest) {
        let now = lastStatePersistAt;
        try {
          now = accountManager.now();
          const delayMs = lastStatePersistAt + statePersistIntervalMs - now;
          if (serverClosed || res.statusCode >= 400 || delayMs <= 0 || requestState.immediate
            || requestState.accountStopVersion !== accountManager.accountStopVersion
            || requestState.currentAccountId !== accountManager.getCurrentAccount()?.id
            || (requestState.bindingChanged && affinityPersistEnabled())) {
            await persistState();
          } else {
            scheduleStatePersist(delayMs);
          }
        } catch (error) {
          retryStatePersist(now);
          logStatePersistFailure(error);
        } finally {
          pendingStateRequests.delete(res);
          finishStateRequest();
        }
      }
    }
  });

  usageScheduler.start(server);
  server.flushState = flushState;
  server.on('listening', () => { serverClosed = false; });
  server.on('close', () => {
    serverClosed = true;
    cancelAffinityPersistTimer();
    cancelStatePersistTimer();
  });
  server.on('close', () => {
    sessionViewClosed = true;
    stopSessionViewTimer();
  });
  configureSessionView();
  return server;
}

export function isSessionViewReservedPath(viewFile, reservedPaths) {
  if (reservedPaths.length === 0) return false;
  const resolved = resolve(viewFile);
  const location = sessionViewPathLocation(viewFile);
  return reservedPaths.some(path => resolve(path) === resolved || sessionViewPathLocation(path) === location);
}

function sessionViewPathLocation(path) {
  try {
    // rename がたどるのは親ディレクトリまで。
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return resolve(path);
  }
}

async function reconcilePersistedRefreshIntents({ accountManager, secretStore, logger }) {
  let changed = false;
  for (const account of accountManager.accounts) {
    if (
      account.type === 'apikey'
      || account.id === 'current'
      || account.credentialSource === 'claude-code-current'
    ) continue;
    try {
      await getOperationalSecret(secretStore, account.id);
    } catch (error) {
      if (error?.code !== 'NATIVE_REFRESH_OUTCOME_UNKNOWN') {
        logger?.(`${new Date().toISOString()} credential-state-check account=${account.id} result=failed errorType=${error?.code || error?.name || 'unknown'}`);
        continue;
      }
      if (account.errorReason?.type !== 'oauth_refresh_failed') {
        accountManager.markError(
          account.id,
          'oauth_refresh_failed',
          'OAuth token refresh failed',
          authErrorDetails(credentialRefreshErrorType(error), accountManager.now()),
        );
        changed = true;
      }
    }
  }
  return changed;
}

function replaceSet(target, values) {
  target.clear();
  for (const value of values) target.add(value);
}

function duplicateRefreshErrorAccountIds(accountManager, duplicateRefreshAccounts) {
  return new Set(
    accountManager.accounts
      .filter(account => duplicateRefreshAccounts.has(account))
      .map(account => account.id),
  );
}

function parkDuplicateRefreshTokenAccounts({
  accountManager,
  duplicateRefreshAccountIds,
  duplicateRefreshAccounts,
  ownedDuplicateIds = new Set(),
}) {
  let changed = false;
  for (const account of accountManager.accounts) {
    if (!duplicateRefreshAccountIds.has(account.id)) continue;
    if (ownedDuplicateIds.has(account.id)) duplicateRefreshAccounts.add(account);
    if (account.errorReason?.type === 'oauth_refresh_failed') continue;
    // No error object here: the account is parked because it shares a refresh
    // credential with another account, which is detected rather than thrown.
    accountManager.markError(
      account.id,
      'oauth_refresh_failed',
      'OAuth token refresh failed',
      authErrorDetails('DUPLICATE_REFRESH_TOKEN', accountManager.now()),
    );
    duplicateRefreshAccounts.add(account);
    changed = true;
  }
  return changed;
}

function clearResolvedDuplicateRefreshErrors({
  accountManager,
  duplicateRefreshAccountIds,
  duplicateRefreshAccounts,
}) {
  let changed = false;
  for (const account of accountManager.accounts) {
    if (!duplicateRefreshAccounts.has(account) || duplicateRefreshAccountIds.has(account.id)) continue;
    accountManager.markAuthenticated(account);
    changed = true;
  }
  return changed;
}

function normalizeReloadAccountsResult(result, currentAllowLiveClaudeCodeCredentials) {
  if (Array.isArray(result)) {
    return {
      accounts: result,
      allowLiveClaudeCodeCredentials: currentAllowLiveClaudeCodeCredentials,
    };
  }
  if (
    !result
    || !Array.isArray(result.accounts)
    || typeof result.allowLiveClaudeCodeCredentials !== 'boolean'
  ) {
    throw new Error('Reloaded credential configuration is invalid');
  }
  return result;
}

async function withCredentialSetLock(secretStore, operation) {
  if (typeof secretStore?.runCredentialSetExclusive === 'function') {
    return secretStore.runCredentialSetExclusive(operation);
  }
  return operation();
}

function duplicateRefreshTokenError() {
  const error = new Error('OAuth refresh token is linked to multiple accounts');
  error.code = 'DUPLICATE_REFRESH_TOKEN';
  return error;
}

function credentialOwnershipRestartError() {
  const error = new Error('Credential ownership changed; restart claude-rotator before continuing.');
  error.code = 'CREDENTIAL_OWNERSHIP_RESTART_REQUIRED';
  return error;
}

function sendCredentialOwnershipRestartRequired(res, statusCode) {
  sendJson(res, statusCode, {
    type: 'error',
    error: {
      type: 'restart_required',
      message: 'Credential ownership changed; restart claude-rotator before continuing.',
    },
  });
}

export function defaultTokenRefresher({
  platform = process.platform,
  nativeRefresherFactory = createNativeClaudeRefresher,
  directRefresher = refreshAccessToken,
  nativeOptions = {},
} = {}) {
  if (platform === 'linux' || platform === 'darwin') {
    return nativeRefresherFactory({ ...nativeOptions, platform });
  }
  return directRefresher;
}

function usagePollingEnabled(config) {
  return config.usagePolling?.enabled === true;
}

function createUsageRefreshScheduler({
  config,
  usageRefresher,
  now = () => Date.now(),
  persistState = async () => {},
}) {
  let timer = null;

  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const scheduleFromStatus = status => {
    if (!usagePollingEnabled(config)) return;
    stop();
    const delayMs = nextUsageRefreshDelay(status, config, now());
    if (delayMs == null) return;
    timer = setTimeout(() => {
      timer = null;
      refreshNow().catch(() => {
        scheduleFromStatus(null);
      });
    }, delayMs);
    timer.unref?.();
  };

  const refreshNow = async (options = {}) => {
    const result = await usageRefresher.refreshAll(options);
    await persistState();
    scheduleFromStatus(result.status);
    return result;
  };

  const start = server => {
    if (!usagePollingEnabled(config)) return;
    refreshNow().catch(() => {
      scheduleFromStatus(null);
    });
    server.on('close', stop);
  };

  return {
    start,
    refreshNow,
    hasAttempted: usageRefresher.hasAttempted,
  };
}

function nextUsageRefreshDelay(status, config, nowMs) {
  const delays = [];
  const resetCheckDelayMs = Number(config.usagePolling?.resetCheckDelayMs) || DEFAULT_RESET_CHECK_DELAY_MS;
  const resetAt = nextExhaustedQuotaResetAt(status);
  if (resetAt != null) {
    delays.push(Math.max(0, resetAt - nowMs) + resetCheckDelayMs);
  }
  const retryAt = nextTemporaryRetryAt(status);
  if (retryAt != null) {
    delays.push(Math.max(0, retryAt - nowMs) + resetCheckDelayMs);
  }

  const intervalMs = usagePollingIntervalMs(config);
  if (intervalMs != null) delays.push(intervalMs);

  if (delays.length === 0) return null;
  return clampTimerDelay(Math.min(...delays));
}

function usagePollingIntervalMs(config) {
  const raw = config.usagePolling?.intervalMs;
  const value = raw == null ? DEFAULT_USAGE_POLL_INTERVAL_MS : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function usagePollingConcurrency(config, accountCount) {
  const parsed = Number(config.usagePolling?.concurrency);
  if (!Number.isFinite(parsed) || parsed <= 0) return Math.max(1, Math.min(accountCount || 1, DEFAULT_USAGE_REFRESH_CONCURRENCY));
  return Math.max(1, Math.min(accountCount || 1, Math.floor(parsed)));
}

function usagePollingRequestSpacingMs(config) {
  const raw = config.usagePolling?.requestSpacingMs;
  const value = raw == null ? DEFAULT_USAGE_REFRESH_REQUEST_SPACING_MS : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nextExhaustedQuotaResetAt(status) {
  const resetTimes = [];
  for (const account of status?.accounts || []) {
    const reason = account.unavailableReason;
    if (!isUnifiedQuotaExhaustion(reason) || !reason.resetAt) continue;
    const resetAt = Date.parse(reason.resetAt);
    if (Number.isFinite(resetAt)) resetTimes.push(resetAt);
  }
  if (resetTimes.length === 0) return null;
  return Math.min(...resetTimes);
}

function nextTemporaryRetryAt(status) {
  const retryTimes = [];
  for (const account of status?.accounts || []) {
    const retryAt = Date.parse(account.rateLimitedUntil || account.unavailableReason?.retryAt || '');
    if (Number.isFinite(retryAt)) retryTimes.push(retryAt);
  }
  if (retryTimes.length === 0) return null;
  return Math.min(...retryTimes);
}

function clampTimerDelay(delayMs) {
  if (!Number.isFinite(delayMs)) return DEFAULT_RESET_CHECK_DELAY_MS;
  return Math.max(0, Math.min(delayMs, MAX_TIMER_DELAY_MS));
}

function createUsageRefresher({
  accountManager,
  secretStore,
  tokenRefresher,
  currentCredentialReader,
  currentProfileFetcher,
  usageFetcher,
  allowLiveClaudeCodeCredentials,
  usageRequestOptions,
  usageObservationTracker,
  quotaShapeObserver,
  usageRefreshConcurrency,
  usageRefreshRequestSpacingMs,
  beforeRefresh,
  duplicateRefreshAccountIds,
  logger,
}) {
  let inFlight = null;
  let attempted = false;
  const refreshAll = async ({ afterCurrent = false } = {}) => {
    await beforeRefresh?.();
    if (inFlight) {
      if (!afterCurrent) return inFlight;
      const current = inFlight;
      try {
        await current;
      } catch {}
      return refreshAll();
    }
    inFlight = refreshAllOnce({
      accountManager,
      secretStore,
      tokenRefresher,
      currentCredentialReader,
      currentProfileFetcher,
      usageFetcher,
      allowLiveClaudeCodeCredentials,
      usageRequestOptions,
      usageObservationTracker,
      quotaShapeObserver,
      usageRefreshConcurrency,
      usageRefreshRequestSpacingMs,
      duplicateRefreshAccountIds,
      logger,
    }).finally(() => {
      attempted = true;
      inFlight = null;
    });
    return inFlight;
  };
  return {
    refreshAll,
    hasAttempted: () => attempted,
  };
}

function createUsageObservationTracker() {
  let nextGeneration = 0;
  const states = new WeakMap();

  const stateFor = account => {
    let state = states.get(account);
    if (!state) {
      state = {
        latestStarted: 0,
        latestSuccessful: 0,
        pending: new Set(),
        fieldGenerations: new Map(),
        fieldEvidence: new Map(),
        deferredFailures: [],
      };
      states.set(account, state);
    }
    return state;
  };

  const settleDeferredFailures = state => {
    const remaining = [];
    for (const deferred of state.deferredFailures) {
      if (state.latestSuccessful > deferred.generation) continue;
      if ([...state.pending].some(generation => generation > deferred.generation)) {
        remaining.push(deferred);
        continue;
      }
      deferred.applyFailure();
    }
    state.deferredFailures = remaining;
  };

  return {
    start(account, accessToken = null) {
      nextGeneration += 1;
      const state = stateFor(account);
      state.latestStarted = nextGeneration;
      state.pending.add(nextGeneration);
      return {
        account,
        generation: nextGeneration,
        credentialFingerprint: usageCredentialFingerprint(accessToken),
        completed: false,
      };
    },
    bindCredential(observation, accessToken) {
      if (observation.completed) return;
      observation.credentialFingerprint = usageCredentialFingerprint(accessToken);
    },
    apply(observation, usage, applyUsage) {
      if (observation.completed) return observation.result;
      const state = stateFor(observation.account);
      const fields = usageObservationFields(usage);
      const acceptedFields = new Set();
      const scopedSnapshotGeneration = state.fieldGenerations.get(
        SCOPED_USAGE_SNAPSHOT_FIELD,
      ) || 0;
      const newerScopedFields = [...state.fieldGenerations.entries()]
        .filter(([field, generation]) => (
          isScopedUsageField(field) && generation > observation.generation
        ))
        .map(([field]) => field);
      for (const [field, evidence] of fields) {
        if (field === SCOPED_USAGE_SNAPSHOT_FIELD) continue;
        if (
          isScopedUsageField(field)
          && observation.generation < scopedSnapshotGeneration
        ) continue;
        if (observation.generation < (state.fieldGenerations.get(field) || 0)) continue;
        acceptedFields.add(field);
      }
      if (
        fields.has(SCOPED_USAGE_SNAPSHOT_FIELD)
        && observation.generation >= scopedSnapshotGeneration
      ) {
        acceptedFields.add(SCOPED_USAGE_SNAPSHOT_FIELD);
        if (newerScopedFields.length > 0) {
          acceptedFields.add(SCOPED_USAGE_MERGE_FIELD);
          for (const field of newerScopedFields) {
            acceptedFields.add(
              `${SCOPED_USAGE_PRESERVE_PREFIX}${scopedUsageIdentityFromField(field)}`,
            );
          }
        }
      }
      if (acceptedFields.size > 0) applyUsage(acceptedFields);
      if (acceptedFields.has(SCOPED_USAGE_SNAPSHOT_FIELD)) {
        const preserved = new Set(newerScopedFields);
        for (const field of state.fieldGenerations.keys()) {
          if (
            isScopedUsageField(field)
            && !preserved.has(field)
            && !acceptedFields.has(field)
          ) state.fieldGenerations.delete(field);
        }
        for (const field of state.fieldEvidence.keys()) {
          if (
            isScopedUsageField(field)
            && !preserved.has(field)
            && !acceptedFields.has(field)
          ) state.fieldEvidence.delete(field);
        }
      }
      for (const field of acceptedFields) {
        if (!fields.has(field)) continue;
        state.fieldGenerations.set(field, observation.generation);
        state.fieldEvidence.set(field, {
          generation: observation.generation,
          credentialFingerprint: observation.credentialFingerprint,
          evidence: fields.get(field),
        });
      }
      state.latestSuccessful = Math.max(state.latestSuccessful, observation.generation);
      state.pending.delete(observation.generation);
      observation.completed = true;
      observation.result = { acceptedFields };
      settleDeferredFailures(state);
      return observation.result;
    },
    fail(observation) {
      if (observation.completed) return;
      const state = stateFor(observation.account);
      state.pending.delete(observation.generation);
      observation.completed = true;
      settleDeferredFailures(state);
    },
    deferFailure(observation, applyFailure) {
      const state = stateFor(observation.account);
      if (state.latestSuccessful > observation.generation) return true;
      if ([...state.pending].some(generation => generation > observation.generation)) {
        state.deferredFailures.push({
          generation: observation.generation,
          applyFailure,
        });
        return true;
      }
      return false;
    },
    hasNewerStarted(observation) {
      return observation.generation < stateFor(observation.account).latestStarted;
    },
    newerSuccessfulEvidence(observation) {
      const state = stateFor(observation.account);
      if (
        state.latestSuccessful <= observation.generation
        || state.latestSuccessful !== state.latestStarted
      ) return null;
      const fieldEvidence = [...state.fieldEvidence.entries()]
        .filter(([, value]) => value.generation === state.latestSuccessful);
      if (
        !observation.credentialFingerprint
        || fieldEvidence.some(([, value]) => (
          value.credentialFingerprint !== observation.credentialFingerprint
        ))
      ) return null;
      return {
        generation: state.latestSuccessful,
        evidence: fieldEvidence.map(([field, value]) => [field, value.evidence]),
      };
    },
    currentSuccessfulEvidence(account, generation, credentialFingerprint = null) {
      const state = stateFor(account);
      if (state.latestStarted !== generation || state.latestSuccessful !== generation) return [];
      return [...state.fieldEvidence.entries()]
        .filter(([, value]) => (
          value.generation === generation
          && (!credentialFingerprint || value.credentialFingerprint === credentialFingerprint)
        ))
        .map(([field, value]) => [field, value.evidence]);
    },
  };
}

function createReactiveQuotaConfirmer({
  accountManager,
  secretStore,
  currentCredentialReader,
  usageFetcher,
  usageRequestOptions,
  usageObservationTracker,
  quotaShapeObserver,
  allowLiveClaudeCodeCredentials = true,
  timeoutMs,
  logger,
  limiter = null,
}) {
  const inFlight = new WeakMap();

  const fetchAndApply = ({ account, accessToken }) => {
    let accountFlights = inFlight.get(account);
    if (!accountFlights) {
      accountFlights = new Map();
      inFlight.set(account, accountFlights);
    }
    const existing = accountFlights.get(accessToken);
    if (existing) return existing;

    limiter?.started(account);
    const observation = usageObservationTracker.start(account, accessToken);
    const entry = {
      abortController: new AbortController(),
      completed: false,
      deadline: null,
      expired: false,
      request: null,
      waiters: 0,
    };
    entry.request = Promise.resolve()
      .then(() => {
        if (!accountManager.accounts.includes(account)) {
          const error = new Error('Reactive quota account changed before usage confirmation');
          error.code = 'REACTIVE_QUOTA_ACCOUNT_STALE';
          throw error;
        }
        return Promise.all([
          usageFetcher(accessToken, {
            ...usageRequestOptions,
            ...(quotaShapeObserver ? {
              onQuotaObservation: observation => quotaShapeObserver.usage(account.id, observation),
            } : {}),
            timeoutMs,
            connectTimeoutMs: Math.min(
              Number(usageRequestOptions.connectTimeoutMs) || timeoutMs,
              timeoutMs,
            ),
            connectRetries: 0,
            connectRetryDelayMs: 0,
            signal: entry.abortController.signal,
          }),
          snapshotKnownAvailableAlternates({
            accountManager,
            account,
            secretStore,
            currentCredentialReader,
            allowLiveClaudeCodeCredentials,
            signal: entry.abortController.signal,
          }),
        ]);
      })
      .then(([usage, replayTargets]) => {
        if (entry.expired || !accountManager.accounts.includes(account)) {
          usageObservationTracker.fail(observation);
          return { applied: false, stale: true };
        }
        const safeUsage = safeUsageObservation(
          usage,
          accountManager.switchThreshold,
          accountManager.now(),
        );
        const result = usageObservationTracker.apply(observation, safeUsage, acceptedFields => {
          accountManager.applyUsage(
            account.id,
            usagePayloadForFields(safeUsage, acceptedFields, account),
            { upstreamRateLimited: true },
          );
        });
        return {
          observation,
          // 照会の結果を覚える分類（usageEvidenceDeniesRequest）は、台帳用に丸める前の利用量で見る。
          usage,
          safeUsage,
          result,
          replayTargets,
          stale: false,
        };
      }, error => {
        usageObservationTracker.fail(observation);
        entry.abortController.abort();
        throw error;
      });
    accountFlights.set(accessToken, entry);
    entry.expire = () => {
      if (entry.completed || entry.expired) return;
      entry.expired = true;
      if (accountFlights.get(accessToken) === entry) accountFlights.delete(accessToken);
      if (accountFlights.size === 0 && inFlight.get(account) === accountFlights) {
        inFlight.delete(account);
      }
      usageObservationTracker.fail(observation);
      entry.abortController.abort();
    };
    entry.deadline = withDeadline(entry.request, timeoutMs, entry.expire);
    const cleanup = () => {
      entry.completed = true;
      if (accountFlights.get(accessToken) === entry) accountFlights.delete(accessToken);
      if (accountFlights.size === 0 && inFlight.get(account) === accountFlights) {
        inFlight.delete(account);
      }
    };
    entry.request.then(
      () => {
        entry.completed = true;
        const timer = setTimeout(cleanup, REACTIVE_QUOTA_SINGLE_FLIGHT_GRACE_MS);
        timer.unref?.();
      },
      cleanup,
    );
    return entry;
  };

  return {
    // 照会してよいか（照会の回数の上限）。だめなら理由を1行記録して false。
    admit({ account, accessToken, requestBody }) {
      if (!limiter) return true;
      const reason = limiter.blockReason(account, accessToken, { joinable: Boolean(inFlight.get(account)?.has(accessToken)) });
      if (!reason) return true;
      const modelFamily = requestModelFamily(requestBody, accountManager.fableQuotaCompat);
      logger?.(`${new Date().toISOString()} reactive-quota-confirmation account=${account.id} model=${modelFamily || 'unknown'} result=skipped reason=${reason}`);
      return false;
    },
    async confirm({
      account,
      accessToken,
      requestBody,
      clientRequest = null,
      clientResponse = null,
    }) {
      const modelFamily = requestModelFamily(requestBody, accountManager.fableQuotaCompat);
      let clientAborted = false;
      let entry = null;
      try {
        // 照会の上限は、実際に始める点（合流の確認・上限の確認・開始の記録を同じ同期区間）でも確かめる。
        // admit() は 429 の見出しの時点、ここは本文を受け取った後なので、その間に上限へ達していることがある。
        if (limiter && !inFlight.get(account)?.has(accessToken)) {
          const reason = limiter.blockReason(account, accessToken);
          if (reason) {
            logger?.(`${new Date().toISOString()} reactive-quota-confirmation account=${account.id} model=${modelFamily || 'unknown'} result=skipped reason=${reason}`);
            return { confirmed: false, replayTargets: new Map(), replayAuthorization: null };
          }
        }
        entry = fetchAndApply({ account, accessToken });
        entry.waiters += 1;
        const result = await waitForClientOrPromise(
          entry.deadline,
          clientRequest,
          clientResponse,
          () => { clientAborted = true; },
        );
        if (
          entry.expired
          || result.stale
          || !accountManager.accounts.includes(account)
        ) {
          // 時間切れだけを照会の失敗として覚える（reload で口座が作り直された・古い結果は失敗ではない）。
          if (!clientAborted && entry.expired && accountManager.accounts.includes(account)) limiter?.remember(account, accessToken, 'failed');
          return { confirmed: false, replayTargets: new Set() };
        }
        const directEvidence = !usageObservationTracker.hasNewerStarted(result.observation)
          && usageEvidenceConfirmsRequest(
            usageObservationFields(result.safeUsage),
            REACTIVE_QUOTA_EXHAUSTION_THRESHOLD,
            modelFamily,
            accountManager.now(),
            account.extendedQuotaScopes,
            account.fableQuotaCompat,
          );
        const newerObservation = usageObservationTracker.newerSuccessfulEvidence(
          result.observation,
        );
        const newerEvidence = usageEvidenceConfirmsRequest(
          newerObservation?.evidence || [],
          REACTIVE_QUOTA_EXHAUSTION_THRESHOLD,
          modelFamily,
          accountManager.now(),
          account.extendedQuotaScopes,
          account.fableQuotaCompat,
        );
        const authorizationGeneration = directEvidence
          ? result.observation.generation
          : (newerEvidence ? newerObservation.generation : null);
        const replayTargets = authorizationGeneration == null
          ? new Map()
          : result.replayTargets;
        const confirmed = replayTargets.size > 0;
        // 覚える分類は、再送先の有無ではなく利用量の結果で決める。新しい照会が始まっていて
        // この結果を採れないときは覚えない。
        if (authorizationGeneration != null) limiter?.remember(account, accessToken, 'exhausted');
        else if (!usageObservationTracker.hasNewerStarted(result.observation)) {
          // 「枯渇でない」と覚えるのは、利用量がそう示したときだけ。判定できない結果
          // （Fable の枠が無い・使い切った枠の戻る時刻が無い など）は失敗と同じ30秒だけ覚える。
          const denied = usageEvidenceDeniesRequest(
            result.usage,
            REACTIVE_QUOTA_EXHAUSTION_THRESHOLD,
            modelFamily,
            account.extendedQuotaScopes,
            account.fableQuotaCompat,
          );
          limiter?.remember(account, accessToken, denied ? 'not-exhausted' : 'undecided');
        }
        logger?.(`${new Date().toISOString()} reactive-quota-confirmation account=${account.id} model=${modelFamily || 'unknown'} result=${confirmed ? 'confirmed' : 'not-confirmed'}`);
        return {
          confirmed,
          replayTargets,
          replayAuthorization: confirmed ? {
            source: account,
            generation: authorizationGeneration,
            credentialFingerprint: result.observation.credentialFingerprint,
            modelFamily,
          } : null,
        };
      } catch (error) {
        if (!clientAborted && accountManager.accounts.includes(account) && error?.code !== 'REACTIVE_QUOTA_ACCOUNT_STALE') {
          limiter?.remember(account, accessToken, 'failed');
        }
        logger?.(`${new Date().toISOString()} reactive-quota-confirmation account=${account.id} model=${modelFamily || 'unknown'} result=failed errorType=${error?.code || error?.name || 'unknown'}`);
        return { confirmed: false, replayTargets: new Map(), replayAuthorization: null };
      } finally {
        if (entry) {
          entry.waiters = Math.max(0, entry.waiters - 1);
          if (clientAborted && entry.waiters === 0) entry.expire();
        }
      }
    },
    isReplayAuthorized(authorization) {
      if (!authorization || !accountManager.accounts.includes(authorization.source)) return false;
      const nowMs = accountManager.now();
      const evidence = usageObservationTracker.currentSuccessfulEvidence(
        authorization.source,
        authorization.generation,
        authorization.credentialFingerprint,
      );
      return usageEvidenceConfirmsRequest(
        evidence,
        REACTIVE_QUOTA_EXHAUSTION_THRESHOLD,
        authorization.modelFamily,
        nowMs,
        authorization.source.extendedQuotaScopes,
        authorization.source.fableQuotaCompat,
      ) && accountQuotaConfirmsModelFamily(
        authorization.source,
        authorization.modelFamily,
        REACTIVE_QUOTA_EXHAUSTION_THRESHOLD,
        nowMs,
      );
    },
  };
}

function waitForClientOrPromise(promise, req, res, onClientAbort) {
  if (!req || !res) return promise;
  if (req.aborted || res.destroyed) {
    onClientAbort?.();
    return Promise.reject(clientRequestAbortedError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      req.removeListener('aborted', abort);
      res.removeListener('close', close);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      onClientAbort?.();
      settle(clientRequestAbortedError());
    };
    const close = () => {
      if (!res.writableEnded) abort();
    };
    req.once('aborted', abort);
    res.once('close', close);
    if (req.aborted || res.destroyed) {
      abort();
      return;
    }
    promise.then(value => settle(null, value), error => settle(error));
  });
}

function clientRequestAbortedError() {
  const error = new Error('Client request aborted');
  error.code = 'CLIENT_REQUEST_ABORTED';
  return error;
}

function withDeadline(promise, timeoutMs, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      const error = new Error(`Reactive quota confirmation timed out after ${timeoutMs}ms`);
      error.code = 'REACTIVE_QUOTA_CONFIRM_TIMEOUT';
      reject(error);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function positiveTimeoutOrDefault(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(parsed, fallback)
    : fallback;
}

// `fableCompat` is the ledger's `fableQuotaCompat` reading.
function requestModelFamily(body, fableCompat = false) {
  const { model } = requestBodyFacts(body);
  return isCanonicalFableModelId(model) || (fableCompat === true && isFableQuotaCompatModelId(model)) ? 'fable' : null;
}

// With `fableQuotaCompat` on, later Fable 5 point releases (`claude-fable-5-2`,
// ...) also enter reactive Usage confirmation. Still an exact match: one or two
// digits without a leading zero, no trim, no case folding, and no date or build
// suffix (an eight-digit date such as `claude-fable-5-20260818` stays out).
function isFableQuotaCompatModelId(value) {
  return typeof value === 'string' && /^claude-fable-5-[1-9][0-9]?$/.test(value);
}

// Exact canonical id match only (no trim/lowercase/regex). Used to gate
// reactive Usage confirmation (a second network round trip that mutates
// quota state), which must stay conservative: see 'requires the exact
// canonical Fable model id for reactive Usage confirmation'
// (test/proxy-server.test.js). Fable 5 and Fable 5.1 share the same weekly
// sub-cap, so both canonical ids are listed; a date- or build-suffixed id
// (e.g. `claude-fable-5-20260818`, `claude-fable-5-1-20260901`) is
// deliberately excluded.
const CANONICAL_FABLE_MODEL_IDS = new Set(['claude-fable-5', 'claude-fable-5-1']);
export function isCanonicalFableModelId(value) {
  return CANONICAL_FABLE_MODEL_IDS.has(value);
}

// Lenient prefix match for account-selection ROUTING only (never for
// confirmation/evidence gating above). Anthropic-issued Fable ids may carry a
// dated or numbered suffix (e.g. `claude-fable-5-20260818`,
// `claude-fable-5-1-20260901`); rejecting those as non-Fable would route
// them straight at a Fable-exhausted account and surface as a 429 to the
// caller.
function isFableRoutingModelId(value) {
  if (typeof value !== 'string') return false;
  return /^claude-fable-\d/.test(value.trim().toLowerCase());
}

/**
 * sid 付与率の母数。表の `summary()` はセッション単位の集計しか
 * 持たないので、要求単位の2つの数だけをここで持つ。
 */
function createAffinityRequestCounts() {
  return { proxied: 0, keyed: 0 };
}

/**
 * 1要求分の sticky affinity。
 *
 * 返すのは ①proxy 行へ足す `sid` / `aff` / `fam` ②`select()`＝口座の選択
 * ③`confirm()`＝予約の確定 ④応答が終わったときの表の行の解放、の4つと、`on` の鍵のある
 * 要求だけに置く `noteSent()`（送り先の散らばりの数え）を持つ小さな状態である。
 * `mode:"off"` では呼び出し側が表を作らないので、この関数は `null` を返す。
 * `mode:"observe"` は鍵の抽出とログだけを行い、口座の選択は現行のまま。
 *
 * @returns {object|null} 要求スコープの状態。affinity が無効なら `null`。
 */
function createSessionAffinityRequest({
  req,
  res,
  body,
  modelFamily,
  accountManager,
  affinity,
  settings,
  requestState,
}) {
  if (!affinity || !settings || settings.mode === 'off') return null;
  const key = sessionKeyFrom(req, body);
  const state = {
    sid: key ? sidHash(key) : null,
    aff: 'none',
    fam: modelFamily === 'fable' ? 'fable' : 'other',
    pinned: settings.mode === 'on' && key !== null,
    gen: null,
    reservedId: null,
    detourGen: null,
    pendingReason: null,
    // `pendingReason` が `common_exhausted` のときだけ、その判定に使った台帳の値の根拠。
    pendingEvidence: null,
    select: () => null,
    confirm: () => {},
    noteUpstreamQuota: () => {},
    beginQuotaGrace: () => 0,
  };
  if (!state.pinned) return state;

  const noteBinding = options => {
    const binding = affinity.note(key, options);
    if (requestState && (binding?.disposition === 'new' || binding?.disposition === 'switch')) {
      requestState.bindingChanged = true;
    }
    return binding;
  };
  state.recoveryAllowed = account => {
    const current = affinity.get(key, { modelFamily });
    if (!current || current.bound === account.id) return true;
    const bound = accountManager.findOrNull(current.bound);
    const warm = accountManager.now() - current.lastSeen < settings.warmTtlMs;
    return !affinity.hasInFlight(key) && isUserTurnBoundary(body)
      && (!warm || !bound || !accountManager.isAvailable(bound, modelFamily));
  };
  state.reserveRecovery = account => {
    if (!state.recoveryAllowed(account)) return false;
    const current = affinity.get(key, { modelFamily });
    const bound = current ? accountManager.findOrNull(current.bound) : null;
    const reason = bound && bound.id !== account.id
      ? quotaRebindReason(bound, accountManager.switchThreshold, modelFamily, accountManager.now()) || 'cold_reassign'
      : null;
    const reserved = noteBinding({ account: account.id, modelFamily, reason,
      ...(reason === 'common_exhausted' ? { evidence: commonQuotaEvidence(bound, accountManager.switchThreshold, accountManager.now()) } : {}) });
    if (!reserved || reserved.disposition === 'stale') return false;
    const alreadyHeld = state.gen !== null;
    state.gen = reserved.gen;
    state.reservedId = account.id;
    if (!alreadyHeld) {
      const release = affinity.hold(key);
      res.once('close', release);
      if (res.destroyed || res.writableEnded) release();
    }
    return true;
  };

  // 送り先の散らばりの数え。要求の記録（recordProxyRequest）が実際に送った口座で呼ぶ。
  // 鍵のある `on` の要求にだけ置くので、`observe` と鍵の無い要求は数えない。
  state.noteSent = accountId => affinity.noteSent(key, accountId);

  // 温かい数の償却掃除。冷えることは事象を伴わないので、要求の流れに
  // 乗せて 1,000 本に1回だけ掃除する。**新しいタイマーは作らない。**
  affinity.sweepWarm();

  const threshold = accountManager.switchThreshold;
  // 除外集合は必ず口座 id（文字列）で渡す。`attemptedAccountIds` は id の Set。
  //
  // 渡すのは**温かいバインド数**である。以前の実装は要求ごとに
  // `summary()` を呼んで表を全件走査していたが、①10,000 行を毎要求なぞるのは無駄で、
  // ②冷えたセッションまで数えると「実際には空いている口座」を避け続けてしまう。
  // `warmSessionCounts()` は増分保持した数の複製を返すだけで、表は走査しない。
  const assign = excludeAccountIds => accountManager.selectForNewAssignment({
    modelFamily,
    excludeAccountIds,
    assignStopUtilization: settings.assignStopUtilization,
    sessionCounts: affinity.warmSessionCounts(),
  });

  // ① 予約。表を引き、結び付け先が使えるならそれを、使えないなら下の分岐の
  //    条件で付け替え先を決めて、この同期区間で `Map.set` まで済ませる。
  const entry = affinity.get(key, { modelFamily });
  const bound = entry ? accountManager.findOrNull(entry.bound) : null;
  let urgencyPlan = null;
  const urgencyTarget = accountManager.planUrgencyReassignment({
    bound, boundAt: affinity.lastBindingChangeAt(key), modelFamily,
    turnBoundary: isUserTurnBoundary(body), inFlight: affinity.hasInFlight(key), sid: state.sid,
    onDecision: decision => { urgencyPlan = decision; },
  });
  // ① の前に1つだけ足した線（冷えた固定の移し替え）。`entry.lastSeen` は **`note()` が
  // 触る前**の値なので、「前回の要求からどれだけ空いたか」をそのまま読める。
  const coldTarget = accountManager.urgency?.mode === 'on' ? null : coldReassignTarget({
    entry, bound, accountManager, settings, modelFamily, assign,
  });
  let binding = null;
  let sendTo = null;
  let reason = null;
  // 共通の枠が尽きて付け替えるときだけ、判定に使った台帳の値の根拠（`affinity_switch` 行の末尾へ）。
  let evidence = null;
  // 猶予。0 なら待機は1度も起きない。
  let graceMs = 0;
  let graceAccountId = null;
  // 一時的に使えない結び付け先の迂回先を、この要求で選び直したか。
  let detourChosen = false;
  if (!entry) {
    binding = assign(null);
    sendTo = binding;
  } else if (!bound) {
    // 口座が台帳から消えた。予約段では付け替えてよい。
    binding = assign(null);
    sendTo = binding;
    reason = binding ? 'account_removed' : null;
  } else if (urgencyTarget && accountManager.isAvailable(bound, modelFamily)) {
    binding = urgencyTarget;
    sendTo = binding;
    reason = 'weekly_unused';
    accountManager.recordUrgencyReassignment(bound.id, binding.id, state.sid);
  } else if (coldTarget) {
    // キャッシュが失効した固定を、混んでいる口座から空いている口座へ移す。
    // 失うものが無いので費用はゼロ。行き先が無ければこの枝は立たず、下の枝へ落ちる。
    binding = coldTarget;
    sendTo = coldTarget;
    reason = 'cold_reassign';
  } else if (accountManager.isAvailable(bound, modelFamily) && accountManager.canSendWithUrgency(bound, modelFamily)) {
    binding = bound;
    sendTo = bound;
    // 結び付け先へ戻ったので、使えなかった間の迂回先は捨てる。
    affinity.clearDetour(key, { modelFamily });
  } else if (requiresRelogin(bound)) {
    // 結び付け先の資格情報が、人が再ログインするまで戻らない形で失効した。結び付けを
    // 残すと、戻る見込みの無い口座に結び付けたまま、迂回先へ送り続けることになる。
    // そこで予約段で結び付けそのものを移す。再ログインの後も元へは戻さない。
    // 失効に最初に当たった要求が迂回先へ送ってあれば、その口座が使え、新規割当を止める線の
    // 下にある限り、それを移し先にする。選び直すと1回目と2回目の送り先が違いうり、
    // キャッシュの書き直しが2回になる。
    // 行き先が無ければ結び付けは書かず、この要求は終端の応答へ落ちる。
    // 線の読み方は新規割当の選び方（`selectForNewAssignment`）と同じにする。
    const detour = accountManager.findOrNull(entry.detour);
    let keepDetour = Boolean(detour) && detour.id !== bound.id && accountManager.isAvailable(detour, modelFamily);
    if (keepDetour) {
      const headroom = accountManager.assignmentHeadroomFor(detour, modelFamily);
      keepDetour = headroom.min != null && headroom.min > 1 - settings.assignStopUtilization;
    }
    binding = keepDetour ? detour : assign([bound.id]);
    sendTo = binding;
    reason = binding ? 'reauth_required' : null;
  } else if (familyQuotaExhaustedOnly(bound, threshold, modelFamily, accountManager.now())) {
    // 当該系統枠だけが枯れた: その系統専用の副バインドを1つ作る。
    binding = assign([bound.id]);
    sendTo = binding;
    reason = binding ? 'family_exhausted' : null;
  } else if (isCommonQuotaExhausted(bound, threshold)) {
    // 共通枠が枯れた。回復見込みが `rebindGraceMs` 以内なら**再バインドしない**——
    // 結び付け先を選んだまま、選択の直後・資格情報の解決の前に有界待機を挟み、待機の
    // 後に同じ口座へ1回だけ送る。60秒待てば同じ口座で
    // 続けられる事象で付け替えるのは、1ターン分を全損させるだけで何も得ないためである。
    // 回復見込みが猶予より先・取得不能・`rebindGraceMs:0` なら待たずに付け替える
    // （無期限の待機を作らないための安全側の既定）。
    // 付け替えるのは使えなかった結び付け先だけである。
    const now = accountManager.now();
    graceMs = accountManager.urgency?.mode === 'on' ? 0
      : quotaGraceWaitMs(bound, settings.rebindGraceMs, now, threshold, modelFamily);
    if (graceMs > 0) {
      binding = bound;
      sendTo = bound;
      graceAccountId = bound.id;
    } else {
      // 根拠は付け替え先を選ぶ前に、判定と同じ台帳の値から取る。
      evidence = commonQuotaEvidence(bound, threshold, now);
      binding = assign([bound.id]);
      sendTo = binding;
      reason = binding ? 'common_exhausted' : null;
    }
  } else {
    // ほかの理由（上流の 401 などの認証の失敗・結果が分からない資格情報の更新・throttled・
    // 資格情報 cooldown・短期レート制限など）: 再ログインを待たずに結び付け先が戻りうるので、
    // バインドは変えず、この要求だけ別の口座で完走させる。
    // 送り先は、使えない間の迂回先をセッションごとに1つに保って使い回す。要求ごとに
    // 選び直すと、選び方の第1キー（5時間枠の使用率）が要求ごとに変わるので送り先が
    // 散り、口座ごとのプロンプトのキャッシュが毎回外れる。迂回先が使えなくなったときだけ
    // 選び直し、下の予約の後にこの同期区間のうちに記録する（同じセッションの同時の要求も
    // 同じ迂回先を読む）。
    binding = bound;
    const detour = accountManager.findOrNull(entry.detour);
    if (detour && detour.id !== bound.id && accountManager.isAvailable(detour, modelFamily)) {
      sendTo = detour;
    } else {
      sendTo = assign([bound.id]);
      detourChosen = Boolean(sendTo);
    }
  }

  if (urgencyPlan) accountManager.urgency.record('decisions', { ...urgencyPlan, actualAccountId: sendTo?.id ?? null });
  if (binding) {
    const reserved = noteBinding({ account: binding.id, modelFamily, reason, evidence });
    if (reserved) {
      state.gen = reserved.gen;
      state.aff = reserved.disposition;
      state.reservedId = reserved.account;
      if (detourChosen) {
        affinity.noteDetour(key, {
          from: reserved.account,
          to: sendTo.id,
          modelFamily,
          expectedGen: reserved.gen,
        });
      }
      // 予約を終えた時点の迂回先の版。確定の段はこれが変わっていないときだけ迂回先を書く。
      state.detourGen = affinity.get(key, { modelFamily })?.detourGen ?? null;
      // 応答が終わるまで表の行を保持し、`close` / `abort` でも必ず解放する。
      const release = affinity.hold(key);
      res.once('close', release);
      if (res.destroyed || res.writableEnded) release();
    }
  }

  // 待機は1要求につき1回まで。待機の連鎖を作らないよう、読み出した時点で
  // 猶予を使い切る。予約済みの結び付け先へ送るときだけ効き、再バインド後の周では
  // 0 を返す（2周目以降は付け替えが済んでいるので待つ理由が無い）。
  state.beginQuotaGrace = account => {
    if (graceMs <= 0 || !account || account.id !== graceAccountId) return 0;
    const waitMs = graceMs;
    graceMs = 0;
    affinity.noteDefer(key, { account: account.id, waitMs });
    return waitMs;
  };
  // 確定で付け替える理由を立てる。共通の枠のときは、判定と同じ時点の台帳の値から
  // 根拠も取っておき、確定（`confirm`）が理由と一緒に渡して一緒に空へ戻す。
  const notePendingRebind = previous => {
    const now = accountManager.now();
    state.pendingReason = quotaRebindReason(previous, threshold, modelFamily, now);
    state.pendingEvidence = state.pendingReason === 'common_exhausted'
      ? commonQuotaEvidence(previous, threshold, now)
      : null;
  };
  let pending = sendTo;
  const firstSendId = sendTo?.id ?? null;
  let firstSelect = true;
  state.select = attemptedAccountIds => {
    if (firstSelect) {
      firstSelect = false;
      return pending;
    }
    // 2周目以降。表はここでは書かず、確定（②）が枠の枯渇由来のときだけ書き換える。
    const current = affinity.get(key, { modelFamily });
    const previous = current ? accountManager.findOrNull(current.bound) : null;
    notePendingRebind(previous);
    pending = assign(attemptedAccountIds);
    return pending;
  };
  state.confirm = account => {
    if (state.gen === null) return;
    // `aff` はこの要求が実際にどの口座へ行ったかを表す。
    if (account.id !== state.reservedId) state.aff = 'switch';
    const confirmed = noteBinding({
      account: account.id,
      modelFamily,
      expectedGen: state.gen,
      reason: state.pendingReason,
      evidence: state.pendingEvidence,
    });
    if (confirmed && confirmed.disposition !== 'stale') state.gen = confirmed.gen;
    // 結び付けを変えずに、予約で決めた1周目の送り先とも違う口座へ送ったとき（2周目以降）は、
    // その口座を迂回先にする。1周目の送り先は予約の段で記録済みなので書かない。
    // 世代と迂回先の版が予約のときのままのときだけ書くので、資格情報の解決を待つ間に
    // 付け替えた要求や、迂回先を捨てた・選び直した要求があれば書かない。
    if (
      confirmed?.disposition === 'bound'
      && confirmed.account !== account.id
      && account.id !== firstSendId
    ) {
      const written = affinity.noteDetour(key, {
        from: confirmed.account,
        to: account.id,
        modelFamily,
        expectedGen: confirmed.gen,
        expectedDetourGen: state.detourGen,
      });
      if (written) state.detourGen = affinity.get(key, { modelFamily })?.detourGen ?? null;
    }
    state.pendingReason = null;
    state.pendingEvidence = null;
  };
  // 反応的 429 の再試行の周は、選択を replay 対象に絞った既存経路が行うので
  // `select()` を経ずに確定へ入る。そのままだと付け替えの理由が立たず、表は果てた
  // 結び付け先を指したままになる。**429 を返したのが結び付け先そのもの**で、
  // その 429 が系統枠／共通枠の枯渇を示しているときだけ、その周のうちに付け替えの
  // 理由を立てる（上流 429 → その系統の副バインドを作る）。
  // 理由の語彙は確定段と同じ 2 値だけである。
  state.noteUpstreamQuota = source => {
    if (state.gen === null || !source) return;
    const current = affinity.get(key, { modelFamily });
    const previous = current ? accountManager.findOrNull(current.bound) : null;
    if (!previous || previous.id !== source.id) return;
    notePendingRebind(previous);
  };
  return state;
}

/**
 * 冷えた固定の移し先。
 *
 * 口座が枯れるまで固定を動かさないと、一度混んだ口座に集まったセッションは、
 * そのセッションが二度と来なくなってもその口座の「重さ」として残り続ける。
 * とはいえ温かいセッションを動かすのは、上流のプロンプトキャッシュを捨てて
 * 作り直させるという実費の伴う操作である。そこで**キャッシュが失効したセッションだけ**を、
 * 次のすべてが揃ったときだけ動かす:
 *
 *   ①表に行がある ②最後の要求から `warmTtlMs` 以上空いた
 *   ③結び付け先の利用率が `drainStartUtilization` 以上
 *   ④別の行き先があり、その利用率が結び付け先より低いと読める
 *
 * どれかが欠ければ `null` を返し、呼び出し側はこの線が無いときと同じ枝へ落ちる。
 * **温かいセッションはこの線では1本も動かない。** ④で比べるのは、同じ混み具合の
 * 口座の間で、冷えるたびにセッションを行き来させないためである。
 *
 * 利用率は台帳の `assignmentHeadroomFor` から読む。選択側（`selectForNewAssignment`）と
 * 同じ読み方でなければ、窓が1つ増えた日に判定と選択がずれる。利用率が読めない口座は、
 * 結び付け先でも行き先でも「空いている」とは読まない（`min == null` なら動かさない）。
 *
 * @returns {object|null} 移す先の口座。移さないときは `null`。
 */
function coldReassignTarget({ entry, bound, accountManager, settings, modelFamily, assign }) {
  if (!entry || !bound) return null;
  // 1 は「この線を切る」という意味である。
  const drainStart = settings.drainStartUtilization;
  if (!Number.isFinite(drainStart) || drainStart >= 1) return null;
  if (Math.max(0, accountManager.now() - entry.lastSeen) <= settings.warmTtlMs) return null;

  const headroom = accountManager.assignmentHeadroomFor(bound, modelFamily);
  if (headroom.min == null) return null;
  if (1 - headroom.min < drainStart) return null;

  const target = assign([bound.id]);
  if (!target || target.id === bound.id) return null;
  const targetHeadroom = accountManager.assignmentHeadroomFor(target, modelFamily);
  if (targetHeadroom.min == null || targetHeadroom.min <= headroom.min) return null;
  return target;
}

/**
 * 固定セッションの試行ループの上限。
 *
 * 「バインド先 1 ＋ 再バインド候補数」で数える。口座総数をそのまま使わず、
 * **鍵の無い要求の上限（口座総数）とは別に持つ**ことで、鍵の無い要求の振る舞いが
 * 1つも変わらないことを構造で示す。結び付け先が台帳から消えているときは、台帳の
 * 口座がすべて再バインド候補になるので 1 ＋ 口座総数になる。
 */
function pinnedAttemptBudget(accountManager, boundAccountId) {
  const rebindCandidates = accountManager.accounts
    .filter(account => account.id !== boundAccountId).length;
  return Math.max(1, 1 + rebindCandidates);
}

/**
 * 確定で付け替えてよい理由。枠の枯渇以外は `null` を返し、
 * その要求だけ別の口座で完走させて表は元の口座を指したままにする。
 */
function quotaRebindReason(account, threshold, modelFamily, now) {
  if (!account) return null;
  if (familyQuotaExhaustedOnly(account, threshold, modelFamily, now)) return 'family_exhausted';
  if (isCommonQuotaExhausted(account, threshold)) return 'common_exhausted';
  return null;
}

/**
 * Optional-window routing waits only for the reset of every applicable blocker.
 * A low-use five-hour window does not predict recovery from an exhausted week.
 * The legacy selector keeps its existing earliest-reset behavior.
 */
function commonQuotaResetAt(account, now, threshold, modelFamily) {
  const quota = account?.quota || {};
  if (account?.extendedQuotaScopes) {
    const blockers = [
      [quota.unified5h, quota.unified5hReset], [quota.unified7d, quota.unified7dReset],
      ...(quota.weeklyScoped || []).filter(limit => scopeMatchesModelFamily(limit, modelFamily, true, account.fableQuotaCompat))
        .map(limit => [limit.utilization, limit.resetAt]),
    ].filter(([utilization]) => Number.isFinite(utilization) && utilization >= threshold);
    if (!blockers.length || blockers.some(([, reset]) => !Number.isFinite(reset) || reset <= now)) return null;
    return Math.max(...blockers.map(([, reset]) => reset));
  }
  let earliest = null;
  for (const resetAt of [quota.unified5hReset, quota.unified7dReset]) {
    if (!Number.isFinite(resetAt) || resetAt <= now) continue;
    if (earliest === null || resetAt < earliest) earliest = resetAt;
  }
  return earliest;
}

/**
 * 猶予の待機時間。
 *
 * 回復見込みが `rebindGraceMs` 以内のときだけ正の値を返す。取得できないときに待たない
 * のは、無期限の待機を作らないための安全側の既定である。
 * **`rebindGraceMs: 0` では常に 0 を返し、猶予の経路は1度も実行されない**（待たずに付け替える）。
 *
 * @returns {number} 待つミリ秒。待たないなら 0。
 */
function quotaGraceWaitMs(account, rebindGraceMs, now, threshold, modelFamily) {
  if (!Number.isFinite(rebindGraceMs) || rebindGraceMs <= 0) return 0;
  const recoveryAt = commonQuotaResetAt(account, now, threshold, modelFamily);
  if (recoveryAt === null) return 0;
  const waitMs = recoveryAt - now;
  return waitMs > 0 && waitMs <= rebindGraceMs ? waitMs : 0;
}

/**
 * 猶予の有界待機。
 *
 * 待つのは**上流へ送る前**なので、待機中に `res` へは1バイトも書かれない——「応答が
 * 始まった後に送り直さない」は、この位置によって構造的に守られる。待機の後に送るのは
 * 同じ口座への1回だけなので、`attemptedAccountIds` にも `attempt` にも触れない
 * （429 を受けた後に同じ口座へ送り直す経路は作らない）。
 *
 * クライアントの切断・要求の中断では待たずに抜ける。`req` の 'close' は
 * 本文を読み終えた時点で既に出ているので見張らない。見るのは `res` の 'close' だけである。
 *
 * @returns {Promise<boolean>} 送信を続けてよければ `true`、切断で抜けたなら `false`。
 */
function awaitQuotaGrace(req, res, waitMs) {
  if (!(waitMs > 0)) return Promise.resolve(true);
  if (req.aborted || res.destroyed) return Promise.resolve(false);
  return new Promise(resolve => {
    let timer = null;
    let settled = false;
    const finish = proceed => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      res.off('close', onClose);
      resolve(proceed);
    };
    function onClose() {
      finish(false);
    }
    timer = setTimeout(() => finish(true), waitMs);
    // 待機が唯一の理由でプロセスを生かし続けない（要求の socket が生存を担う）。
    timer.unref?.();
    res.once('close', onClose);
  });
}

// 口座選びの系統と、proxy の行に書く深さを、本文の1回の解析から取る。
// 系統は model だけで決め、深さの有無で変わらない。
function routingRequestFacts(body) {
  const { model, requestEffort } = requestBodyFacts(body);
  return {
    modelFamily: isFableRoutingModelId(model) ? 'fable' : null,
    requestEffort,
  };
}

function safeUsageObservation(usage, threshold, nowMs) {
  const safe = {};
  if (Object.prototype.hasOwnProperty.call(usage || {}, 'five_hour')) {
    const fiveHour = safeUsageBucket(usage.five_hour, threshold, nowMs);
    if (fiveHour.accepted) safe.five_hour = fiveHour.value;
  }
  if (Object.prototype.hasOwnProperty.call(usage || {}, 'seven_day')) {
    const sevenDay = safeUsageBucket(usage.seven_day, threshold, nowMs);
    if (sevenDay.accepted) safe.seven_day = sevenDay.value;
  }
  if (Object.prototype.hasOwnProperty.call(usage || {}, 'scoped_weekly')) {
    const scopedIsArray = Array.isArray(usage.scoped_weekly);
    const scopedResults = (scopedIsArray ? usage.scoped_weekly : [])
      .map(limit => safeScopedUsageBucket(limit, threshold, nowMs));
    const acceptedScopedResults = scopedResults.filter(result => result.accepted);
    if (
      scopedIsArray
      && (usage.scoped_weekly.length === 0 || acceptedScopedResults.length > 0)
    ) {
      safe.scopedWeeklyFields = acceptedScopedResults.map(result => ({
        field: scopedUsageField(result.limit),
        value: result.value,
      }));
      safe.scoped_weekly = acceptedScopedResults
        .map(result => result.value)
        .filter(Boolean);
      safe.scopedWeeklyComplete = scopedResults.every(result => result.accepted);
    }
  }
  return safe;
}

function safeUsageBucket(bucket, threshold, nowMs) {
  if (bucket == null) return { accepted: true, value: null };
  const utilization = typeof bucket?.utilization === 'number'
    ? bucket.utilization
    : Number.NaN;
  if (!Number.isFinite(utilization)) return { accepted: false, value: null };
  const resetAt = Date.parse(bucket?.resets_at);
  if (utilization >= threshold && (!Number.isFinite(resetAt) || resetAt <= nowMs)) {
    return { accepted: true, value: null };
  }
  return {
    accepted: true,
    value: {
      utilization,
      resets_at: Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : null,
    },
  };
}

function safeScopedUsageBucket(limit, threshold, nowMs) {
  if (!limit || typeof limit !== 'object') return { accepted: false, value: null };
  const bucket = safeUsageBucket(limit, threshold, nowMs);
  if (!bucket.accepted) return { accepted: false, value: null };
  if (bucket.value == null) return { accepted: true, limit, value: null };
  return {
    accepted: true,
    limit,
    value: {
      key: limit?.key,
      label: limit?.label,
      ...bucket.value,
    },
  };
}

function usageObservationFields(usage) {
  const fields = new Map([['auth', true]]);
  if (Object.prototype.hasOwnProperty.call(usage || {}, 'five_hour')) {
    fields.set('five_hour', usage.five_hour);
  }
  if (Object.prototype.hasOwnProperty.call(usage || {}, 'seven_day')) {
    fields.set('seven_day', usage.seven_day);
  }
  for (const scopedField of usage?.scopedWeeklyFields || []) {
    fields.set(scopedField.field, scopedField.value);
  }
  if (usage?.scopedWeeklyComplete) {
    fields.set(SCOPED_USAGE_SNAPSHOT_FIELD, usage.scoped_weekly);
  }
  return fields;
}

function usagePayloadForFields(usage, acceptedFields, account = null) {
  const payload = {};
  if (acceptedFields.has('five_hour')) payload.five_hour = usage.five_hour;
  if (acceptedFields.has('seven_day')) payload.seven_day = usage.seven_day;
  const acceptedScopedFields = [...acceptedFields].filter(isScopedUsageField);
  if (
    acceptedFields.has(SCOPED_USAGE_SNAPSHOT_FIELD)
    && !acceptedFields.has(SCOPED_USAGE_MERGE_FIELD)
  ) {
    payload.scoped_weekly = usage.scoped_weekly;
  } else if (
    acceptedScopedFields.length > 0
    || acceptedFields.has(SCOPED_USAGE_MERGE_FIELD)
  ) {
    payload.scoped_weekly = mergeAcceptedScopedUsage({
      existing: account?.quota?.weeklyScoped,
      observedFields: usage.scopedWeeklyFields,
      acceptedFields,
      replace: acceptedFields.has(SCOPED_USAGE_SNAPSHOT_FIELD),
    });
  }
  return payload;
}

function mergeAcceptedScopedUsage({ existing, observedFields, acceptedFields, replace }) {
  const merged = new Map();
  if (!replace) {
    for (const limit of Array.isArray(existing) ? existing : []) {
      merged.set(scopedUsageIdentity(limit), limit);
    }
  }
  for (const observed of observedFields || []) {
    if (!acceptedFields.has(observed.field)) continue;
    const identity = scopedUsageIdentityFromField(observed.field);
    if (observed.value == null) merged.delete(identity);
    else merged.set(identity, observed.value);
  }
  if (replace && acceptedFields.has(SCOPED_USAGE_MERGE_FIELD)) {
    for (const limit of Array.isArray(existing) ? existing : []) {
      const identity = scopedUsageIdentity(limit);
      if (acceptedFields.has(`${SCOPED_USAGE_PRESERVE_PREFIX}${identity}`)) {
        merged.set(identity, limit);
      }
    }
  }
  return [...merged.values()];
}

function scopedUsageField(limit) {
  return `${SCOPED_USAGE_FIELD_PREFIX}${scopedUsageIdentity(limit)}`;
}

function isScopedUsageField(field) {
  return typeof field === 'string'
    && field.startsWith(SCOPED_USAGE_FIELD_PREFIX)
    && field !== SCOPED_USAGE_SNAPSHOT_FIELD;
}

function scopedUsageIdentityFromField(field) {
  return field.slice(SCOPED_USAGE_FIELD_PREFIX.length);
}

function scopedUsageIdentity(limit) {
  const value = String(limit?.key || limit?.label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return isFableScopeIdentity(value) ? 'fable' : (value || 'scoped');
}

function usageEvidenceConfirmsRequest(fields, threshold, modelFamily, nowMs, extended = false, fableCompat = false) {
  for (const [field, evidence] of fields) {
    if (
      (field === 'five_hour' || field === 'seven_day')
      && usageBucketConfirmsQuota(evidence, threshold, nowMs)
    ) return true;
    if (
      isScopedUsageField(field)
      && modelFamily
      && scopedUsageMatchesModelFamily(evidence, modelFamily, extended, fableCompat)
      && usageBucketConfirmsQuota(evidence, threshold, nowMs)
    ) return true;
  }
  return false;
}

// 利用量が、この要求の系統の枠は切れていないと示しているか（判定できるか）。台帳用に丸める前の利用量で見る。
// - 共有の枠（five_hour / seven_day）: 明示の null（その枠が無い）は判定を妨げない。それ以外で鍵があるなら、
//   利用率が数値で読めて閾値未満であること（利用率の無い枠・使い切った枠は判定できない／枯渇の側）。
// - Fable の要求: Fable に当たる系統別の枠が1つ以上あり、そのすべてが数値で読めて閾値未満であること。
//   それ以外の系統（今の呼び出し経路では通らない）: 読める共有の枠が1つ以上あること。
function usageEvidenceDeniesRequest(usage, threshold, modelFamily, extended = false, fableCompat = false) {
  const readableBelow = bucket => typeof bucket?.utilization === 'number'
    && Number.isFinite(bucket.utilization)
    && bucket.utilization < threshold;
  let sharedSeen = false;
  for (const field of ['five_hour', 'seven_day']) {
    if (!Object.prototype.hasOwnProperty.call(usage || {}, field) || usage[field] === null) continue;
    if (!readableBelow(usage[field])) return false;
    sharedSeen = true;
  }
  if (modelFamily !== 'fable') return sharedSeen;
  if (!Array.isArray(usage?.scoped_weekly)) return false;
  const matching = usage.scoped_weekly.filter(limit => limit && typeof limit === 'object'
    && scopedUsageMatchesModelFamily(limit, modelFamily, extended, fableCompat));
  return matching.length > 0 && matching.every(readableBelow);
}

function usageBucketConfirmsQuota(bucket, threshold, nowMs) {
  const utilization = Number(bucket?.utilization);
  const rawResetAt = bucket?.resets_at ?? bucket?.resetAt;
  const resetAt = typeof rawResetAt === 'number' ? rawResetAt : Date.parse(rawResetAt);
  return Number.isFinite(utilization)
    && utilization >= threshold
    && Number.isFinite(resetAt)
    && resetAt > nowMs;
}

function accountQuotaConfirmsModelFamily(account, modelFamily, threshold, nowMs) {
  const quota = account?.quota || {};
  // With the five-hour window off, a rejection it explained is kept only as a
  // short-term hold, which stands in for the used-up reading.
  if (isQuotaRejectionHold(account, nowMs)) return true;
  if (usageBucketConfirmsQuota({
    utilization: quota.unified5h,
    resetAt: quota.unified5hReset,
  }, threshold, nowMs)) return true;
  if (usageBucketConfirmsQuota({
    utilization: quota.unified7d,
    resetAt: quota.unified7dReset,
  }, threshold, nowMs)) return true;
  return modelFamily === 'fable'
    && Array.isArray(quota.weeklyScoped)
    && quota.weeklyScoped.some(limit => (
      scopedUsageMatchesModelFamily(limit, modelFamily, account.extendedQuotaScopes, account.fableQuotaCompat)
      && usageBucketConfirmsQuota(limit, threshold, nowMs)
    ));
}

function scopedUsageMatchesModelFamily(limit, modelFamily, extended = false, fableCompat = false) {
  if (modelFamily !== 'fable') return false;
  const key = String(limit?.key || '').trim().toLowerCase();
  if (key) return isFableScopeIdentity(key, extended, fableCompat);
  const label = String(limit?.label || '').trim().toLowerCase();
  return isFableScopeIdentity(label, extended, fableCompat);
}

/**
 * 上流の応答に、口座の枠（サブスクリプションの unified 枠、API キーの要求・トークン上限）を示す
 * `anthropic-ratelimit-*` ヘッダが1つでもあるか。値の妥当性は見ない（名前だけ）。
 *
 * @param {object|null|undefined} headers Node の応答ヘッダ（名前は小文字）。
 * @returns {boolean}
 */
export function hasAccountRateLimitHeaders(headers) {
  if (!headers || typeof headers !== 'object') return false;
  return Object.keys(headers).some(name => name.toLowerCase().startsWith('anthropic-ratelimit-'));
}

function unifiedQuotaHeaderEvidence(headers, threshold, nowMs) {
  const parsed = parseRateLimitHeaders(headers);
  const windows = [
    [parsed.unified5h, parsed.unified5hReset],
    [parsed.unified7d, parsed.unified7dReset],
  ];
  const confirmsExhaustion = windows.some(([utilization, resetAt]) => (
    Number.isFinite(utilization)
    && utilization >= threshold
    && Number.isFinite(resetAt)
    && resetAt > nowMs
  ));
  const hasIncompleteExhaustion = windows.some(([utilization, resetAt]) => (
    Number.isFinite(utilization)
    && utilization >= threshold
    && (!Number.isFinite(resetAt) || resetAt <= nowMs)
  ));
  return { confirmsExhaustion, hasIncompleteExhaustion };
}

async function snapshotKnownAvailableAlternates({
  accountManager,
  account,
  secretStore,
  currentCredentialReader,
  allowLiveClaudeCodeCredentials = true,
  signal = null,
}) {
  throwIfOperationAborted(signal);
  // This confirmer only ever runs for a Fable request (gated by
  // `requestModelFamily(body) === 'fable'` before it is invoked), so the final
  // gate here must judge candidates as Fable requests too — otherwise a
  // Fable-exhausted candidate would incorrectly look available (isAvailable's
  // default modelFamily is null / non-Fable).
  const candidates = accountManager.accounts.filter(candidate => (
    candidate !== account
    && accountManager.isAvailable(candidate, 'fable')
    && accountManager.switchTargetScore(candidate, 'fable') != null
  ));
  const snapshots = await Promise.all(candidates.map(async candidate => {
    const secret = await resolveReactiveReplaySecret({
      account: candidate,
      secretStore,
      currentCredentialReader,
      allowLiveClaudeCodeCredentials,
      signal,
    });
    throwIfOperationAborted(signal);
    if (!stableReactiveReplaySecret(candidate, secret)) return null;
    return [candidate, {
      credentialRevision: candidate.credentialRevision,
      credentialFingerprint: replayCredentialFingerprint(candidate, secret),
    }];
  }));
  return new Map(snapshots.filter(Boolean));
}

async function resolveReactiveReplaySecret({
  account,
  secretStore,
  currentCredentialReader,
  allowLiveClaudeCodeCredentials = true,
  signal = null,
  lockAcquireTimeoutMs = null,
}) {
  throwIfOperationAborted(signal);
  if (account.id === 'current' || account.credentialSource === 'claude-code-current') {
    if (!allowLiveClaudeCodeCredentials) {
      throw new Error('Live current account is unavailable while Claude login is overridden');
    }
    const secret = await liveClaudeCodeSecret(currentCredentialReader);
    throwIfOperationAborted(signal);
    return secret;
  }
  const secret = await getOperationalSecret(
    secretStore,
    account.id,
    lockAcquireTimeoutMs == null ? null : { lockAcquireTimeoutMs },
  );
  throwIfOperationAborted(signal);
  return secret;
}

function validReactiveReplayTarget({
  accountManager,
  reactiveQuotaConfirmer,
  authorization,
  source,
  targets,
  candidate,
  secret = null,
}) {
  const snapshot = targets?.get(candidate);
  // Same reasoning as snapshotKnownAvailableAlternates: this replay path is
  // Fable-only, so judge the candidate as a Fable request here too.
  return Boolean(
    source
    && candidate
    && snapshot
    && accountManager.accounts.includes(source)
    && accountManager.accounts.includes(candidate)
    && accountManager.isAvailable(candidate, 'fable')
    && accountManager.switchTargetScore(candidate, 'fable') != null
    && candidate.credentialRevision === snapshot.credentialRevision
    && (!secret || (
      stableReactiveReplaySecret(candidate, secret)
      && replayCredentialFingerprint(candidate, secret) === snapshot.credentialFingerprint
    ))
    && reactiveQuotaConfirmer?.isReplayAuthorized(authorization)
  );
}

function stableReactiveReplaySecret(account, secret) {
  if (account.type === 'apikey') return Boolean(secret?.apiKey);
  return hasUsableAccessToken(secret)
    && !(canRefreshSecret(account, secret) && isTokenExpiringSoon(secret.expiresAt));
}

function replayCredentialFingerprint(account, secret) {
  return credentialFingerprint(
    account.type === 'apikey' ? 'apikey' : 'oauth',
    account.type === 'apikey' ? secret?.apiKey : secret?.accessToken,
  );
}

async function refreshAllOnce({
  accountManager,
  secretStore,
  tokenRefresher,
  currentCredentialReader,
  currentProfileFetcher,
  usageFetcher,
  allowLiveClaudeCodeCredentials,
  usageRequestOptions,
  usageObservationTracker,
  quotaShapeObserver,
  usageRefreshConcurrency,
  usageRefreshRequestSpacingMs,
  duplicateRefreshAccountIds,
  logger,
}) {
  const results = await mapWithConcurrency(
    accountManager.accounts,
    usageRefreshConcurrency,
    usageRefreshRequestSpacingMs,
    account => refreshAccountUsage({
      account,
      accountManager,
      secretStore,
      tokenRefresher,
      currentCredentialReader,
      currentProfileFetcher,
      usageFetcher,
      allowLiveClaudeCodeCredentials,
      usageRequestOptions,
      usageObservationTracker,
      quotaShapeObserver,
      duplicateRefreshAccountIds,
      logger,
    }),
  );
  rebalanceAfterUsageRefresh(accountManager);
  return {
    ok: results.every(result => result.ok),
    refreshedAt: new Date().toISOString(),
    accounts: results,
    status: accountManager.getStatus(),
  };
}

async function mapWithConcurrency(items, concurrency, requestSpacingMs, mapper) {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(items.length, Math.floor(Number(concurrency) || items.length)));
  const results = new Array(items.length);
  let nextIndex = 0;
  let lastStartedAt = 0;
  let spacingTail = Promise.resolve();

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      if (requestSpacingMs > 0) {
        spacingTail = spacingTail.then(async () => {
          const waitMs = Math.max(0, lastStartedAt + requestSpacingMs - Date.now());
          if (waitMs > 0) await sleep(waitMs);
          lastStartedAt = Date.now();
        });
        await spacingTail;
      }
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function refreshAccountUsage({
  account,
  accountManager,
  secretStore,
  tokenRefresher,
  currentCredentialReader,
  currentProfileFetcher,
  usageFetcher,
  allowLiveClaudeCodeCredentials,
  usageRequestOptions,
  usageObservationTracker,
  quotaShapeObserver,
  duplicateRefreshAccountIds,
  logger,
}) {
  if (account.type === 'apikey') return { account: account.id, ok: true, skipped: 'apikey' };
  if (duplicateRefreshAccountIds?.has(account.id)) {
    return { account: account.id, ok: false, skipped: 'duplicate-refresh-token' };
  }
  const observation = usageObservationTracker.start(account);

  try {
    const secret = await resolveSecretForAccount({
      account,
      secretStore,
      currentCredentialReader,
      currentProfileFetcher,
      allowLiveClaudeCodeCredentials,
      logger,
    });
    if (!accountManager.accounts.includes(account)) {
      usageObservationTracker.fail(observation);
      return { account: account.id, ok: true, stale: true };
    }
    if (!secret?.accessToken) throw new Error('OAuth access token is missing');
    const credentialCooldown = accountManager.hasCredentialRefreshCooldown(account);
    if (credentialCooldown && !hasUsableAccessToken(secret)) {
      usageObservationTracker.fail(observation);
      return { account: account.id, ok: false, skipped: 'credential-refresh-cooldown' };
    }
    const freshSecret = credentialCooldown && hasUsableAccessToken(secret)
      ? secret
      : await refreshSecretIfExpiring({
        account,
        secret,
        secretStore,
        tokenRefresher,
        logger,
      });
    usageObservationTracker.bindCredential(observation, freshSecret.accessToken);
    if (!accountManager.accounts.includes(account)) {
      usageObservationTracker.fail(observation);
      return { account: account.id, ok: true, stale: true };
    }
    const usage = await usageFetcher(freshSecret.accessToken, quotaShapeObserver ? {
      ...usageRequestOptions,
      onQuotaObservation: observation => quotaShapeObserver.usage(account.id, observation),
    } : usageRequestOptions);
    if (!accountManager.accounts.includes(account)) {
      usageObservationTracker.fail(observation);
      return { account: account.id, ok: true, stale: true };
    }
    const safeUsage = safeUsageObservation(
      usage,
      accountManager.switchThreshold,
      accountManager.now(),
    );
    const result = usageObservationTracker.apply(observation, safeUsage, acceptedFields => {
      accountManager.applyUsage(
        account.id,
        usagePayloadForFields(safeUsage, acceptedFields, account),
      );
    });
    return {
      account: account.id,
      ok: true,
      ...(result.acceptedFields.size > 0 ? {} : { stale: true }),
    };
  } catch (caught) {
    const message = shortErrorMessage(caught);
    logger?.(`${new Date().toISOString()} usage-refresh account=${account.id} result=failed errorType=${usageRefreshErrorType(caught)}`);
    usageObservationTracker.fail(observation);
    if (!accountManager.accounts.includes(account)) {
      return { account: account.id, ok: false, stale: true, error: message };
    }
    // Captured here, not inside `applyFailure`: the failure below can be held
    // back until every newer in-flight observation settles, so reading the clock
    // at apply time would stamp the account with the settle time instead of the
    // moment the credential was actually seen to fail.
    const detectedAt = accountManager.now();
    const applyFailure = () => {
      if (!accountManager.accounts.includes(account)) return;
      if (caught?.code === OAUTH_ORGANIZATION_ACCESS_DENIED) {
        markOAuthOrganizationDenied(accountManager, account.id, detectedAt);
        return;
      }
      const refreshUnavailable = markOAuthRefreshUnavailable(accountManager, account.id, caught);
      if (!refreshUnavailable && isOAuthCredentialError(message, caught)) {
        accountManager.markError(
          account.id,
          'oauth_refresh_failed',
          'OAuth token refresh failed',
          authErrorDetails(usageRefreshErrorType(caught), detectedAt),
        );
      }
    };
    const deferred = usageObservationTracker.deferFailure(observation, applyFailure);
    if (!deferred) applyFailure();
    return {
      account: account.id,
      ok: false,
      ...(deferred ? { stale: true } : {}),
      error: message,
    };
  }
}

function rebalanceAfterUsageRefresh(accountManager) {
  accountManager.rebalanceActiveAccount();
}

function isOAuthCredentialError(message, error = null) {
  return error?.code === 'NATIVE_REFRESH_OUTCOME_UNKNOWN'
    || error?.code === 'NATIVE_REFRESH_REAUTH_REQUIRED'
    || /OAuth access token is missing|Token refresh failed|Usage fetch failed \(401\)/.test(String(message || ''));
}

function markOAuthOrganizationDenied(accountManager, accountId, detectedAt = accountManager.now()) {
  accountManager.markError(
    accountId,
    'oauth_organization_denied',
    OAUTH_ORGANIZATION_ACCESS_DENIED_MESSAGE,
    authErrorDetails(OAUTH_ORGANIZATION_ACCESS_DENIED, detectedAt),
  );
}

function markOAuthRefreshUnavailable(accountManager, accountId, error) {
  const retryAfterSeconds = Math.max(1, Math.ceil(Number(error?.retryAfterMs) / 1000) || 1);
  if (isOAuthTokenRefreshRateLimit(error)) {
    accountManager.markCredentialRefreshRateLimited(accountId, retryAfterSeconds, {
      retryAfterSource: error.retryAfterSource,
    });
    return true;
  }
  if (!(Number.isFinite(Number(error?.retryAfterMs)) && Number(error.retryAfterMs) > 0)) return false;
  accountManager.markCredentialRefreshDeferred(accountId, retryAfterSeconds, {
    retryAfterSource: error.retryAfterSource,
  });
  return true;
}

async function forwardWithRotation(options) {
  const {
  req,
  res,
  body,
  upstream,
  accountManager,
  secretStore,
  tokenRefresher,
  currentCredentialReader,
  currentProfileFetcher,
  reactiveQuotaConfirmer,
  allowLiveClaudeCodeCredentials,
  logger,
  upstreamIdleTimeoutMs,
  quotaShapeObserver,
  upstreamConnectTimeoutMs,
  upstreamConnectRetries,
  upstreamConnectRetryDelayMs,
  exhaustionMapper = null,
  upstreamOverloadMapper = null,
  sessionAffinity = null,
  sessionAffinitySettings = null,
  sessionAffinityCounts = null,
  observability = DEFAULT_OBSERVABILITY,
  usageEventWriter = null,
  proxyErrorContext = null,
  requestState = null,
  persistQuotaRecovery = null,
  allowQuotaRecovery = true,
  unattributedRateLimit = null,
  } = options;
  // 論理要求1件につき1つ。forwardOnce() を呼ぶたびに attempt が1つ進む（401 後の再送・
  // 口座の切り替え・利用不可口座での実送信を含む）。writer が無ければ null で、計測しない。
  const usageEvents = usageEventWriter ? createUsageEventContext(usageEventWriter) : null;
  const attemptedAccountIds = new Set();
  let upstreamAttempted = false;
  let lastRetryableResponse = null;
  // 再生する応答を作った口座（P-b の replay 行の account= に使う。写像したときだけ読む）。
  let lastRetryableAccountId = null;
  let reactiveQuotaRetryUsed = false;
  let reactiveQuotaSource = null;
  let reactiveReplayTargets = null;
  let reactiveReplayAuthorization = null;

  // Routing uses the lenient matcher: a dated/numbered Fable id
  // suffix must still route away from a Fable-exhausted account, unlike the
  // strict `requestModelFamily` used to gate reactive Usage confirmation.
  const { modelFamily, requestEffort } = routingRequestFacts(body);
  // 鍵の抽出と予約は、最初の `await` より前のこの同期区間で終える。
  // Node は単一スレッドなのでここへ他の要求は割り込めない（ロックは要らない）。
  // 鍵の抽出が `shouldRouteToOpenAiBridge` より後であることも重要で、gpt-* 宛の要求は
  // そもそもこの関数へ来ない。
  const affinityRequest = createSessionAffinityRequest({
    req,
    res,
    body,
    modelFamily,
    accountManager,
    affinity: sessionAffinity,
    settings: sessionAffinitySettings,
    requestState,
  });
  if (proxyErrorContext && affinityRequest?.sid) proxyErrorContext.sid = affinityRequest.sid;
  // sid 付与率の母数。ここを通る要求だけを数えるので、gpt-* 宛の要求
  // （openai-bridge へ分岐して本関数へ来ない）は分母にも分子にも入らない。
  if (affinityRequest && sessionAffinityCounts) {
    sessionAffinityCounts.proxied += 1;
    if (affinityRequest.sid) sessionAffinityCounts.keyed += 1;
  }
  // 試行ループの上限は固定セッションと鍵の無い要求で別々に持つ。
  // 鍵の無い要求は現行どおり口座総数、固定セッションは「バインド先 1 ＋ 再バインド候補数」である。
  // 再バインドは周の先頭（重複ガードより手前）で済むので、この本数で結び付け先と
  // 全候補を一周できる——口座総数のままにしておくと、台帳に使える口座が残っていても
  // 素の 429 を返しうる。
  const maxAttempts = affinityRequest?.pinned
    ? pinnedAttemptBudget(accountManager, affinityRequest.reservedId)
    : Math.max(1, accountManager.accounts.length);
  // `selectAccountForRequest`。鍵を持たない要求と `mode:"on"` 以外では
  // 現行の `getActiveAccount` をそのまま呼ぶ（`trigger='request'` も同じ契機で渡す）。
  const selectAccountForRequest = () => (affinityRequest?.pinned
    ? affinityRequest.select(attemptedAccountIds)
    : accountManager.getActiveAccount(modelFamily, { trigger: 'request' }));
  // 7系統すべてが通る単一の判定点。modelFamily をここで束ねてから
  // 下位（P-a / P-c〜P-g）へ渡す。null なら下位も一切受け取らない＝現行と同一。
  const mapExhaustion = exhaustionMapper
    ? (candidate, options) => exhaustionMapper(candidate, { modelFamily, ...options })
    : null;
  // P-b: 直前の上流応答の再生。再生する候補を必ずこの1関数へ通す。
  const sendLastRetryable = () => {
    const mapped = mapExhaustion
      ? mapExhaustion(lastRetryableResponse, { mapPath: 'b', headersSent: res.headersSent })
      : lastRetryableResponse;
    // 再生元の 429 の proxy 行は、この写像が起きる前に
    // 書き終わっている（forwardOnce の recordProxyRequest）。そのままでは 529 / 403 を
    // 返した事実がログのどこにも残らないので、**写像したときだけ**1行足す。
    // 台帳（accountManager.recordProxyRequest）は経由しないのでイベントは増えない。
    // 写像しなかった再生と degradeMapping を書いていない構成では1行も増えない。
    if (mapped?.degradeLog?.mapReason) {
      logger?.(
        `${new Date().toISOString()} claude-exhaustion-replay`
        + ` account=${lastRetryableAccountId || '-'}`
        + ` method=${req.method}`
        + ` path=${new URL(req.url, 'http://claude-rotator.local').pathname}`
        + ` status=${mapped.statusCode}`
        + ' durationMs=0'
        + ' outcome=quota-exhausted-replay'
        + `${degradeLogFields(mapped.degradeLog)}`,
      );
    }
    sendBufferedResponse(res, mapped);
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (req.aborted || res.destroyed) return;
    const reactiveSelection = reactiveQuotaRetryUsed
      ? accountManager.bestAvailableSwitchCandidate({
        excludeCurrent: false,
        allowedAccounts: new Set(reactiveReplayTargets?.keys() || []),
        modelFamily,
      })
      : null;
    const account = reactiveQuotaRetryUsed
      ? reactiveSelection?.account
      : selectAccountForRequest();
    if (!account) {
      if (reactiveQuotaRetryUsed && lastRetryableResponse) {
        sendLastRetryable();
        return;
      }
      if (allowQuotaRecovery && accountManager.quotaRecoveryEnabled() && !upstreamAttempted && !lastRetryableResponse) {
        const recovery = await forwardQuotaRecovery({
          ...options, modelFamily, requestEffort, usageEvents, affinityRequest, persistQuotaRecovery,
          exhaustionMapper: mapExhaustion, upstreamOverloadMapper,
        });
        if (recovery === 'normal-ready') {
          await forwardWithRotation({ ...options, allowQuotaRecovery: false });
          return;
        }
        if (recovery) return;
      }
      if (sendCurrentQuotaUnavailableResponse({
        req,
        res,
        accountManager,
        logger,
        modelFamily,
        exhaustionMapper: mapExhaustion,
        affinityLog: affinityRequest,
      })) return;
      if (lastRetryableResponse) {
        sendLastRetryable();
        return;
      }
      if (await forwardCurrentUnavailableAccount({
        unattributedRateLimit,
        req,
        res,
        body,
        upstream,
        accountManager,
        secretStore,
        tokenRefresher,
        currentCredentialReader,
        currentProfileFetcher,
        allowLiveClaudeCodeCredentials,
        logger,
        upstreamIdleTimeoutMs,
        quotaShapeObserver,
        upstreamConnectTimeoutMs,
        upstreamConnectRetries,
        upstreamConnectRetryDelayMs,
        modelFamily,
        exhaustionMapper: mapExhaustion,
        upstreamOverloadMapper,
        affinityLog: affinityRequest,
        requestEffort,
        observability,
        usageEvents,
        proxyErrorContext,
        requestState,
      })) return;
      sendUnavailableAccounts(res, accountManager, mapExhaustion, { req, logger, affinityLog: affinityRequest, modelFamily });
      return;
    }
    noteSelectedAccount(requestState, account.id);
    if (proxyErrorContext) proxyErrorContext.account = account.id;

    // 猶予は「選択の直後・資格情報の解決の前」に置く。
    // 予約は `createSessionAffinityRequest` の同期区間で済んでいるので、
    // 待っている間に来た同一 sid の要求は予約済みの同じ口座を読む（別口座へ割れない）。
    // 待機の後に送るのは同じ口座への1回だけで、`attemptedAccountIds` も `attempt` も
    // 動かさない。台帳から口座が消えていれば、この下の既存の `includes` 検査が拾う。
    const quotaGraceMs = affinityRequest ? affinityRequest.beginQuotaGrace(account) : 0;
    if (quotaGraceMs > 0) {
      if (!(await awaitQuotaGrace(req, res, quotaGraceMs))) return;
      if (req.aborted || res.destroyed) return;
    }

    if (
      reactiveQuotaRetryUsed
      && !validReactiveReplayTarget({
        accountManager,
        reactiveQuotaConfirmer,
        authorization: reactiveReplayAuthorization,
        source: reactiveQuotaSource,
        targets: reactiveReplayTargets,
        candidate: account,
      })
    ) {
      if (lastRetryableResponse) sendLastRetryable();
      else sendUnavailableAccounts(res, accountManager, mapExhaustion, { req, logger, affinityLog: affinityRequest, modelFamily });
      return;
    }

    let secret;
    try {
      secret = reactiveQuotaRetryUsed
        ? await resolveReactiveReplaySecret({
          account,
          secretStore,
          currentCredentialReader,
          allowLiveClaudeCodeCredentials,
          lockAcquireTimeoutMs: REQUEST_PATH_SECRET_LOCK_WAIT_MS,
        })
        : await resolveSecretForAccount({
          account,
          secretStore,
          currentCredentialReader,
          currentProfileFetcher,
          allowLiveClaudeCodeCredentials,
          logger,
          lockAcquireTimeoutMs: REQUEST_PATH_SECRET_LOCK_WAIT_MS,
        });
    } catch (error) {
      if (reactiveQuotaRetryUsed && lastRetryableResponse) {
        if (req.aborted || res.destroyed) return;
        sendLastRetryable();
        return;
      }
      if (error?.code === 'NATIVE_REFRESH_OUTCOME_UNKNOWN') {
        if (!markOAuthRefreshUnavailable(accountManager, account.id, error)) {
          accountManager.markError(
            account.id,
            'oauth_refresh_failed',
            'OAuth token refresh failed',
            authErrorDetails(credentialRefreshErrorType(error), accountManager.now()),
          );
        }
        continue;
      }
      throw error;
    }
    if (req.aborted || res.destroyed) return;
    if (!accountManager.accounts.includes(account)) {
      if (reactiveQuotaRetryUsed && lastRetryableResponse) {
        sendLastRetryable();
        return;
      }
      continue;
    }
    if (
      reactiveQuotaRetryUsed
      && !validReactiveReplayTarget({
        accountManager,
        reactiveQuotaConfirmer,
        authorization: reactiveReplayAuthorization,
        source: reactiveQuotaSource,
        targets: reactiveReplayTargets,
        candidate: account,
        secret,
      })
    ) {
      sendLastRetryable();
      return;
    }
    if (!secret) {
      accountManager.markError(account.id, 'credential_missing', 'No stored credential for account');
      continue;
    }

    let freshSecret = secret;
    if (!reactiveQuotaRetryUsed) {
      try {
        freshSecret = await refreshSecretIfExpiring({
          account,
          secret,
          secretStore,
          tokenRefresher,
          logger,
        });
      } catch (caught) {
        if (!accountManager.accounts.includes(account)) continue;
        if (!markOAuthRefreshUnavailable(accountManager, account.id, caught)) {
          accountManager.markError(
            account.id,
            'oauth_refresh_failed',
            'OAuth token refresh failed',
            authErrorDetails(credentialRefreshErrorType(caught), accountManager.now()),
          );
        }
        continue;
      }
    }

    if (req.aborted || res.destroyed) return;
    if (!accountManager.accounts.includes(account)) {
      if (reactiveQuotaRetryUsed && lastRetryableResponse) {
        sendLastRetryable();
        return;
      }
      continue;
    }
    if (
      reactiveQuotaRetryUsed
      && !validReactiveReplayTarget({
        accountManager,
        reactiveQuotaConfirmer,
        authorization: reactiveReplayAuthorization,
        source: reactiveQuotaSource,
        targets: reactiveReplayTargets,
        candidate: account,
        secret: freshSecret,
      })
    ) {
      sendLastRetryable();
      return;
    }
    if (attemptedAccountIds.has(account.id)) {
      if (lastRetryableResponse) sendLastRetryable();
      else sendUnavailableAccounts(res, accountManager, mapExhaustion, { req, logger, affinityLog: affinityRequest, modelFamily });
      return;
    }
    attemptedAccountIds.add(account.id);
    // Selection can precede asynchronous credential work. Recheck the on-mode
    // gate at the last synchronous point before sending, including old bindings.
    if (!accountManager.canSendWithUrgency(account, modelFamily)) continue;
    // 反応的 429 の周は `selectAccountForRequest` を経ないので付け替えの理由が
    // 立っていない。429 を返したのが結び付け先で、それが枠の枯渇を示しているときだけ、
    // ここで理由を立ててその周のうちに副バインド／home の付け替えを確定させる。
    if (reactiveQuotaRetryUsed) affinityRequest?.noteUpstreamQuota(reactiveQuotaSource);
    // 実際に上流へ送ると決まった口座で予約を確定する。世代が進んで
    // いれば遅着として捨て（`affinity_stale`）、付け替えるのは枠の枯渇由来のときだけ。
    affinityRequest?.confirm(account);
    // 系統枠だけが枯れた 429 では currentIndex を動かさない。
    // その口座は他の系統では現役のままなので、先回り経路（getActiveAccount の
    // `leave currentIndex untouched`）と同じく、この要求の送信先としてだけ候補を使う。
    // 判定するのは **429 を返した口座**（reactiveQuotaSource）であって切替先の候補ではない。
    // 切替先で判定すると、枯れていない新候補を見て「共通枠は無事」と読み、
    // 系統枠由来でもグローバル切替を実行してしまう（是正が逆に効く）。
    // reactiveQuotaSource が無いときは述語が偽になり、従来どおり切り替える。
    // 固定セッションの要求の処理中は、`currentIndex` を
    // 変更するいかなる経路も通らない。そのセッションの付け替えは上の確定が行い、
    // グローバル稼働口座の移動は**鍵の無い要求のために**既存ロジックが別途行う。
    if (
      reactiveQuotaRetryUsed
      && !affinityRequest?.pinned
      && !familyQuotaExhaustedOnly(
        reactiveQuotaSource,
        accountManager.switchThreshold,
        modelFamily,
        accountManager.now(),
      )
    ) {
      accountManager.switchToCandidate(reactiveSelection, 'quota-threshold', '429');
    }

    // A credential retry failure must not reopen recovery after this attempt.
    // 枠ヘッダの無い 429 の上限は、論理要求の最初の送信だけを数える（内部の再送は数えない）。
    const firstUpstreamAttempt = !upstreamAttempted;
    upstreamAttempted = true;
    const result = await forwardOnce({
      unattributedRateLimit,
      countUnattributedRateLimit: firstUpstreamAttempt,
      // 上限のセッションの区別は affinity の有無と関係なく、proxy 行の sid と同じ値を使う。
      unattributedSession: affinityRequest?.sid ?? unattributedSessionOf(req, body),
      // 「ほかに使える口座」の判定は、割り当てと同じ系統（日付付きの Fable id も Fable）で行う。
      unattributedModelFamily: modelFamily,
      req,
      res,
      body,
      upstream,
      account,
      secret: freshSecret,
      accountManager,
      reactiveQuotaConfirmer,
      allowReactiveQuotaConfirmation: !reactiveQuotaRetryUsed,
      allowQuotaRetry: !reactiveQuotaRetryUsed,
      allowAuthRefreshRetry: !reactiveQuotaRetryUsed,
      logger,
      upstreamIdleTimeoutMs,
      quotaShapeObserver,
      upstreamConnectTimeoutMs,
      upstreamConnectRetries,
      upstreamConnectRetryDelayMs,
      exhaustionMapper: mapExhaustion,
      upstreamOverloadMapper,
      affinityLog: affinityRequest,
      requestEffort,
      observability,
      usageEvents,
      requestState,
    });
    if (!accountManager.accounts.includes(account)) {
      finishStaleAccountResponse(res, result.passthroughResponse, mapExhaustion);
      return;
    }
    if (result.retryAfterRefresh) {
      if (req.aborted || res.destroyed) return;
      if (!accountManager.accounts.includes(account)) continue;
      let refreshedSecret;
      try {
        refreshedSecret = await refreshAndStoreSecret({
          account,
          secret: freshSecret,
          secretStore,
          tokenRefresher,
          logger,
        });
      } catch (caught) {
        if (!accountManager.accounts.includes(account)) continue;
        if (!markOAuthRefreshUnavailable(accountManager, account.id, caught)) {
          accountManager.markError(
            account.id,
            'oauth_refresh_failed',
            'OAuth token refresh failed',
            authErrorDetails(credentialRefreshErrorType(caught), accountManager.now()),
          );
        }
        continue;
      }
      if (req.aborted || res.destroyed) return;
      if (!accountManager.accounts.includes(account)) continue;
      if (!accountManager.canSendWithUrgency(account, modelFamily)) continue;
      const retryResult = await forwardOnce({
        unattributedRateLimit,
        countUnattributedRateLimit: false,
        req,
        res,
        body,
        upstream,
        account,
        secret: refreshedSecret,
        accountManager,
        reactiveQuotaConfirmer,
        allowReactiveQuotaConfirmation: !reactiveQuotaRetryUsed,
        allowQuotaRetry: !reactiveQuotaRetryUsed,
        allowAuthRefreshRetry: !reactiveQuotaRetryUsed,
        logger,
        upstreamIdleTimeoutMs,
        quotaShapeObserver,
        upstreamConnectTimeoutMs,
        upstreamConnectRetries,
        upstreamConnectRetryDelayMs,
        exhaustionMapper: mapExhaustion,
        upstreamOverloadMapper,
        affinityLog: affinityRequest,
        requestEffort,
        observability,
        usageEvents,
        requestState,
      });
      if (!accountManager.accounts.includes(account)) {
        finishStaleAccountResponse(res, retryResult.passthroughResponse, mapExhaustion);
        return;
      }
      if (retryResult.retryAfterRefresh) {
        if (!accountManager.accounts.includes(account)) continue;
        accountManager.markError(account.id, 'authentication_error', 'OAuth token rejected');
        continue;
      }
      if (retryResult.retryNextAccount) {
        if (retryResult.reactiveQuotaRetry) {
          reactiveQuotaRetryUsed = true;
          reactiveQuotaSource = retryResult.reactiveQuotaSource;
          reactiveReplayTargets = retryResult.reactiveReplayTargets;
          reactiveReplayAuthorization = retryResult.reactiveReplayAuthorization;
        }
        const retryReplacement = retryResult.passthroughResponse || retryResult.syntheticResponse;
        if (retryReplacement) {
          lastRetryableResponse = retryReplacement;
          lastRetryableAccountId = account?.id || null;
        }
        if (req.aborted || res.destroyed) return;
        continue;
      }
      return;
    }
    if (result.retryNextAccount) {
      if (result.reactiveQuotaRetry) {
        reactiveQuotaRetryUsed = true;
        reactiveQuotaSource = result.reactiveQuotaSource;
        reactiveReplayTargets = result.reactiveReplayTargets;
        reactiveReplayAuthorization = result.reactiveReplayAuthorization;
      }
      const replacement = result.passthroughResponse || result.syntheticResponse;
      if (replacement) {
        lastRetryableResponse = replacement;
        lastRetryableAccountId = account?.id || null;
      }
      if (req.aborted || res.destroyed) return;
      continue;
    }
    return;
  }

  if (!res.headersSent) {
    if (reactiveQuotaRetryUsed && lastRetryableResponse) {
      sendLastRetryable();
      return;
    }
    if (sendCurrentQuotaUnavailableResponse({
      req,
      res,
      accountManager,
      logger,
      modelFamily,
      exhaustionMapper: mapExhaustion,
      affinityLog: affinityRequest,
    })) return;
    if (lastRetryableResponse) {
      sendLastRetryable();
      return;
    }
    if (await forwardCurrentUnavailableAccount({
      unattributedRateLimit,
      req,
      res,
      body,
      upstream,
      accountManager,
      secretStore,
      tokenRefresher,
      currentCredentialReader,
      currentProfileFetcher,
      allowLiveClaudeCodeCredentials,
      logger,
      upstreamIdleTimeoutMs,
      quotaShapeObserver,
      upstreamConnectTimeoutMs,
      upstreamConnectRetries,
      upstreamConnectRetryDelayMs,
      modelFamily,
      exhaustionMapper: mapExhaustion,
      upstreamOverloadMapper,
      affinityLog: affinityRequest,
      requestEffort,
      observability,
      usageEvents,
      proxyErrorContext,
      requestState,
    })) return;
    sendUnavailableAccounts(res, accountManager, mapExhaustion, { req, logger, affinityLog: affinityRequest, modelFamily });
  }
}

function noteSelectedAccount(requestState, accountId) {
  if (!requestState) return;
  if (requestState.selectedId !== null && requestState.selectedId !== accountId) {
    requestState.immediate = true;
  }
  requestState.selectedId = accountId;
}

function quotaRecoveryDeadline(headers, now, modelFamily, threshold, fableCompat = false) {
  const times = [];
  const retry = headerValue(headers['retry-after']);
  if (typeof retry === 'string' && /^\d+(?:\.\d+)?$/.test(retry.trim())) times.push(now + Number(retry) * 1000);
  else if (typeof retry === 'string' && !Number.isFinite(Number(retry))) {
    const at = Date.parse(retry);
    if (Number.isFinite(at) && at > now) times.push(at);
  }
  const parsed = parseRateLimitHeaders(headers, { includeScopedWindows: true });
  const windows = [
    [parsed.unified5h, parsed.unified5hReset],
    [parsed.unified7d, parsed.unified7dReset],
    ...(parsed.weeklyScoped || []).filter(limit => scopeMatchesModelFamily(limit, modelFamily, true, fableCompat))
      .map(limit => [limit.utilization, limit.resetAt]),
  ];
  for (const [utilization, resetAt] of windows) {
    if (usageBucketConfirmsQuota({ utilization, resetAt }, threshold, now)) times.push(resetAt);
  }
  const global = finiteHeaderNumber(headers['anthropic-ratelimit-unified-reset']);
  const resets = global === null ? [] : [global * 1000];
  const claim = parsed.unifiedStatus === 'rejected'
    ? headerValue(headers['anthropic-ratelimit-unified-representative-claim'])?.trim().toLowerCase() : null;
  if (claim === 'five_hour') resets.push(parsed.unified5hReset);
  else if (claim === 'seven_day') resets.push(parsed.unified7dReset);
  else if (claim?.startsWith('seven_day_')) {
    const scope = claim.slice('seven_day_'.length);
    if (scopeMatchesModelFamily({ key: scope }, modelFamily, true, fableCompat)) {
      for (const key of new Set([scope, scope.replace(/_/g, '-')])) {
        for (const separator of ['-', '_']) {
          const reset = finiteHeaderNumber(headers[`anthropic-ratelimit-unified-7d${separator}${key}-reset`]);
          if (reset !== null) resets.push(reset * 1000);
        }
      }
    }
  }
  for (const at of resets) if (Number.isFinite(at) && at > now) times.push(at);
  const valid = times.filter(at => Number.isSafeInteger(at) && at >= now && at <= Number.MAX_SAFE_INTEGER - 3_600_000);
  return valid.length ? Math.max(...valid) : null;
}

function sendQuotaRecoveryWait(res, accountManager, modelFamily = null) {
  const status = accountManager.quotaRecoveryStatus(modelFamily);
  if (!status || status.reason === 'ordinary-available') return false;
  if (!status.inFlight && status.nextAllowedAt == null && status.reason !== 'persistence-unavailable'
    && !['invalid-state', 'clock-rollback', 'clock-unavailable', 'outcome-unknown'].includes(status.reason)) return false;
  if (res.destroyed || res.writableEnded) return true;
  const seconds = status.nextAllowedAt == null ? 60
    : Math.max(1, Math.ceil((status.nextAllowedAt - accountManager.now()) / 1000));
  res.writeHead(503, { 'content-type': 'application/json', 'retry-after': String(seconds) });
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Quota observation recovery is waiting for its budget.' } }));
  return true;
}

async function forwardQuotaRecovery({
  unattributedRateLimit = null,
  req, res, body, upstream, accountManager, secretStore, tokenRefresher, currentCredentialReader, currentProfileFetcher,
  allowLiveClaudeCodeCredentials, logger, upstreamIdleTimeoutMs, quotaShapeObserver, upstreamConnectTimeoutMs,
  upstreamConnectRetryDelayMs, modelFamily, requestEffort, observability, usageEvents, affinityRequest,
  persistQuotaRecovery, exhaustionMapper = null, upstreamOverloadMapper = null, requestState = null,
}) {
  if (!accountManager.quotaRecoveryEnabled() || typeof persistQuotaRecovery !== 'function'
    || req.method !== 'POST' || new URL(req.url, 'http://local.invalid').pathname !== '/v1/messages') return false;
  const probe = accountManager.reserveQuotaRecovery(modelFamily, account => affinityRequest?.recoveryAllowed?.(account) !== false);
  if (!probe) return false;
  noteSelectedAccount(requestState, probe.account.id);
  let result = 'unknown';
  let status = null;
  let notBefore = null;
  const validIdentity = () => accountManager.isCurrentQuotaRecovery(probe);
  // 回復の探りは、すでに使えない口座へ「戻ったか」を確かめる要求なので、429 は枠ヘッダの有無に
  // かかわらず「まだ戻っていない」の合図として停止を保つ（Fable の枠切れの 429 は枠ヘッダを持たないことがある）。
  // 通常の要求の 429 は forwardOnceInner の holdRateLimitedAccount が別の基準で扱う。
  const holdRateLimit = () => {
    if ((status !== 429 && result !== 'rate-limit') || !validIdentity()) return;
    const now = accountManager.quotaRecovery.referenceTime();
    if (now === null) return;
    const budget = accountManager.quotaRecovery.inspect(probe.lease.accountHash, probe.lease.identityHash).nextAllowedAt;
    notBefore = Math.max(notBefore ?? now + 3_600_000, budget ?? 0, probe.account.rateLimitedUntil ?? 0);
    if ((probe.account.rateLimitedUntil ?? 0) < notBefore) {
      accountManager.markRateLimited(probe.account.id, Math.max(1, Math.ceil((notBefore - accountManager.now()) / 1000)));
    }
  };
  const persistSettled = async () => {
    holdRateLimit();
    accountManager.settleQuotaRecovery(probe, { result, status, notBefore });
    try { await persistQuotaRecovery(); } catch {
      // A failed outcome write leaves the durable snapshot unchanged.
      // Restoring a pending lease quarantines only its account.
    }
  };
  try {
    if (affinityRequest?.reserveRecovery?.(probe.account) === false) {
      result = 'aborted'; await persistSettled();
      sendQuotaRecoveryWait(res, accountManager, modelFamily);
      return true;
    }
    try { await persistQuotaRecovery(); } catch {
      result = 'persistence-failed'; await persistSettled();
      if (accountManager.selectForNewAssignment({ modelFamily, recordDecision: false })) return 'normal-ready';
      if (!sendQuotaRecoveryWait(res, accountManager, modelFamily)) sendJson(res, 503, {
        type: 'error', error: { type: 'api_error', message: 'Recovery persistence is unavailable.' },
      });
      return true;
    }
    if (req.aborted || res.destroyed) { result = 'aborted'; return true; }
    if (!validIdentity()) {
      result = 'identity-changed'; await persistSettled();
      if (!sendQuotaRecoveryWait(res, accountManager, modelFamily)) sendJson(res, 503, {
        type: 'error', error: { type: 'api_error', message: 'Recovery reservation is no longer current.' },
      });
      return true;
    }
    if (accountManager.selectForNewAssignment({ modelFamily, recordDecision: false })) {
      result = 'aborted'; await persistSettled();
      return 'normal-ready';
    }
    if (!accountManager.quotaRecoveryEligible(probe.account, modelFamily)) {
      result = 'aborted'; await persistSettled();
      return false;
    }
    const secret = await resolveSecretForAccount({
      account: probe.account, secretStore, currentCredentialReader, currentProfileFetcher,
      allowLiveClaudeCodeCredentials: false, logger: null, lockAcquireTimeoutMs: REQUEST_PATH_SECRET_LOCK_WAIT_MS,
    });
    if (req.aborted || res.destroyed) { result = 'aborted'; return true; }
    if (!validIdentity()) {
      result = 'identity-changed';
      sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'Recovery identity changed before send.' } });
      return true;
    }
    if (accountManager.selectForNewAssignment({ modelFamily, recordDecision: false })) {
      result = 'aborted'; await persistSettled();
      return 'normal-ready';
    }
    if (!secret || !accountManager.quotaRecoveryEligible(probe.account, modelFamily)) {
      result = secret ? 'aborted' : 'authentication';
      if (!secret) accountManager.markError(probe.account.id, 'credential_missing', 'No stored credential for account');
      if (!sendQuotaRecoveryWait(res, accountManager, modelFamily)) sendJson(res, 503, {
        type: 'error', error: { type: 'api_error', message: 'Recovery account is unavailable.' },
      });
      return true;
    }
    let freshSecret;
    try {
      freshSecret = await refreshSecretIfExpiring({
        account: probe.account, secret, secretStore, tokenRefresher, logger,
        allowUsableFallback: false,
      });
    } catch (caught) {
      if (req.aborted || res.destroyed) { result = 'aborted'; return true; }
      if (!validIdentity()) {
        result = 'identity-changed';
        sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'Recovery identity changed during credential refresh.' } });
        return true;
      }
      result = 'aborted';
      if (!markOAuthRefreshUnavailable(accountManager, probe.account.id, caught)) {
        accountManager.markError(probe.account.id, 'oauth_refresh_failed', 'OAuth token refresh failed',
          authErrorDetails(credentialRefreshErrorType(caught), accountManager.now()));
      }
      if (!sendQuotaRecoveryWait(res, accountManager, modelFamily)) sendJson(res, 503, {
        type: 'error', error: { type: 'api_error', message: 'Recovery credential refresh is unavailable.' },
      });
      return true;
    }
    if (req.aborted || res.destroyed) { result = 'aborted'; return true; }
    if (!validIdentity()) {
      result = 'identity-changed';
      sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'Recovery identity changed during credential refresh.' } });
      return true;
    }
    if (accountManager.selectForNewAssignment({ modelFamily, recordDecision: false })) {
      result = 'aborted'; await persistSettled();
      return 'normal-ready';
    }
    if (!accountManager.quotaRecoveryEligible(probe.account, modelFamily)) {
      result = 'aborted';
      return false;
    }
    await forwardOnce({
      unattributedRateLimit, countUnattributedRateLimit: false,
      req, res, body, upstream, account: probe.account, secret: freshSecret, accountManager, affinityLog: affinityRequest,
      passthroughErrors: true, allowReactiveQuotaConfirmation: false, allowQuotaRetry: false, allowAuthRefreshRetry: false,
      logger: null, upstreamIdleTimeoutMs, quotaShapeObserver, upstreamConnectTimeoutMs,
      upstreamConnectRetries: 0, upstreamConnectRetryDelayMs, requestEffort, observability, usageEvents,
      exhaustionMapper, upstreamOverloadMapper, requestState,
      quotaRecoveryProbe: {
        modelFamily,
        isCurrent: validIdentity,
        onResponse: observation => {
          status = observation.status; notBefore = observation.notBefore;
          if (status === 401 && validIdentity()) accountManager.markError(probe.account.id, 'authentication_error', 'OAuth token rejected');
          holdRateLimit();
        },
      },
    });
    // A mapped response can finish before the upstream body has been read.
    result = !validIdentity() ? 'identity-changed' : req.aborted || (res.destroyed && !res.writableFinished) ? 'aborted'
      : status === 429 ? 'rate-limit' : status === 401 ? 'authentication' : status === 403 ? 'forbidden'
        : status >= 200 && status < 300
          ? (accountManager.canRecoverWeeklyQuota(probe.account, modelFamily) ? 'observed' : 'no-quota') : 'transport-error';
    return true;
  } catch {
    result = req.aborted || res.destroyed ? 'aborted' : 'transport-error';
    if (!res.headersSent && !res.destroyed) sendJson(res, 502, {
      type: 'error', error: { type: 'api_error', message: 'Recovery upstream request failed.' },
    });
    return true;
  } finally {
    if (accountManager.quotaRecovery?.isCurrent(probe.lease)) await persistSettled();
    try { logger?.(`quota_recovery account=${probe.lease.accountHash.slice(0, 12)} result=${result} status=${status ?? '-'}`); } catch {}
  }
}

async function forwardCurrentUnavailableAccount({
  unattributedRateLimit = null,
  req,
  res,
  body,
  upstream,
  accountManager,
  secretStore,
  tokenRefresher,
  currentCredentialReader,
  currentProfileFetcher,
  allowLiveClaudeCodeCredentials,
  logger,
  upstreamIdleTimeoutMs,
  quotaShapeObserver,
  upstreamConnectTimeoutMs,
  upstreamConnectRetries,
  upstreamConnectRetryDelayMs,
  modelFamily = null,
  exhaustionMapper = null,
  upstreamOverloadMapper = null,
  affinityLog = null,
  // proxy の行に書く要求の深さ（routingRequestFacts の requestEffort）。
  requestEffort = null,
  observability = DEFAULT_OBSERVABILITY,
  usageEvents = null,
  proxyErrorContext = null,
  requestState = null,
}) {
  // on must never turn an unknown/stale or >=99% candidate into a last-resort
  // send. The legacy fallback remains byte-for-byte available in off/shadow.
  if (accountManager.urgency?.mode === 'on' || accountManager.planQuotaMode === 'on') return false;
  if (sendCurrentQuotaUnavailableResponse({
    req,
    res,
    accountManager,
    logger,
    modelFamily,
    exhaustionMapper,
    affinityLog,
  })) return true;

  const account = accountManager.getFallbackAccount();
  if (!account) return false;
  if (accountManager.unavailableReason(account)?.type === 'oauth_organization_denied') return false;
  noteSelectedAccount(requestState, account.id);
  if (proxyErrorContext) proxyErrorContext.account = account.id;

  let secret;
  try {
    secret = await resolveSecretForAccount({
      account,
      secretStore,
      currentCredentialReader,
      currentProfileFetcher,
      allowLiveClaudeCodeCredentials,
      logger,
      lockAcquireTimeoutMs: REQUEST_PATH_SECRET_LOCK_WAIT_MS,
    });
  } catch (caught) {
    if (caught?.code !== 'NATIVE_REFRESH_OUTCOME_UNKNOWN') throw caught;
    if (!markOAuthRefreshUnavailable(accountManager, account.id, caught)) {
      accountManager.markError(
        account.id,
        'oauth_refresh_failed',
        'OAuth token refresh failed',
        authErrorDetails(credentialRefreshErrorType(caught), accountManager.now()),
      );
    }
    return false;
  }
  if (req.aborted || res.destroyed || !accountManager.accounts.includes(account)) return false;
  if (!secret) return false;

  if (secret.liveClaudeCodeCredential && hasUsableAccessToken(secret)) {
    accountManager.markAuthenticated(account.id);
  }
  if (
    accountManager.hasCredentialRefreshCooldown(account)
    || isCredentialUnavailable(accountManager.unavailableReason(account))
  ) return false;

  let freshSecret;
  try {
    freshSecret = await refreshSecretIfExpiring({
      account,
      secret,
      secretStore,
      tokenRefresher,
      logger,
    });
  } catch {
    return false;
  }
  if (req.aborted || res.destroyed || !accountManager.accounts.includes(account)) return false;

  await forwardOnce({
    unattributedRateLimit,
    countUnattributedRateLimit: false,
    req,
    res,
    body,
    upstream,
    account,
    secret: freshSecret,
    accountManager,
    passthroughErrors: true,
    logger,
    upstreamIdleTimeoutMs,
    quotaShapeObserver,
    upstreamConnectTimeoutMs,
    upstreamConnectRetries,
    upstreamConnectRetryDelayMs,
    exhaustionMapper,
    upstreamOverloadMapper,
    affinityLog,
    requestEffort,
    observability,
    usageEvents,
    requestState,
  });
  return true;
}

async function refreshSecretIfExpiring({ account, secret, secretStore, tokenRefresher, logger, allowUsableFallback = true }) {
  if (!canRefreshSecret(account, secret)) return secret;
  if (!isTokenExpiringSoon(secret.expiresAt)) return secret;
  try {
    return await refreshAndStoreSecret({ account, secret, secretStore, tokenRefresher, logger });
  } catch (error) {
    if (!allowUsableFallback || error?.code === 'NATIVE_REFRESH_OUTCOME_UNKNOWN') throw error;
    if (!hasUsableAccessToken(secret)) throw error;
    const expiresAt = normalizeCredentialExpiry(secret.expiresAt);
    const remainingSec = expiresAt == null ? 'unknown' : Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    logger?.(`${new Date().toISOString()} credential-refresh-fallback account=${account.id} remainingSec=${remainingSec} errorType=${credentialRefreshErrorType(error)}`);
    return secret;
  }
}

async function refreshAndStoreSecret({ account, secret, secretStore, tokenRefresher, logger }) {
  const refreshIfUnchanged = requireSecretStoreRefreshIfUnchanged(secretStore);
  try {
    const result = await refreshIfUnchanged(account.id, secret, async (currentSecret, transaction) => ({
      ...currentSecret,
      ...(await tokenRefresher(
        currentSecret.refreshToken,
        tokenRefreshContext(account, currentSecret, transaction),
      )),
    }));
    if (!result.updated) {
      logger?.(`${new Date().toISOString()} credential-refresh account=${account.id} result=discarded reason=credential-changed`);
      if (result.secret?.accessToken) return result.secret;
      throw new Error('Stored OAuth credential changed while token refresh was in flight');
    }
    return result.secret;
  } catch (error) {
    logger?.(`${new Date().toISOString()} credential-store account=${account.id} result=failed errorType=${error?.code || error?.name || 'unknown'}`);
    throw error;
  }
}

function tokenRefreshContext(account, secret, transaction = {}) {
  return {
    accountId: account.id,
    accessToken: secret.accessToken,
    refreshToken: secret.refreshToken,
    expiresAt: secret.expiresAt,
    scopes: secret.scopes,
    refreshTokenExpiresAt: secret.refreshTokenExpiresAt,
    clientId: secret.clientId,
    subscriptionType: secret.subscriptionType,
    rateLimitTier: secret.rateLimitTier,
    beforeHandoff: transaction.beforeHandoff,
    retractHandoff: transaction.retractHandoff,
    protectChildPid: transaction.protectChildPid,
    clearChildPid: transaction.clearChildPid,
  };
}

function credentialRefreshErrorType(error) {
  const message = String(error?.message || '');
  if (/invalid_grant/i.test(message)) return 'invalid_grant';
  const status = message.match(/Token refresh failed \((\d+)\)/)?.[1];
  return status ? `http-${status}` : (error?.code || error?.name || 'unknown');
}

function usageRefreshErrorType(error) {
  const status = String(error?.message || '').match(/Usage fetch failed \((\d+)\)/)?.[1];
  return status ? `http-${status}` : credentialRefreshErrorType(error);
}

/**
 * The `{ cause, at }` detail stored with an auth error, so `claude-rotator
 * status` can say why an account fell out and when that was seen instead of
 * only that it fell out.
 *
 * `cause` is the same short classification the server.log `errorType=` field
 * already carries, which keeps the screen and the log talking about one value.
 * It is deliberately never the raw message: messages can quote credential
 * material, and this value is both persisted and printed.
 *
 * A classification that names nothing is stored as no cause at all, so the
 * screen stays silent instead of printing `cause=unknown` or `cause=Error`
 * (the latter is what a plain `new Error(...)` degrades to, e.g. the stored
 * credential having no access token at all).
 *
 * `detectedAtMs` is read from the account manager's clock by the caller, at the
 * point the failure is seen - never inside a deferred apply callback.
 */
const UNINFORMATIVE_ERROR_TYPES = new Set(['unknown', 'Error']);

function authErrorDetails(errorType, detectedAtMs) {
  return {
    cause: errorType && !UNINFORMATIVE_ERROR_TYPES.has(errorType) ? errorType : null,
    at: detectedAtMs,
  };
}

function canRefreshSecret(account, secret) {
  if (secret.liveClaudeCodeCredential) return false;
  return account.type !== 'apikey' && !secret.apiKey && Boolean(secret.refreshToken);
}

async function resolveSecretForAccount({
  account,
  secretStore,
  currentCredentialReader,
  currentProfileFetcher,
  signal = null,
  liveCredentialLoader = null,
  allowLiveClaudeCodeCredentials = true,
  logger,
  lockAcquireTimeoutMs = null,
}) {
  throwIfOperationAborted(signal);
  if (account.type === 'apikey') {
    const secret = await secretStore.get(account.id);
    throwIfOperationAborted(signal);
    return secret;
  }
  if (account.id === 'current' || account.credentialSource === 'claude-code-current') {
    if (!allowLiveClaudeCodeCredentials) {
      throw new Error('Live current account is unavailable while Claude login is overridden');
    }
    const secret = await liveClaudeCodeSecret(currentCredentialReader);
    throwIfOperationAborted(signal);
    return secret;
  }

  const stored = await getOperationalSecret(
    secretStore,
    account.id,
    lockAcquireTimeoutMs == null ? null : { lockAcquireTimeoutMs },
  );
  throwIfOperationAborted(signal);
  if (!allowLiveClaudeCodeCredentials || !account.accountUuid) return stored;

  const current = await (liveCredentialLoader
    ? liveCredentialLoader()
    : liveClaudeCodeCredentialWithProfile({
      currentCredentialReader,
      currentProfileFetcher,
      signal,
    }))
    .catch(() => null);
  throwIfOperationAborted(signal);
  const matchesStoredCredential = Boolean(
    current?.secret
    && stored
    && (
      stored.accessToken === current.secret.accessToken
      || stored.refreshToken === current.secret.refreshToken
    )
  );
  if (!matchesStoredCredential && current?.profile?.accountUuid !== account.accountUuid) return stored;
  await mirrorLiveClaudeCodeCredential({
    account,
    stored,
    live: current.secret,
    secretStore,
    signal,
    logger,
  });
  throwIfOperationAborted(signal);
  return current.secret;
}

async function mirrorLiveClaudeCodeCredential({
  account,
  stored,
  live,
  secretStore,
  signal = null,
  logger,
}) {
  throwIfOperationAborted(signal);
  if (!live?.accessToken || !live.refreshToken) return;
  const mirrored = {
    ...(stored || {}),
    ...live,
  };
  for (const field of ['clientId', 'scopes']) {
    if (!(field in live)) delete mirrored[field];
  }
  delete mirrored.liveClaudeCodeCredential;
  if (credentialsMatch(stored, mirrored)) return;

  try {
    const compareAndSet = requireSecretStoreCompareAndSet(secretStore);
    throwIfOperationAborted(signal);
    if (!await compareAndSet(account.id, stored, mirrored)) {
      logger?.(`${new Date().toISOString()} credential-sync-discarded account=${account.id} reason=credential-changed`);
      return;
    }
    logger?.(`${new Date().toISOString()} credential-sync account=${account.id} source=claude-code-current expiresAt=${formatCredentialExpiry(live.expiresAt)}`);
  } catch (error) {
    logger?.(`${new Date().toISOString()} credential-sync-failed account=${account.id} error=${shortErrorMessage(error)}`);
  }
}

function requireSecretStoreCompareAndSet(secretStore) {
  if (typeof secretStore?.compareAndSet !== 'function') {
    const error = new Error('Secret store does not support atomic compare-and-set');
    error.code = 'SECRET_STORE_CAS_UNAVAILABLE';
    throw error;
  }
  return secretStore.compareAndSet.bind(secretStore);
}

function requireSecretStoreRefreshIfUnchanged(secretStore) {
  if (typeof secretStore?.refreshIfUnchanged !== 'function') {
    const error = new Error('Secret store does not support conditional refresh transaction');
    error.code = 'SECRET_STORE_TRANSACTION_UNAVAILABLE';
    throw error;
  }
  return secretStore.refreshIfUnchanged.bind(secretStore);
}

// options を渡すのは要求の道の読みだけ。そのときのロックの時間切れにだけ印を付けて投げ直し、
// 外側の受けが 429 を返せるようにする（文と code は変えない）。印を付けるのはここだけにする。
function getOperationalSecret(secretStore, accountId, options = null) {
  if (typeof secretStore?.getOperational === 'function') {
    if (options == null) return secretStore.getOperational(accountId);
    return new Promise(resolve => resolve(secretStore.getOperational(accountId, options))).catch(error => {
      if (error?.code === 'SECRET_STORE_LOCK_TIMEOUT') error[REQUEST_PATH_LOCK_WAIT_EXPIRED] = true;
      throw error;
    });
  }
  return secretStore.get(accountId);
}

function credentialsMatch(left, right) {
  return left?.accessToken === right?.accessToken
    && left?.refreshToken === right?.refreshToken
    && normalizeCredentialExpiry(left?.expiresAt) === normalizeCredentialExpiry(right?.expiresAt)
    && normalizeCredentialExpiry(left?.refreshTokenExpiresAt)
      === normalizeCredentialExpiry(right?.refreshTokenExpiresAt)
    && JSON.stringify(left?.scopes || null) === JSON.stringify(right?.scopes || null)
    && left?.clientId === right?.clientId
    && left?.subscriptionType === right?.subscriptionType
    && left?.rateLimitTier === right?.rateLimitTier;
}

function normalizeCredentialExpiry(expiresAt) {
  const value = Number(expiresAt);
  if (!Number.isFinite(value)) return null;
  return value < 1e12 ? value * 1000 : value;
}

// 見張りへ渡す期限は数（ミリ秒）だけ。分からなければ null。
function refreshCredentialExpiry(expiresAt) {
  if (expiresAt == null) return null;
  const value = normalizeCredentialExpiry(expiresAt);
  return value != null && value > 0 ? value : null;
}

// 見張りへ渡す口座は id の字だけ。
function alertAccountId(context) {
  return typeof context?.accountId === 'string' ? context.accountId : null;
}

function hasUsableAccessToken(secret, now = Date.now()) {
  if (!secret?.accessToken) return false;
  const expiresAt = normalizeCredentialExpiry(secret.expiresAt);
  return expiresAt == null || expiresAt - now > MIN_USABLE_ACCESS_TOKEN_LIFETIME_MS;
}

function isCredentialUnavailable(reason) {
  // The expired-login half of this predicate is shared with the status screen
  // so the two lists cannot drift apart.
  return isCredentialRefreshCooldown(reason) || isAuthExpiredReason(reason);
}

function formatCredentialExpiry(expiresAt) {
  const value = normalizeCredentialExpiry(expiresAt);
  return value == null ? 'unknown' : new Date(value).toISOString();
}

async function liveClaudeCodeSecret(currentCredentialReader) {
  return {
    ...(await currentCredentialReader()),
    liveClaudeCodeCredential: true,
  };
}

const LIVE_CLAUDE_CODE_CACHE_TTL_MS = 60_000;
let liveClaudeCodeCache = null;

function invalidateLiveClaudeCodeCache() {
  liveClaudeCodeCache = null;
}

async function liveClaudeCodeCredentialWithProfile({
  currentCredentialReader,
  currentProfileFetcher,
  signal = null,
}) {
  throwIfOperationAborted(signal);
  const now = Date.now();
  if (
    liveClaudeCodeCache
    && liveClaudeCodeCache.currentCredentialReader === currentCredentialReader
    && liveClaudeCodeCache.currentProfileFetcher === currentProfileFetcher
    && liveClaudeCodeCache.expiresAt > now
  ) {
    throwIfOperationAborted(signal);
    return liveClaudeCodeCache.value;
  }

  const secret = await liveClaudeCodeSecret(currentCredentialReader);
  throwIfOperationAborted(signal);
  let profile = null;
  if (secret.accessToken) {
    try {
      profile = await currentProfileFetcher(secret.accessToken, { signal });
    } catch {}
  }
  throwIfOperationAborted(signal);
  const value = { secret, profile };
  liveClaudeCodeCache = {
    currentCredentialReader,
    currentProfileFetcher,
    expiresAt: now + LIVE_CLAUDE_CODE_CACHE_TTL_MS,
    value,
  };
  return value;
}

function usageCredentialFingerprint(accessToken) {
  return credentialFingerprint('oauth', accessToken);
}

function credentialFingerprint(type, credential) {
  if (!credential) return null;
  return createHash('sha256').update(JSON.stringify([type, credential])).digest('hex');
}

function throwIfOperationAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('Operation aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

const USAGE_MEASURED_PATH = '/v1/messages';

function createUsageEventContext(writer) {
  let attempts = 0;
  return { writer, nextAttempt: () => (attempts += 1) };
}

function isUsageMeasuredRequest(req) {
  if (req.method !== 'POST') return false;
  try {
    return new URL(req.url, 'http://claude-rotator.local').pathname === USAGE_MEASURED_PATH;
  } catch {
    return false;
  }
}

/**
 * 上流への送信1回。`usageEvents` があり、要求が `POST /v1/messages` のときだけ、
 * どの経路で終わっても（成功・401・429・5xx・接続エラー・途中切断・想定外の例外）
 * 使用量イベントのファイルへちょうど1行書く。`usageEvents` が無ければ forwardOnceInner() を
 * そのまま呼ぶだけで、挙動は計測を入れる前と同一である。
 *
 * 追記は await しない（writer の直列キューへ積むだけ）。401 後の再送・口座の切り替え・
 * 途中切断時の res.destroy をディスク I/O の完了まで待たせないため。
 */
async function forwardOnce(options) {
  const { usageEvents = null } = options;
  if (!usageEvents || !isUsageMeasuredRequest(options.req)) return forwardOnceInner(options);
  const attempt = usageEvents.nextAttempt();
  const usageEventState = {
    // 正常な経路はすべて上書きする。forwardOnceInner() が想定外の例外で抜けたときは
    // 下の catch が proxy-error へ戻す。
    outcome: 'proxy-error',
    requestId: null,
    statusCode: null,
    errorType: null,
    // 上流の応答（本文を溜め切った後）と、forwardOnceInner() が解析した結果。
    // 解析する前に抜ける経路（reload で口座が台帳から消えた等）は undefined のまま残り、
    // その場合だけ recordUsageEvent() が解析する。
    upstreamResponse: null,
    observation: undefined,
    // forwardOnceInner() が上流の失敗をそのまま投げ直したときの例外（outcome は設定済み）。
    upstreamError: null,
  };
  try {
    return await forwardOnceInner({ ...options, usageEventState });
  } catch (error) {
    // 200 を解析した後に集計・ログが投げた等。outcome が 'ok' のまま残らないようにする。
    if (error !== usageEventState.upstreamError) {
      usageEventState.outcome = 'proxy-error';
      usageEventState.errorType = error?.code || error?.name || 'unknown';
    }
    throw error;
  } finally {
    // 計測は fail-open: writer が同期で投げても、返した Promise が reject しても転送へ漏らさない。
    try {
      Promise.resolve(usageEvents.writer.append(buildUsageEventLater({ options, attempt, usageEventState })))
        .catch(() => {});
    } catch {
      // 転送・口座の切り替えを優先する。
    }
  }
}

/**
 * forwardOnce() の後で1行ぶんのイベントを組み立てる。writer のキューの中で待たれるので、
 * 転送側はこれを待たない。計測は fail-open: ここで何が起きても（ロガーが投げても）
 * reject せず null（書かない）を返す。
 */
async function buildUsageEventLater({ options, attempt, usageEventState }) {
  try {
    let { observation } = usageEventState;
    if (observation === undefined && usageEventState.upstreamResponse?.body?.length > 0) {
      observation = await parseUsageObservation(usageEventState.upstreamResponse.body, {
        contentEncoding: headerValue(usageEventState.upstreamResponse.headers['content-encoding']),
        maxBytes: (options.observability || DEFAULT_OBSERVABILITY).requestLog.maxBodyBytes,
      });
    }
    return buildUsageEvent({
      ts: new Date().toISOString(),
      requestId: usageEventState.requestId,
      attempt,
      accountId: options.account.id,
      messageId: observation?.messageId ?? null,
      model: observation?.model ?? null,
      outcome: usageEventState.outcome,
      statusCode: usageEventState.statusCode,
      errorType: usageEventState.errorType,
      usage: usageFromObservation(observation, usageEventState.statusCode),
    });
  } catch (error) {
    try {
      options.logger?.(`${new Date().toISOString()} usage-event account=${options.account.id} result=failed errorType=${error?.code || error?.name || 'unknown'}`);
    } catch {
      // ロガー自身も信用しない。
    }
    return null;
  }
}

async function forwardOnceInner({
  req,
  res,
  body,
  upstream,
  account,
  secret,
  accountManager,
  affinityLog = null,
  passthroughErrors = false,
  reactiveQuotaConfirmer = null,
  allowReactiveQuotaConfirmation = false,
  allowQuotaRetry = true,
  allowAuthRefreshRetry = true,
  logger = null,
  upstreamIdleTimeoutMs,
  quotaShapeObserver,
  upstreamConnectTimeoutMs,
  upstreamConnectRetries,
  upstreamConnectRetryDelayMs,
  exhaustionMapper = null,
  upstreamOverloadMapper = null,
  // proxy の行に書く要求の深さ（routingRequestFacts の requestEffort）。
  requestEffort = null,
  observability = DEFAULT_OBSERVABILITY,
  // forwardOnce() が計測するときだけ渡る。null なら何も記録しない。
  usageEventState = null,
  quotaRecoveryProbe = null,
  requestState = null,
  // 枠ヘッダの無い 429 の上限（createProxyServer の unattributedRateLimit）。2xx での数え直しは常に、
  // 429 を数えるのは countUnattributedRateLimit が真（論理要求の最初の送信）のときだけ。
  unattributedRateLimit = null,
  countUnattributedRateLimit = false,
  unattributedSession = null,
  unattributedModelFamily = null,
}) {
  const target = configuredUpstreamTarget(req.url, upstream);
  const headers = buildUpstreamHeaders(req.headers, account, secret, observability);
  const startedAt = Date.now();
  // 上流の応答の見出しを受け取った時刻。startedAt と同じ時計で測り、proxy の行の hdrMs= にする。
  let headersAtMs = null;
  let outcome = 'ok';
  let bufferedPassthrough = false;
  // 上流 529 は本文を見るまで overloaded_error か判別できない（ヘッダに型情報が無い）。
  // ヘッダ受領の時点では何も書かずにバッファへ倒し、本文が揃ってから応答を決める。
  let upstreamOverloadPending = false;
  let organizationDenialPending = false;
  let reactiveQuotaRetry = false;
  let reactiveQuotaSource = null;
  let reactiveReplayTargets = null;
  let reactiveReplayAuthorization = null;

  // この要求で実際に写像が起きたときの痕跡。下の recordProxyRequest へ渡し、
  // **この要求の proxy ログ行**へ写像のフィールド（degradeLogFields）を併記する。
  // 写像しなければ null のままなので、ログ行は現行と1文字も変わらない。
  let degradeLog = null;

  // 通常の要求で上流 429 を受けたときに口座を一時停止（markRateLimited）にする入口
  // （回復の探り＝すでに使えない口座への確認は、forwardQuotaRecovery の holdRateLimit が従来どおり扱う）。
  // 枠を示すヘッダ（anthropic-ratelimit-*）が1つも無い 429 は、口座の枠ではなくその要求だけの
  // 事情とみなし、口座を止めずに応答をそのまま返す（下の素通しは従来どおり）。
  // 経緯: 2026-11-30、サブスクリプションでログインした Claude Code の起動直後の要求が
  // unified 系の枠ヘッダ（anthropic-ratelimit-unified-*）の無い 429 を受け、口座の一時停止で多数のセッションが
  // 別口座へ退避した（ほかの枠ヘッダの有無は記録されていない。docs/subscription-login-via-proxy.md）。
  // alreadyUnavailable: 口座に既に停止の理由がある（従来どおり、ここでは停止を上書きしない）。
  const holdRateLimitedAccount = (responseHeaders, { alreadyUnavailable = false } = {}) => {
    if (hasAccountRateLimitHeaders(responseHeaders)) {
      if (!alreadyUnavailable) accountManager.markRateLimited(account.id, retryAfterSeconds(responseHeaders, 60));
      return;
    }
    if (!alreadyUnavailable) {
      logger?.(`${new Date().toISOString()} rate-limit-hold-skipped account=${account.id} method=${req.method} path=${target.pathname} reason=no-ratelimit-headers`);
    }
    // 別の系統の枠だけが切れている口座でも、この系統で割り当てられた要求の 429 は数える。
    capUnattributedRateLimit(responseHeaders);
  };
  // 429 の見出しを受け取った時点の印。Fable の照会を待ってから数えるときも、この時刻と順序で数える。
  let unattributedSnapshot = null;
  // 同じ口座で枠ヘッダの無い 429 が成功を挟まず続いたときの上限（src/unattributed-rate-limit.js）。
  // mode=observe は判定だけ記録して止めない。mode=on で止める。ほかに使える口座が無ければ止めない。
  const capUnattributedRateLimit = responseHeaders => {
    if (!unattributedRateLimit || !countUnattributedRateLimit) return;
    const mode = unattributedRateLimit.mode();
    if (mode === 'off' || req.method !== 'POST' || target.pathname !== '/v1/messages') return;
    // reload で作り直される前の口座の遅れて届いた 429 は数えない（口座が替わっていれば別の口座の数になるため）。
    if (!accountManager.accounts.includes(account)) return;
    const decision = unattributedRateLimit.tracker.record(account, {
      session: unattributedSession,
      retryAfterSeconds: parseRetryAfterSeconds(responseHeaders?.['retry-after'], accountManager.now()),
      snapshot: unattributedSnapshot,
    });
    if (!decision) return;
    const family = unattributedModelFamily;
    const otherUsable = accountManager.accounts.some(other => other !== account
      && accountManager.isAvailable(other, family)
      && accountManager.canSendWithUrgency(other, family));
    const fields = `account=${account.id} rule=${decision.rule} count=${decision.count} sessions=${decision.sessions} spanSec=${decision.spanSeconds} holdSec=${decision.holdSeconds}`;
    // 止めない理由（止めてよければ null）。
    // - 既に別の理由で使えない口座（別系統の枠切れ・エラー・組織の拒否など）は止めない。一時停止で上書きすると、
    //   エラーが期限で ready に戻ったり、系統別の判定が先に効いて止めが効かなかったりするため。数えるのは続ける。
    // - 既にそれより長い一時停止があれば短くしない。
    const skipReason = !otherUsable
      ? 'no-other-account'
      : accountManager.unavailableReason(account)
        ? 'already-unavailable'
        : ((account.rateLimitedUntil ?? 0) >= accountManager.now() + decision.holdSeconds * 1000 ? 'already-held' : null);
    if (mode === 'observe') {
      logger?.(`${new Date().toISOString()} rate-limit-hold-would-cap ${fields} wouldHold=${skipReason || 'yes'}`);
      return;
    }
    if (skipReason) {
      logger?.(`${new Date().toISOString()} rate-limit-hold-cap-skipped ${fields} reason=${skipReason}`);
      return;
    }
    accountManager.markRateLimited(account.id, decision.holdSeconds);
    unattributedRateLimit.tracker.commitHold(account, decision.holdSeconds);
    logger?.(`${new Date().toISOString()} rate-limit-hold-capped ${fields}`);
  };

  // 応答ヘッダ送出点（P-c :writeUpstreamResponseHead / P-e / P-g1）の単一の判定。
  // 写像したときは自分で本文まで書き切り、`false` を返して上流チャンクを流さない
  // （流すと 529 の本文の後ろへ上流 429 の本文が継ぎ足され、Content-Length も壊れる）。
  const writeMappedOrHead = (upstreamRes, mapPath) => {
    if (exhaustionMapper && upstreamRes.statusCode === 429) {
      const mapped = exhaustionMapper(
        { statusCode: upstreamRes.statusCode, headers: upstreamRes.headers, body: null },
        { mapPath, headersSent: res.headersSent },
      );
      if (mapped && mapped.statusCode !== upstreamRes.statusCode) {
        if (mapped.degradeLog?.mapReason) degradeLog = mapped.degradeLog;
        sendBufferedResponse(res, mapped);
        return false;
      }
    }
    writeUpstreamResponseHead(res, upstreamRes);
    return true;
  };

  // 上流 529 をバッファへ倒すかの単一の判定。`true` を返した呼び出し元は onResponse から
  // `false` を返し、requestUpstream に本文を溜め切らせる（P-f と同じ型）。
  const holdUpstreamOverload = upstreamRes => {
    if (!upstreamOverloadMapper || upstreamRes.statusCode !== 529) return false;
    upstreamOverloadPending = true;
    return true;
  };

  let upstreamResponse;
  try {
    upstreamResponse = await requestUpstreamWithConnectRetries({
      target,
      method: req.method,
      headers,
      body,
      idleTimeoutMs: upstreamIdleTimeoutMs,
      connectTimeoutMs: upstreamConnectTimeoutMs,
      connectRetries: upstreamConnectRetries,
      connectRetryDelayMs: upstreamConnectRetryDelayMs,
      clientRequest: req,
      clientResponse: res,
      onRetry(error, attempt, maxAttempts) {
        logger?.(`${new Date().toISOString()} upstream-connect-retry account=${account.id} method=${req.method} path=${target.pathname} attempt=${attempt}/${maxAttempts} errorType=${error.code || error.name}`);
      },
      onResponse(upstreamRes) {
        headersAtMs = Date.now();
        if (requestState && upstreamRes.statusCode >= 400) requestState.immediate = true;
        quotaShapeObserver?.headers(account.id, upstreamRes.statusCode, upstreamRes.headers);
        const probeNow = quotaRecoveryProbe ? accountManager.quotaRecovery.referenceTime() : null;
        const probeObservation = quotaRecoveryProbe ? {
          status: upstreamRes.statusCode,
          notBefore: upstreamRes.statusCode === 429 && probeNow !== null
            ? quotaRecoveryDeadline(upstreamRes.headers, probeNow, quotaRecoveryProbe.modelFamily,
              Math.min(URGENCY_THRESHOLD, accountManager.configuredSwitchThreshold), accountManager.fableQuotaCompat) : null,
        } : null;
        if (quotaRecoveryProbe && !quotaRecoveryProbe.isCurrent()) {
          quotaRecoveryProbe.onResponse(probeObservation);
          if (holdUpstreamOverload(upstreamRes)) return false;
          bufferedPassthrough = true;
          return false;
        }
        if (usageEventState) {
          usageEventState.statusCode = upstreamRes.statusCode ?? null;
          usageEventState.requestId = headerValue(upstreamRes.headers['request-id'])
            || headerValue(upstreamRes.headers['x-request-id']);
        }
        if (!accountManager.accounts.includes(account)) {
          // reload と同時に 529 が届いた場合も写像する。ここを落とすと「reload と重なった
          // 529 だけ写像されない」という再現困難な穴になる。
          if (holdUpstreamOverload(upstreamRes)) return false;
          // P-g1: 応答ヘッダが届いた時点で口座が台帳から消えていた（reload）。
          // ここを結線しないと、この 429 は写像されないまま素通しされる。
          return writeMappedOrHead(upstreamRes, 'g');
        }
        const responseQuotaEvidence = unifiedQuotaHeaderEvidence(
          upstreamRes.headers,
          accountManager.switchThreshold,
          accountManager.now(),
        );
        accountManager.updateQuota(account.id, upstreamRes.headers, {
          atomicUnifiedWindows: upstreamRes.statusCode === 429,
          upstreamRateLimited: upstreamRes.statusCode === 429,
          ...(quotaRecoveryProbe ? { recoveryStatus: upstreamRes.statusCode } : {}),
        });
        quotaRecoveryProbe?.onResponse(probeObservation);
        if (unattributedRateLimit && req.method === 'POST' && target.pathname === '/v1/messages') {
          if (upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300) unattributedRateLimit.tracker.success(account);
          else if (upstreamRes.statusCode === 429) unattributedSnapshot = unattributedRateLimit.tracker.snapshot(account);
        }

        // updateQuota の**後**に置く: off の構成と口座台帳の扱いを1分岐も変えないため。
        // 429 分岐（markRateLimited）・401 分岐（markError）の**前**に置く: 口座状態の
        // 学習より前に抜けることを字義どおり満たすため（529 はどちらの条件にも当たらない
        // ので二重の安全になる）。混雑はモデル全体の事象で、口座固有ではない。
        if (holdUpstreamOverload(upstreamRes)) return false;

        // A 403 alone is not account-wide evidence. Buffer OAuth rejections
        // until the structured error code can be checked, including compression.
        if (account.type !== 'apikey' && upstreamRes.statusCode === 403) {
          organizationDenialPending = true;
          return false;
        }

        if (!passthroughErrors && upstreamRes.statusCode === 429) {
          const unavailableReason = accountManager.unavailableReason(account);
          if (
            allowQuotaRetry
            && responseQuotaEvidence.confirmsExhaustion
          ) {
            outcome = 'quota-retry';
            return false;
          }
          if (
            allowReactiveQuotaConfirmation
            && reactiveQuotaConfirmer
            && req.method === 'POST'
            && target.pathname === '/v1/messages'
            && account.type !== 'apikey'
            && requestModelFamily(body, accountManager.fableQuotaCompat) === 'fable'
            && !responseQuotaEvidence.hasIncompleteExhaustion
            && typeof secret?.accessToken === 'string'
            && secret.accessToken.length > 0
            && (typeof reactiveQuotaConfirmer.admit !== 'function'
              || reactiveQuotaConfirmer.admit({ account, accessToken: secret.accessToken, requestBody: body }))
          ) {
            outcome = 'reactive-quota-pending';
            return false;
          }
          outcome = 'rate-limit-passthrough';
          holdRateLimitedAccount(upstreamRes.headers, { alreadyUnavailable: Boolean(unavailableReason) });
        }

        if (!passthroughErrors && upstreamRes.statusCode === 401) {
          if (allowAuthRefreshRetry && canRefreshSecret(account, secret)) {
            outcome = 'auth-refresh-retry';
            return false;
          } else if (secret.liveClaudeCodeCredential) {
            outcome = 'auth-live-reload';
            invalidateLiveClaudeCodeCache();
          } else {
            outcome = 'auth-account-passthrough';
            accountManager.markError(account.id, 'authentication_error', 'OAuth token rejected');
          }
        }

        // P-c（passthroughErrors=true＝利用不可口座での実送信）と
        // P-e（通常ローテーションの rate-limit-passthrough）の共通の書き出し位置。
        // P-e では直前の markRateLimited() が済んでいるので、台帳を全枯渇へ変える
        // 最後の 429 も、その同じ応答の中で写像される。
        return writeMappedOrHead(upstreamRes, passthroughErrors ? 'c' : 'e');
      },
      onChunk(chunk) {
        if (!res.destroyed) res.write(chunk);
      },
    });
  } catch (error) {
    if (usageEventState) usageEventState.errorType = error?.code || error?.name || null;
    if (error?.code === 'CLIENT_REQUEST_ABORTED' || req.aborted || res.destroyed) {
      if (usageEventState) usageEventState.outcome = 'client-aborted';
      return { retryNextAccount: false };
    }
    outcome = isUpstreamTimeout(error) ? 'upstream-timeout' : 'upstream-error';
    if (usageEventState) usageEventState.outcome = outcome;
    if (accountManager.accounts.includes(account)) {
      recordProxyRequest({
        accountManager,
        logger,
        affinityLog,
        account,
        method: req.method,
        path: target.pathname,
        outcome,
        durationMs: Date.now() - startedAt,
        errorType: error.code || error.name,
      });
    }

    if (!passthroughErrors && !res.headersSent) {
      sendBufferedResponse(res, syntheticUpstreamErrorResponse(error));
      return { retryNextAccount: false };
    }
    if (usageEventState) usageEventState.upstreamError = error;
    throw error;
  }

  if (usageEventState) {
    usageEventState.upstreamResponse = upstreamResponse;
    usageEventState.statusCode = upstreamResponse.statusCode ?? usageEventState.statusCode;
    usageEventState.outcome = outcomeForResponse(outcome, upstreamResponse.statusCode);
  }

  // 上流 529 の写像はここで確定させる。**この位置より後ろへ動かさないこと**——直後の
  // finishStaleAccountResponse は 429 専用の exhaustionMapper しか通さないため、口座が
  // reload で消えた要求だけ未写像のまま出てしまう。
  const overloadMapped = upstreamOverloadPending
    ? upstreamOverloadMapper(upstreamResponse)
    : null;
  if (overloadMapped?.degradeLog?.mapReason) degradeLog = overloadMapped.degradeLog;

  if (!accountManager.accounts.includes(account)) {
    // 写像済みの応答へ exhaustionMapper を重ねない。重ねると台帳が全枯渇のとき、
    // いま 429 にしたばかりの応答がふたたび 529 へ戻されて写像の意味が消える。
    finishStaleAccountResponse(
      res,
      overloadMapped || upstreamResponse,
      overloadMapped ? null : exhaustionMapper,
    );
    return { retryNextAccount: false, passthroughResponse: upstreamResponse };
  }

  if (organizationDenialPending) {
    const denied = await isOAuthOrganizationAccessDenied(
      upstreamResponse.statusCode,
      upstreamResponse.body,
      headerValue(upstreamResponse.headers['content-encoding']),
    );
    if (req.aborted || res.destroyed) return { retryNextAccount: false };
    if (!accountManager.accounts.includes(account)) {
      finishStaleAccountResponse(res, upstreamResponse, exhaustionMapper);
      return { retryNextAccount: false, passthroughResponse: upstreamResponse };
    }
    if (denied) {
      markOAuthOrganizationDenied(accountManager, account.id);
      outcome = passthroughErrors ? 'organization-access-denied' : 'organization-access-retry';
      // Fallback sends have no usable alternate. Remember the denial while
      // returning this original response; subsequent requests stay local.
      if (passthroughErrors) bufferedPassthrough = true;
    } else {
      bufferedPassthrough = true;
    }
  }

  if (outcome === 'reactive-quota-pending') {
    const confirmation = !req.aborted && !res.destroyed
      ? await reactiveQuotaConfirmer.confirm({
        account,
        accessToken: secret.accessToken,
        requestBody: body,
        clientRequest: req,
        clientResponse: res,
      })
      : { confirmed: false, replayTargets: new Map(), replayAuthorization: null };
    if (!accountManager.accounts.includes(account)) {
      finishStaleAccountResponse(res, upstreamResponse, exhaustionMapper);
      return { retryNextAccount: false, passthroughResponse: upstreamResponse };
    }
    if (confirmation.confirmed && !req.aborted && !res.destroyed) {
      outcome = 'quota-retry';
      reactiveQuotaRetry = true;
      reactiveQuotaSource = account;
      reactiveReplayTargets = confirmation.replayTargets;
      reactiveReplayAuthorization = confirmation.replayAuthorization;
    } else {
      outcome = 'rate-limit-passthrough';
      if (accountManager.accounts.includes(account)) {
        const unavailableReason = accountManager.unavailableReason(account);
        holdRateLimitedAccount(upstreamResponse.headers, { alreadyUnavailable: Boolean(unavailableReason) });
      }
      bufferedPassthrough = true;
    }
  }

  // P-f の再生はこの下（bufferedPassthrough の分岐）で書き出すが、写像はログより先に
  // 決めておく。そうしないと 529 を返した行に痕跡が載らない。
  const bufferedReplay = bufferedPassthrough && exhaustionMapper && !req.aborted && !res.destroyed
    ? exhaustionMapper(upstreamResponse, { mapPath: 'f', headersSent: res.headersSent })
    : null;
  if (bufferedReplay?.degradeLog?.mapReason) degradeLog = bufferedReplay.degradeLog;

  // durationMs は観測の解凍を await する前に確定させる。解凍時間が混ざると、
  // 配備前後で遅延の分位点を比べられなくなる。
  const durationMs = Date.now() - startedAt;

  // 本文を onChunk でクライアントへ流し切った応答は、usage を読むための解凍を待たずに
  // ここで終える。条件は、下で本文を後から送る経路（上流 529 の書き換え・溜めた本文の
  // 再生）と、別口座や更新した資格情報で送り直す経路（quota-retry・auth-refresh-retry）の
  // 否定である。それらの経路は応答をまだ書いていないので、ここでは終えない。
  const streamedToClient = !upstreamOverloadPending && !bufferedPassthrough
    && !(!passthroughErrors && ['quota-retry', 'auth-refresh-retry', 'organization-access-retry'].includes(outcome));
  if (streamedToClient && !res.writableEnded) res.end();

  // 応答本文の**写し**を読むだけで、クライアントへ流すバイト列には触れない。
  // 解凍は非同期版を使う（同期版はイベントループを塞ぐ）。流し切った応答は上で終えて
  // いるので、解凍の時間はクライアントへの応答の終わりを遅らせない。
  const observation = accountManager.accounts.includes(account) && upstreamResponse.body.length > 0
    ? await parseUsageObservation(upstreamResponse.body, {
      contentEncoding: headerValue(upstreamResponse.headers['content-encoding']),
      maxBytes: observability.requestLog.maxBodyBytes,
    })
    : null;
  if (usageEventState) {
    // 解析しなかった（null）ときは undefined のまま残し、forwardOnce() 側で解析させる。
    if (observation) usageEventState.observation = observation;
    usageEventState.outcome = outcomeForResponse(outcome, upstreamResponse.statusCode);
  }

  if (accountManager.accounts.includes(account)) {
    recordProxyRequest({
      accountManager,
      logger,
      affinityLog,
      account,
      method: req.method,
      path: target.pathname,
      statusCode: upstreamResponse.statusCode,
      requestId: headerValue(upstreamResponse.headers['request-id'])
        || headerValue(upstreamResponse.headers['x-request-id']),
      // outcome は上流で実際に起きたこと（rate-limit-passthrough 等）のままにする。
      // 何へ書き換えたかは同じ行の mappedTo / mapReason が持つ。
      outcome: outcomeForResponse(outcome, upstreamResponse.statusCode),
      durationMs,
      degradeLog,
      observationLog: observability.requestLog.enabled
        ? buildObservationLog({
          req,
          body,
          observation,
          upstreamResponse,
          observability,
          requestEffort,
          headersMs: headersAtMs === null ? null : Math.max(0, headersAtMs - startedAt),
          fiveHourWindow: accountManager.fiveHourWindowEnabled,
        })
        : null,
    });
  }

  if (!passthroughErrors && (outcome === 'quota-retry' || outcome === 'organization-access-retry')) {
    return {
      retryNextAccount: true,
      passthroughResponse: upstreamResponse,
      reactiveQuotaRetry,
      reactiveQuotaSource,
      reactiveReplayTargets,
      reactiveReplayAuthorization,
    };
  }

  if (upstreamOverloadPending) {
    // 上流 529 の終端。写像したときは 429 を、overloaded_error でなかったときは上流応答を
    // そのまま返す（本文検査のためにバッファしたので content-length 付きで送り直す）。
    // 口座台帳へは何も書かず、必ず retryNextAccount:false で終える（別口座を試さない）。
    //
    // rebase 時の是正: 旧 `extractUsage()` は観測整備（PR #42）で
    // `parseUsageObservation()` ＋ `applyUsageObservation()` に置き換わったので、この経路も
    // 上で1回だけ解析した `observation` を写す（本文を二度解析しない）。写像したときは
    // 応答本文を差し替えているので足さない。`await` をまたいだので台帳の在籍を再確認する。
    if (!overloadMapped && accountManager.accounts.includes(account)) {
      applyUsageObservation(accountManager, account.id, observation);
    }
    if (!req.aborted && !res.destroyed) {
      sendBufferedResponse(res, overloadMapped || upstreamResponse);
    }
    return { retryNextAccount: false };
  }

  if (bufferedPassthrough) {
    // P-f: 反応的枠確認が「未確認」に終わったときの再生。直前の markRateLimited() の
    // 後に評価されるので、ここでも全枯渇へ変わる最後の 429 が写像される。
    // 写像の判定自体は上の bufferedReplay で済ませてある（順序を変えただけで挙動は同じ）。
    if (!req.aborted && !res.destroyed) {
      sendBufferedResponse(res, bufferedReplay || upstreamResponse);
    }
    return { retryNextAccount: false };
  }

  if (!passthroughErrors && outcome === 'auth-refresh-retry') {
    return { retryAfterRefresh: true, passthroughResponse: upstreamResponse };
  }

  // 解析は上の1回だけ。ここでは結果を集計へ写す（口座が台帳から消えていないか再確認する）。
  if (accountManager.accounts.includes(account)) {
    applyUsageObservation(accountManager, account.id, observation);
  }

  if (!res.writableEnded) res.end();
  return { retryNextAccount: false };
}

function writeUpstreamResponseHead(res, upstreamRes) {
  const responseHeaders = {};
  for (const [key, value] of Object.entries(upstreamRes.headers)) {
    if (!HOP_HEADERS.has(key.toLowerCase())) responseHeaders[key] = value;
  }
  res.writeHead(upstreamRes.statusCode || 200, responseHeaders);
}

function finishStaleAccountResponse(res, upstreamResponse, exhaustionMapper = null) {
  if (res.destroyed || res.writableEnded) return;
  // P-g2: onResponse が false を返して本文をバッファした後（quota-retry /
  // reactive-quota-pending）に口座が消えた場合だけ、ここが 429 を書き出す。
  // P-g1 を通った要求は res.headersSent が真なので、二重には書き換わらない。
  if (!res.headersSent && upstreamResponse) {
    sendBufferedResponse(res, exhaustionMapper
      ? exhaustionMapper(upstreamResponse, { mapPath: 'g', headersSent: res.headersSent })
      : upstreamResponse);
  } else res.end();
}

function configuredUpstreamTarget(requestTarget, upstream) {
  const inbound = new URL(requestTarget, 'http://claude-rotator.local');
  const target = new URL(upstream);
  target.pathname = inbound.pathname;
  target.search = inbound.search;
  target.hash = '';
  return target;
}

function safeRequestPath(requestTarget) {
  try {
    return new URL(requestTarget, 'http://claude-rotator.local').pathname;
  } catch {
    return '<invalid-request-target>';
  }
}

function buildUpstreamHeaders(inputHeaders, account, secret, observability = DEFAULT_OBSERVABILITY) {
  const headers = {};
  for (const [key, value] of Object.entries(inputHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_HEADERS.has(lower)) continue;
    if (lower === 'x-api-key' || lower === 'authorization') continue;
    // 要求ヘッダを書き換える唯一の箇所。この実行環境が解けない符号化（Node 22.15 未満の
    // zstd）だけを一覧から落とす。Claude Code は `gzip, deflate, br, zstd` を送るので、
    // 落とさないと上流が zstd で返したときに usage を1件も数えられない。
    // 落とすものが無ければ受け取った文字列がそのまま返るので、ヘッダはバイト同一のままになる。
    headers[key] = lower === 'accept-encoding' && observability.upstream.dropUndecodableAcceptEncoding
      ? upstreamAcceptEncoding(value)
      : value;
  }

  if (account.type === 'apikey') {
    headers['x-api-key'] = secret.apiKey;
  } else {
    appendHeaderCapability(headers, 'anthropic-beta', OAUTH_BETA_HEADER);
    headers.authorization = `Bearer ${secret.accessToken}`;
  }
  return headers;
}

function appendHeaderCapability(headers, headerName, capability) {
  const existingKey = Object.keys(headers)
    .find(key => key.toLowerCase() === headerName.toLowerCase());
  const current = existingKey == null ? '' : headers[existingKey];
  const values = (Array.isArray(current) ? current : [current])
    .flatMap(value => String(value || '').split(','))
    .map(value => String(value).trim())
    .filter(Boolean);
  const normalized = values.filter(value => value !== capability);
  normalized.push(capability);
  if (existingKey != null && existingKey !== headerName) delete headers[existingKey];
  headers[headerName] = normalized.join(',');
}

async function requestUpstreamWithConnectRetries(options) {
  const retryCount = Math.max(0, Number(options.connectRetries) || 0);
  const maxAttempts = retryCount + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await requestUpstream(options);
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableConnectError(error)) throw error;
      options.onRetry?.(error, attempt, maxAttempts);
      await sleep(Math.max(0, Number(options.connectRetryDelayMs) || 0));
    }
  }
  throw new Error('unreachable upstream retry state');
}

function requestUpstream({
  target,
  method,
  headers,
  body,
  idleTimeoutMs,
  connectTimeoutMs,
  clientRequest = null,
  clientResponse = null,
  onResponse,
  onChunk,
}) {
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    let settled = false;
    let idleTimer = null;
    let connectTimer = null;
    let connected = false;
    let responseStarted = false;
    let req = null;
    const cleanupClientListeners = () => {
      clientRequest?.removeListener('aborted', onClientAborted);
      clientResponse?.removeListener('close', onClientResponseClose);
    };
    const settle = (error, result) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (connectTimer) clearTimeout(connectTimer);
      cleanupClientListeners();
      if (error) reject(error);
      else resolve(result);
    };
    const onClientAborted = () => {
      const error = clientRequestAbortedError();
      req?.destroy(error);
      settle(error);
    };
    const onClientResponseClose = () => {
      if (!clientResponse?.writableEnded) onClientAborted();
    };
    const markConnected = () => {
      connected = true;
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
    };
    const startConnectTimer = () => {
      if (!connectTimeoutMs || connectTimeoutMs <= 0 || settled) return;
      connectTimer = setTimeout(() => {
        const error = new Error(`Upstream connection timeout after ${connectTimeoutMs}ms`);
        error.code = 'UPSTREAM_CONNECT_TIMEOUT';
        error.connectPhase = true;
        req?.destroy(error);
        settle(error);
      }, connectTimeoutMs);
      connectTimer.unref?.();
    };
    const resetIdleTimer = () => {
      if (!idleTimeoutMs || idleTimeoutMs <= 0 || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const error = new Error(`Upstream request idle timeout after ${idleTimeoutMs}ms`);
        error.code = 'UPSTREAM_IDLE_TIMEOUT';
        req?.destroy(error);
        settle(error);
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    req = client.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
    }, upstreamRes => {
      responseStarted = true;
      markConnected();
      resetIdleTimer();
      const chunks = [];
      let shouldStream = false;
      upstreamRes.on('error', settle);
      try {
        shouldStream = onResponse(upstreamRes);
      } catch (error) {
        upstreamRes.destroy(error);
        settle(error);
        return;
      }
      upstreamRes.on('data', chunk => {
        if (settled) return;
        try {
          resetIdleTimer();
          chunks.push(chunk);
          if (shouldStream) onChunk(chunk);
        } catch (error) {
          upstreamRes.destroy(error);
          settle(error);
        }
      });
      upstreamRes.on('end', () => {
        settle(null, {
          statusCode: upstreamRes.statusCode,
          headers: upstreamRes.headers,
          body: Buffer.concat(chunks),
        });
      });
      upstreamRes.on('aborted', () => {
        const error = new Error('Upstream response aborted');
        error.code = 'UPSTREAM_RESPONSE_ABORTED';
        settle(error);
      });
    });
    req.on('socket', socket => {
      guardUpstreamSocket(socket);
      if (!socket.connecting) {
        markConnected();
        return;
      }
      if (target.protocol === 'https:') socket.once('secureConnect', markConnected);
      else socket.once('connect', markConnected);
    });
    req.on('error', error => {
      if (!connected && !responseStarted && isConnectNetworkError(error)) {
        error.connectPhase = true;
      }
      settle(error);
    });
    clientRequest?.once('aborted', onClientAborted);
    clientResponse?.once('close', onClientResponseClose);
    if (clientRequest?.aborted || clientResponse?.destroyed) {
      onClientAborted();
      return;
    }
    if (!['GET', 'HEAD'].includes(method) && body.length > 0) req.write(body);
    startConnectTimer();
    resetIdleTimer();
    req.end();
  });
}

function guardUpstreamSocket(socket) {
  if (guardedUpstreamSockets.has(socket)) return;
  guardedUpstreamSockets.add(socket);
  // A TLS socket can emit a late EPIPE after its ClientRequest has already settled.
  socket.on('error', () => {});
}

function isRetryableConnectError(error) {
  return Boolean(error?.connectPhase) && isConnectNetworkError(error);
}

function isConnectNetworkError(error) {
  return [
    'ETIMEDOUT',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ECONNREFUSED',
    'ECONNRESET',
    'UPSTREAM_CONNECT_TIMEOUT',
  ].includes(error?.code);
}

async function sleep(ms) {
  if (ms <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ms));
}

// 上限のセッションの区別に使う sid（proxy 行の sid= と同じ）。affinity が off でも読む。
function unattributedSessionOf(req, body) {
  const key = sessionKeyFrom(req, body);
  return key ? sidHash(key) : null;
}

function retryAfterSeconds(headers = {}, fallbackSeconds) {
  const parsed = Number.parseInt(headerValue(headers['retry-after']), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return fallbackSeconds;
}

function headerValue(value) {
  if (Array.isArray(value)) return value[0];
  return value == null ? null : String(value);
}

// 猶予ヘッダ用。読み方は quota.js の setNumber に揃える（Number() で全体を読む）。
// 値が無い・空・数値として読めないときは null（ログでは `-`）。
function finiteHeaderNumber(value) {
  const raw = headerValue(value);
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function isUpstreamTimeout(error) {
  return error?.code === 'UPSTREAM_IDLE_TIMEOUT'
    || error?.code === 'UPSTREAM_CONNECT_TIMEOUT';
}

function outcomeForResponse(outcome, statusCode) {
  if (outcome !== 'ok') return outcome;
  if (statusCode >= 500) return 'upstream-error-passthrough';
  if (statusCode >= 400) return 'client-error-passthrough';
  return 'ok';
}

function recordProxyRequest({
  accountManager,
  logger,
  // sticky affinity の1要求分の状態。`mode:"off"` では渡らないので null。
  affinityLog = null,
  account,
  method,
  path,
  statusCode = null,
  requestId = null,
  outcome,
  durationMs,
  errorType = null,
  // 写像した要求の痕跡（mapClaudeExhaustion の戻り値 degradeLog）。任意引数なので
  // 渡さなければ現行と完全に同一に振る舞う。
  degradeLog = null,
  // キャッシュ観測の追記情報。null なら行は現行とバイト単位で同一になる。
  observationLog = null,
}) {
  // 写像した要求では、クライアントへ実際に返した status（mappedTo）を記録する。
  // 写像前の実ステータスは同じ行の upstreamStatus / mappedFrom に必ず残るので、
  // 「529 と偽装した行から本当の上流ステータスが読める」。
  const sentStatusCode = degradeLog?.mappedTo ?? statusCode;
  const event = accountManager.recordProxyRequest({
    account: account.id,
    method,
    path,
    statusCode: sentStatusCode,
    requestId,
    outcome,
    durationMs,
    errorType,
  });
  // 送り先の散らばりを数える（`on` の鍵のある要求だけ。ログの行は足さない）。
  affinityLog?.noteSent?.(account.id);
  writeProxyLog(logger, event, degradeLog, affinityLog, observationLog);
}

/**
 * proxy ログ行へ足す sticky affinity の3項目。
 * `sid` は 48bit ハッシュで、生のセッション id は出さない。`aff` は
 * `bound` / `new` / `switch` / `none` の4値、`fam` は `fable` / `other` の2値。
 * `mode:"off"` では呼び出し側が null を渡すので空文字列になり、行は現行とバイト同一。
 * 追記は末尾で、順序に依存しない読み方をすること。
 */
function affinityLogFields(affinityLog) {
  if (!affinityLog) return '';
  const sid = affinityLog.sid ? ` sid=${affinityLog.sid}` : '';
  return `${sid} aff=${affinityLog.aff} fam=${affinityLog.fam}`;
}

/**
 * 写像した要求のログ行へ足すフィールド（buildBridgeLogMeta の順序で、値があるキーだけ）。
 * upstreamStatus には写像前の実ステータスを入れる。P-a / P-d のように rotator が
 * 局所合成した 429 でも、「その要求が本来返そうとしていた status」を指す点は同じである。
 * 写像しなかった要求（mapReason が無い）では空文字列を返し、行は現行と一致する。
 */
function degradeLogFields(degradeLog) {
  if (!degradeLog?.mapReason) return '';
  return formatLogMeta(buildBridgeLogMeta(
    { upstreamStatus: degradeLog.mappedFrom, resetAt: degradeLog.resetAt },
    degradeLog,
  ));
}

/**
 * `proxy` 行を書く。
 *
 * 引数順は `(logger, event, degradeLog, affinityLog, observationLog)` に固定し、
 * 連結順は `degradeLogFields` → `affinityLogFields`（sticky affinity が持ち込む） →
 * `observationLogFields` の固定とする。
 * 追記は必ず末尾へ。値が1つも無ければ行は現行とバイト単位で同一になる。
 */
function writeProxyLog(logger, event, degradeLog = null, affinityLog = null, observationLog = null) {
  if (!logger) return;
  const fields = [
    `${event.at} proxy`,
    `account=${event.account}`,
    `method=${event.method}`,
    `path=${event.path}`,
    `status=${event.statusCode ?? '-'}`,
    `durationMs=${event.durationMs}`,
    `outcome=${event.outcome}`,
  ];
  if (event.requestId) fields.push(`requestId=${event.requestId}`);
  if (event.errorType) fields.push(`errorType=${event.errorType}`);
  // 追記は必ず末尾へ。値が1つも無ければ行は現行とバイト単位で同一になる。
  logger(`${fields.join(' ')}${degradeLogFields(degradeLog)}${affinityLogFields(affinityLog)}${observationLogFields(observationLog, affinityLog)}`);
}

function syntheticUpstreamErrorResponse(error) {
  const statusCode = isUpstreamTimeout(error) ? 504 : 502;
  const type = isUpstreamTimeout(error) ? 'upstream_timeout' : 'upstream_error';
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      type: 'error',
      error: {
        type,
        message: error.message,
      },
    })),
  };
}

function sendCurrentQuotaUnavailableResponse({
  req,
  res,
  accountManager,
  logger,
  modelFamily = null,
  exhaustionMapper = null,
  affinityLog = null,
}) {
  let account = accountManager.getCurrentAccount();
  // Use the modelFamily-aware reason so a non-matching-family request never
  // gets handed a misleading scoped claim (e.g. `seven_day_fable`) when it
  // was really blocked by an unrelated common-quota window.
  let reason = accountManager.unavailableReasonForModelFamily(account, modelFamily);
  if (!isUnifiedQuotaExhaustion(reason)) return false;

  // 固定セッションは `selectBestExhaustedFallback` を通さない。
  // これは `switchTo` / `switchToCandidate` とは別の第3の `currentIndex` 代入経路であり、
  // `fallback-switch` イベントも積む。読み取りだけの `bestExhaustedFallbackCandidate` で
  // 同じ口座を選ぶので、応答の中身（合成 429 の account / window / reset）は変わらない。
  const shortestResetAccount = affinityLog?.pinned
    ? (accountManager.bestExhaustedFallbackCandidate({ modelFamily })?.account || null)
    : accountManager.selectBestExhaustedFallback({ trigger: 'request', modelFamily });
  if (shortestResetAccount) {
    account = shortestResetAccount;
    reason = accountManager.exhaustedReasonForModelFamily(account, modelFamily);
    if (!isUnifiedQuotaExhaustion(reason)) return false;
  }

  const response = syntheticQuotaExhaustedResponse(account, reason, {
    resumeAt: accountManager.earliestUsableAt(modelFamily),
  });
  // P-a: 合成した 429 を書き出す唯一の位置。写像はログより先に決める。
  // ログ行の status は実際に返した値（529 / 403）にし、写像前の 429 は同じ行の
  // upstreamStatus / mappedFrom として残す。
  const mapped = exhaustionMapper
    ? exhaustionMapper(response, { mapPath: 'a', headersSent: res.headersSent })
    : response;
  recordProxyRequest({
    accountManager,
    logger,
    affinityLog,
    account,
    method: req.method,
    path: new URL(req.url, 'http://claude-rotator.local').pathname,
    statusCode: response.statusCode,
    outcome: 'quota-exhausted-local',
    durationMs: 0,
    degradeLog: mapped?.degradeLog || null,
  });
  sendBufferedResponse(res, mapped);
  return true;
}

// `resumeAt` (ms) is when the first account is usable again for this request's
// model; the unified reset and the message carry it, never shortened or
// lengthened by the named window's own reset, which only its window header
// keeps. Unknown, the response offers no resume time at all, like prepare-resume:
// not even the window's own reset header, since Claude Code can show a window
// header carrying both a usage figure and a reset as that window's reset time.
// When the two differ, the message names no window, since the time is not
// that window's.
function syntheticQuotaExhaustedResponse(account, reason, { resumeAt = null } = {}) {
  const windowHeader = quotaWindowHeader(reason.window);
  const claim = reason.claim || quotaRepresentativeClaim(reason.window);
  const windowResetSeconds = quotaResetSeconds(reason.resetAt);
  const windowResetMs = Date.parse(reason.resetAt || '');
  const retryAt = Number.isFinite(resumeAt) ? new Date(resumeAt).toISOString() : null;
  const ownReset = retryAt != null && Date.parse(retryAt) === windowResetMs;
  const resetSeconds = quotaResetSeconds(retryAt);
  const headers = {
    'content-type': 'application/json',
    'x-claude-rotator-account': account?.id || '',
    'x-claude-rotator-quota-window': reason.window || '',
  };
  // A five-hour rejection hold (only while that window is off) is answered as
  // a plain rejection: no claim and no window headers name the five-hour window.
  if (claim || reason.quotaRejected === true) headers['anthropic-ratelimit-unified-status'] = 'rejected';
  if (claim) headers['anthropic-ratelimit-unified-representative-claim'] = claim;
  if (resetSeconds) headers['anthropic-ratelimit-unified-reset'] = resetSeconds;
  if (windowHeader) {
    headers[`anthropic-ratelimit-unified-${windowHeader}-utilization`] = String(reason.utilization ?? 1);
    if (windowResetSeconds && retryAt != null) headers[`anthropic-ratelimit-unified-${windowHeader}-reset`] = windowResetSeconds;
  }

  const retryReason = ownReset || retryAt == null ? { ...reason, resetAt: retryAt } : { ...reason, window: null, resetAt: retryAt };
  const rotatorMessage = ownReset || retryAt == null
    ? quotaExhaustedRotatorMessage(account, retryReason)
    : quotaExhaustedRotatorMessage(account, reason)
      .replace(/ No available rotation target\.$/, ` No account is usable before ${retryAt}.`);
  return {
    statusCode: 429,
    headers,
    body: Buffer.from(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: quotaExhaustedOfficialMessage(retryReason),
        details: {
          source: 'claude-rotator',
          account: account?.id || null,
          account_name: account?.name || null,
          window: reason.window,
          utilization: reason.utilization,
          reset_at: retryAt || null,
          rotator_message: rotatorMessage,
        },
      },
    })),
  };
}

function quotaWindowHeader(window) {
  if (window === '5h') return '5h';
  if (window === '7d') return '7d';
  return null;
}

function quotaRepresentativeClaim(window) {
  if (window === '5h') return 'five_hour';
  if (window === '7d') return 'seven_day';
  return null;
}

function quotaResetSeconds(resetAt) {
  const parsed = Date.parse(resetAt);
  if (!Number.isFinite(parsed)) return null;
  return String(Math.floor(parsed / 1000));
}

function quotaExhaustedOfficialMessage(reason) {
  const limit = reason.window === '5h'
    ? 'session limit'
    : reason.window === '7d'
      ? 'weekly limit'
      : String(reason.window || '').startsWith('7d ')
        ? `${reason.window.slice(3)} weekly limit`
        : 'usage limit';
  const reset = reason.resetAt ? ` · resets ${formatClaudeResetTime(reason.window, reason.resetAt)}` : '';
  return `You've hit your ${limit}${reset}`;
}

function quotaExhaustedRotatorMessage(account, reason) {
  const reset = reason.resetAt ? ` Resets at ${reason.resetAt}.` : '';
  const window = reason.window ? `${reason.window} ` : '';
  return `Claude ${window}usage limit exhausted for ${account?.name || account?.id || 'current account'}.${reset} No available rotation target.`;
}

function formatClaudeResetTime(window, resetAt) {
  const parsed = Date.parse(resetAt);
  if (!Number.isFinite(parsed)) return resetAt;
  const date = new Date(parsed);
  const time = formatTwelveHourTime(date);
  if (window === '7d' || String(window || '').startsWith('7d ')) {
    const month = date.toLocaleString('en-US', { month: 'short' });
    return `${month} ${date.getDate()} at ${time}`;
  }
  return time;
}

function formatTwelveHourTime(date) {
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const hour = hours % 12 || 12;
  const suffix = hours < 12 ? 'am' : 'pm';
  if (minutes === 0) return `${hour}${suffix}`;
  return `${hour}:${String(minutes).padStart(2, '0')}${suffix}`;
}

function sendBufferedResponse(res, response) {
  const headers = {};
  for (const [key, value] of Object.entries(response.headers || {})) {
    if (!HOP_HEADERS.has(key.toLowerCase())) headers[key] = value;
  }
  res.writeHead(response.statusCode || 502, headers);
  res.end(response.body || Buffer.alloc(0));
}

/**
 * 解析済みの観測を口座の集計へ足す。
 *
 * **読めた要求だけを数える。** `parse` が `ok` 以外（解けない符号化・大きすぎる本文・
 * 解析不能・usage 無し）のときは口座の状態を一切動かさない。読めなかった件数は
 * `server.log` の `usageParse=` の分布から数える。
 *
 * 旧 `extractUsage()` は `content-encoding` を見ずに圧縮されたバイト列を UTF-8 として
 * 解釈していたため、例外も警告も出さないまま 0 件で終わっていた（本件の根本原因）。
 */
function applyUsageObservation(accountManager, accountId, observation) {
  if (observation?.parse !== 'ok') return;
  try {
    accountManager.updateUsage(accountId, {
      inputTokens: observation.inputTokens,
      outputTokens: observation.outputTokens,
      cacheReadTokens: observation.cacheReadTokens,
      cacheCreation1hTokens: observation.cacheCreation1hTokens,
      cacheCreation5mTokens: observation.cacheCreation5mTokens,
      // 1応答＝1件。旧実装はストリームで message_start と message_delta の2回数えていた。
      countRequest: true,
    });
  } catch {
    // 集計の失敗で応答を壊さない（旧実装の try/catch と同じ規律）。
  }
}

/**
 * `proxy` 行へ足す観測情報を組み立てる。
 *
 * 枠の使用率は `parseRateLimitHeaders()` をもう一度呼んで作る。`updateQuota()` が
 * `onResponse` で同じ解析をしているが、そちらは口座台帳を更新する副作用つきなので、
 * ログ用には副作用の無いこの関数を別に呼ぶ。reset はミリ秒で返るのでエポック秒へ直す。
 */
function buildObservationLog({
  req,
  body,
  observation,
  upstreamResponse,
  observability,
  requestEffort = null,
  headersMs = null,
  // false leaves the five-hour fields out of the line (see observationLogFields).
  fiveHourWindow = true,
}) {
  const quota = parseRateLimitHeaders(upstreamResponse.headers);
  // ログのセッション鍵は既定でヘッダから取り、設定で許可されたときだけ本文も使う。
  const sessionSource = observability.requestLog.sessionFromBody ? body : null;
  return {
    model: observation?.model ?? null,
    // 生のセッション id は出さない。出すのは sha256 の先頭 12 桁だけ。
    sid: observationSidHash(observationSessionKeyFrom(req, sessionSource)),
    inputTokens: observation?.inputTokens ?? 0,
    outputTokens: observation?.outputTokens ?? 0,
    cacheReadTokens: observation?.cacheReadTokens ?? 0,
    cacheCreationTokens: observation?.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: observation?.cacheCreation1hTokens ?? 0,
    cacheCreation5mTokens: observation?.cacheCreation5mTokens ?? 0,
    quota: {
      unified5h: quota.unified5h,
      unified5hReset: epochSeconds(quota.unified5hReset),
      unified7d: quota.unified7d,
      unified7dReset: epochSeconds(quota.unified7dReset),
    },
    encoding: observation?.encoding ?? null,
    parse: observation?.parse ?? 'no-usage',
    // 猶予（usage-limit grace）の観測。ヘッダが無い応答では g5h/g7d とも null になり、
    // observationLogFields は何も足さない（行は現行とバイト同一）。
    grace: {
      g5h: finiteHeaderNumber(upstreamResponse.headers['anthropic-ratelimit-unified-grace-5h-utilization']),
      g7d: finiteHeaderNumber(upstreamResponse.headers['anthropic-ratelimit-unified-grace-7d-utilization']),
      ustat: headerValue(upstreamResponse.headers['anthropic-ratelimit-unified-status']),
      ovs: headerValue(upstreamResponse.headers['anthropic-ratelimit-unified-overage-status']),
      ovu: headerValue(upstreamResponse.headers['anthropic-ratelimit-unified-overage-in-use']),
    },
    requestClass: requestClassFromHeader(req.headers?.['x-claude-code-request-class']),
    // クライアントが送った見出しで数える（OAuth の口座で上流へ足す値は含めない）。
    clientVersion: clientVersionFromUserAgent(req.headers?.['user-agent']),
    betaDigest: betaHeaderDigest(req.headers?.['anthropic-beta']),
    // 本文の深さは口座選びと同じ1回の解析で取った値。ここで本文を読み直さない。
    effort: requestEffort?.effort ?? null,
    effortMsg: requestEffort?.effortMsg ?? null,
    headersMs,
    ...(fiveHourWindow ? {} : { fiveHourWindow: false }),
  };
}

function epochSeconds(milliseconds) {
  return typeof milliseconds === 'number' && Number.isFinite(milliseconds)
    ? Math.floor(milliseconds / 1000)
    : null;
}

function normalizeMaxRequestBodyBytes(value, logger = null) {
  if (value === undefined) return DEFAULT_MAX_REQUEST_BODY_BYTES;
  if (Number.isSafeInteger(value) && value > 0) return value;
  logger?.(
    `${new Date().toISOString()} config-warning proxy.maxRequestBodyBytes=${JSON.stringify(value) ?? String(value)} `
    + `is not a positive integer; using default ${DEFAULT_MAX_REQUEST_BODY_BYTES}`,
  );
  return DEFAULT_MAX_REQUEST_BODY_BYTES;
}

/**
 * 受信本文を読む。`maxBytes` を超えた時点で読み込みを打ち切り、
 * `code === 'REQUEST_BODY_TOO_LARGE'` の例外で reject する。
 *
 * `for await` で読んで途中で抜けると要求（＝ソケット）が破棄され 413 を返せないので、
 * 超過時は `data` の購読を外して一時停止するだけにする。残りの本文は
 * `sendRequestTooLarge` が上限付きで読み捨てる。
 *
 * @param {import('node:http').IncomingMessage} req 受信要求。
 * @param {number} [maxBytes] 本文の上限（バイト）。
 * @returns {Promise<Buffer>} 本文。
 */
export function readRequestBody(req, maxBytes = DEFAULT_MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause?.();
      reject(requestBodyTooLargeError(maxBytes));
      return;
    }
    // 読み終えた後に呼ばれた場合（旧実装の `for await` と同じく空を返す）。
    if (req.readableEnded) {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks = [];
    let received = 0;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const onData = chunk => {
      received += chunk.length;
      if (received > maxBytes) {
        cleanup();
        chunks.length = 0;
        req.pause();
        reject(requestBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    // 本文の途中で相手が切断した場合（`end` の前に `close`）。
    const onClose = () => {
      cleanup();
      const error = new Error('Request body aborted');
      error.code = 'ECONNRESET';
      reject(error);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function requestBodyTooLargeError(limitBytes) {
  const error = new Error(`Request body exceeds ${limitBytes} bytes`);
  error.code = REQUEST_BODY_TOO_LARGE;
  error.limitBytes = limitBytes;
  return error;
}

function requestAfterTooLargeError() {
  const error = new Error('Request arrived on a connection that was answered with 413');
  error.code = REQUEST_AFTER_TOO_LARGE;
  return error;
}

const REQUEST_TOO_LARGE_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'request_too_large', message: 'Request exceeds the maximum allowed number of bytes.' },
});

/**
 * 413 `request_too_large`（Anthropic API が同じ状況で返す形）を返す。
 *
 * 応答（ヘッダと本文）は先に書くが、`end()` は残りの本文を読み捨て終えてから呼ぶ。
 * `Connection: close` の応答を end すると Node はソケットを閉じるので、クライアントが
 * まだ送信中だと RST になり、受け取るはずの 413 が捨てられるためである。
 * 読み捨ては `maxBytes`・`timeoutMs` のどちらかを超えた時点で打ち切り、接続を破棄する。
 */
function sendRequestTooLarge(req, res, {
  maxBytes = DEFAULT_REQUEST_BODY_DRAIN.maxBytes,
  timeoutMs = DEFAULT_REQUEST_BODY_DRAIN.timeoutMs,
  logger = null,
} = {}) {
  res.writeHead(413, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(REQUEST_TOO_LARGE_BODY),
    Connection: 'close',
  });
  res.write(REQUEST_TOO_LARGE_BODY);
  if (req.readableEnded || req.destroyed) {
    res.end();
    return;
  }
  let discarded = 0;
  let timer = null;
  const cleanup = () => {
    clearTimeout(timer);
    req.off('data', onData);
    req.off('end', onEnd);
    req.off('error', onGone);
    req.off('close', onGone);
  };
  const abort = reason => {
    cleanup();
    logger?.(
      `${new Date().toISOString()} request-body-drain aborted reason=${reason} `
      + `path=${safeRequestPath(req.url)} discardedBytes=${discarded}`,
    );
    res.end();
    req.socket?.destroy();
  };
  const onData = chunk => {
    discarded += chunk.length;
    if (discarded > maxBytes) abort('bytes');
  };
  const onEnd = () => {
    cleanup();
    res.end();
  };
  const onGone = () => cleanup();
  timer = setTimeout(() => abort('timeout'), timeoutMs);
  timer.unref?.();
  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', onGone);
  req.on('close', onGone);
  req.resume();
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// 要求の道の読みが口座のロックを待ち切れなかったときの 429。claude-rotator 自身の応答で、
// 口座の枠の上限ではないので、ratelimit の見出しも口座の id も載せず、degradeMapping の写像にも通さない。
function sendSecretLockBusy(res) {
  res.writeHead(429, {
    'Content-Type': 'application/json',
    'Retry-After': String(SECRET_LOCK_BUSY_RETRY_AFTER_SECONDS),
  });
  res.end(JSON.stringify({
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: "claude-rotator timed out waiting for this account's local lock; retry shortly.",
    },
  }));
}

/**
 * P-d（sendUnavailableAccounts）で写像が起きたときの proxy ログ行。
 * この経路は c0f79d4 の時点から proxy 行を1行も持たず、写像の痕跡がどこにも残らなかった
 * （degradeLog が捨てられていた）。行の形・フィールドの順序は writeProxyLog のまま使い、
 * mapPath=d と rotatorReason は既存の追記位置（末尾）へ載る。台帳
 * （accountManager.recordProxyRequest）は経由しないのでイベントは増えず、写像しなかった
 * 要求と degradeMapping を書いていない構成では1行も増えない。
 */
function logMappedUnavailableAccounts({
  logger, req, accountManager, account, mapped, affinityLog = null,
}) {
  if (!logger || !req || !mapped?.degradeLog?.mapReason) return;
  writeProxyLog(logger, {
    // 時刻は他の proxy 行（accountManager.recordProxyRequest）とまったく同じ
    // 出所、すなわち注入された時計から取る。ここだけ実時計を読むと、時刻を固定した
    // 構成・テストでこの1行だけが別の時間軸で並ぶ。
    at: new Date(accountManager?.now?.() ?? Date.now()).toISOString(),
    account: account?.id || '-',
    method: req.method,
    path: new URL(req.url, 'http://claude-rotator.local').pathname,
    statusCode: mapped.statusCode,
    durationMs: 0,
    outcome: 'unavailable-accounts-local',
  }, mapped.degradeLog, affinityLog);
}

/**
 * P-d で写像した応答が名乗る理由。分類はこの1箇所だけで
 * 行い、503 分岐が使う述語 `isCredentialUnavailable` には触らない（status 画面と共有して
 * いるため）。
 *
 * 見るのは `getCurrentAccount()` が指す1口座ではなく**全口座**の `unavailableReason` である。
 * このヘッダの用途は「待てばよいのか、人を呼ぶのか」の機械判別なので、現在口座が枠切れでも
 * 別の口座が再ログイン待ちなら人を呼ぶ価値がある。優先順位は
 * credential_login_required ＞ credential_cooldown ＞ quota_exhausted。
 *
 * 語彙に包括値を置いていないのは、`isCredentialUnavailable` がこの2述語の和そのもの
 * （同ファイル `isCredentialUnavailable`）で、「資格情報起因だがどちらでもない」が構造上
 * あり得ないためである。
 */
function classifyUnavailableAccountsReason(accountManager) {
  const reasons = (accountManager?.accounts || [])
    .map(account => accountManager.unavailableReason(account));
  if (reasons.some(reason => isAuthExpiredReason(reason))) {
    return DEGRADE_REASON_CREDENTIAL_LOGIN_REQUIRED;
  }
  if (reasons.some(reason => isCredentialRefreshCooldown(reason))) {
    return DEGRADE_REASON_CREDENTIAL_COOLDOWN;
  }
  return DEGRADE_REASON_QUOTA_EXHAUSTED;
}

function sendUnavailableAccounts(res, accountManager = null, exhaustionMapper = null, {
  // 写像したときだけ proxy ログ行を1行出すための文脈。
  // 渡さなければ（既存の呼び出し形のままなら）行は1行も増えない。
  req = null,
  logger = null,
  affinityLog = null,
  modelFamily = null,
} = {}) {
  const current = accountManager?.getCurrentAccount();
  const reason = current ? accountManager.unavailableReason(current) : null;
  if (accountManager?.accounts.length > 0 && accountManager.accounts.every(
    account => accountManager.unavailableReason(account)?.type === 'oauth_organization_denied',
  )) {
    sendJson(res, 403, {
      type: 'error',
      error: {
        type: 'permission_error',
        message: OAUTH_ORGANIZATION_ACCESS_DENIED_MESSAGE,
        details: { error_code: 'oauth_not_allowed_for_organization' },
      },
    });
    return;
  }
  const body = {
    type: 'error',
    error: { type: 'rate_limit_error', message: 'All configured accounts are unavailable.' },
  };
  const optionalQuota = accountManager?.urgency?.mode === 'on' || accountManager?.planQuotaMode === 'on';
  const observationCandidates = optionalQuota
    ? accountManager.accounts.filter(account => accountManager.isAvailable(account, modelFamily)) : [];
  if (observationCandidates.some(account => !accountManager.canRecoverWeeklyQuota(account, modelFamily))) {
    if (sendQuotaRecoveryWait(res, accountManager, modelFamily)) return;
    sendJson(res, 503, {
      type: 'error',
      error: { type: 'api_error', message: 'Fresh weekly usage observations are not available for a usable account.' },
    });
    return;
  }
  const quotaCandidates = optionalQuota ? accountManager.accounts
    .filter(account => account.status !== 'error' && !accountManager.hasCredentialRefreshCooldown(account))
    .map(account => ({ account, reason: accountManager.exhaustedReasonForModelFamily(account, modelFamily) })) : [];
  const quotaOnly = quotaCandidates.length > 0 && quotaCandidates.every(candidate => isUnifiedQuotaExhaustion(candidate.reason));
  const quotaTarget = quotaOnly ? quotaCandidates.sort((a, b) =>
    (finiteQuotaReset(a.reason.resetAt) ?? Number.MAX_SAFE_INTEGER)
    - (finiteQuotaReset(b.reason.resetAt) ?? Number.MAX_SAFE_INTEGER))[0] : null;
  const quotaResponse = quotaTarget ? syntheticQuotaExhaustedResponse(quotaTarget.account, quotaTarget.reason, {
    resumeAt: accountManager.earliestUsableAt(modelFamily),
  }) : null;
  if (!quotaResponse && sendQuotaRecoveryWait(res, accountManager, modelFamily)) return;
  // P-d の写像入口。全滅時の終端は、稼働口座
  // ／固定先の個別 state（枯渇・認証失敗・資格情報 cooldown）に依らず必ずここを通す。
  // 資格情報分岐を先に置いていた頃は、同じ全滅台帳でも `getCurrentAccount()` が返す
  // 口座が認証失敗なら写像器を呼ばずに 503 を書いて return していたため、529 を
  // fallbackModel の発火条件にしている bridge 側で退避が働かなかった。
  // 分岐の順序だけを入れ替え、資格情報分岐は「写像へ渡す候補を作る」側へ寄せる。
  // 写像しないと決まったとき（台帳が全枯渇でない・degradeMapping 無効）は、下の 503 を
  // 現行のまま返す。述語 `isCredentialUnavailable` は status 画面（monitor.js の
  // `login expired` / `needs login`）と共有しているので触らない。
  // 写像後の 529 が「枠の枯渇」なのか「待てば回復する資格情報の
  // cooldown」なのか「人が再ログインするまで戻らない失効」なのかを名乗れるように、下の
  // 503 分岐と同じ述語（isAuthExpiredReason / isCredentialRefreshCooldown）で分類して
  // から写像器へ渡す。分類は既存のものを写すだけで、新しい語彙は作らない。
  const mapped = exhaustionMapper?.(quotaResponse || {
    statusCode: 429,
    headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
  }, {
    mapPath: 'd',
    headersSent: res.headersSent,
    reason: classifyUnavailableAccountsReason(accountManager),
  });
  if (mapped && mapped.statusCode !== 429) {
    logMappedUnavailableAccounts({
      logger, req, accountManager, account: current, mapped, affinityLog,
    });
    sendBufferedResponse(res, mapped);
    return;
  }
  if (quotaResponse) {
    sendBufferedResponse(res, quotaResponse);
    return;
  }
  if (isCredentialUnavailable(reason)) {
    const headers = { 'Content-Type': 'application/json' };
    const now = Date.now();
    const retryTimes = (accountManager?.accounts || [])
      .map(account => accountManager.unavailableReason(account))
      .flatMap(accountReason => [accountReason?.retryAt, accountReason?.resetAt])
      .map(recoveryAt => Date.parse(recoveryAt || ''))
      .filter(retryAt => Number.isFinite(retryAt) && retryAt > now);
    const retryAt = retryTimes.length > 0 ? Math.min(...retryTimes) : null;
    if (retryAt != null) {
      headers['Retry-After'] = String(Math.max(1, Math.ceil((retryAt - now) / 1000)));
    }
    res.writeHead(503, headers);
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'api_error',
        message: 'No usable OAuth credential is currently available.',
      },
    }));
    return;
  }
  sendJson(res, 429, body);
}

function finiteQuotaReset(value) {
  const timestamp = Date.parse(value || '');
  return Number.isFinite(timestamp) ? timestamp : null;
}

function shortErrorMessage(error) {
  const parts = [error?.message || error || 'unknown error'];
  const cause = error?.cause;
  if (cause) {
    const causeParts = [
      cause.name,
      cause.code,
      cause.message,
      cause.syscall,
      cause.address && cause.port ? `${cause.address}:${cause.port}` : cause.address,
    ].filter(Boolean);
    if (causeParts.length > 0) parts.push(`cause: ${causeParts.join(' ')}`);
  }
  return String(parts.join(' · ')).replace(/\s+/g, ' ').slice(0, 360);
}
