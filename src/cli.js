import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { text as readStdinText } from 'node:stream/consumers';
import { isDeepStrictEqual, promisify } from 'node:util';

import { AccountManager } from './account-manager.js';
import { CLAUDE_PROVIDER_OVERRIDE_ENV_VARS } from './claude-provider-env.js';
import { createAlertSender } from './alert-sender.js';
import { createAlertWatch, normalizeAlertSettings } from './alert-watch.js';
import { attachDriftWatch } from './drift-watch.js';
import {
  createDefaultConfig,
  DEFAULT_PORT,
  fiveHourWindowSetting,
  getConfigPath,
  loadConfig,
  loadOrCreateConfig,
  proxyBaseUrl,
  proxyListenHost,
  saveConfig,
} from './config.js';
import { createProxyServer, defaultTokenRefresher, isCanonicalFableModelId, isSessionViewReservedPath } from './proxy-server.js';
import { isFableScopeIdentity } from './quota.js';
import { createServerLogWriter } from './log-rotation.js';
import { normalizeObservability } from './usage-observation.js';
import { usageEventsDir } from './usage-events.js';
import {
  createSecretStore,
  duplicateRefreshTokenAccountIds,
} from './secret-store.js';
import { renderStatus } from './monitor.js';
import { currentClaudeCredentialReference, readCurrentClaudeCredentials } from './claude-credentials.js';
import { fetchProfile, isTokenExpiringSoon, refreshAccessToken } from './oauth.js';
import {
  createNativeClaudeRefresher,
  resolveNativeClaudeCommand,
} from './native-claude-refresher.js';
import {
  installLinuxNodeLauncher,
  installMacosLifecycle,
  installSettings,
  MACOS_LAUNCH_AGENT_LABEL,
  renderLaunchAgentPlist,
  renderServiceStartFailureMessage,
  renderSystemdUserService,
  removeInstallState,
  removeLinuxNodeLauncher,
  serviceGenerationForLaunchAgent,
  stableNodePath,
  uninstallMacosLifecycle,
  uninstallSettings,
} from './install.js';
import {
  assertMacosServiceLockHeld,
  MACOS_SERVICE_LOCK_MARKER_ENV,
  MACOS_SERVICE_LOCK_MARKER_VALUE,
  prepareMacosServiceLock,
  reconcileMacosMainService,
  stopMacosMainService,
} from './macos-service.js';
import {
  renderMacosWatchdogLaunchAgentPlist,
  renderMacosWatchdogScript,
} from './macos-watchdog.js';
import {
  appConfigDir,
  backupDir,
  claudeSettingsPath,
  installStatePath,
  macosServiceLockPath,
  macosWatchdogHelperPath,
  macosWatchdogMarkerPath,
  macosWatchdogPlistPath,
  runtimeStatePath,
  xdgConfigHome,
} from './paths.js';
import { readJsonFile, removeStaleTmpFiles, writeJsonFile, writeJsonFileDurable } from './json-file.js';
import { normalizeSessionAffinity } from './session-affinity.js';

const execFileAsync = promisify(execFile);
const CURRENT_ACCOUNT_ID = 'current';
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
// systemd の停止猶予（10秒）より短くし、強制終了までに余裕を残す。
const DEFAULT_SHUTDOWN_TOTAL_MS = 8_000;
const MACOS_HIDDEN_SERVICE_ACTION = '__macos-service-action';
const CLAUDE_LOGIN_OVERRIDE_ENV_VARS = Object.freeze([
  ...CLAUDE_PROVIDER_OVERRIDE_ENV_VARS,
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

export async function runCli(argv = [], deps = {}) {
  const write = deps.write || (text => process.stdout.write(text));
  const error = deps.error || (text => process.stderr.write(text));
  const command = argv[0] || 'help';
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;

  try {
    if (command === 'help' || command === '--help' || command === '-h') {
      write(helpText());
      return 0;
    }

    // The Codex section is read only through deps.readCodexSection, which only
    // bin/claude-rotator.js passes (src/codex-status-child.js). Without it no
    // codex-rotator config is looked for and no child process is started, and the
    // screen is byte-identical to the one without a Codex section.
    if (command === 'status') {
      const status = deps.readStatus ? await deps.readStatus() : await readStatus();
      const codex = deps.readCodexSection ? await deps.readCodexSection() : null;
      write(renderStatus(status, { codex }));
      return 0;
    }

    if (command === 'monitor') {
      const once = argv.includes('--once') || !process.stdout.isTTY;
      const codex = createMonitorCodexSection({ readCodexSection: deps.readCodexSection });
      const status = deps.readStatus ? await deps.readStatus() : await readStatus();
      write(renderStatus(status, { codex: await codex.first() }));
      if (!once) await monitorLoop({ write, readStatus: deps.readStatus || readStatus, codex });
      return 0;
    }

    if (command === 'server') {
      await runServer({ write });
      return 0;
    }

    // Seat swap is a separate mode, loaded only when asked for. It reads its
    // own explicit config and never the proxy's config.json.
    if (command === 'seat') {
      const { runSeatCli } = await import('./seat-swap-cli.js');
      return await (deps.runSeatCli || runSeatCli)(argv.slice(1), { env, write, error });
    }

    if (command === 'credential-swap' && argv[1] === 'refresh-supervisor') {
      const apply = argv.length === 5 && argv[4] === '--apply';
      if ((argv.length !== 4 && !apply) || argv[2] !== '--config' || !argv[3]) {
        error('Usage: claude-rotator credential-swap refresh-supervisor --config <path> [--apply]\n');
        return 1;
      }
      try {
        const supervisor = await import('./credential-swap-refresh-supervisor.js');
        const config = await (deps.loadRefreshSupervisorConfig || supervisor.loadRefreshSupervisorConfig)(argv[3]);
        const options = { config, apply };
        // Creating the launcher has no side effect; only an --apply pass that
        // decides start_resident calls it.
        if (config.launcher) options.launcher = (deps.createOrcaLauncher || supervisor.createOrcaLauncher)({ config });
        const report = await (deps.runRefreshSupervisor || supervisor.runRefreshSupervisor)(options);
        write(`${JSON.stringify(report, null, 2)}\n`);
        return 0;
      } catch (caught) {
        const { refreshSupervisorCliReason } = await import('./credential-swap-refresh-supervisor.js');
        error(`${refreshSupervisorCliReason(caught)}\n`);
        return 1;
      }
    }

    if (command === 'credential-swap') {
      if (argv.length !== 4 || argv[1] !== 'serve' || argv[2] !== '--config' || !argv[3]) {
        error('Usage: claude-rotator credential-swap serve --config <path>\n');
        return 1;
      }
      try {
        const serve = deps.serveCredentialSwap
          || (await import('./credential-swap.js')).serveCredentialSwap;
        await serve({ configPath: argv[3], write });
        return 0;
      } catch (caught) {
        const { credentialSwapStartupReason } = await import('./credential-swap-config.js');
        error(`${credentialSwapStartupReason(caught)}\n`);
        return 1;
      }
    }

    if (command === MACOS_HIDDEN_SERVICE_ACTION) {
      if (platform !== 'darwin') throw new Error('Internal macOS service action is macOS-only');
      assertMacosServiceLockHeld(env);
      const actionArgv = sanitizeMacosServiceActionArgv(argv.slice(1));
      if (actionArgv[0] === 'install') {
        await (deps.installAction || installCommand)({ argv: actionArgv, write, deps });
        return 0;
      }
      await (deps.uninstallAction || uninstallCommand)({ argv: actionArgv, write, error, deps });
      return 0;
    }

    if ((command === 'install' || command === 'uninstall') && platform === 'darwin') {
      return await (deps.runLockedMacosAction || runMacosCliActionWithLock)({
        argv: sanitizeMacosServiceActionArgv(argv),
        lockPath: macosServiceLockPath(env, deps.home || homedir()),
        nodePath: deps.execPath || process.execPath,
        cliPath: resolve(deps.cliPath || process.argv[1]),
        env,
        prepareLockImpl: deps.prepareLockImpl,
        spawnImpl: deps.spawnImpl,
      });
    }

    if (command === 'install') {
      await (deps.installAction || installCommand)({ argv, write, deps });
      return 0;
    }

    if (command === 'uninstall') {
      await (deps.uninstallAction || uninstallCommand)({ argv, write, error, deps });
      return 0;
    }

    if (command === 'accounts') {
      const config = await loadOrCreateConfig();
      for (const account of config.accounts) write(`${account.id}\t${account.name}\t${account.type}\n`);
      return 0;
    }

    if (command === 'switch') {
      const account = argv[1];
      if (!account) throw new Error('Usage: claude-rotator switch <account>');
      const status = await postJson('/internal/switch', { account });
      const config = await loadOrCreateConfig();
      config.activeAccount = status.currentAccount || account;
      await saveConfig(config);
      write(`Switched to ${account}\n`);
      return 0;
    }

    if (command === 'refresh-usage') {
      const result = await (deps.postJson || postJson)('/internal/refresh-usage', {});
      const total = result.accounts?.length || 0;
      const ok = (result.accounts || []).filter(account => account.ok).length;
      write(`Refreshed usage for ${ok}/${total} accounts\n`);
      for (const account of result.accounts || []) {
        if (!account.ok) write(`warning: ${account.account}: ${refreshUsageWarning(account)}\n`);
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'prepare-resume') {
      const result = await (deps.postJson || postJson)('/internal/prepare-resume', {
        refreshUsage: argv.includes('--refresh'),
      });
      if (argv.includes('--json')) {
        write(`${JSON.stringify(result)}\n`);
      } else {
        write(renderPrepareResume(result));
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'doctor') {
      return await doctorCommand({ write, deps });
    }

    if (command === 'login') {
      if (argValue(argv, '--json')) {
        await loginJsonCommand({ argv, write, deps });
        return 0;
      }
      if (!(await confirmEverydayLoginUse({ env, error, deps }))) return 1;
      await loginCurrentCommand({ argv, write, deps });
      return 0;
    }

    if (command === 'relogin') {
      const { runReloginCommand } = await import('./claude-relogin.js');
      return await (deps.runRelogin || runReloginCommand)(argv.slice(1), {
        ...deps,
        write,
        error,
        env,
        claudeLoginOverrideSource,
      });
    }

    if (command === 'use-current') {
      await useCurrentCommand({ argv, write, deps });
      return 0;
    }

    if (command === 'remove') {
      await removeCommand({ argv, write, deps });
      return 0;
    }

    if (command === 'import-current') {
      await importCurrentCommand({ argv, write, deps });
      return 0;
    }

    error(`Unknown command: ${command}\n\n${helpText()}`);
    return 1;
  } catch (caught) {
    error(`${caught.message}\n`);
    return 1;
  }
}

export async function runMacosCliActionWithLock({
  argv,
  lockPath,
  nodePath,
  cliPath,
  env = process.env,
  prepareLockImpl = prepareMacosServiceLock,
  spawnImpl = spawn,
}) {
  const safeArgv = sanitizeMacosServiceActionArgv(argv);
  await prepareLockImpl({ lockPath });
  let child;
  try {
    child = spawnImpl('/usr/bin/lockf', [
      '-k',
      lockPath,
      nodePath,
      cliPath,
      MACOS_HIDDEN_SERVICE_ACTION,
      ...safeArgv,
    ], {
      env: {
        ...env,
        [MACOS_SERVICE_LOCK_MARKER_ENV]: MACOS_SERVICE_LOCK_MARKER_VALUE,
      },
      stdio: 'inherit',
    });
  } catch {
    throw new Error('Could not start the locked macOS service action');
  }

  return new Promise((resolveChild, rejectChild) => {
    child.once('error', () => rejectChild(new Error('Could not start the locked macOS service action')));
    child.once('exit', (code, signal) => {
      if (Number.isInteger(code)) {
        resolveChild(code);
        return;
      }
      rejectChild(new Error(`Locked macOS service action ended by ${signal || 'unknown signal'}`));
    });
  });
}

function sanitizeMacosServiceActionArgv(argv) {
  const action = argv[0];
  const allowed = action === 'install'
    ? ['--no-start', '--force']
    : action === 'uninstall'
      ? ['--purge-secrets', '--force']
      : null;
  if (!allowed) throw new Error('Unknown internal macOS service action');
  const provided = argv.slice(1);
  if (provided.some(argument => !allowed.includes(argument))) {
    throw new Error('Invalid macOS service action arguments');
  }
  const selected = new Set(provided);
  return [action, ...allowed.filter(argument => selected.has(argument))];
}

function refreshUsageWarning(account) {
  if (account.error) return account.error;
  if (account.skipped === 'credential-refresh-cooldown') {
    return 'credential refresh cooldown is active';
  }
  if (account.skipped) return `skipped: ${account.skipped}`;
  return 'unknown refresh error';
}

/**
 * server.log の writer へ渡す引数を作る。
 *
 * `logMaxBytes` は `POST /internal/reload` では効かない。`createServerLogWriter()` は
 * 起動時に fd を開くので、変更には再起動が必要である（README に明記）。
 *
 * @param {object} config `loadOrCreateConfig()` の戻り値。
 * @param {string} logPath server.log の絶対パス。
 */
export function serverLogWriterOptions(config, logPath) {
  return { logPath, maxBytes: normalizeObservability(config?.observability).logMaxBytes };
}

export function helpText() {
  return `Usage:
  claude-rotator install [--no-start] [--force]
  claude-rotator uninstall [--purge-secrets] [--force]
  claude-rotator server
  claude-rotator credential-swap serve --config <path>
  claude-rotator credential-swap refresh-supervisor --config <path> [--apply]
  claude-rotator seat status|import|switch|next|resolve|watch [--lane <id>] [--config <path>] [--apply]
  claude-rotator status
  claude-rotator monitor
  claude-rotator switch <account>
  claude-rotator refresh-usage
  claude-rotator prepare-resume [--json] [--refresh]
  claude-rotator accounts
  claude-rotator login [--id <id>] [--name <email>]          (registers a new account; to sign in to a registered account again, use relogin)
  claude-rotator relogin [<id>] [--check] [--force] [--verify-by-email] [--timeout <seconds>]
  claude-rotator login --id <id> --name <email> --json -             (read token JSON from stdin; keeps it out of argv)
  claude-rotator login --id <id> --name <email> --json <token-json>  (token appears in ps output and shell history)
  claude-rotator use-current [--name <email>] [--only]
  claude-rotator remove <account> [--keep-secret]
  claude-rotator import-current --id <id> --name <email>
  claude-rotator doctor
`;
}

function renderPrepareResume(result) {
  const account = result.accountName || result.account || '(none)';
  if (result.action === 'ready') {
    const switched = result.switched ? ' (switched)' : '';
    return `Resume target ready: ${account}${switched}\n`;
  }
  if (result.action === 'wait') {
    const wait = result.waitMs == null ? '' : ` in ${Math.ceil(result.waitMs / 60000)}m`;
    const switched = result.switched ? ' (switched)' : '';
    return `Resume target: ${account}${switched}; wait until ${result.resumeAt}${wait}\n`;
  }
  return `No resume target available: ${result.reason || 'unknown'}\n`;
}

async function runServer({ write }) {
  const configPath = getConfigPath();
  const config = await loadOrCreateConfig(configPath);
  const listenHost = proxyListenHost(config);
  const loginOverride = await localClaudeLoginOverrideSource();
  const credentialOwnership = credentialOwnershipConfiguration(config.accounts, loginOverride);
  if (ensureCredentialRevisions(config)) await saveConfig(config);
  // Built before the AccountManager so that every account switch — including
  // one that happens while the server is still coming up — reaches the log.
  const logPath = join(dirname(configPath), 'server.log');
  const logWriter = process.stdout.isTTY ? null : createServerLogWriter(serverLogWriterOptions(config, logPath));
  const baseLogger = line => {
    if (logWriter) logWriter.write(line);
    else write(`${line}\n`);
  };
  // 行はまずログへ書き、下でつないだ後は drift の見張り（proxy 行を読む）へも渡す。
  // server 全体で使う logger はこれ1つ。
  const driftLink = attachDriftWatch({ baseLogger });
  const logger = driftLink.logger;
  // The five-hour window is off unless the configuration says exactly
  // `enabled: true`. The ledger and the proxy are on when told nothing, so the
  // setting is passed to both explicitly, here and on every reload.
  const readFiveHourWindow = nextConfig => fiveHourWindowSetting(nextConfig?.fiveHourWindow, {
    onInvalid: () => logger('five-hour-window warning=invalid-enabled enabled=false'),
  });
  const secretStore = createSecretStore();
  const accountManager = new AccountManager({
    accounts: config.accounts,
    switchThreshold: config.switchThreshold,
    currentAccountId: config.activeAccount,
    rotationPolicy: config.rotationPolicy,
    accountUrgency: config.accountUrgency,
    planQuota: config.planQuota,
    fiveHourWindow: readFiveHourWindow(config),
    logger,
    // 切替履歴（`events`）を保存・復元し上限50件を適用するかどうか。
    // **復元は下の `restoreRuntimeState` で起きるので、その前に決めておく
    // 必要がある**——createProxyServer が同じ値を入れ直すのは reload のためである。
    // 台帳へ渡すのは真偽値1つだけで、mode 文字列も表も渡さない。
    eventHistory: normalizeSessionAffinity(config.sessionAffinity).mode !== 'off',
  });
  const statePath = runtimeStatePath();
  // 以前のプロセスが rename 前に止められて残した runtime-state の一時ファイルを片付ける。
  // 起動時に1回だけ。失敗しても起動は止めない（1行ログのみ）。
  await cleanupStaleRuntimeStateTmpFiles(statePath, { logger });
  // 台帳を先に復元し、その戻り値（資格情報が別物になった口座 ID）を createProxyServer へ
  // 渡す。sticky の表はそこで、口座台帳の復元が終わった後に読み戻される。
  const { savedState, credentialChangedAccountIds } = await restoreRuntimeState(
    statePath,
    accountManager,
    { onSkipped: message => write(`runtime state restore skipped: ${message}\n`) },
  );
  // 知らせの見張り。実物の送り手（osascript と受け口への POST）を渡すのはここだけである。
  // `alerts` の節が無くても見張りは作り、そのときは何もしない（タイマー・ログ・状態の節も無い）。
  // 再読込（ログインのたび）で節を足せば、その時から効く。
  // ログインの期限の知らせで送った段は、設定のフォルダの alert-expiry.json に覚える（drift-watch.json と同じ置き方）。
  const alertExpiryPath = join(dirname(configPath), 'alert-expiry.json');
  const alertWatch = createAlertWatch({
    accountManager,
    // 送り手は Promise を返す execFile を前提にしている。
    sender: createAlertSender({ execFile: execFileAsync, fetchImpl: fetch }),
    settings: normalizeAlertSettings(config.alerts),
    loadSettings: () => loadConfig().then(nextConfig => nextConfig?.alerts),
    logger,
    readExpiryState: () => readJsonFile(alertExpiryPath, null),
    writeExpiryState: state => writeJsonFile(alertExpiryPath, state),
  });
  // 版・モデル・キャッシュの変化の見張り。起動のときに `alerts` の節が有効なときだけ作る。
  // 知らせは alertWatch の口から出し、状態は設定のフォルダの drift-watch.json に置く。
  const driftStatePath = join(dirname(configPath), 'drift-watch.json');
  driftLink.connect({
    enabled: normalizeAlertSettings(config.alerts).enabled,
    alertWatch,
    accountManager,
    isListedModel: isCanonicalFableModelId,
    isListedScope: isFableScopeIdentity,
    readState: () => readJsonFile(driftStatePath, null),
    writeState: state => writeJsonFile(driftStatePath, state),
  });
  const sessionViewReservedPaths = [configPath, statePath, logPath, alertExpiryPath, driftStatePath].map(path => resolve(path));
  await cleanupStaleSessionViewTmpFiles(config.sessionAffinity, sessionViewReservedPaths, { logger });
  const server = createProxyServer({
    accountManager,
    secretStore,
    config,
    credentialAccountsReader: async () => (await loadOrCreateConfig()).accounts,
    allowLiveClaudeCodeCredentials: credentialOwnership.allowLiveClaudeCodeCredentials,
    reloadAccounts: async () => {
      const nextAccounts = (await loadOrCreateConfig()).accounts;
      const nextLoginOverride = await localClaudeLoginOverrideSource();
      return credentialOwnershipConfiguration(nextAccounts, nextLoginOverride, {
        deferValidationError: true,
      });
    },
    reloadOpenAiBridge: () => loadConfig().then(nextConfig => nextConfig?.openaiBridge),
    reloadSessionAffinity: () => loadConfig().then(nextConfig => nextConfig?.sessionAffinity),
    reloadAccountUrgency: () => loadConfig().then(nextConfig => nextConfig?.accountUrgency),
    reloadPlanQuota: () => loadConfig().then(nextConfig => nextConfig?.planQuota),
    reloadFableQuotaCompat: () => loadConfig().then(nextConfig => nextConfig?.fableQuotaCompat),
    reloadFiveHourWindow: () => loadConfig().then(readFiveHourWindow),
    // logMaxBytes だけは reload では効かない（fd は起動時に開くため。README に明記）。
    reloadObservability: () => loadConfig().then(nextConfig => nextConfig?.observability),
    reloadUnattributedRateLimitCap: () => loadConfig().then(nextConfig => nextConfig?.unattributedRateLimitCap),
    logger,
    savedState,
    credentialChangedAccountIds,
    stateWriter: createRuntimeStateWriter(statePath),
    sessionViewWriter: writeSessionViewFile,
    sessionViewReservedPaths,
    serviceGeneration: process.env.CLAUDE_ROTATOR_SERVICE_GENERATION || null,
    // 普段のログインを直接参照するときに読む置き場。health が返すだけの固定値。
    credentialReference: currentClaudeCredentialReference({ env: process.env, home: homedir() }),
    // 要求ごとの使用量イベント（日付ごとの usage-events-YYYYMMDD.jsonl）。既定 ~/.config/claude-rotator/usage-events/、
    // CLAUDE_ROTATOR_USAGE_EVENTS_DIR で上書きできる。
    usageEventsDir: usageEventsDir(),
    alertWatch,
  });
  await new Promise(resolve => server.listen(
    config.proxy?.port || DEFAULT_PORT,
    listenHost,
    resolve,
  ));
  write(`claude-rotator listening on ${proxyBaseUrl(config)}\n`);
  // alertWatch を始めた後に drift の見張りを始める（つないでいないときは alertWatch だけ）。
  driftLink.start();
  try {
    await waitForShutdown(server);
  } finally {
    // 見張りを先に止める（drift の状態を書いた後に alertWatch を止め、送り直しの待ちも止まる）。
    // ログを閉じた後に行を書かせない。
    await driftLink.stop();
    logWriter?.close();
  }
}

export async function writeSessionViewFile(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeJsonFile(path, value);
}

export async function cleanupStaleSessionViewTmpFiles(settings, reservedPaths, { logger = null, ...options } = {}) {
  const { mode, viewFile } = normalizeSessionAffinity(settings);
  if (mode === 'off' || viewFile === null || isSessionViewReservedPath(viewFile, reservedPaths)) return;
  let cleanupFailed;
  try {
    const { failed } = await removeStaleTmpFiles(viewFile, options);
    cleanupFailed = failed.length > 0;
  } catch {
    cleanupFailed = true;
  }
  if (cleanupFailed) {
    try { logger?.('session_view_file result=cleanup-failed'); } catch {}
  }
}

/**
 * `runtime-state.json` の書き込み口。
 *
 * `writeJsonFile` は `writeFile` → `rename` だけで `fsync` を1回も呼ばないため、電源断・
 * カーネルパニックでは直前の書き込みがまるごと失われる。バインド表は「再起動をまたいで
 * 上流のキャッシュを救う」ことが存在理由なので、失われれば機能そのものが無効になる。
 * `writeJsonFileDurable` は tmp を `wx` で作り、`fsync` してから `rename` し、親ディレクトリ
 * まで同期する。口座台帳の永続化も同じ口を共有しているので、そちらも同時に durable になる。
 *
 * @param {string} statePath `runtime-state.json` の絶対パス。
 * @returns {(state: object) => Promise<void>} `createProxyServer` へ渡す `stateWriter`。
 */
export function createRuntimeStateWriter(statePath) {
  return state => writeJsonFileDurable(statePath, state);
}

/**
 * 起動時に1回だけ呼ぶ、`runtime-state.json` の残留一時ファイルの片付け。
 *
 * 持ち主のプロセスが消えて（ESRCH）一定時間（既定10分）より古い通常ファイルだけを消す
 * （条件の詳細は `removeStaleTmpFiles`）。**例外を投げない**——片付けは起動の前提ではないので、
 * どんな失敗も1行ログにして返る。消すものが無ければ何も書かない。
 *
 * **前提: 設定ディレクトリを異なる PID 名前空間の間で共有しない**（ホストとコンテナで bind mount
 * する等）。共有すると、相手側で生存中の書き手も `kill(pid, 0)` が ESRCH になり、長く止まった
 * 書き込み途中の一時ファイルを消し得る。そうした構成では環境変数
 * `CLAUDE_ROTATOR_RUNTIME_TMP_CLEANUP=off`（`0`・`false` も可）で片付けを無効にする。
 *
 * @param {string} statePath `runtime-state.json` の絶対パス。
 * @param {{logger?: ((line: string) => void)|null, env?: NodeJS.ProcessEnv} & object} [options]
 *   残りは `removeStaleTmpFiles` へ渡す。
 * @returns {Promise<void>}
 */
export async function cleanupStaleRuntimeStateTmpFiles(statePath, { logger = null, env = process.env, ...options } = {}) {
  const switchValue = String(env.CLAUDE_ROTATOR_RUNTIME_TMP_CLEANUP ?? '').trim().toLowerCase();
  if (['off', '0', 'false'].includes(switchValue)) {
    logger?.('runtime state temp cleanup skipped: disabled by CLAUDE_ROTATOR_RUNTIME_TMP_CLEANUP');
    return;
  }
  try {
    const { removed, failed } = await removeStaleTmpFiles(statePath, options);
    if (removed.length === 0 && failed.length === 0) return;
    const failedNote = failed.length > 0 ? `, ${failed.length} could not be removed` : '';
    logger?.(`runtime state temp cleanup: removed ${removed.length} stale temp file(s)${failedNote}`);
  } catch (error) {
    logger?.(`runtime state temp cleanup failed: ${shortErrorMessage(error)}`);
  }
}

/**
 * 起動時の runtime-state 復元。
 *
 * **順序が仕様である。** `restoreState` を先に呼び、その戻り値（`credentialIdentityChanged`
 * と判定した口座 ID の一覧）を受け取ってから sticky の表を読み戻す。逆順にすると、台帳の
 * quota・status が初期化される前に口座の実在を判定してしまい、資格情報が別物になった口座
 * へのバインドがそのまま残る。
 *
 * 読み取りに失敗しても起動は必ず成功させる。その場合は「保存状態なし」として扱う。
 *
 * @param {string} statePath `runtime-state.json` の絶対パス。
 * @param {{restoreState: (state: object) => string[]}} accountManager 口座台帳。
 * @param {{readJson?: Function, onSkipped?: ((message: string) => void)|null}} [options]
 * @returns {Promise<{savedState: object|null, credentialChangedAccountIds: string[]}>}
 */
export async function restoreRuntimeState(statePath, accountManager, {
  readJson = readJsonFile,
  onSkipped = null,
} = {}) {
  const savedState = await readJson(statePath, null).catch(error => {
    onSkipped?.(shortErrorMessage(error));
    return null;
  });
  const credentialChangedAccountIds = savedState
    ? accountManager.restoreState(savedState)
    : [];
  return { savedState, credentialChangedAccountIds };
}

export function assertGatewayCompatibleAccounts(accounts = []) {
  if (accounts.some(account => (
    account.id === CURRENT_ACCOUNT_ID
    || account.credentialSource === 'claude-code-current'
  ))) {
    throw new Error(
      'Gateway authentication cannot be installed while a live current account is configured. Run claude-rotator remove current first, then claude auth login --claudeai and claude-rotator login before installing.',
    );
  }
}

export function credentialOwnershipConfiguration(
  accounts,
  loginOverride,
  { deferValidationError = false } = {},
) {
  const result = {
    accounts,
    allowLiveClaudeCodeCredentials: !loginOverride,
  };
  try {
    assertAnthropicGatewayProviderCompatible(loginOverride);
    if (loginOverride) assertGatewayCompatibleAccounts(accounts);
    return result;
  } catch (validationError) {
    if (!deferValidationError) throw validationError;
    return { ...result, validationError };
  }
}

export function assertAnthropicGatewayProviderCompatible(source) {
  if (CLAUDE_PROVIDER_OVERRIDE_ENV_VARS.includes(source)) {
    throw new Error(
      `${source} selects a provider protocol that is incompatible with the Anthropic-compatible claude-rotator gateway. Remove it before installing or starting claude-rotator.`,
    );
  }
}

export function claudeLoginOverrideSource(settings = {}, env = {}) {
  const settingsEnv = settings.env || {};
  for (const name of CLAUDE_LOGIN_OVERRIDE_ENV_VARS) {
    const value = Object.prototype.hasOwnProperty.call(settingsEnv, name)
      ? settingsEnv[name]
      : env[name];
    if (value != null && String(value) !== '') return name;
  }
  if (settings.apiKeyHelper != null && String(settings.apiKeyHelper) !== '') {
    return 'apiKeyHelper';
  }
  return null;
}

async function localClaudeLoginOverrideSource() {
  const home = homedir();
  const settings = await readJsonFile(claudeSettingsPath(home), {});
  return claudeLoginOverrideSource(settings, process.env);
}

export function ensureCredentialRevisions(config, {
  createRevision = randomUUID,
} = {}) {
  let changed = false;
  config.accounts = (config.accounts || []).map(account => {
    if (typeof account.credentialRevision === 'string' && account.credentialRevision.length > 0) {
      return account;
    }
    changed = true;
    return { ...account, credentialRevision: createRevision() };
  });
  return changed;
}

export function waitForShutdown(server, {
  signals = process,
  exit = code => process.exit(code),
  timeoutMs = DEFAULT_SHUTDOWN_GRACE_MS,
  totalTimeoutMs = DEFAULT_SHUTDOWN_TOTAL_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let controller;
    let totalTimer;
    const forceExit = code => {
      if (controller.signal.aborted) return;
      clearTimeout(totalTimer);
      controller.abort();
      exit(code);
    };
    const shutdown = code => {
      if (controller) {
        forceExit(code);
        return;
      }
      controller = new AbortController();
      // サーバーを閉じた後の片付け中にも全体の期限を効かせる。
      totalTimer = setTimeout(() => forceExit(code), totalTimeoutMs);
      totalTimer.unref?.();
      shutdownServer(server, { timeoutMs, signal: controller.signal }).finally(() => {
        signals.removeListener('SIGINT', onInterrupt);
        signals.removeListener('SIGTERM', onTerminate);
      }).then(resolve, reject);
    };
    const onInterrupt = () => shutdown(130);
    const onTerminate = () => shutdown(143);
    signals.on('SIGINT', onInterrupt);
    signals.on('SIGTERM', onTerminate);
  });
}

export async function shutdownServer(server, { timeoutMs = DEFAULT_SHUTDOWN_GRACE_MS, signal } = {}) {
  const flushState = async () => {
    try {
      await server.flushState?.();
    } catch {
      // 保存に失敗しても終了処理を続ける。
    }
  };
  await waitForShutdownStep(flushState, timeoutMs, signal);
  await closeServerWithDeadline(server, timeoutMs, signal);
  await waitForShutdownStep(flushState, timeoutMs, signal);
}

export function closeServerWithDeadline(server, timeoutMs = DEFAULT_SHUTDOWN_GRACE_MS, signal) {
  const close = () => new Promise(resolve => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
  return waitForShutdownStep(close, timeoutMs, signal, () => server.closeAllConnections?.());
}

function waitForShutdownStep(run, timeoutMs, signal, onTimeout) {
  if (signal?.aborted) return Promise.resolve();
  const { promise: deadline, resolve: stop } = Promise.withResolvers();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => {
    onTimeout?.();
    stop();
  }, timeoutMs);
  const work = Promise.resolve().then(() => {
    if (!signal?.aborted) return run();
  });
  return Promise.race([work, deadline]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  });
}

async function installCommand({ argv, write, deps = {} }) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const home = deps.home || homedir();
  const config = await loadOrCreateConfig();
  assertAnthropicGatewayProviderCompatible(await localClaudeLoginOverrideSource());
  assertGatewayCompatibleAccounts(config.accounts);
  const configPath = getConfigPath();
  const statePath = installStatePath(env, home);
  const settingsPath = claudeSettingsPath(home);
  const force = argv.includes('--force');
  const noStart = argv.includes('--no-start');
  let claudePath = null;
  if (['darwin', 'linux'].includes(platform)) {
    claudePath = await resolveNativeClaudeCommand();
    if (!isAbsolute(claudePath)) {
      throw new Error('Could not resolve an absolute Claude Code executable for the service');
    }
    await access(claudePath, fsConstants.X_OK);
    if (!(await stat(claudePath)).isFile()) {
      throw new Error('Claude Code executable for the service is not a regular file');
    }
  }
  if (platform === 'darwin') {
    await installMacosCommand({
      argv,
      write,
      deps,
      env,
      home,
      config,
      configPath,
      settingsPath,
      statePath,
      claudePath,
      force,
      noStart,
    });
    return;
  }
  await installSettings({
    settingsPath,
    installStatePath: statePath,
    backupDir: backupDir(env, home),
    proxyBaseUrl: proxyBaseUrl(config),
    force,
  });
  await installServiceFile({
    configPath,
    claudePath,
    env,
    home,
    claudeConfigDir: dirname(settingsPath),
  });
  write(`Installed claude-rotator at ${proxyBaseUrl(config)}\n`);
  if (noStart) {
    write('Service start skipped because --no-start was set.\n');
    return;
  }
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
  try {
    // Every argument is threaded from `deps` on purpose: called bare,
    // startService() falls back to the real process.platform and the real
    // execFile, so a caller that injected platform/execFileImpl (a test) would
    // still drive the host's own service manager.
    await startService({
      platform,
      uid,
      env,
      execFileImpl: deps.execFileImpl || execFileAsync,
    });
    write('Service started\n');
  } catch (caught) {
    write(`${renderServiceStartFailureMessage({ platform, uid, error: caught })}\n`);
  }
}

// loadConfig() already treats a missing config file (ENOENT) as "no config
// yet" and resolves to null, so any exception that reaches this function's
// catch block is a genuine read failure (e.g. corrupt JSON, permission
// denied) rather than the ordinary "never installed" case. Callers use
// `configReadFailed` to warn only about that narrower, unexpected condition.
async function purgeTargetAccountIds(configPath) {
  let config = null;
  let configReadFailed = false;
  try {
    config = await loadConfig(configPath);
  } catch {
    configReadFailed = true;
  }
  const ids = (config?.accounts || []).map(account => account.id).filter(Boolean);
  return { ids: [...new Set([...ids, CURRENT_ACCOUNT_ID])], configReadFailed };
}

async function uninstallCommand({ argv, write, error, deps = {} }) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const home = deps.home || homedir();
  const configPath = getConfigPath(env);
  const statePath = installStatePath(env, home);
  const settingsPath = claudeSettingsPath(home);
  const force = argv.includes('--force');
  const purgeSecrets = argv.includes('--purge-secrets');
  const warn = error || deps.error || (text => process.stderr.write(text));
  let purgeAccountIds = [];
  let configReadFailed = false;
  if (purgeSecrets) {
    const target = await purgeTargetAccountIds(configPath);
    purgeAccountIds = target.ids;
    configReadFailed = target.configReadFailed;
  }
  if (platform === 'darwin') {
    await uninstallMacosLifecycle({
      uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null),
      env,
      paths: macosLifecyclePaths({ env, home, settingsPath, statePath }),
      force,
      purgeSecrets,
      execFileImpl: deps.execFileImpl || execFileAsync,
      healthCheck: deps.healthCheck || readHealth,
      purgeSecretsImpl: async () => (deps.secretStoreFactory || createSecretStore)({ platform, env, home })
        .purge(purgeAccountIds),
    });
    // The macOS Keychain store only deletes the account ids it is given, so a
    // config read failure here means real accounts' secrets were left behind
    // (only "current" got purged). The Linux file store instead enumerates
    // its secrets directory directly and ignores this id list, so deletion
    // there is unaffected and no warning applies. This warning is emitted
    // only after uninstallMacosLifecycle() has returned successfully, so it
    // never fires on a path (e.g. a settings conflict) that throws before
    // any purge is attempted and rolls the uninstall back.
    if (purgeSecrets && configReadFailed) {
      warn(
        'warning: claude-rotator could not read its config while purging secrets, so only '
        + 'the "current" Keychain entry was removed; other accounts\' Keychain secrets may remain\n',
      );
    }
    write('Uninstalled claude-rotator\n');
    return;
  }
  const result = await uninstallSettings({ settingsPath, installStatePath: statePath, force });
  if (result.conflict) throw new Error(result.reason);
  // Same reason as installCommand's startService() call: stopService() called
  // bare re-reads the real process.platform and the real execFile, so an
  // injected platform/execFileImpl would be ignored and the host's own
  // `systemctl --user disable --now claude-rotator.service` would run for real.
  await stopService({
    platform,
    uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null),
    env,
    execFileImpl: deps.execFileImpl || execFileAsync,
  }).catch(() => {});
  await removeServiceFile({ configPath, env, home });
  await removeInstallState(statePath);
  if (purgeSecrets) {
    await (deps.secretStoreFactory || createSecretStore)({ platform, env, home }).purge(purgeAccountIds);
  }
  write('Uninstalled claude-rotator\n');
}

export async function installMacosCommand({
  write,
  deps,
  env,
  home,
  config,
  configPath,
  settingsPath,
  statePath,
  claudePath,
  force,
  noStart,
}) {
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
  const cliPath = resolve(deps.cliPath || process.argv[1]);
  const nodePath = stableNodePath(deps.execPath || process.execPath, {
    exists: deps.nodePathExists,
    realpath: deps.nodeRealpath,
  });
  const servicePath = serviceEnvironmentPath(claudePath, nodePath);
  const generationOptions = {
    nodePath,
    cliPath,
    configPath,
    claudeConfigDir: dirname(settingsPath),
    claudePath,
    servicePath,
    ...serviceXdgOverrides(env),
  };
  const serviceGeneration = serviceGenerationForLaunchAgent(generationOptions);
  const paths = macosLifecyclePaths({ env, home, settingsPath, statePath });
  const domain = `gui/${uid}`;
  const artifacts = {
    mainPlist: renderLaunchAgentPlist({ ...generationOptions, serviceGeneration }),
    helper: renderMacosWatchdogScript({
      markerPath: paths.markerPath,
      installStatePath: paths.installStatePath,
      mainPlistPath: paths.mainPlistPath,
      domain,
    }),
    watchdogPlist: renderMacosWatchdogLaunchAgentPlist({
      lockPath: macosServiceLockPath(env, home),
      helperPath: paths.helperPath,
    }),
  };

  await installMacosLifecycle({
    uid,
    env,
    paths,
    artifacts,
    backupDir: backupDir(env, home),
    proxyBaseUrl: proxyBaseUrl(config),
    expectedServiceGeneration: serviceGeneration,
    healthCheck: deps.healthCheck || readHealth,
    force,
    noStart,
    execFileImpl: deps.execFileImpl || execFileAsync,
  });
  write(`Installed claude-rotator at ${proxyBaseUrl(config)}\n`);
  if (noStart) write('Service start skipped because --no-start was set.\n');
  else write('Service and watchdog started\n');
}

function macosLifecyclePaths({ env, home, settingsPath, statePath }) {
  return {
    settingsPath,
    installStatePath: statePath,
    markerPath: macosWatchdogMarkerPath(env, home),
    mainPlistPath: macosLaunchAgentPath(MACOS_LAUNCH_AGENT_LABEL, home),
    watchdogPlistPath: macosWatchdogPlistPath(home),
    helperPath: macosWatchdogHelperPath(env, home),
  };
}

function serviceXdgOverrides(env) {
  return {
    xdgConfigHome: env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : null,
    xdgDataHome: env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : null,
  };
}

function serviceEnvironmentPath(claudePath, nodePath) {
  return [...new Set([
    claudePath ? dirname(claudePath) : null,
    dirname(nodePath),
    process.env.PATH,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(Boolean))].join(':');
}

async function loginJsonCommand({ argv, write, deps }) {
  const id = argValue(argv, '--id');
  const name = argValue(argv, '--name') || id;
  const jsonArg = argValue(argv, '--json');
  if (!id || !jsonArg) {
    throw new Error(
      'Usage: claude-rotator login --id <id> --name <email> --json -             (read token JSON from stdin; keeps it out of argv)\n' +
      '   or: claude-rotator login --id <id> --name <email> --json <token-json>  (token appears in ps output and shell history)'
    );
  }
  assertSnapshotAccountId(id);

  const json = jsonArg === '-' ? await readStdinJson(deps) : jsonArg;
  const secret = parseTokenJson(json);
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  const store = deps.secretStore || createSecretStore();
  const previousSecret = await store.get(id);
  const existing = config.accounts.findIndex(item => item.id === id);
  const account = {
    id,
    name,
    type: secret.apiKey ? 'apikey' : 'oauth',
    credentialRevision: credentialRevisionAfterWrite(
      config.accounts[existing],
      previousSecret,
      secret,
    ),
  };
  await replaceLinkedCredentialAndPublish(store, id, secret, async () => {
    if (existing >= 0) config.accounts[existing] = account;
    else config.accounts.push(account);
    if (deps.saveConfig) await deps.saveConfig(config);
    else await saveConfig(config);
  });
  await notifyReload({ deps, write });
  write(`Added ${name}\n`);
}

async function readStdinJson(deps) {
  const stdin = deps.stdin || process.stdin;
  if (stdin.isTTY) {
    throw new Error(
      'login --json - reads the token JSON from stdin, but stdin is a terminal. Pipe the JSON instead.'
    );
  }
  const input = (await readStdinText(stdin)).trim();
  if (!input) {
    throw new Error('login --json - received no token JSON on stdin.');
  }
  return input;
}

function parseTokenJson(json) {
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(
      'Could not parse the token JSON. Expected an object such as {"accessToken":"...","refreshToken":"..."}.'
    );
  }
}

// `login` without --json imports the everyday Claude Code login. Signing in to
// Claude Code for that replaces the everyday login, so say so first. A terminal
// is asked; a script only gets the warning, so existing automation keeps working.
async function confirmEverydayLoginUse({ env, error, deps }) {
  if (env.CLAUDE_CONFIG_DIR) return true;
  error(
    'Warning: this changes the everyday Claude Code login. To sign in to a registered account again, ' +
    'use claude-rotator relogin <id> (use login, as before, only to register a new account).\n',
  );
  const interactive = deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) return true;
  const confirm = deps.confirm || confirmOnTerminal;
  return Boolean(await confirm('Continue? [y/N] '));
}

async function confirmOnTerminal(question) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function loginCurrentCommand({ argv, write, deps }) {
  const secret = deps.readCurrentCredentials
    ? await deps.readCurrentCredentials()
    : await readCurrentClaudeCredentials();
  if (!secret.refreshToken) {
    throw new Error(
      'Current Claude Code credentials do not include a refresh token. ' +
      'To sign in to a registered account again, run claude-rotator relogin <id>. ' +
      'To register a new account, sign in to Claude Code with --claudeai, then retry.'
    );
  }
  const profile = await readProfileForLogin(secret, deps);
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  const explicitId = Boolean(argValue(argv, '--id'));
  const explicitName = Boolean(argValue(argv, '--name'));
  if (!profile && !explicitId && !explicitName) {
    throw new Error(
      'Could not verify the current Claude Code login. ' +
      'To sign in to a registered account again, run claude-rotator relogin <id>. ' +
      'To register a new account, sign in to Claude Code with --claudeai and retry, ' +
      'or pass both --id and --name for a known-good credential.'
    );
  }
  const name = argValue(argv, '--name') || profile?.email || argValue(argv, '--id') || nextAccountId(config);
  const id = argValue(argv, '--id') || accountIdFromName(name);
  assertSnapshotAccountId(id);

  if (deps.saveImportedAccount) {
    await deps.saveImportedAccount({ id, name, accountUuid: profile?.accountUuid || null, secret });
  } else {
    await saveImportedAccount({ id, name, accountUuid: profile?.accountUuid || null, secret, explicitId }, deps);
  }
  await notifyReload({ deps, write });
  write(`Imported ${name}\n`);
}

async function importCurrentCommand({ argv, write, deps }) {
  const id = argValue(argv, '--id');
  if (!id) throw new Error('Usage: claude-rotator import-current --id <id> --name <email>');
  assertSnapshotAccountId(id);

  const secret = deps.readCurrentCredentials
    ? await deps.readCurrentCredentials()
    : await readCurrentClaudeCredentials();
  const profile = await readProfileForLogin(secret, deps);
  const name = argValue(argv, '--name') || profile?.email || id;
  if (deps.saveImportedAccount) {
    await deps.saveImportedAccount({ id, name, accountUuid: profile?.accountUuid || null, secret });
  } else {
    await saveImportedAccount({ id, name, accountUuid: profile?.accountUuid || null, secret, explicitId: true }, deps);
  }
  await notifyReload({ deps, write });
  write(`Imported ${name}\n`);
}

async function useCurrentCommand({ argv, write, deps }) {
  const gatewayAuthConfigured = deps.isGatewayAuthConfigured
    ? await deps.isGatewayAuthConfigured()
    : Boolean(await localClaudeLoginOverrideSource());
  if (gatewayAuthConfigured) {
    throw new Error(
      'use-current is incompatible with installed gateway authentication because Claude Code does not refresh its saved /login while a gateway credential is active. Use claude-rotator login to save the account instead.',
    );
  }
  const secret = deps.readCurrentCredentials
    ? await deps.readCurrentCredentials()
    : await readCurrentClaudeCredentials();
  const profile = await readProfileForLogin(secret, deps);
  const name = argValue(argv, '--name') || profile?.email || 'current';
  const account = {
    id: CURRENT_ACCOUNT_ID,
    name,
    type: 'oauth',
    credentialSource: 'claude-code-current',
  };
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  config.accounts ||= [];

  if (argv.includes('--only')) {
    config.accounts = [account];
  } else {
    const duplicate = findAccountByUuid(config.accounts, profile?.accountUuid, CURRENT_ACCOUNT_ID);
    if (duplicate) {
      throw new Error(
        `Current Claude Code login is already registered as ${duplicate.id}. ` +
        'Use claude-rotator use-current --only or remove the saved account first.'
      );
    }
    const existing = config.accounts.findIndex(item => item.id === CURRENT_ACCOUNT_ID);
    if (existing >= 0) config.accounts[existing] = account;
    else config.accounts.unshift(account);
  }

  if (deps.saveConfig) await deps.saveConfig(config);
  else await saveConfig(config);
  await notifyReload({ deps, write });
  write(`Using live Claude Code login as ${name}\n`);
}

async function removeCommand({ argv, write, deps }) {
  const accountRef = argv[1];
  if (!accountRef) throw new Error('Usage: claude-rotator remove <account> [--keep-secret]');

  const keepSecret = argv.includes('--keep-secret');
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  const account = resolveAccount(config.accounts || [], accountRef);
  config.accounts = (config.accounts || []).filter(item => item.id !== account.id);

  if (deps.saveConfig) await deps.saveConfig(config);
  else await saveConfig(config);

  if (!keepSecret) {
    if (deps.deleteSecret) await deps.deleteSecret(account.id);
    else await createSecretStore().delete(account.id);
  }

  await notifyReload({ deps, write });
  write(`Removed ${account.id} (${account.name || account.id})\n`);
}

async function saveImportedAccount({ id, name, accountUuid = null, secret, explicitId = false }, deps = {}) {
  assertSnapshotAccountId(id);
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  config.accounts ||= [];
  const duplicate = findAccountByUuid(config.accounts, accountUuid, id);
  let targetId = id;
  if (duplicate) {
    if (explicitId) {
      throw new Error(
        `Claude account is already registered as ${duplicate.id} (${duplicate.name || duplicate.id}). ` +
        'Use that account id or remove it first.'
      );
    }
    targetId = duplicate.id;
  }

  const store = deps.secretStore || createSecretStore();
  const previousSecret = await store.get(targetId);
  if (typeof store.replaceLinkedCredential !== 'function') {
    throw new Error('Secret store does not support explicit credential replacement');
  }
  const existing = config.accounts.findIndex(item => item.id === targetId);
  const account = {
    id: targetId,
    name,
    type: secret.apiKey ? 'apikey' : 'oauth',
    accountUuid,
    credentialRevision: credentialRevisionAfterWrite(
      config.accounts[existing],
      previousSecret,
      secret,
    ),
  };
  await replaceLinkedCredentialAndPublish(store, targetId, secret, async () => {
    if (existing >= 0) config.accounts[existing] = account;
    else config.accounts.push(account);
    if (deps.saveConfig) await deps.saveConfig(config);
    else await saveConfig(config);
  });
}

async function replaceLinkedCredentialAndPublish(store, accountId, secret, publish) {
  if (typeof store?.replaceLinkedCredentialAndRun === 'function') {
    return store.replaceLinkedCredentialAndRun(accountId, secret, publish);
  }
  if (typeof store?.replaceLinkedCredential !== 'function') {
    throw new Error('Secret store does not support explicit credential replacement');
  }
  await store.replaceLinkedCredential(accountId, secret);
  return publish();
}

function credentialRevisionAfterWrite(existingAccount, previousSecret, nextSecret) {
  if (isDeepStrictEqual(previousSecret, nextSecret)) {
    return existingAccount?.credentialRevision || null;
  }
  return randomUUID();
}

async function readProfileForLogin(secret, deps) {
  if (secret.apiKey || !secret.accessToken) return null;
  try {
    return deps.fetchProfile ? await deps.fetchProfile(secret.accessToken) : await fetchProfile(secret.accessToken);
  } catch {
    return null;
  }
}

async function doctorCommand({ write, deps }) {
  const status = deps.readHealth ? await deps.readHealth() : await readHealth();
  write(`server: ${status.ok ? 'ok' : 'error'}\n`);

  const warnings = await inspectDoctorWarnings(deps);
  if (warnings.length === 0) {
    write('accounts: ok\n');
  } else {
    for (const warning of warnings) write(`warning: ${warning}\n`);
  }

  return status.ok ? 0 : 1;
}

async function inspectDoctorWarnings(deps = {}) {
  const config = deps.loadConfig ? await deps.loadConfig() : await loadOrCreateConfig();
  const accounts = config.accounts || [];
  const warnings = duplicateAccountUuidWarnings(accounts);
  const store = deps.secretStore || createSecretStore();
  const readCurrent = deps.readCurrentCredentials || readCurrentClaudeCredentials;
  const profileFetcher = deps.fetchProfile || fetchProfile;
  const tokenRefresher = deps.refreshAccessToken || defaultTokenRefresher({
    platform: deps.platform || process.platform,
    nativeRefresherFactory: options => createNativeClaudeRefresher(options),
    directRefresher: refreshAccessToken,
  });
  const duplicateRefreshAccountIds = await withCredentialSetLock(
    store,
    () => duplicateRefreshTokenAccountIds(accounts, store),
  );
  const doctorTokenRefresher = async (refreshToken, context = {}) => {
    const beforeHandoff = context.beforeHandoff;
    return tokenRefresher(refreshToken, {
      ...context,
      beforeHandoff: async () => {
        const currentConfig = deps.loadConfig
          ? await deps.loadConfig()
          : await loadOrCreateConfig();
        const currentDuplicateIds = await duplicateRefreshTokenAccountIds(
          currentConfig.accounts || [],
          store,
        );
        if (currentDuplicateIds.has(context.accountId)) {
          throw duplicateRefreshTokenError();
        }
        await beforeHandoff?.();
      },
    });
  };
  const liveProfiles = [];

  for (const account of accounts) {
    if (account.type === 'apikey') continue;
    if (duplicateRefreshAccountIds.has(account.id)) {
      warnings.push(`${account.id}: ${duplicateRefreshTokenError().message}`);
      continue;
    }

    try {
      const secret = account.id === CURRENT_ACCOUNT_ID
        ? await readCurrent()
        : await getOperationalSecret(store, account.id);

      if (!secret) {
        warnings.push(`${account.id}: stored credential is missing`);
        continue;
      }
      if (!secret.accessToken) {
        warnings.push(`${account.id}: OAuth access token is missing`);
        continue;
      }

      const profileSecret = await refreshDoctorSecretIfNeeded({
        account,
        secret,
        store,
        tokenRefresher: doctorTokenRefresher,
      });
      let profile;
      try {
        profile = await profileFetcher(profileSecret.accessToken);
      } catch (profileError) {
        if (
          account.id === CURRENT_ACCOUNT_ID
          || !secret.refreshToken
          || profileSecret !== secret
        ) throw profileError;
        const refreshedSecret = await refreshDoctorSecret({
          account,
          secret,
          store,
          tokenRefresher: doctorTokenRefresher,
        });
        profile = await profileFetcher(refreshedSecret.accessToken);
      }
      if (profile?.accountUuid) liveProfiles.push({ id: account.id, accountUuid: profile.accountUuid });
      if (profile?.email && account.name && profile.email !== account.name) {
        warnings.push(`${account.id}: config name ${account.name} differs from live login ${profile.email}`);
      }
      if (account.id === CURRENT_ACCOUNT_ID && account.accountUuid) {
        warnings.push(`${account.id}: static accountUuid is obsolete; run claude-rotator remove current first, then claude auth login --claudeai and claude-rotator login`);
      } else if (profile?.accountUuid && account.accountUuid && profile.accountUuid !== account.accountUuid) {
        warnings.push(`${account.id}: config accountUuid differs from live login`);
      }
    } catch (caught) {
      warnings.push(`${account.id}: credential profile check failed: ${shortErrorMessage(caught)}`);
    }
  }

  warnings.push(...duplicateAccountUuidWarnings(liveProfiles).map(warning => `live ${warning}`));
  return warnings;
}

async function withCredentialSetLock(store, operation) {
  if (typeof store?.runCredentialSetExclusive === 'function') {
    return store.runCredentialSetExclusive(operation);
  }
  return operation();
}

function duplicateRefreshTokenError() {
  const error = new Error('OAuth refresh token is linked to multiple accounts');
  error.code = 'DUPLICATE_REFRESH_TOKEN';
  return error;
}

async function refreshDoctorSecretIfNeeded({ account, secret, store, tokenRefresher }) {
  if (account.id === CURRENT_ACCOUNT_ID) return secret;
  if (!secret.refreshToken || !isTokenExpiringSoon(secret.expiresAt)) return secret;
  return refreshDoctorSecret({ account, secret, store, tokenRefresher });
}

async function refreshDoctorSecret({ account, secret, store, tokenRefresher }) {
  if (account.id === CURRENT_ACCOUNT_ID) {
    throw new Error('Live Claude Code credentials must be refreshed by Claude Code');
  }
  if (typeof store?.refreshIfUnchanged !== 'function') {
    const error = new Error('Secret store does not support conditional update transaction');
    error.code = 'SECRET_STORE_TRANSACTION_UNAVAILABLE';
    throw error;
  }
  const result = await store.refreshIfUnchanged(
    account.id,
    secret,
    async (currentSecret, transaction) => ({
      ...currentSecret,
      ...(await tokenRefresher(
        currentSecret.refreshToken,
        tokenRefreshContext(account, currentSecret, transaction),
      )),
    }),
  );
  if (!result.updated) {
    if (result.secret?.accessToken) return result.secret;
    throw new Error('Stored OAuth credential changed while token refresh was in flight');
  }
  return result.secret;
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

function getOperationalSecret(store, accountId) {
  if (typeof store?.getOperational === 'function') return store.getOperational(accountId);
  return store.get(accountId);
}

function duplicateAccountUuidWarnings(accounts) {
  const byUuid = new Map();
  for (const account of accounts) {
    if (!account.accountUuid) continue;
    const existing = byUuid.get(account.accountUuid) || [];
    existing.push(account.id);
    byUuid.set(account.accountUuid, existing);
  }

  return [...byUuid.values()]
    .filter(ids => ids.length > 1)
    .map(ids => `duplicate accountUuid for ${ids.join(', ')}`);
}

function findAccountByUuid(accounts, accountUuid, excludingId = null) {
  if (!accountUuid) return null;
  return accounts.find(account => account.accountUuid === accountUuid && account.id !== excludingId) || null;
}

function assertSnapshotAccountId(id) {
  if (id === CURRENT_ACCOUNT_ID) {
    throw new Error('Account id "current" is reserved for claude-rotator use-current');
  }
}

function resolveAccount(accounts, accountRef) {
  const byId = accounts.find(account => account.id === accountRef);
  if (byId) return byId;

  const byName = accounts.filter(account => account.name === accountRef);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(`Account name matches multiple ids: ${byName.map(account => account.id).join(', ')}`);
  }
  throw new Error(`Unknown account: ${accountRef}`);
}

function shortErrorMessage(error) {
  return String(error?.message || error || 'unknown error').replace(/\s+/g, ' ').slice(0, 240);
}

async function notifyReload({ deps, write }) {
  try {
    if (deps.reloadServer) await deps.reloadServer();
    else await reloadServer();
  } catch (caught) {
    write(`Saved account. Server reload skipped: ${caught.message}\n`);
  }
}

async function reloadServer() {
  await postJson('/internal/reload', {});
}

function accountIdFromName(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'account';
}

function nextAccountId(config) {
  const used = new Set((config.accounts || []).map(account => account.id));
  for (let i = 1; i < 1000; i++) {
    const id = `account${i}`;
    if (!used.has(id)) return id;
  }
  return `account${Date.now()}`;
}

export async function installServiceFile({
  configPath,
  claudePath = null,
  env = process.env,
  home = homedir(),
  claudeConfigDir = null,
}) {
  const cliPath = resolve(process.argv[1]);
  const servicePath = [...new Set([
    claudePath ? dirname(claudePath) : null,
    dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(Boolean))].join(':');
  const xdgOverrides = serviceXdgOverrides(env);
  if (process.platform === 'darwin') {
    const path = macosLaunchAgentPath(MACOS_LAUNCH_AGENT_LABEL, home);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderLaunchAgentPlist({
      nodePath: process.execPath,
      cliPath,
      configPath,
      claudeConfigDir,
      claudePath,
      servicePath,
      ...xdgOverrides,
    }), 'utf8');
    return;
  }
  const nodePath = await installLinuxNodeLauncher({ nodePath: process.execPath, configPath });
  const service = renderSystemdUserService({
    nodePath,
    cliPath,
    configPath,
    claudeConfigDir,
    claudePath,
    servicePath,
    ...xdgOverrides,
  });
  const path = join(appConfigDir(env, home), 'claude-rotator.service');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, service, 'utf8');
  const systemdUserDir = join(xdgConfigHome(env, home), 'systemd', 'user');
  await mkdir(systemdUserDir, { recursive: true });
  await writeFile(join(systemdUserDir, 'claude-rotator.service'), service, 'utf8');
}

export async function removeServiceFile({ configPath, env = process.env, home = homedir() }) {
  await rm(macosLaunchAgentPath(MACOS_LAUNCH_AGENT_LABEL, home), { force: true });
  const xdgServicePath = join(xdgConfigHome(env, home), 'systemd', 'user', 'claude-rotator.service');
  await rm(xdgServicePath, { force: true });
  const legacyServicePath = join(home, '.config', 'systemd', 'user', 'claude-rotator.service');
  if (legacyServicePath !== xdgServicePath) {
    await rm(legacyServicePath, { force: true });
  }
  await removeLinuxNodeLauncher(configPath);
}

export async function startService({
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  execFileImpl = execFileAsync,
  plistPath = macosLaunchAgentPath(MACOS_LAUNCH_AGENT_LABEL),
  definitionChanged = false,
  env = process.env,
} = {}) {
  if (platform === 'darwin') {
    return reconcileMacosMainService({
      uid,
      plistPath,
      definitionChanged,
      env,
      execFileImpl,
    });
  }
  await execFileImpl('systemctl', ['--user', 'daemon-reload']);
  await execFileImpl('systemctl', ['--user', 'enable', 'claude-rotator.service']);
  await execFileImpl('systemctl', ['--user', 'restart', 'claude-rotator.service']);
}

async function stopService({
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  env = process.env,
  execFileImpl = execFileAsync,
} = {}) {
  if (platform === 'darwin') {
    return stopMacosMainService({ uid, env, execFileImpl });
  }
  await execFileImpl('systemctl', ['--user', 'disable', '--now', 'claude-rotator.service']);
}

function macosLaunchAgentPath(label, home = homedir()) {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

// How often `monitor` may start the child that reads the Codex section: at most once
// per 5 s while the last reading came from the codex-rotator daemon, and once per
// 60 s otherwise (no daemon, no config file, or a reading that could not be used).
// Without a daemon every child reads each account's usage upstream, so the screen,
// which is redrawn every second, must not start one per frame.
export const MONITOR_CODEX_INTERVAL_MS = Object.freeze({ daemon: 5000, other: 60000 });

// The Codex section of `monitor`. first() waits for its reading so the first frame
// already shows it; frame() never waits - a reading that is due starts in the
// background, and every frame draws the last reading that has settled.
export function createMonitorCodexSection({ readCodexSection, now = Date.now } = {}) {
  let last = null;
  let startedAt = null;
  let reading = null;
  const read = () => {
    startedAt = now();
    reading = Promise.resolve()
      .then(readCodexSection)
      .then(result => { last = result; }, () => {})
      .finally(() => { reading = null; });
    return reading;
  };
  const interval = () => (last?.ok === true && last.status.source === 'daemon'
    ? MONITOR_CODEX_INTERVAL_MS.daemon
    : MONITOR_CODEX_INTERVAL_MS.other);
  return {
    async first() {
      if (readCodexSection) await read();
      return last;
    },
    frame() {
      if (readCodexSection && reading === null && now() - startedAt >= interval()) read();
      return last;
    },
  };
}

export async function monitorLoop({
  write,
  readStatus,
  codex,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  for (;;) {
    await sleep(1000);
    write('\x1b[H\x1b[2J');
    write(renderStatus(await readStatus(), { codex: codex.frame() }));
  }
}

async function readStatus() {
  const config = await loadOrCreateConfig();
  return getJson(internalApiUrl(config, '/internal/status'));
}

async function readHealth({ signal } = {}) {
  const config = await loadOrCreateConfig();
  return getJson(internalApiUrl(config, '/internal/health'), { signal });
}

async function postJson(path, body) {
  const config = await loadOrCreateConfig();
  return requestJson(internalApiUrl(config, path), {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

export function internalApiUrl(config, path) {
  return `${proxyBaseUrl(config)}${path}`;
}

async function getJson(url, { signal } = {}) {
  return requestJson(url, { method: 'GET', signal });
}

export async function requestJson(url, options) {
  const target = new URL(url);
  const response = await new Promise((resolve, reject) => {
    const req = http.request(target, {
      method: options.method,
      headers: options.headers || {},
      signal: options.signal,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}: ${response.text}`);
  }
  return JSON.parse(response.text);
}

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}
