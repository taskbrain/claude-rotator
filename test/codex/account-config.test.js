// 口座のフォルダで Codex CLI を起動するときの守り（src/codex/account-config.js）のテスト。
//
// 第1層の指定・第2層の config.toml・起動の型1〜3の照合を確かめる。照合は純粋な関数なので、
// 子プロセスは起動しない（隔離の記録で0回を確かめる）。
//
// 回帰の見本: Codex CLI のジョブを非対話の `codex exec … -` の形で起動するほかのツールの起動の形を、
// そのジョブの組み立て方どおりに写して、全部の組合せが型1に当たることを固定する。そのツールの
// 起動の形が変わったときは、その形を読み直してこの見本を合わせる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import {
  ACCOUNT_CONFIG_TOML, ALLOWED_CONFIG_OVERRIDES, ALLOWED_SANDBOX_VALUES, ARGUMENT_REJECTED_REASON,
  FIRST_LAYER_ARGS, FORM_REJECTION, LAUNCH_CALLER, LAUNCH_FORM, MODEL_NAME_PATTERN, READ_SCOPE_ALIAS_ROOTS, READ_SCOPE_DENIED_HOME_FOLDERS,
  SECOND_LAYER_FEATURES_LINES, SECOND_LAYER_FEATURES_TABLE, SECOND_LAYER_FEEDBACK_LINES, SECOND_LAYER_FEEDBACK_TABLE,
  SECOND_LAYER_ROOT_LINES, formatArgumentRejected, matchLaunchForm,
} from '../../src/codex/account-config.js';
import { readCodexCredentials } from '../../src/codex/credentials.js';
import { setupCodexIsolation } from './helpers/isolation.js';
import { EventEmitter } from 'node:events';
import { chmod, realpath, symlink } from 'node:fs/promises';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import {
  ARGUMENT_REJECTED_KIND, CLOUD_CONFIG_CACHE_FILE, CODEX_GUARD_CHECK_MAX_STDOUT_BYTES, CODEX_GUARD_CHECK_TIMEOUT_MS,
  DEFAULT_PROJECT_ROOT_MARKERS, GUARD_CHECK_FEATURES_ARGS, GUARD_CHECK_FEATURES_WHEN_LISTED, GUARD_CHECK_MCP_ARGS, GUARD_UNVERIFIED, GUARD_UNVERIFIED_KIND,
  MANAGED_PREFERENCES_FILE, NO_DAEMON_ARG, PROJECT_CHECK_MAX_FILE_BYTES, PROJECT_LAYER_PATHS,
  buildGuardCheckArgs, buildLaunchArgs, checkFeedbackConfig, checkProjectFolders, checkWorkspaceConfig, formatGuardUnverified,
  judgeFeaturesList, judgeFeedbackConfig, judgeMcpList, launchArgsChangeProjectRoot, prepareGuardedLaunch,
  readProjectRootMarkers, resolveLaunchWorkingDirectory, runGuardCheck,
} from '../../src/codex/account-config.js';
import { findRealCodex } from '../../src/codex/real-codex.js';

const R = FORM_REJECTION;
const IMAGE_REF = 'zz-ref.png';
const MODEL = 'zz-model-1.0';

// そのツールのジョブの組み立て方の写し（ジョブを起動する台本が並べる引数）。
//   exec の種類: exec -s <sandbox> --skip-git-repo-check -c model_reasoning_effort=<r> --json [-m <model>]
//   画像の種類:  同じ並び [-m <model>] [-c features.image_generation=true] [--image <ref>]... --
//   どちらも最後に標準入力の印 `-` を付ける。
function jobRunnerArgs({ kind, sandbox, reasoning, model = '', imageFeature = false, imageRefs = [] }) {
  const args = ['exec', '-s', sandbox, '--skip-git-repo-check', '-c', `model_reasoning_effort=${reasoning}`, '--json'];
  if (model) args.push('-m', model);
  if (kind === 'image') {
    if (imageFeature) args.push('-c', 'features.image_generation=true');
    for (const ref of imageRefs) args.push('--image', ref);
    args.push('--');
  }
  args.push('-');
  return args;
}
// 同じツールの導入の台本が行う疎通の形。
const JOB_RUNNER_SMOKE_ARGS = Object.freeze(['exec', '--skip-git-repo-check', '--json', '-']);

const REVIEW_ARGS = Object.freeze(jobRunnerArgs({ kind: 'exec', sandbox: 'read-only', reasoning: 'high' }));
const IMAGE_ARGS = Object.freeze(jobRunnerArgs({
  kind: 'image', sandbox: 'workspace-write', reasoning: 'medium', imageFeature: true, imageRefs: [IMAGE_REF],
}));

// 通す形の review の並びの、最後の `-` の直前に words を差し込む。
const intoReview = words => [...REVIEW_ARGS.slice(0, -1), ...words, '-'];

function assertAccepted(args, { form = LAUNCH_FORM.exec, configOverrides, caller } = {}) {
  const before = [...args];
  const result = matchLaunchForm(args, caller ? { caller } : undefined);
  assert.equal(result.ok, true, `expected acceptance of ${JSON.stringify(args)}, got ${JSON.stringify(result)}`);
  assert.equal(result.form, form);
  if (configOverrides) assert.deepEqual([...result.configOverrides], configOverrides);
  assert.deepEqual(args, before, 'the arguments are passed through unchanged');
  return result;
}

function assertRejected(args, detail, { caller } = {}) {
  const result = matchLaunchForm(args, caller ? { caller } : undefined);
  assert.equal(result.ok, false, `expected rejection of ${JSON.stringify(args)}`);
  assert.equal(result.reason, ARGUMENT_REJECTED_REASON);
  assert.equal(result.detail, detail, `rejection detail for ${JSON.stringify(args)}`);
  assert.equal(formatArgumentRejected(result.reason), 'argument rejected (form)');
  return result;
}

// --- 第1層・第2層 ----------------------------------------------------------------------------

test('first layer: the nine overrides are fixed in this order', () => {
  assert.deepEqual([...FIRST_LAYER_ARGS], [
    '-c', 'cli_auth_credentials_store="file"',
    '-c', 'features.apps=false',
    '-c', 'features.plugins=false',
    '-c', 'feedback.enabled=false',
    '-c', 'features.browser_use=false',
    '-c', 'features.browser_use_external=false',
    '-c', 'features.browser_use_full_cdp_access=false',
    '-c', 'features.computer_use=false',
    '-c', 'features.in_app_browser=false',
  ]);
  assert.ok(Object.isFrozen(FIRST_LAYER_ARGS));
  // login は先頭の2語を資格情報の置き場の指定として切り出す。
  assert.deepEqual(FIRST_LAYER_ARGS.slice(0, 2), ['-c', 'cli_auth_credentials_store="file"']);
  // 機能は -c で止める（--disable は知らない機能の名前で起動を断るため使わない）。
  assert.ok(!FIRST_LAYER_ARGS.includes('--disable'));
});

test('second layer: config.toml has only the credentials store before any table, apps/plugins off and feedback off', () => {
  assert.equal(ACCOUNT_CONFIG_TOML,
    'cli_auth_credentials_store = "file"\n\n[features]\napps = false\nplugins = false\n\n[feedback]\nenabled = false\n');
  const lines = ACCOUNT_CONFIG_TOML.split('\n');
  const settings = lines.filter(line => line.trim() !== '' && !line.startsWith('['));
  assert.deepEqual(settings, ['cli_auth_credentials_store = "file"', 'apps = false', 'plugins = false', 'enabled = false']);
  assert.deepEqual([...SECOND_LAYER_ROOT_LINES], ['cli_auth_credentials_store = "file"']);
  assert.equal(SECOND_LAYER_FEATURES_TABLE, '[features]');
  assert.deepEqual([...SECOND_LAYER_FEATURES_LINES], ['apps = false', 'plugins = false']);
  assert.equal(SECOND_LAYER_FEEDBACK_TABLE, '[feedback]');
  assert.deepEqual([...SECOND_LAYER_FEEDBACK_LINES], ['enabled = false']);
  const tables = lines.filter(line => line.startsWith('['));
  assert.deepEqual(tables, ['[features]', '[feedback]']);
  const firstTable = lines.indexOf('[features]');
  const feedbackTable = lines.indexOf('[feedback]');
  assert.ok(lines.indexOf('cli_auth_credentials_store = "file"') < firstTable, 'store line is before the first table');
  assert.ok(lines.indexOf('apps = false') > firstTable && lines.indexOf('apps = false') < feedbackTable);
  assert.ok(lines.indexOf('plugins = false') > firstTable && lines.indexOf('plugins = false') < feedbackTable);
  assert.equal(lines[feedbackTable - 1], '', 'one blank line before the feedback table');
  assert.equal(lines[feedbackTable + 1], 'enabled = false');
  assert.doesNotMatch(ACCOUNT_CONFIG_TOML, /approval_policy|sandbox_mode/);
  assert.ok(ACCOUNT_CONFIG_TOML.endsWith('\n'));
});

test('second layer: the credentials reader treats the written config.toml as the file store', async t => {
  const isolation = await setupCodexIsolation(t);
  const home = join(isolation.root, 'zz-account');
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(home, 'config.toml'), ACCOUNT_CONFIG_TOML, { mode: 0o600, flag: 'wx' });
  const accountId = 'synthetic-config-account';
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }))
    .toString('base64url');
  const authPath = join(home, 'auth.json');
  await writeFile(authPath, JSON.stringify({ tokens: { id_token: `e30.${claims}.sig`, account_id: accountId } }),
    { mode: 0o600, flag: 'wx' });
  const value = await readCodexCredentials(authPath);
  assert.equal(value.credentialsMode, 'file');
  assert.equal(isolation.spawnCalls.length, 0);
  assert.equal(isolation.refusedChildProcesses.length, 0);
});

// --- 通す形 ----------------------------------------------------------------------------------

test('accepts the stdin prompt form used by the review job', () => {
  assertAccepted(REVIEW_ARGS, { configOverrides: ['model_reasoning_effort=high'] });
  assert.deepEqual([...REVIEW_ARGS],
    ['exec', '-s', 'read-only', '--skip-git-repo-check', '-c', 'model_reasoning_effort=high', '--json', '-']);
});

test('accepts the review job form with a model name', () => {
  const args = jobRunnerArgs({ kind: 'exec', sandbox: 'read-only', reasoning: 'high', model: MODEL });
  assert.deepEqual(args,
    ['exec', '-s', 'read-only', '--skip-git-repo-check', '-c', 'model_reasoning_effort=high', '--json', '-m', MODEL, '-']);
  assertAccepted(args, { configOverrides: ['model_reasoning_effort=high'] });
});

test('accepts the image job form with a separator before the stdin marker', () => {
  assert.deepEqual([...IMAGE_ARGS], ['exec', '-s', 'workspace-write', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort=medium', '--json', '-c', 'features.image_generation=true',
    '--image', IMAGE_REF, '--', '-']);
  assertAccepted(IMAGE_ARGS, { configOverrides: ['model_reasoning_effort=medium', 'features.image_generation=true'] });
});

test('accepts the image job form without a reference image', () => {
  const args = jobRunnerArgs({ kind: 'image', sandbox: 'workspace-write', reasoning: 'medium', imageFeature: true });
  assert.deepEqual(args, ['exec', '-s', 'workspace-write', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort=medium', '--json', '-c', 'features.image_generation=true', '--', '-']);
  assertAccepted(args);
});

test('accepts the image job form without the image feature override', () => {
  const args = jobRunnerArgs({ kind: 'image', sandbox: 'workspace-write', reasoning: 'medium' });
  assert.deepEqual(args, ['exec', '-s', 'workspace-write', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort=medium', '--json', '--', '-']);
  assertAccepted(args, { configOverrides: ['model_reasoning_effort=medium'] });
});

test('accepts the image job form with a model name', () => {
  const args = jobRunnerArgs({
    kind: 'image', sandbox: 'workspace-write', reasoning: 'medium', model: MODEL, imageFeature: true, imageRefs: [IMAGE_REF],
  });
  assert.deepEqual(args, ['exec', '-s', 'workspace-write', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort=medium', '--json', '-m', MODEL, '-c', 'features.image_generation=true',
    '--image', IMAGE_REF, '--', '-']);
  assertAccepted(args);
});

test('accepts the connectivity check form of the install script of a tool that launches Codex CLI jobs', () => {
  assertAccepted(JOB_RUNNER_SMOKE_ARGS, { configOverrides: [] });
});

test('accepts every combination a tool that launches Codex CLI jobs builds (regression sample)', () => {
  let count = 0;
  for (const kind of ['exec', 'image']) {
    for (const sandbox of ALLOWED_SANDBOX_VALUES) {
      for (const reasoning of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
        for (const model of ['', MODEL, 'gpt-zz/5:mini_x']) {
          for (const imageFeature of kind === 'image' ? [false, true] : [false]) {
            for (const imageRefs of kind === 'image' ? [[], [IMAGE_REF], [IMAGE_REF, 'zz dir/second.webp']] : [[]]) {
              const args = jobRunnerArgs({ kind, sandbox, reasoning, model, imageFeature, imageRefs });
              const expected = [`model_reasoning_effort=${reasoning}`];
              if (imageFeature) expected.push('features.image_generation=true');
              assertAccepted(args, { configOverrides: expected });
              count += 1;
            }
          }
        }
      }
    }
  }
  assert.equal(count, 2 * 5 * 3 * (1 + 2 * 3));
});

test('accepts no arguments as the interactive form', () => {
  assertAccepted([], { form: LAUNCH_FORM.interactive, configOverrides: [] });
});

test('accepts --version alone as the version form for exec', () => {
  assertAccepted(['--version'], { form: LAUNCH_FORM.version, configOverrides: [] });
});

test('accepts the allowed words in any order', () => {
  assertAccepted(['exec', '--json', '-c', 'model_reasoning_effort=low', '--skip-git-repo-check', '-m', MODEL,
    '-s', 'workspace-write', '-'], { configOverrides: ['model_reasoning_effort=low'] });
  assertAccepted(['exec', '-c', 'features.image_generation=true', '--image', IMAGE_REF, '-c',
    'model_reasoning_effort=high', '--image', 'zz-two.png', '--image', 'zz-three.png', '--', '-'],
  { configOverrides: ['features.image_generation=true', 'model_reasoning_effort=high'] });
  assertAccepted(['exec', '-']);
  assertAccepted(['exec', '--', '-']);
});

test('does not change the given arguments and returns frozen results', () => {
  const args = Object.freeze([...IMAGE_ARGS]);
  const result = matchLaunchForm(args);
  assert.equal(result.ok, true);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.configOverrides));
  assert.ok(Object.isFrozen(matchLaunchForm(['zzunknown'])));
});

test('shim selects an account only for the non-interactive exec form and the interactive form', () => {
  assertAccepted(REVIEW_ARGS, { caller: LAUNCH_CALLER.shim });
  assertAccepted(IMAGE_ARGS, { caller: LAUNCH_CALLER.shim });
  assertAccepted([], { caller: LAUNCH_CALLER.shim, form: LAUNCH_FORM.interactive });
  assertRejected(['--version'], R.callerNotAllowed, { caller: LAUNCH_CALLER.shim });
  assertRejected(['resume', '--last'], R.notExec, { caller: LAUNCH_CALLER.shim });
  assert.throws(() => matchLaunchForm([], { caller: 'zz' }), TypeError);
});

// --- 拒否する形: 標準入力の印・区切り・重複 ----------------------------------------------------

test('rejects a job form whose stdin marker is missing, repeated, or not last', () => {
  assertRejected(['exec', '-s', 'read-only', '--json'], R.stdinMarker);
  assertRejected(['exec', '-', '-'], R.stdinMarker);
  assertRejected(['exec', '-', 'zz'], R.stdinMarker);
  assertRejected(['exec'], R.stdinMarker);
  assertRejected(['exec', '-m', '-', '-'], R.stdinMarker);
});

test('rejects a reference image without the separator before the stdin marker', () => {
  assertRejected(['exec', '-s', 'workspace-write', '--skip-git-repo-check', '-c', 'model_reasoning_effort=medium',
    '--json', '-c', 'features.image_generation=true', '--image', IMAGE_REF, '-'], R.missingSeparator);
});

test('rejects a separator that is not directly before the stdin marker', () => {
  assertRejected(['exec', '--', '--json', '-'], R.separatorPosition);
  assertRejected(['exec', '--', '--', '-'], R.separatorPosition);
});

test('rejects the same option given twice', () => {
  assertRejected(intoReview(['-m', MODEL, '-m', MODEL]), R.duplicate);
  assertRejected(intoReview(['-c', 'model_reasoning_effort=low']), R.duplicate);
  assertRejected(['exec', '-c', 'features.image_generation=true', '-c', 'features.image_generation=true', '--', '-'],
    R.duplicate);
  assertRejected(intoReview(['--json']), R.duplicate);
  assertRejected(intoReview(['--skip-git-repo-check']), R.duplicate);
  assertRejected(intoReview(['-s', 'read-only']), R.duplicate);
});

test('rejects an option at the end without its value', () => {
  assertRejected(['exec', '--json', '-m', '-'], R.missingValue);
  assertRejected(['exec', '-s', '-'], R.missingValue);
  assertRejected(['exec', '-c', '-'], R.missingValue);
  assertRejected(['exec', '--image', '-'], R.missingValue);
});

// --- 拒否する形: 文章・副コマンド・未知の語 --------------------------------------------------

test('rejects a prompt given as an argument', () => {
  assertRejected(['exec', 'summarize the diff'], R.stdinMarker);
  assertRejected(['exec', 'summarize'], R.stdinMarker);
  assertRejected(['exec', 'summarize the diff', '-'], R.unknownWord);
});

test('rejects an initial prompt for the interactive session', () => {
  assertRejected(['fix the failing test please'], R.notExec);
  assertRejected(['hello'], R.notExec);
});

test('rejects an unknown word', () => {
  assertRejected(['zzunknown'], R.notExec);
  assertRejected(intoReview(['zzunknown']), R.unknownWord);
});

test('rejects resuming a session', () => {
  assertRejected(['resume', '--last'], R.notExec);
  assertRejected(['exec', 'resume', '--last', '-'], R.unknownWord);
});

test('rejects forking a session', () => {
  assertRejected(['fork', '--last'], R.notExec);
  assertRejected(['exec', 'fork', '--last', '-'], R.unknownWord);
});

test('rejects the review subcommand', () => {
  assertRejected(['review'], R.notExec);
  assertRejected(['exec', 'review', '-'], R.unknownWord);
});

for (const args of [
  ['features', 'list'], ['mcp', 'list', '--json'], ['app-server'], ['remote-control'], ['login'], ['logout'],
  ['plugin', 'list'], ['debug'], ['exec-server'], ['agents'], ['cloud'],
]) {
  test(`rejects the subcommand ${args[0]}`, () => {
    assertRejected(args, R.notExec);
  });
}

test('rejects --version combined with other words', () => {
  assertRejected(['--version', '--json'], R.notExec);
  assertRejected(['exec', '--version', '-'], R.unknownWord);
});

// --- 拒否する形: 作業フォルダ・設定の層・承認・サンドボックスを変える指定 ----------------------

// [名前, 語の並び, 型1の中に置いたときの細目]
const REJECTED_OPTIONS = [
  ['a dangerous sandbox', ['-s', 'danger-full-access'], R.valueShape],
  ['the long sandbox option', ['--sandbox', 'read-only'], R.unknownWord],
  ['the long model option', ['--model', 'zz'], R.unknownWord],
  ['the short image option', ['-i', IMAGE_REF], R.unknownWord],
  ['an option joined with =', ['--config=model_reasoning_effort=high'], R.unknownWord],
  ['a working directory override', ['-C', 'zz-dir'], R.unknownWord],
  ['the long working directory override', ['--cd', 'zz-dir'], R.unknownWord],
  ['a worktree', ['--worktree'], R.unknownWord],
  ['an extra writable directory', ['--add-dir', 'zz-dir'], R.unknownWord],
  ['a profile', ['-p', 'zz'], R.unknownWord],
  ['the long profile option', ['--profile', 'zz'], R.unknownWord],
  ['a remote', ['--remote', 'zz'], R.unknownWord],
  ['a remote auth token variable', ['--remote-auth-token-env', 'ZZ_TOKEN_VAR'], R.unknownWord],
  ['an approval policy', ['-a', 'never'], R.unknownWord],
  ['approving on behalf of the user', ['--approve-for-me'], R.unknownWord],
  ['bypassing approvals and the sandbox', ['--dangerously-bypass-approvals-and-sandbox'], R.unknownWord],
  ['bypassing hook trust', ['--dangerously-bypass-hook-trust'], R.unknownWord],
  ['ignoring the user config', ['--ignore-user-config'], R.unknownWord],
  ['ignoring rules', ['--ignore-rules'], R.unknownWord],
  ['enabling a feature', ['--enable', 'apps'], R.unknownWord],
  ['disabling a feature', ['--disable', 'apps'], R.unknownWord],
  ['a user supplied --no-daemon', ['--no-daemon'], R.unknownWord],
];

for (const [name, words, embeddedDetail] of REJECTED_OPTIONS) {
  test(`rejects ${name}`, () => {
    assertRejected(words, R.notExec);
    assertRejected(intoReview(words), embeddedDetail);
    assertRejected(['exec', ...words, '-'], embeddedDetail);
  });
}

// --- 拒否する形: 表に無い -c ------------------------------------------------------------------

// [名前, -c の値, 細目]
const REJECTED_CONFIG_OVERRIDES = [
  ['enabling apps', 'features.apps=true', R.configKey],
  ['enabling connectors', 'features.connectors=true', R.configKey],
  ['enabling browser use', 'features.browser_use=true', R.configKey],
  ['enabling computer use', 'features.computer_use=true', R.configKey],
  ['overriding the credentials store', 'cli_auth_credentials_store=keyring', R.configKey],
  ['trusting a project', 'projects."/zz".trust_level="trusted"', R.configKey],
  ['adding an MCP server', 'mcp_servers.zz.command=true', R.configKey],
  ['an approval policy override', 'approval_policy=never', R.configKey],
  ['a model override', 'model=zz', R.configKey],
  ['a reasoning effort value with a space', 'model_reasoning_effort= high', R.valueShape],
  ['disabling image generation', 'features.image_generation=false', R.valueShape],
];

for (const [name, value, detail] of REJECTED_CONFIG_OVERRIDES) {
  test(`rejects ${name} through -c`, () => {
    assertRejected(['-c', value], R.notExec);
    assertRejected(['exec', '-c', value, '-'], detail);
    assertRejected(intoReview(['-c', value]), detail);
  });
}

test('rejects -c values that only resemble an allowed key', () => {
  assertRejected(['exec', '-c', 'model_reasoning_effort_extra=high', '-'], R.configKey);
  assertRejected(['exec', '-c', 'model_reasoning_effort=HIGH', '-'], R.valueShape);
  assertRejected(['exec', '-c', 'model_reasoning_effort=', '-'], R.valueShape);
  assertRejected(['exec', '-c', 'model_reasoning_effort="high"', '-'], R.valueShape);
  assertRejected(['exec', '-c', 'features.image_generation=True', '-'], R.valueShape);
  assertRejected(['exec', '-c', ' model_reasoning_effort=high', '-'], R.configKey);
});

// --- --ephemeral と読む範囲を縛る組 ------------------------------------------------------------
//
// 名指しのフォルダの確かめはファイルの種類と実パスを見るので、隔離の一時フォルダ（HOME もその中）に
// フォルダを作って試す。隔離の中では os.homedir() が隔離の HOME を返す。

const SCOPE_ID = '3fa9c1d2';
const scopeProfile = (id = SCOPE_ID) => `default_permissions="cjob-ro-${id}"`;
const scopeFilesystem = (roots, { id = SCOPE_ID, head = '":root"="deny", ":minimal"="read", ":tmpdir"="deny", ":slash_tmp"="deny", ',
  access = 'read' } = {}) =>
  `permissions.cjob-ro-${id}.filesystem={${head}${roots.map(root => `"${root}"="${access}", `).join('')}":workspace_roots"={"."="read"}}`;

// 読む範囲を縛るジョブで、そのツールが並べる引数の形（-s は無い）。
function scopedJobArgs(roots, { profile = scopeProfile(), filesystem = scopeFilesystem(roots), extra = [] } = {}) {
  return ['exec', '--skip-git-repo-check', '--json', '-m', MODEL, '-c', 'model_reasoning_effort=high',
    '-c', profile, '-c', filesystem, ...extra, '-'];
}

async function scopeFolders(t) {
  const isolation = await setupCodexIsolation(t);
  const home = isolation.env.HOME;
  assert.equal(homedir(), home, 'the isolation points the home folder at its own temporary folder');
  const read = join(isolation.root, 'zz-read', 'map');
  const second = join(isolation.root, 'zz-read', 'notes');
  await mkdir(read, { recursive: true, mode: 0o700 });
  await mkdir(second, { recursive: true, mode: 0o700 });
  return { isolation, root: isolation.root, home, read, second };
}

test('accepts the read scope job form (no -s, one named folder)', async t => {
  const { isolation, read } = await scopeFolders(t);
  const args = scopedJobArgs([read]);
  assert.deepEqual(args, ['exec', '--skip-git-repo-check', '--json', '-m', MODEL, '-c', 'model_reasoning_effort=high',
    '-c', 'default_permissions="cjob-ro-3fa9c1d2"',
    '-c', `permissions.cjob-ro-3fa9c1d2.filesystem={":root"="deny", ":minimal"="read", ":tmpdir"="deny", ":slash_tmp"="deny", "${read}"="read", ":workspace_roots"={"."="read"}}`,
    '-']);
  assertAccepted(args, { configOverrides: ['model_reasoning_effort=high', args[8], args[10]] });
  assertAccepted(args, { caller: LAUNCH_CALLER.shim });
  assertAccepted(scopedJobArgs([read], { extra: ['--ephemeral'] }));
  assert.equal(isolation.spawnCalls.length, 0);
  assert.equal(isolation.refusedChildProcesses.length, 0);
});

test('a sample read scope value has the allowed shape and is refused only because the sample folder does not exist', async t => {
  await scopeFolders(t);
  const example = scopeFilesystem(['/Users/example/wiki/map']);
  assert.equal(example, 'permissions.cjob-ro-3fa9c1d2.filesystem={":root"="deny", ":minimal"="read", ":tmpdir"="deny", '
    + '":slash_tmp"="deny", "/Users/example/wiki/map"="read", ":workspace_roots"={"."="read"}}');
  assert.ok(ALLOWED_CONFIG_OVERRIDES[3].pattern.test(example));
  assert.ok(ALLOWED_CONFIG_OVERRIDES[2].pattern.test('default_permissions="cjob-ro-3fa9c1d2"'));
  assertRejected(scopedJobArgs(['/Users/example/wiki/map']), R.readRootMissing);
});

test('accepts several named folders, including one under the home folder', async t => {
  const { home, read, second } = await scopeFolders(t);
  const underHome = join(home, 'zz-wiki', 'map');
  await mkdir(underHome, { recursive: true, mode: 0o700 });
  assertAccepted(scopedJobArgs([read, second, underHome]));
  assertAccepted(['exec', '-c', scopeFilesystem([read]), '--ephemeral', '-c', scopeProfile(), '-']);
});

test('accepts --ephemeral alone in the review job form with -s read-only', () => {
  const args = intoReview(['--ephemeral']);
  assert.deepEqual(args, ['exec', '-s', 'read-only', '--skip-git-repo-check', '-c', 'model_reasoning_effort=high', '--json',
    '--ephemeral', '-']);
  assertAccepted(args, { configOverrides: ['model_reasoning_effort=high'] });
  assertAccepted(['exec', '--ephemeral', '-']);
});

test('rejects --ephemeral twice and the read scope pair given twice', async t => {
  const { read } = await scopeFolders(t);
  assertRejected(intoReview(['--ephemeral', '--ephemeral']), R.duplicate);
  assertRejected(scopedJobArgs([read], { extra: ['-c', scopeProfile()] }), R.duplicate);
  assertRejected(scopedJobArgs([read], { extra: ['-c', scopeFilesystem([read])] }), R.duplicate);
  // 名の違う2つ目も、同じキーの2回目として断る。
  assertRejected(scopedJobArgs([read], { extra: ['-c', scopeFilesystem([read], { id: '00000000' })] }), R.duplicate);
  assertRejected(scopedJobArgs([read, read]), R.duplicate);
});

test('rejects only one half of the read scope pair, different ids, and the pair with -s', async t => {
  const { read } = await scopeFolders(t);
  assertRejected(['exec', '-c', scopeProfile(), '-'], R.readScopeUnpaired);
  assertRejected(['exec', '-c', scopeFilesystem([read]), '-'], R.readScopeUnpaired);
  assertRejected(intoReview(['-c', scopeProfile()]), R.readScopeUnpaired);
  assertRejected(scopedJobArgs([read], { profile: scopeProfile('0123abcd') }), R.readScopeMismatch);
  for (const sandbox of ALLOWED_SANDBOX_VALUES) {
    assertRejected(scopedJobArgs([read], { extra: ['-s', sandbox] }), R.readScopeWithSandbox);
  }
  assertRejected(intoReview(['-c', scopeProfile(), '-c', scopeFilesystem([read])]), R.readScopeWithSandbox);
});

test('rejects read scope values outside the allowed shape', async t => {
  const { read } = await scopeFolders(t);
  // [名前, -c の値, 細目]
  const cases = [
    ['write access', scopeFilesystem([read], { access: 'write' }), R.valueShape],
    ['another key in the table', scopeFilesystem([read], {
      head: '":root"="deny", ":minimal"="read", ":tmpdir"="read", ":slash_tmp"="deny", ' }), R.valueShape],
    ['an extra key in the table', scopeFilesystem([read], {
      head: '":root"="deny", ":minimal"="read", ":tmpdir"="deny", ":slash_tmp"="deny", ":home"="read", ' }), R.valueShape],
    ['no named folder', scopeFilesystem([]), R.valueShape],
    ['a delete character in a folder', scopeFilesystem([`${read}\x7f`]), R.valueShape],
    ['a newline in a folder', scopeFilesystem([`${read}\nzz`]), R.valueShape],
    ['a quote in a folder', scopeFilesystem([`${read}"zz`]), R.valueShape],
    ['a backslash in a folder', scopeFilesystem([`${read}\\zz`]), R.valueShape],
    ['an uppercase id in the filesystem key', scopeFilesystem([read], { id: '3FA9C1D2' }), R.configKey],
    ['a short id in the filesystem key', scopeFilesystem([read], { id: '3fa9c1d' }), R.configKey],
    ['another permissions key', `permissions.cjob-ro-${SCOPE_ID}.network={"enabled"=true}`, R.configKey],
    ['another profile name', `permissions.zz.filesystem={":root"="read"}`, R.configKey],
    ['a built-in profile', 'default_permissions=":danger-full-access"', R.valueShape],
    ['an uppercase id in the profile', scopeProfile('3FA9C1D2'), R.valueShape],
    ['a trailing space', `${scopeFilesystem([read])} `, R.valueShape],
  ];
  for (const [name, value, detail] of cases) {
    const result = matchLaunchForm(['exec', '-c', value, '-c', scopeProfile(), '-']);
    assert.equal(result.ok, false, name);
    assert.equal(result.detail, detail, name);
  }
});

test('rejects named folders that are not plain absolute paths', async t => {
  const { read } = await scopeFolders(t);
  for (const root of [`${read}/..`, `${read}/../notes`, `${read}/.`, `${read}//zz`, `${read}/`, '/', `/${read}`]) {
    assertRejected(scopedJobArgs([root]), R.readRootShape);
  }
  // `/` で始まらないものは、表の形に合わない。
  for (const root of ['zz-read/map', './zz', '~/zz', '']) assertRejected(scopedJobArgs([root]), R.valueShape);
});

test('rejects the home folder, the folders above it, and the credential and setting folders under it', async t => {
  const { root, home, read } = await scopeFolders(t);
  for (const name of READ_SCOPE_DENIED_HOME_FOLDERS) await mkdir(join(home, name, 'zz'), { recursive: true, mode: 0o700 });
  for (const denied of [home, root, dirname(root), join(home, '.ssh'), join(home, '.ssh', 'zz'), join(home, '.config', 'zz'),
    join(home, '.claude'), join(home, '.codex', 'zz'), join(home, '.codex-accounts'), join(home, '.codex-accounts-retired', 'zz'),
    join(home, '.aws'), join(home, '.aws', 'zz'), join(home, '.gnupg'), join(home, '.gnupg', 'zz'), join(home, '.docker'),
    join(home, '.docker', 'zz'), join(home, 'Library'), join(home, 'Library', 'Keychains'), join(home, 'Library', 'Keychains', 'zz')]) {
    assertRejected(scopedJobArgs([denied]), R.readRootDenied);
    // 1つ目が通っても、2つ目で断る。
    assertRejected(scopedJobArgs([read, denied]), R.readRootDenied);
  }
  // Library の下でも、Keychains に重ならないフォルダは通す。
  const libraryOther = join(home, 'Library', 'zz-other');
  await mkdir(libraryOther, { recursive: true, mode: 0o700 });
  assertAccepted(scopedJobArgs([libraryOther]));
  // 拒む置き場は、在らなくても字で拒む（ファイルの道具に触れる前に断る）。
  await rm(join(home, '.ssh'), { recursive: true });
  assertRejected(scopedJobArgs([join(home, '.ssh', 'zz')]), R.readRootDenied);
});

test('rejects a named folder that overlaps the real place of a linked setting folder', async t => {
  const { root, home } = await scopeFolders(t);
  const dotfiles = join(root, 'zz-dotfiles');
  await mkdir(join(dotfiles, 'config', 'zz'), { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true });
  await symlink(join(dotfiles, 'config'), join(home, '.config'));
  assertRejected(scopedJobArgs([join(dotfiles, 'config', 'zz')]), R.readRootDenied);
  assertRejected(scopedJobArgs([dotfiles]), R.readRootDenied);
});

// macOS では /System/Volumes/Data の下（ファームリンク）・/.nofollow と /.resolve の下（解き方の印）・/.vol の
// 下（番号での指し方）のパスがホームなどを別の字で指し、その実パスは別名の字のまま返る。根は字で拒むので、
// この道が無い OS（Linux など）でも同じに断る（ファイルの道具に触れる前に断る）。
test('rejects a named folder that overlaps a macOS alias root, whether or not it exists', async t => {
  const { home, read } = await scopeFolders(t);
  assert.deepEqual([...READ_SCOPE_ALIAS_ROOTS], ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol']);
  for (const denied of [`/System/Volumes/Data${home}/.ssh`, `/System/Volumes/Data${home}/zz-wiki`,
    '/System/Volumes/Data/Users/example/wiki/map', '/System/Volumes/Data', '/System/Volumes', '/System',
    `/.nofollow${home}/.ssh`, '/.nofollow/Users/example/wiki', '/.nofollow', `/.resolve/1${home}/zz-wiki`, '/.resolve',
    '/.vol/1/2', '/.vol']) {
    assertRejected(scopedJobArgs([denied]), R.readRootDenied);
    assertRejected(scopedJobArgs([read, denied]), R.readRootDenied);
  }
  // 字の似たほかの置き場は、この決まりでは断らない（在らないので、在るかの確かめで断る）。
  assertRejected(scopedJobArgs(['/System/VolumesZZ/zz']), R.readRootMissing);
  assertRejected(scopedJobArgs(['/.nofollowZZ/zz']), R.readRootMissing);
});

// 実体（装置と i-node）の照合。リンクでない別名の道を試験の中で作るのは難しいので、ファイルの道具を差し替え、
// `/zz-alias<パス>` を `<パス>` と同じ実体として返す（stat はその先の実物を見て、realpath は字のまま返す）。
const ALIAS_PREFIX = '/zz-alias';
function aliasFs({ failOn = null } = {}) {
  const target = path => (path === ALIAS_PREFIX ? '/' : path.startsWith(`${ALIAS_PREFIX}/`) ? path.slice(ALIAS_PREFIX.length) : path);
  return Object.freeze({
    stat(path, options) {
      if (path === failOn) throw Object.assign(new Error('zz stat failure'), { code: 'EACCES' });
      return statSync(target(path), options);
    },
    realpath: path => (target(path) === path ? realpathSync.native(path) : path),
  });
}

test('rejects a named folder whose identity is a denied place or under it, the home folder, or above them', async t => {
  const { root, home, read } = await scopeFolders(t);
  for (const name of ['.ssh', join('Library', 'Keychains')]) await mkdir(join(home, name, 'zz'), { recursive: true, mode: 0o700 });
  await mkdir(join(home, 'zz-wiki'), { recursive: true, mode: 0o700 });
  const readScopeFs = aliasFs();
  const match = roots => matchLaunchForm(scopedJobArgs(roots), { readScopeFs });
  for (const denied of [`${ALIAS_PREFIX}${home}/.ssh`, `${ALIAS_PREFIX}${home}/.ssh/zz`, `${ALIAS_PREFIX}${home}/Library`,
    `${ALIAS_PREFIX}${home}/Library/Keychains/zz`, `${ALIAS_PREFIX}${home}`, `${ALIAS_PREFIX}${root}`, ALIAS_PREFIX]) {
    assert.equal(match([denied]).detail, R.readRootDenied, denied);
    assert.equal(match([read, denied]).detail, R.readRootDenied, denied);
  }
  // 別名でも、ホームの下のほかのフォルダと、拒む所に重ならないフォルダは通す。
  assert.equal(match([`${ALIAS_PREFIX}${home}/zz-wiki`]).ok, true);
  assert.equal(match([`${ALIAS_PREFIX}${read}`, read]).ok, true);
});

test('rejects a named folder that overlaps the identity of the account root, and refuses when an identity cannot be read', async t => {
  const { root, read } = await scopeFolders(t);
  const accountsDir = join(root, 'zz-place', 'accounts');
  await mkdir(join(accountsDir, 'zz-one'), { recursive: true, mode: 0o700 });
  for (const denied of [`${ALIAS_PREFIX}${accountsDir}/zz-one`, `${ALIAS_PREFIX}${dirname(accountsDir)}`]) {
    assert.equal(matchLaunchForm(scopedJobArgs([denied]), { accountsDir, readScopeFs: aliasFs() }).detail, R.readRootDenied);
  }
  // 名指しのフォルダの祖先の実体が求められなければ通さない。
  assert.equal(matchLaunchForm(scopedJobArgs([read]), { readScopeFs: aliasFs({ failOn: dirname(read) }) }).detail,
    R.readRootDenied);
  // 拒む所の実体が、在らない以外の誤りで求められなければ通さない。
  assert.equal(matchLaunchForm(scopedJobArgs([read]), { accountsDir, readScopeFs: aliasFs({ failOn: accountsDir }) }).detail,
    R.readRootDenied);
  assert.equal(matchLaunchForm(scopedJobArgs([read]), { accountsDir, readScopeFs: aliasFs() }).ok, true);
  assert.throws(() => matchLaunchForm(scopedJobArgs([read]), { readScopeFs: { stat: statSync } }), TypeError);
});

// 本物の /.nofollow は macOS にだけ在る。在るときだけ、その下の別名で拒む置き場を名指しして断ることを見る。
test('rejects a real /.nofollow alias of a denied place when the system has it', { skip: !existsSync('/.nofollow') }, async t => {
  const { home } = await scopeFolders(t);
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  assertRejected(scopedJobArgs([`/.nofollow${home}/.ssh`]), R.readRootDenied);
  assertRejected(scopedJobArgs([`/.nofollow${home}`]), R.readRootDenied);
});

test('rejects a named folder that overlaps the root of the account folders when it is given', async t => {
  const { root, read } = await scopeFolders(t);
  const place = join(root, 'zz-place');
  const accountsDir = join(place, 'accounts');
  await mkdir(join(accountsDir, 'zz-one'), { recursive: true, mode: 0o700 });
  for (const denied of [place, accountsDir, join(accountsDir, 'zz-one')]) {
    assert.equal(matchLaunchForm(scopedJobArgs([denied]), { accountsDir }).detail, R.readRootDenied);
  }
  assert.equal(matchLaunchForm(scopedJobArgs([place])).ok, true, 'without the root, the folder itself is allowed');
  assert.equal(matchLaunchForm(scopedJobArgs([read]), { accountsDir }).ok, true);
  assert.throws(() => matchLaunchForm(scopedJobArgs([read]), { accountsDir: 'zz-relative' }), TypeError);
});

test('rejects a named folder that is missing, is not a folder, or is not its own real path', async t => {
  const { root, read } = await scopeFolders(t);
  assertRejected(scopedJobArgs([join(root, 'zz-absent')]), R.readRootMissing);
  const file = join(root, 'zz-read', 'zz-file');
  await writeFile(file, 'zz\n', { flag: 'wx' });
  assertRejected(scopedJobArgs([file]), R.readRootMissing);
  const link = join(root, 'zz-read', 'zz-link');
  await symlink(read, link);
  assertRejected(scopedJobArgs([link]), R.readRootNotPhysical);
  const throughLink = join(root, 'zz-read-link');
  await symlink(join(root, 'zz-read'), throughLink);
  assertRejected(scopedJobArgs([join(throughLink, 'map')]), R.readRootNotPhysical);
});

test('read scope rejections carry no named folder', async t => {
  const { root } = await scopeFolders(t);
  const marker = join(root, 'zz-secret-marker-ZZ-PATH-MARKER');
  const result = matchLaunchForm(scopedJobArgs([marker]));
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes('ZZ-PATH-MARKER'));
});

// --- 拒否する形: 語の完全一致 ----------------------------------------------------------------

// --- 拒むだけの権限の組 ------------------------------------------------------------------------
//
// 組は4つの -c（sandbox_mode・extends・filesystem・default_permissions）で、-s の代わりに置く。path は字の形だけを
// 見るので、フォルダは作らない。

const DENY_RO = 'claude-ro-3fa9c1d2';
const DENY_WS = 'claude-ws-3fa9c1d2';
const DENY_PATHS = Object.freeze(['/Users/example/.zz/auth.json', '/**/settings.local.json',
  '/Users/example/Library/Application Support/x/*/home/auth.json*', '/Users/example/zz/key?.pem']);
const denyFilesystem = (name, paths) =>
  `permissions.${name}.filesystem={${paths.map(path => `"${path}" = "deny"`).join(',')}}`;

// 組の4つの値。要る所だけを差し替え、null にした物は抜く。
function denyValues(name, { paths = DENY_PATHS, ...changes } = {}) {
  const values = {
    mode: 'sandbox_mode="read-only"',
    base: `permissions.${name}.extends="${name.startsWith('claude-ro-') ? ':read-only' : ':workspace'}"`,
    filesystem: denyFilesystem(name, paths),
    profile: `default_permissions="${name}"`,
    ...changes,
  };
  return Object.values(values).filter(value => value !== null);
}
const asOverrides = values => values.flatMap(value => ['-c', value]);
const denyJobArgs = (values, extra = []) =>
  ['exec', '--skip-git-repo-check', '-c', 'model_reasoning_effort=high', '--json', ...asOverrides(values), ...extra, '-'];

test('accepts the deny-only profile written out word by word', () => {
  assertAccepted(['exec', '-c', 'sandbox_mode="read-only"', '-c', 'permissions.claude-ro-0123abcd.extends=":read-only"',
    '-c', 'permissions.claude-ro-0123abcd.filesystem={"/Users/example/a b.json" = "deny","/**/settings.local.json" = "deny"}',
    '-c', 'default_permissions="claude-ro-0123abcd"', '-']);
  assertAccepted(['exec', '-c', 'sandbox_mode="read-only"', '-c', 'permissions.claude-ws-0123abcd.extends=":workspace"',
    '-c', 'permissions.claude-ws-0123abcd.filesystem={"/Users/example/a b.json" = "deny"}',
    '-c', 'default_permissions="claude-ws-0123abcd"', '-']);
});

test('accepts the deny-only profile for both names, with one or many paths, in any order, for exec and shim', () => {
  const many = Array.from({ length: 30 }, (_, i) => `/Users/example/zz dir ${i}/**/auth?.json*`);
  for (const name of [DENY_RO, DENY_WS]) {
    for (const paths of [['/Users/example/zz.json'], DENY_PATHS, many]) {
      const values = denyValues(name, { paths });
      for (const order of [values, [...values].reverse(), [values[2], values[0], values[3], values[1]]]) {
        for (const caller of Object.values(LAUNCH_CALLER)) {
          assertAccepted(denyJobArgs(order), { caller, configOverrides: ['model_reasoning_effort=high', ...order] });
        }
      }
    }
  }
});

test('accepts the deny-only profile together with a model, --ephemeral, and the image job form', () => {
  for (const name of [DENY_RO, DENY_WS]) {
    const values = denyValues(name);
    assertAccepted(denyJobArgs(values, ['-m', MODEL, '--ephemeral']));
    assertAccepted(denyJobArgs(values, ['-c', 'features.image_generation=true', '--image', IMAGE_REF, '--image', 'zz dir/b.webp', '--']),
      { configOverrides: ['model_reasoning_effort=high', ...values, 'features.image_generation=true'] });
  }
});

test('rejects the deny-only profile when any of the four is missing', () => {
  for (const name of [DENY_RO, DENY_WS]) {
    const values = denyValues(name);
    for (let bits = 1; bits < 15; bits += 1) {
      assertRejected(denyJobArgs(values.filter((_, i) => bits & (1 << i))), R.denyOnlyIncomplete);
    }
  }
});

test('rejects the deny-only profile when the names differ', () => {
  const other = denyValues('claude-ro-00000000');
  const values = denyValues(DENY_RO);
  for (const i of [1, 2, 3]) {
    assertRejected(denyJobArgs(values.map((value, at) => (at === i ? other[i] : value))), R.denyOnlyMismatch);
  }
  // 16進8桁が同じでも、ro と ws は違う名。
  const ws = denyValues(DENY_WS);
  for (const i of [1, 2, 3]) {
    assertRejected(denyJobArgs(values.map((value, at) => (at === i ? ws[i] : value))), R.denyOnlyMismatch);
  }
});

test('rejects the deny-only profile with -s, with the read scope pair, or with a key given twice', async t => {
  const { read } = await scopeFolders(t);
  for (const name of [DENY_RO, DENY_WS]) {
    const values = denyValues(name);
    for (const sandbox of ALLOWED_SANDBOX_VALUES) {
      assertRejected(denyJobArgs(values, ['-s', sandbox]), R.denyOnlyWithSandbox);
    }
    for (const value of values) assertRejected(denyJobArgs(values, ['-c', value]), R.duplicate);
    assertRejected(denyJobArgs(values, ['-c', denyFilesystem('claude-ro-00000000', ['/zz'])]), R.duplicate);
    assertRejected(denyJobArgs(values, ['-c', scopeProfile()]), R.duplicate);
    assertRejected(denyJobArgs(values, ['-c', scopeFilesystem([read])]), R.denyOnlyWithReadScope);
    for (const value of values.slice(0, 3)) {
      assertRejected(scopedJobArgs([read], { extra: ['-c', value] }), R.denyOnlyWithReadScope);
    }
    assertRejected(denyJobArgs(denyValues(name, { profile: scopeProfile() })), R.denyOnlyWithReadScope);
    assertRejected(denyJobArgs(denyValues(name, { paths: ['/zz', '/zz'] })), R.duplicate);
  }
});

test('rejects deny-only profile values outside the allowed shape', () => {
  const table = body => ({ filesystem: `permissions.${DENY_WS}.filesystem=${body}` });
  const withPath = path => ({ filesystem: denyFilesystem(DENY_WS, ['/ok', path]) });
  // [名前, 差し替え, 細目]
  const cases = [
    ['a writable sandbox mode', { mode: 'sandbox_mode="workspace-write"' }, R.valueShape],
    ['full access', { mode: 'sandbox_mode="danger-full-access"' }, R.valueShape],
    ['a sandbox mode without quotes', { mode: 'sandbox_mode=read-only' }, R.valueShape],
    ['a ws name on the read-only base', { base: `permissions.${DENY_WS}.extends=":read-only"` }, R.valueShape],
    ['an ro name on the workspace base', { base: `permissions.${DENY_RO}.extends=":workspace"` }, R.valueShape],
    ['the full access base', { base: `permissions.${DENY_WS}.extends=":danger-full-access"` }, R.valueShape],
    ['another profile as the base', { base: `permissions.${DENY_WS}.extends="zz"` }, R.valueShape],
    ['a built-in profile', { profile: 'default_permissions=":workspace"' }, R.valueShape],
    ['an uppercase id in the profile', { profile: 'default_permissions="claude-ws-3FA9C1D2"' }, R.valueShape],
    ['a long id in the profile', { profile: 'default_permissions="claude-ws-3fa9c1d20"' }, R.valueShape],
    ['another name in the profile', { profile: 'default_permissions="claude-rw-3fa9c1d2"' }, R.valueShape],
    ['an uppercase id in the base key', { base: 'permissions.claude-ws-3FA9C1D2.extends=":workspace"' }, R.configKey],
    ['a short id in the filesystem key', { filesystem: 'permissions.claude-ws-3fa9c1d.filesystem={"/zz" = "deny"}' }, R.configKey],
    ['a network key', { base: `permissions.${DENY_WS}.network={"enabled"=true}` }, R.configKey],
    ['the whole table at once', { base: `permissions.${DENY_WS}={"extends"=":workspace"}` }, R.configKey],
    ['a single path key', { filesystem: `permissions.${DENY_WS}.filesystem."/zz"="write"` }, R.configKey],
    ['an empty table', table('{}'), R.valueShape],
    ['a read entry', table('{"/zz" = "read"}'), R.valueShape],
    ['a write entry after a deny entry', table('{"/zz" = "deny","/yy" = "write"}'), R.valueShape],
    ['a write entry before a deny entry', table('{"/yy" = "write","/zz" = "deny"}'), R.valueShape],
    ['the old word for deny', table('{"/zz" = "none"}'), R.valueShape],
    ['no spaces around =', table('{"/zz"="deny"}'), R.valueShape],
    ['two spaces around =', table('{"/zz"  = "deny"}'), R.valueShape],
    ['a space after the comma', table('{"/zz" = "deny", "/yy" = "deny"}'), R.valueShape],
    ['a trailing comma', table('{"/zz" = "deny",}'), R.valueShape],
    ['a trailing space', table('{"/zz" = "deny"} '), R.valueShape],
    ['a trailing newline', table('{"/zz" = "deny"}\n'), R.valueShape],
    ['words after the table', table('{"/zz" = "deny"},x={"/yy" = "deny"}'), R.valueShape],
    ['a nested table', table('{"/zz" = {"." = "deny"}}'), R.valueShape],
    ['a nested workspace table', table('{"/zz" = "deny",":workspace_roots" = {"." = "write"}}'), R.valueShape],
    ['a literal string path', table("{'/zz' = \"deny\"}"), R.valueShape],
    ...[':root', ':minimal', ':tmpdir', ':slash_tmp', ':workspace_roots', '~/zz', 'zz/a', './zz', '*', '**/zz', ' /zz', '']
      .map(path => [`the path ${JSON.stringify(path)}`, withPath(path), R.valueShape]),
    ...['/zz"a', '/zz\\a', '/zz\ta', '/zz\na', '/zz\ra', '/zz\0a', '/zz\x1ba', '/zz\x7fa']
      .map(path => [`the path ${JSON.stringify(path)}`, withPath(path), R.valueShape]),
  ];
  assertAccepted(denyJobArgs(denyValues(DENY_WS)));
  for (const [name, changes, detail] of cases) {
    const result = matchLaunchForm(denyJobArgs(denyValues(DENY_WS, changes)));
    assert.equal(result.ok, false, name);
    assert.equal(result.detail, detail, name);
  }
});

test('deny-only profile rejections carry no path or name', () => {
  for (const values of [denyValues(DENY_WS).slice(1), denyValues(DENY_WS, { filesystem: denyFilesystem(DENY_WS, ['zz-marker']) })]) {
    const text = JSON.stringify(matchLaunchForm(denyJobArgs(values)));
    assert.ok(!/example|zz-marker|3fa9c1d2/.test(text), text);
  }
});

test('matching a very long deny-only filesystem value stays fast, whether it matches or not', () => {
  const long = Array.from({ length: 20_000 }, (_, i) => `/zz/${i}/** * ? /auth.json*`);
  const good = denyFilesystem(DENY_WS, long);
  const bad = [
    good.slice(0, -1), // 閉じの } が無い
    `${good.slice(0, -1)},}`,
    denyFilesystem(DENY_WS, [`/${' *'.repeat(300_000)}\n`]), // 1つの長い path の末尾だけが合わない
    `permissions.${DENY_WS}.filesystem={"/${'a'.repeat(600_000)}`,
  ];
  const started = process.hrtime.bigint();
  assertAccepted(denyJobArgs(denyValues(DENY_WS, { filesystem: good })));
  for (const filesystem of bad) {
    assert.equal(matchLaunchForm(denyJobArgs(denyValues(DENY_WS, { filesystem }))).detail, R.valueShape);
  }
  // 長さの2乗の手間なら数分かかる長さなので、混んだ機械でも余る上限にする。
  assert.ok(Number(process.hrtime.bigint() - started) / 1e9 < 5);
});

test('matches each word exactly, including whitespace, quotes, and case', () => {
  assertRejected(['exec', '--json', ' -'], R.stdinMarker);
  assertRejected(['exec', '--JSON', '-'], R.unknownWord);
  assertRejected(['exec', ' --json', '-'], R.unknownWord);
  assertRejected(['exec', '-s', "'read-only'", '-'], R.valueShape);
  assertRejected(['exec', '-s', 'Read-Only', '-'], R.valueShape);
  assertRejected(['EXEC', '-'], R.notExec);
  assertRejected([' exec', '-'], R.notExec);
  assertRejected(['--Version'], R.notExec);
  assertRejected(['"--version"'], R.notExec);
  assertRejected(['exec', '"-"'], R.stdinMarker);
  assertRejected(['exec', ''], R.stdinMarker);
  assertRejected(['exec', '', '-'], R.unknownWord);
  assertRejected([''], R.notExec);
});

test('rejects model names and image paths outside the allowed shapes', () => {
  assert.ok(MODEL_NAME_PATTERN.test(MODEL));
  assertRejected(intoReview(['-m', '-zz']), R.valueShape);
  assertRejected(intoReview(['-m', 'zz model']), R.valueShape);
  assertRejected(intoReview(['-m', '']), R.valueShape);
  assertRejected(intoReview(['-m', '.zz']), R.valueShape);
  assertRejected(['exec', '--image', '--json', '--', '-'], R.valueShape);
  assertRejected(['exec', '--image', '', '--', '-'], R.valueShape);
  assertRejected(['exec', '--image', '--', '-'], R.valueShape);
});

test('rejects input that is not a list of words', () => {
  assertRejected('exec -', R.notWords);
  assertRejected(null, R.notWords);
  assertRejected(undefined, R.notWords);
  assertRejected(['exec', 1, '-'], R.notWords);
});

// --- 表と拒否の行 ----------------------------------------------------------------------------

test('the pass-through key table has exactly the keys tools that launch Codex CLI jobs pass', () => {
  assert.deepEqual(ALLOWED_CONFIG_OVERRIDES.map(entry => entry.key), [
    'model_reasoning_effort', 'features.image_generation', 'default_permissions', 'permissions.cjob-ro-<id>.filesystem',
    'sandbox_mode', 'permissions.<name>.extends', 'permissions.<name>.filesystem',
  ]);
  assert.deepEqual([...ALLOWED_SANDBOX_VALUES], ['read-only', 'workspace-write']);
  assert.deepEqual([...READ_SCOPE_DENIED_HOME_FOLDERS],
    ['.ssh', '.config', '.claude', '.codex', '.codex-accounts', '.codex-accounts-retired',
      '.aws', '.gnupg', '.docker', 'Library/Keychains']);
});

test('the rejection line carries only the kind word and never the rejected values', () => {
  assert.equal(formatArgumentRejected(), 'argument rejected (form)');
  const secretish = 'zz-secret-marker-ZZ-PATH-MARKER';
  for (const args of [['-C', secretish], ['exec', '-c', `mcp_servers.${secretish}.command=true`, '-'], [secretish]]) {
    const result = matchLaunchForm(args);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(secretish), 'the result has no argument value');
    assert.ok(!formatArgumentRejected(result.reason).includes(secretish));
    assert.ok(Object.values(FORM_REJECTION).includes(result.detail));
  }
});

test('matching never starts a child process', async t => {
  const isolation = await setupCodexIsolation(t);
  matchLaunchForm(REVIEW_ARGS);
  matchLaunchForm(IMAGE_ARGS);
  matchLaunchForm([]);
  matchLaunchForm(['--version']);
  matchLaunchForm(['resume', '--last']);
  assert.equal(isolation.spawnCalls.length, 0);
  assert.equal(isolation.refusedChildProcesses.length, 0);
});

// === 起動の引数の組立・--no-daemon・起動ごとの点検 ================================================
//
// 点検は本物の codex を起動しない。起動の関数を差し替え、偽の子プロセスの出力で判定を確かめる。
// MCP サーバが0件の偽の出力は、Codex CLI の版 0.157.1 が空のときに出すのと同じバイト列（`[]` と改行）。
// 1件の偽の出力と features list の偽の出力は合成のもので、実機の形との突き合わせは実機で行う。

const MCP_EMPTY_STDOUT = '[]\n';
const MCP_ONE_STDOUT = `${JSON.stringify([{ name: 'zz-server', enabled: true, transport: { type: 'stdio', command: 'zz-cmd' } }])}\n`;
const featuresStdout = ({
  apps = 'false', plugins = 'false', browser_use = 'false', browser_use_external = 'false',
  browser_use_full_cdp_access = 'false', computer_use = 'false', in_app_browser = 'false',
} = {}) =>
  `zz_other_feature   stable   true\napps   stable   ${apps}\nplugins   stable   ${plugins}\n`
  + `browser_use   stable   ${browser_use}\nbrowser_use_external   under development   ${browser_use_external}\n`
  + `browser_use_full_cdp_access   under development   ${browser_use_full_cdp_access}\n`
  + `computer_use   stable   ${computer_use}\nin_app_browser   stable   ${in_app_browser}\n`;
const WHEN_LISTED_FEATURES = [
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'in_app_browser',
];
const FEATURES_OK_STDOUT = featuresStdout();
const OUTPUT_MARKER = 'ZZ-OUTPUT-MARKER';
const FAKE_CODEX_BODY = '#!/bin/sh\n# zz-fake codex for tests (never executed)\n';

/**
 * 偽の子プロセス。標準出力の data → close(code, signal) の順に出来事を起こす。error なら error だけ。
 * hang なら close を起こさない。kill は記録し、止まった子として close を起こす。
 */
function fakeCheckChild({ stdout = [], code = 0, signal = null, error = null, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.kills = [];
  child.kill = sig => {
    child.kills.push(sig);
    setImmediate(() => child.emit('close', null, sig));
    return true;
  };
  setImmediate(() => {
    if (error) {
      child.emit('error', error);
      return;
    }
    for (const text of stdout) child.stdout.emit('data', Buffer.from(text));
    if (!hang) child.emit('close', code, signal);
  });
  return child;
}

/** 期限の記録。fireAtOnce なら、片付けられていない期限をすぐ（次の setImmediate で）起こす。 */
function checkScheduler({ fireAtOnce = false } = {}) {
  const delays = [];
  return {
    delays,
    setTimeout(fn, ms) {
      delays.push(ms);
      const handle = { cleared: false, unref() {} };
      if (fireAtOnce) setImmediate(() => { if (!handle.cleared) fn(); });
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
  };
}

const isFeaturesCheck = args => args.at(-2) === 'features' && args.at(-1) === 'list';

/**
 * 隔離・PATH に置いた偽の codex（起動はしない）・本物の codex の絶対パスの決め方で得たパス・
 * 作業フォルダとそのシンボリックリンク・起動の差し替え。
 */
async function guardHarness(t, { features = () => fakeCheckChild({ stdout: [FEATURES_OK_STDOUT] }),
  mcp = () => fakeCheckChild({ stdout: [MCP_EMPTY_STDOUT] }), scheduler = checkScheduler() } = {}) {
  const isolation = await setupCodexIsolation(t);
  const binDir = join(isolation.root, 'zz-bin');
  await mkdir(binDir, { mode: 0o700 });
  await writeFile(join(binDir, 'codex'), FAKE_CODEX_BODY, { flag: 'wx' });
  await chmod(join(binDir, 'codex'), 0o755);
  const found = findRealCodex({ env: { ...isolation.env, PATH: binDir } });
  assert.equal(found.reason, null);
  const codexPath = found.path;
  // 口座のフォルダ（config.toml は login が書く全文。フィードバックの設定の点検が読む）。
  const codexHome = join(isolation.root, 'zz-accounts', 'zz-one');
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  const setAccountConfig = text => writeFile(join(codexHome, 'config.toml'), text, { mode: 0o600 });
  await setAccountConfig(ACCOUNT_CONFIG_TOML);
  const workDir = join(isolation.root, 'zz-work');
  await mkdir(workDir, { mode: 0o700 });
  const realWorkDir = await realpath(workDir);
  const linkDir = join(isolation.root, 'zz-work-link');
  await symlink(workDir, linkDir);
  // 型2 の設定のフォルダの点検の根の検索を、隔離の一時フォルダの中で止める（自前の根の目印）。プロジェクトの
  // 層の外の置き場も、一時フォルダの中の在らないパスへ向ける。
  await gitRootMarker(isolation.root);
  const projectLayerPaths = testLayerPaths(isolation.root);
  const outside = [];
  const projectFs = confinedProjectFs(isolation.root, { outside });
  const env = Object.freeze({ ...isolation.env, ZZ_ENV_MARK: 'zz-env' });
  const children = [];
  isolation.registerSpawn(codexPath, (args, options) => {
    const child = (isFeaturesCheck(args) ? features : mcp)(args, options);
    children.push(child);
    return child;
  });
  const run = (args, extra = {}) => prepareGuardedLaunch({
    args, codexPath, codexHome, env, spawn: isolation.spawn, scheduler, processCwd: () => linkDir,
    projectFs, projectLayerPaths, ...extra,
  });
  return { isolation, codexPath, codexHome, env, realWorkDir, linkDir, children, scheduler, run, outside, setAccountConfig };
}

// --- 型2 の設定のフォルダの点検の試験の道具 -----------------------------------------------------

/** 自前の根の目印（中に HEAD の在る `.git` のフォルダ）を folder に作る。 */
async function gitRootMarker(folder) {
  await mkdir(join(folder, '.git'), { recursive: true, mode: 0o700 });
  await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/zz\n', { mode: 0o600 });
}

/** プロジェクトの層の外の置き場を、一時フォルダの中へ向けたもの（どれも作らなければ在らない）。 */
function testLayerPaths(root) {
  return Object.freeze({
    systemConfig: join(root, 'zz-etc', 'config.toml'),
    managedConfig: join(root, 'zz-etc', 'managed_config.toml'),
    managedPreferencesDir: join(root, 'zz-managed-preferences'),
  });
}

/**
 * 点検のファイルの道具。一時フォルダ root の外のパスは、本物の道具へ渡さずに ENOENT とし、outside に残す
 * （根の検索が一時フォルダの外へ出たかを見るため）。fail[方法](パス) が誤りの code を返せば、その誤りを投げる。
 * reads には readFile のパスを残す。
 */
function confinedProjectFs(root, { fail = {}, outside = [], reads = [] } = {}) {
  const inside = path => path === root || path.startsWith(`${root}/`);
  const wrap = (method, impl) => (path, ...rest) => {
    const key = String(path);
    if (method === 'readFile') reads.push(key);
    const code = fail[method]?.(key);
    if (code) throw Object.assign(new Error(`zz ${method} ${code}`), { code });
    if (!inside(key)) {
      outside.push(key);
      throw Object.assign(new Error('zz outside the test folder'), { code: 'ENOENT' });
    }
    return impl(path, ...rest);
  };
  return {
    lstat: wrap('lstat', lstatSync), stat: wrap('stat', statSync), readFile: wrap('readFile', readFileSync),
    readdir: wrap('readdir', readdirSync), realpath: wrap('realpath', realpathSync.native),
  };
}

/**
 * 型2 の点検だけを確かめる組。一時フォルダの中に、根の目印の在るプロジェクト（project）・口座のフォルダ
 * （config.toml は login が書く全文）・在らないプロジェクトの層の外の置き場を作る。
 */
async function projectHarness(t) {
  const isolation = await setupCodexIsolation(t);
  const root = isolation.root;
  const project = join(root, 'zz-project');
  await gitRootMarker(project);
  const codexHome = join(root, 'zz-accounts', 'zz-one');
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await writeFile(join(codexHome, 'config.toml'), ACCOUNT_CONFIG_TOML, { mode: 0o600 });
  const paths = testLayerPaths(root);
  const dir = async (...parts) => {
    const path = join(...parts);
    await mkdir(path, { recursive: true, mode: 0o700 });
    return realpath(path);
  };
  const check = (cwd, { fail, args = [...FIRST_LAYER_ARGS, NO_DAEMON_ARG], outside = [], reads = [], ...extra } = {}) =>
    checkProjectFolders({ cwd, codexHome, launchArgs: args, fs: confinedProjectFs(root, { fail, outside, reads }), paths, ...extra });
  const setAccountConfig = text => writeFile(join(codexHome, 'config.toml'), text, { mode: 0o600 });
  return { isolation, root, project, codexHome, paths, dir, check, setAccountConfig };
}

/** linked worktree の組（本体 main と、外側のフォルダ outer の下の作業ツリー wt）を作り、パスを返す。 */
async function linkedWorktree(root, name = 'zz-wt') {
  const main = join(root, `${name}-main`);
  await gitRootMarker(main);
  const gitDir = join(main, '.git', 'worktrees', name);
  await mkdir(gitDir, { recursive: true, mode: 0o700 });
  const outer = join(root, `${name}-outer`);
  await gitRootMarker(outer);
  const wt = join(outer, name);
  await mkdir(join(wt, 'sub'), { recursive: true, mode: 0o700 });
  await writeFile(join(wt, '.git'), `gitdir: ${gitDir}\n`, { mode: 0o600 });
  await writeFile(join(gitDir, 'gitdir'), `${join(wt, '.git')}\n`, { mode: 0o600 });
  await writeFile(join(gitDir, 'commondir'), '../..\n', { mode: 0o600 });
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/zz-wt\n', { mode: 0o600 });
  return { main: await realpath(main), outer: await realpath(outer), wt: await realpath(wt), gitDir: await realpath(gitDir) };
}

function assertUnverified(result, reason) {
  assert.equal(result.ok, false, `expected the guard check to stop with ${reason}`);
  assert.equal(result.kind, GUARD_UNVERIFIED_KIND);
  assert.equal(result.reason, reason);
  assert.equal(result.launch, undefined, 'nothing to launch');
  assert.equal(formatGuardUnverified(result.reason), `guard unverified (${reason})`);
  assert.ok(Object.isFrozen(result));
}

// --- 起動の引数の組立と --no-daemon ------------------------------------------------------------

test('adds --no-daemon once, right after the first layer, only for the interactive form', () => {
  assert.equal(NO_DAEMON_ARG, '--no-daemon');
  for (const caller of [LAUNCH_CALLER.exec, LAUNCH_CALLER.shim]) {
    const built = buildLaunchArgs([], { caller });
    assert.equal(built.ok, true);
    assert.equal(built.form, LAUNCH_FORM.interactive);
    assert.deepEqual([...built.launchArgs], [...FIRST_LAYER_ARGS, '--no-daemon']);
    assert.equal(built.launchArgs.indexOf('--no-daemon'), FIRST_LAYER_ARGS.length);
    assert.equal(built.launchArgs.filter(word => word === '--no-daemon').length, 1);
    assert.ok(Object.isFrozen(built) && Object.isFrozen(built.launchArgs));
  }
});

test('does not add --no-daemon to the non-interactive exec form or the version form', () => {
  const cases = [
    [REVIEW_ARGS, LAUNCH_FORM.exec],
    [IMAGE_ARGS, LAUNCH_FORM.exec],
    [JOB_RUNNER_SMOKE_ARGS, LAUNCH_FORM.exec],
    [jobRunnerArgs({ kind: 'exec', sandbox: 'read-only', reasoning: 'high', model: MODEL }), LAUNCH_FORM.exec],
    [['--version'], LAUNCH_FORM.version],
  ];
  for (const [args, form] of cases) {
    const before = [...args];
    const built = buildLaunchArgs(args);
    assert.equal(built.ok, true);
    assert.equal(built.form, form);
    assert.deepEqual([...built.launchArgs], [...FIRST_LAYER_ARGS, ...args], 'first layer, then the arguments unchanged');
    assert.ok(!built.launchArgs.includes('--no-daemon'));
    assert.deepEqual([...args], before);
  }
});

test('building launch arguments returns the rejection unchanged for arguments outside the forms', () => {
  const rejected = buildLaunchArgs(['--no-daemon']);
  assert.deepEqual(rejected, matchLaunchForm(['--no-daemon']));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.launchArgs, undefined);
  assert.equal(buildLaunchArgs(['--version'], { caller: LAUNCH_CALLER.shim }).detail, R.callerNotAllowed);
  assert.equal(buildLaunchArgs(['resume', '--last']).detail, R.notExec);
});

// --- 点検の引数 ------------------------------------------------------------------------------

test('guard check arguments: first layer, then the job -c values in the same order, then the subcommand', () => {
  assert.deepEqual([...GUARD_CHECK_FEATURES_ARGS], ['features', 'list']);
  assert.deepEqual([...GUARD_CHECK_MCP_ARGS], ['mcp', 'list', '--json']);
  const overrides = ['model_reasoning_effort=medium', 'features.image_generation=true'];
  const built = buildGuardCheckArgs(overrides);
  const head = [...FIRST_LAYER_ARGS, '-c', 'model_reasoning_effort=medium', '-c', 'features.image_generation=true'];
  assert.deepEqual([...built.featuresList], [...head, 'features', 'list']);
  assert.deepEqual([...built.mcpList], [...head, 'mcp', 'list', '--json']);
  const reversed = buildGuardCheckArgs([...overrides].reverse());
  assert.deepEqual([...reversed.featuresList.slice(FIRST_LAYER_ARGS.length, -2)],
    ['-c', 'features.image_generation=true', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual([...buildGuardCheckArgs().featuresList], [...FIRST_LAYER_ARGS, 'features', 'list']);
  assert.ok(Object.isFrozen(built) && Object.isFrozen(built.featuresList) && Object.isFrozen(built.mcpList));
});

test('guard check arguments never include a model-using argument', () => {
  const built = buildGuardCheckArgs(['model_reasoning_effort=high', 'features.image_generation=true']);
  for (const args of [built.featuresList, built.mcpList]) {
    for (const word of ['exec', '-', '--', '-m', '-s', '--image', '--json', '--skip-git-repo-check', '--no-daemon']) {
      if (word === '--json' && args === built.mcpList) continue; // mcp list の出力の形の指定
      assert.ok(!args.includes(word), `${word} is not a check argument`);
    }
  }
});

test('guard check arguments without the first layer keep only the job -c values', () => {
  const built = buildGuardCheckArgs(['model_reasoning_effort=low'], { includeFirstLayer: false });
  assert.deepEqual([...built.featuresList], ['-c', 'model_reasoning_effort=low', 'features', 'list']);
  assert.deepEqual([...built.mcpList], ['-c', 'model_reasoning_effort=low', 'mcp', 'list', '--json']);
});

test('guard check arguments carry the read scope pair in the same order as the job', () => {
  const filesystem = scopeFilesystem(['/Users/example/wiki/map']);
  const built = buildGuardCheckArgs(['model_reasoning_effort=high', scopeProfile(), filesystem]);
  assert.deepEqual([...built.featuresList], [...FIRST_LAYER_ARGS,
    '-c', 'model_reasoning_effort=high', '-c', 'default_permissions="cjob-ro-3fa9c1d2"', '-c', filesystem, 'features', 'list']);
  assert.deepEqual([...built.mcpList.slice(0, -3)], [...built.featuresList.slice(0, -2)]);
  const reversed = buildGuardCheckArgs([filesystem, scopeProfile()], { includeFirstLayer: false });
  assert.deepEqual([...reversed.featuresList], ['-c', filesystem, '-c', 'default_permissions="cjob-ro-3fa9c1d2"', 'features', 'list']);
  for (const value of [scopeFilesystem(['/Users/example/wiki/map'], { access: 'write' }), scopeProfile('3FA9C1D2')]) {
    assert.throws(() => buildGuardCheckArgs([value]), TypeError);
  }
});

test('guard check arguments refuse -c values outside the pass-through table', () => {
  for (const value of ['features.apps=true', 'model=zz', 'model_reasoning_effort= high', 1]) {
    assert.throws(() => buildGuardCheckArgs([value]), TypeError);
  }
  assert.throws(() => buildGuardCheckArgs('model_reasoning_effort=high'), TypeError);
});

// --- 出力の判定 ------------------------------------------------------------------------------

test('features list passes only when apps and plugins each appear once and end with false', () => {
  assert.equal(judgeFeaturesList(FEATURES_OK_STDOUT), null);
  assert.equal(judgeFeaturesList('apps false\nplugins false'), null);
  assert.equal(judgeFeaturesList('  apps\t\tstable  false  \r\n\r\nplugins  under development  false\r\n'), null);
  assert.equal(judgeFeaturesList('plugins x false\napps y false\nzz_apps z true\n'), null);
});

test('features list reports feature-enabled when apps or plugins is true', () => {
  assert.equal(judgeFeaturesList(featuresStdout({ apps: 'true' })), GUARD_UNVERIFIED.featureEnabled);
  assert.equal(judgeFeaturesList(featuresStdout({ plugins: 'true' })), GUARD_UNVERIFIED.featureEnabled);
  assert.equal(judgeFeaturesList(featuresStdout({ apps: 'true', plugins: 'true' })), GUARD_UNVERIFIED.featureEnabled);
});

test('features list reports output-format for a missing, repeated, or non-boolean row', () => {
  for (const text of [
    '', '\n\n', 'plugins stable false\n', 'apps stable false\n',
    'apps stable false\napps stable false\nplugins stable false\n',
    'apps stable false\nplugins stable false\nplugins stable true\n',
    featuresStdout({ apps: 'False' }), featuresStdout({ plugins: 'yes' }), featuresStdout({ apps: '0' }),
    'apps\nplugins stable false\n', 'apps stable false\nplugins\n', null, undefined, 1,
  ]) {
    assert.equal(judgeFeaturesList(text), GUARD_UNVERIFIED.outputFormat, `format of ${JSON.stringify(text)}`);
  }
  // 形の違いは、有効の検出より先に見る。
  assert.equal(judgeFeaturesList('apps stable true\n'), GUARD_UNVERIFIED.outputFormat);
});

test('features list checks the browser and computer use features only when their rows are listed', () => {
  assert.deepEqual([...GUARD_CHECK_FEATURES_WHEN_LISTED], WHEN_LISTED_FEATURES);
  assert.ok(Object.isFrozen(GUARD_CHECK_FEATURES_WHEN_LISTED));
  // 5つの行が無くても、apps と plugins が false なら通す。
  assert.equal(judgeFeaturesList('apps stable false\nplugins stable false\n'), null);
  // 1つずつだけ欠けていても通す。
  for (const name of WHEN_LISTED_FEATURES) {
    const text = FEATURES_OK_STDOUT.split('\n').filter(line => line.split(/\s+/)[0] !== name).join('\n');
    assert.ok(!text.split('\n').some(line => line.split(/\s+/)[0] === name), `row ${name} removed`);
    assert.equal(judgeFeaturesList(text), null, `missing ${name}`);
  }
  // 5つの行が在っても、apps か plugins の行が無ければ今どおり止める。
  const withoutApps = FEATURES_OK_STDOUT.split('\n').filter(line => !line.startsWith('apps ')).join('\n');
  const withoutPlugins = FEATURES_OK_STDOUT.split('\n').filter(line => !line.startsWith('plugins ')).join('\n');
  assert.equal(judgeFeaturesList(withoutApps), GUARD_UNVERIFIED.outputFormat);
  assert.equal(judgeFeaturesList(withoutPlugins), GUARD_UNVERIFIED.outputFormat);
});

test('features list reports feature-enabled for each browser and computer use feature that is true', () => {
  for (const name of WHEN_LISTED_FEATURES) {
    assert.equal(judgeFeaturesList(featuresStdout({ [name]: 'true' })), GUARD_UNVERIFIED.featureEnabled, name);
    // 行がこの1つだけでも見る。
    assert.equal(judgeFeaturesList(`apps x false\nplugins x false\n${name} x true\n`), GUARD_UNVERIFIED.featureEnabled, name);
  }
  // 名前は完全一致で見る（browser_use と browser_use_external を取り違えない）。
  assert.equal(judgeFeaturesList('apps x false\nplugins x false\nbrowser_use_external x true\nbrowser_use x false\n'),
    GUARD_UNVERIFIED.featureEnabled);
  assert.equal(judgeFeaturesList('apps x false\nplugins x false\nbrowser_use x true\nbrowser_use_external x false\n'),
    GUARD_UNVERIFIED.featureEnabled);
  assert.equal(judgeFeaturesList('apps x false\nplugins x false\nbrowser_use x false\nbrowser_use_external x false\n'), null);
  // browser_use の行が browser_use_external の1行だけのとき、browser_use の2行目と数えない。
  assert.equal(judgeFeaturesList('apps x false\nplugins x false\nbrowser_use_external x false\n'), null);
  // 名前が似ているだけの行は見ない。
  assert.equal(judgeFeaturesList('apps x false\nplugins x false\nbrowser_use_zz x true\nzz_computer_use x true\n'), null);
});

test('features list reports output-format for a repeated or non-boolean browser or computer use row', () => {
  for (const name of WHEN_LISTED_FEATURES) {
    for (const text of [
      `${FEATURES_OK_STDOUT}${name} stable false\n`,
      `${FEATURES_OK_STDOUT}${name} stable true\n`,
      featuresStdout({ [name]: 'False' }), featuresStdout({ [name]: 'yes' }),
      `apps x false\nplugins x false\n${name}\n`,
    ]) {
      assert.equal(judgeFeaturesList(text), GUARD_UNVERIFIED.outputFormat, `format of ${JSON.stringify(text)}`);
    }
  }
  // 形の違いは、有効の検出より先に見る。
  assert.equal(judgeFeaturesList(featuresStdout({ apps: 'true', computer_use: 'yes' })), GUARD_UNVERIFIED.outputFormat);
});

test('mcp list passes only an empty JSON array', () => {
  assert.equal(judgeMcpList(MCP_EMPTY_STDOUT), null);
  assert.equal(judgeMcpList('[]'), null);
  assert.equal(judgeMcpList(' [ ] \n'), null);
});

test('mcp list reports mcp-present for one or more servers', () => {
  assert.equal(judgeMcpList(MCP_ONE_STDOUT), GUARD_UNVERIFIED.mcpPresent);
  assert.equal(judgeMcpList('[{}, {}]'), GUARD_UNVERIFIED.mcpPresent);
  assert.equal(judgeMcpList('[null]'), GUARD_UNVERIFIED.mcpPresent);
});

test('mcp list reports output-format for anything that is not a JSON array', () => {
  for (const text of ['', '{}', 'null', '"[]"', '0', 'no servers', '[] zz', '[', null, undefined]) {
    assert.equal(judgeMcpList(text), GUARD_UNVERIFIED.outputFormat, `format of ${JSON.stringify(text)}`);
  }
});

// --- 点検の起動 ------------------------------------------------------------------------------

test('a clean guard check starts features list then mcp list, then returns the launch', async t => {
  const h = await guardHarness(t);
  const result = await h.run(REVIEW_ARGS);
  assert.equal(result.ok, true);
  assert.equal(result.form, LAUNCH_FORM.exec);
  const calls = h.isolation.spawnCalls;
  assert.equal(calls.length, 2, 'only the two checks are started (the child is left to the caller)');
  const expected = buildGuardCheckArgs(['model_reasoning_effort=high']);
  assert.deepEqual(calls[0].args, [...expected.featuresList]);
  assert.deepEqual(calls[1].args, [...expected.mcpList]);
  for (const call of calls) {
    assert.equal(call.command, h.codexPath);
    assert.ok(isAbsolute(call.command));
    assert.equal(call.options.shell, false);
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore']);
    assert.equal(call.options.cwd, h.realWorkDir);
    assert.equal(call.options.env.CODEX_HOME, h.codexHome);
    assert.equal(call.options.env.ZZ_ENV_MARK, 'zz-env');
  }
  assert.deepEqual(h.scheduler.delays, [CODEX_GUARD_CHECK_TIMEOUT_MS, CODEX_GUARD_CHECK_TIMEOUT_MS]);
  assert.equal(CODEX_GUARD_CHECK_TIMEOUT_MS, 3000);
  assert.equal(result.launch.command, h.codexPath);
  assert.deepEqual([...result.launch.args], [...FIRST_LAYER_ARGS, ...REVIEW_ARGS]);
  assert.equal(result.launch.options.shell, false);
  assert.equal(result.launch.options.cwd, h.realWorkDir, 'the child gets the same working directory as the checks');
  assert.equal(result.launch.options.env.CODEX_HOME, h.codexHome);
  assert.equal(h.env.CODEX_HOME, h.isolation.env.CODEX_HOME, 'the given environment is not changed');
  assert.ok(h.children.every(child => child.kills.length === 0));
  assert.equal(h.isolation.refusedChildProcesses.length, 0);
  assert.equal(h.isolation.refusedSpawns.length, 0);
});

test('a read scope job passes the guard check with its -c values after the first layer, in the same order', async t => {
  const h = await guardHarness(t);
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  const args = scopedJobArgs([read], { extra: ['--ephemeral'] });
  const result = await h.run(args);
  assert.equal(result.ok, true, JSON.stringify(result));
  const expected = buildGuardCheckArgs(['model_reasoning_effort=high', scopeProfile(), scopeFilesystem([read])]);
  assert.deepEqual(h.isolation.spawnCalls.map(call => call.args), [[...expected.featuresList], [...expected.mcpList]]);
  assert.deepEqual(expected.featuresList.slice(0, FIRST_LAYER_ARGS.length), [...FIRST_LAYER_ARGS]);
  assert.deepEqual([...result.launch.args], [...FIRST_LAYER_ARGS, ...args]);
  assert.ok(!result.launch.args.includes('-s'));
});

for (const name of [DENY_RO, DENY_WS]) {
  test(`a deny-only profile job (${name}) passes the guard check and reaches the launch unchanged after the first layer`, async t => {
    const h = await guardHarness(t);
    const values = denyValues(name);
    const args = denyJobArgs(values, ['-c', 'features.image_generation=true', '--image', IMAGE_REF, '--']);
    const result = await h.run(args);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([...result.launch.args], [...FIRST_LAYER_ARGS, ...args]);
    assert.ok(!result.launch.args.includes('-s'));
    const overrides = ['-c', 'model_reasoning_effort=high', ...asOverrides(values), '-c', 'features.image_generation=true'];
    assert.deepEqual(h.isolation.spawnCalls.map(call => call.args), [
      [...FIRST_LAYER_ARGS, ...overrides, ...GUARD_CHECK_FEATURES_ARGS],
      [...FIRST_LAYER_ARGS, ...overrides, ...GUARD_CHECK_MCP_ARGS],
    ]);
  });
}

// --- 書ける所を変える設定の点検（claude-ws の組だけ） --------------------------------------------

const WORKSPACE_WRITE_CONFIGS = [
  ['removes /tmp', '[sandbox_workspace_write]\nexclude_slash_tmp = true\n'],
  ['removes TMPDIR', '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n'],
  ['adds a writable folder', '[sandbox_workspace_write]\nwritable_roots = ["/zz"]\n'],
  ['allows the network', 'sandbox_workspace_write.network_access = true\n'],
  ['appears only in a comment', '# sandbox_workspace_write\n'],
];
const denyWsArgs = () => denyJobArgs(denyValues(DENY_WS));

test('a claude-ws job stops with workspace-config before any check when a settings file mentions sandbox_workspace_write', async t => {
  const h = await guardHarness(t);
  const layers = testLayerPaths(h.isolation.root);
  const account = join(h.codexHome, 'config.toml');
  const files = [account, layers.systemConfig, layers.managedConfig,
    join(h.realWorkDir, '.codex', 'config.toml'), join(h.isolation.root, '.codex', 'config.toml')];
  for (const path of files) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    for (const [name, text] of WORKSPACE_WRITE_CONFIGS) {
      // 口座の config.toml は login が書く全文に足す（一番上の階層の鍵と注記は頭に、表は末尾に）。
      const own = text.startsWith('[') ? `${ACCOUNT_CONFIG_TOML}\n${text}` : `${text}${ACCOUNT_CONFIG_TOML}`;
      await writeFile(path, path === account ? own : text, { mode: 0o600 });
      assertUnverified(await h.run(denyWsArgs()), GUARD_UNVERIFIED.workspaceConfig);
      assert.equal(h.isolation.spawnCalls.length, 0, `${name}: ${path}`);
    }
    // 関わりの無い設定は通る。
    await writeFile(path, path === account ? ACCOUNT_CONFIG_TOML : 'model = "zz"\n', { mode: 0o600 });
    assert.equal((await h.run(denyWsArgs())).ok, true, path);
    h.isolation.spawnCalls.length = 0;
  }
});

test('a claude-ro job, -s, and the read scope pair are not stopped by sandbox_workspace_write settings', async t => {
  const h = await guardHarness(t);
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  await mkdir(join(h.realWorkDir, '.codex'), { mode: 0o700 });
  await writeFile(join(h.realWorkDir, '.codex', 'config.toml'), WORKSPACE_WRITE_CONFIGS[0][1], { mode: 0o600 });
  await h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}\n${WORKSPACE_WRITE_CONFIGS[0][1]}`);
  for (const args of [denyJobArgs(denyValues(DENY_RO)), REVIEW_ARGS, IMAGE_ARGS, scopedJobArgs([read])]) {
    const result = await h.run(args);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([...result.launch.args], [...FIRST_LAYER_ARGS, ...args]);
  }
  assertUnverified(await h.run(denyWsArgs()), GUARD_UNVERIFIED.workspaceConfig);
});

test('the workspace config check passes missing files and stops when a file or the project root cannot be determined', async t => {
  const h = await projectHarness(t);
  const sub = await h.dir(h.project, 'sub');
  const check = (fsOptions, extra) =>
    checkWorkspaceConfig({ cwd: sub, codexHome: h.codexHome, fs: confinedProjectFs(h.root, fsOptions), paths: h.paths, ...extra });
  const stop = GUARD_UNVERIFIED.workspaceConfig;
  assert.equal(check(), null, 'no settings files besides the one login writes');
  const projectConfig = join(await h.dir(h.project, '.codex'), 'config.toml');
  assert.equal(check(), null, 'a .codex folder without config.toml');
  await writeFile(projectConfig, 'model = "zz"\n', { mode: 0o600 });
  assert.equal(check(), null);
  for (const method of ['stat', 'readFile']) {
    assert.equal(check({ fail: { [method]: path => (path === projectConfig ? 'EACCES' : null) } }), stop, method);
  }
  await writeFile(projectConfig, `#${'z'.repeat(PROJECT_CHECK_MAX_FILE_BYTES)}`, { mode: 0o600 });
  assert.equal(check(), stop, 'too large');
  await writeFile(projectConfig, '["sandbox_workspace_writ\\u0065"]\nexclude_slash_tmp = true\n', { mode: 0o600 });
  assert.equal(check(), stop, 'an escaped name');
  await rm(projectConfig);
  await h.dir(projectConfig);
  assert.equal(check(), stop, 'not a file');
  await rm(projectConfig, { recursive: true });
  // 根より上の .codex は、Codex が読まないので見ない。
  await h.dir(h.root, '.codex');
  await writeFile(join(h.root, '.codex', 'config.toml'), WORKSPACE_WRITE_CONFIGS[0][1], { mode: 0o600 });
  assert.equal(check(), null, 'above the project root');
  // 中身を字で照らせない層と、根を決められない設定。
  await writeFile(join(h.codexHome, CLOUD_CONFIG_CACHE_FILE), '{}', { mode: 0o600 });
  assert.equal(check(), stop, 'cloud settings cache');
  await rm(join(h.codexHome, CLOUD_CONFIG_CACHE_FILE));
  await h.dir(h.paths.managedPreferencesDir);
  await writeFile(join(h.paths.managedPreferencesDir, MANAGED_PREFERENCES_FILE), '', { mode: 0o600 });
  assert.equal(check(), stop, 'managed preferences');
  await rm(join(h.paths.managedPreferencesDir, MANAGED_PREFERENCES_FILE));
  await h.setAccountConfig(`profile = "zz"\n${ACCOUNT_CONFIG_TOML}`);
  assert.equal(check(), stop, 'a profile');
  await rm(join(h.codexHome, 'config.toml'));
  assert.equal(check(), null, 'a missing account config.toml is left to the feedback check');
  assert.equal(check({}, { cwd: 'zz' }), stop, 'a relative folder');
});

test('a deny-only profile job does not check the working directory against the denied places, like -s', async t => {
  const h = await guardHarness(t);
  const result = await h.run(denyJobArgs(denyValues(DENY_WS)), { processCwd: () => homedir(), realpath: path => path });
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('a read scope job naming the root of the account folders is refused before any check starts', async t => {
  const h = await guardHarness(t);
  for (const denied of [dirname(h.codexHome), h.codexHome]) {
    const result = await h.run(scopedJobArgs([denied]));
    assert.equal(result.ok, false);
    assert.equal(result.kind, ARGUMENT_REJECTED_KIND);
    assert.equal(result.detail, R.readRootDenied);
  }
  assert.equal(h.isolation.spawnCalls.length, 0);
});

// 読む範囲を縛る組の表は作業フォルダも読ませるので、作業フォルダ（exec 自身の作業フォルダの実パス）も
// 名指しのフォルダと同じ置き場の決まりで照らす。
test('a read scope job refuses a working directory at the home folder, above it, in a setting folder, or at the account root', async t => {
  const h = await guardHarness(t);
  const home = h.isolation.env.HOME;
  assert.equal(homedir(), home);
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.ssh', 'zz'), { recursive: true, mode: 0o700 });
  for (const workDir of [home, h.isolation.root, join(home, '.ssh', 'zz'), dirname(h.codexHome), h.codexHome]) {
    const result = await h.run(scopedJobArgs([read]), { processCwd: () => workDir });
    assert.equal(result.ok, false, workDir);
    assert.equal(result.kind, ARGUMENT_REJECTED_KIND);
    assert.equal(result.reason, ARGUMENT_REJECTED_REASON);
    assert.equal(result.detail, R.readScopeWorkspaceDenied);
    assert.ok(!JSON.stringify(result).includes(workDir), 'the result has no working directory');
  }
  assert.equal(h.isolation.spawnCalls.length, 0, 'no check starts');
});

test('a read scope job refuses a working directory reached through a link into a setting folder', async t => {
  const h = await guardHarness(t);
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  await mkdir(join(h.isolation.env.HOME, '.claude', 'zz'), { recursive: true, mode: 0o700 });
  const link = join(h.isolation.root, 'zz-claude-link');
  await symlink(join(h.isolation.env.HOME, '.claude', 'zz'), link);
  const result = await h.run(scopedJobArgs([read]), { processCwd: () => link });
  assert.equal(result.detail, R.readScopeWorkspaceDenied);
  assert.equal(h.isolation.spawnCalls.length, 0);
});

test('a read scope job accepts an ordinary working directory under the home folder', async t => {
  const h = await guardHarness(t);
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  const workDir = join(h.isolation.env.HOME, 'zz-project');
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const result = await h.run(scopedJobArgs([read]), { processCwd: () => workDir });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.launch.options.cwd, workDir);
  assert.equal(h.isolation.spawnCalls.length, 2);
});

test('without the read scope pair the working directory is not checked against the denied places', async t => {
  const h = await guardHarness(t);
  const home = h.isolation.env.HOME;
  const result = await h.run(REVIEW_ARGS, { processCwd: () => home });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.launch.options.cwd, home);
});

// 作業フォルダの実パスが macOS の別名の道の根の下なら断る。実パスの求め方を差し替えて、この道が無い
// OS でも同じに確かめる（macOS の realpath は /System/Volumes/Data/… や /.nofollow/… の字をそのまま返す）。
test('a read scope job refuses a working directory under a macOS alias root', async t => {
  const h = await guardHarness(t);
  const home = h.isolation.env.HOME;
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  for (const workDir of [`/System/Volumes/Data${home}/.ssh`, `/System/Volumes/Data${home}/zz-project`,
    '/System/Volumes/Data/Users/example/project', '/System', `/.nofollow${home}/zz-project`, '/.vol/1/2']) {
    const result = await h.run(scopedJobArgs([read]), { processCwd: () => workDir, realpath: path => path });
    assert.equal(result.ok, false, workDir);
    assert.equal(result.kind, ARGUMENT_REJECTED_KIND);
    assert.equal(result.detail, R.readScopeWorkspaceDenied);
    assert.ok(!JSON.stringify(result).includes(workDir), 'the result has no working directory');
  }
  assert.equal(h.isolation.spawnCalls.length, 0, 'no check starts');
});

// 作業フォルダも実体で照らす（別名の道を差し替えのファイルの道具で作る。上の aliasFs と同じ）。
test('a read scope job refuses a working directory whose identity overlaps a denied place or the home folder', async t => {
  const h = await guardHarness(t);
  const home = h.isolation.env.HOME;
  const read = join(h.isolation.root, 'zz-read', 'map');
  await mkdir(read, { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.aws', 'zz'), { recursive: true, mode: 0o700 });
  await mkdir(join(home, 'zz-project'), { recursive: true, mode: 0o700 });
  const readScopeFs = aliasFs();
  for (const workDir of [`${ALIAS_PREFIX}${home}/.aws/zz`, `${ALIAS_PREFIX}${home}`, `${ALIAS_PREFIX}${h.codexHome}`,
    `${ALIAS_PREFIX}${dirname(dirname(h.codexHome))}`]) {
    const result = await h.run(scopedJobArgs([read]), { processCwd: () => workDir, realpath: path => path, readScopeFs });
    assert.equal(result.detail, R.readScopeWorkspaceDenied, workDir);
  }
  const failing = await h.run(scopedJobArgs([read]), {
    processCwd: () => join(home, 'zz-project'), readScopeFs: aliasFs({ failOn: join(home, 'zz-project') }) });
  assert.equal(failing.detail, R.readScopeWorkspaceDenied, 'an identity that cannot be read refuses');
  assert.equal(h.isolation.spawnCalls.length, 0, 'no check starts');
  const ordinary = await h.run(scopedJobArgs([read]), { processCwd: () => join(home, 'zz-project'), readScopeFs });
  assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
});

test('the guard check working directory is the real path of the exec working directory', async t => {
  const h = await guardHarness(t);
  assert.notEqual(h.linkDir, h.realWorkDir);
  assert.equal(resolveLaunchWorkingDirectory({ processCwd: () => h.linkDir }), h.realWorkDir);
  assert.equal(resolveLaunchWorkingDirectory(), realpathSync.native(process.cwd()));
  const result = await h.run(IMAGE_ARGS);
  assert.equal(result.ok, true);
  const cwds = [...h.isolation.spawnCalls.map(call => call.options.cwd), result.launch.options.cwd];
  assert.deepEqual(cwds, [h.realWorkDir, h.realWorkDir, h.realWorkDir]);
});

test('the image job form passes both -c values to both checks in the same order', async t => {
  const h = await guardHarness(t);
  const result = await h.run(IMAGE_ARGS);
  assert.equal(result.ok, true);
  const head = [...FIRST_LAYER_ARGS, '-c', 'model_reasoning_effort=medium', '-c', 'features.image_generation=true'];
  assert.deepEqual(h.isolation.spawnCalls[0].args, [...head, 'features', 'list']);
  assert.deepEqual(h.isolation.spawnCalls[1].args, [...head, 'mcp', 'list', '--json']);
  assert.deepEqual([...result.launch.args], [...FIRST_LAYER_ARGS, ...IMAGE_ARGS]);
});

test('the interactive form launches with --no-daemon and the version form without it after the checks', async t => {
  const h = await guardHarness(t);
  const interactive = await h.run([]);
  assert.equal(interactive.ok, true);
  assert.deepEqual([...interactive.launch.args], [...FIRST_LAYER_ARGS, '--no-daemon']);
  const version = await h.run(['--version']);
  assert.equal(version.ok, true);
  assert.deepEqual([...version.launch.args], [...FIRST_LAYER_ARGS, '--version']);
  for (const call of h.isolation.spawnCalls) {
    assert.deepEqual(call.args.slice(0, FIRST_LAYER_ARGS.length), [...FIRST_LAYER_ARGS]);
    assert.ok(!call.args.includes('--no-daemon') && !call.args.includes('--version'));
  }
  assert.equal(h.isolation.spawnCalls.length, 4);
});

test('a rejected argument list starts no check', async t => {
  const h = await guardHarness(t);
  for (const [args, caller, detail] of [
    [['resume', '--last'], undefined, R.notExec],
    [['exec', 'summarize the diff', '-'], undefined, R.unknownWord],
    [['--no-daemon'], undefined, R.notExec],
    [['--version'], LAUNCH_CALLER.shim, R.callerNotAllowed],
  ]) {
    const result = await h.run(args, { caller });
    assert.equal(result.ok, false);
    assert.equal(result.kind, ARGUMENT_REJECTED_KIND);
    assert.equal(result.reason, ARGUMENT_REJECTED_REASON);
    assert.equal(result.detail, detail);
    assert.equal(result.launch, undefined);
  }
  assert.equal(h.isolation.spawnCalls.length, 0);
});

test('an unresolvable working directory starts no check and stops with exit', async t => {
  const h = await guardHarness(t);
  const result = await h.run(REVIEW_ARGS, { processCwd: () => { throw new Error(OUTPUT_MARKER); } });
  assertUnverified(result, GUARD_UNVERIFIED.exit);
  const missing = await h.run(REVIEW_ARGS, { processCwd: () => join(h.linkDir, 'zz-absent') });
  assertUnverified(missing, GUARD_UNVERIFIED.exit);
  assert.equal(h.isolation.spawnCalls.length, 0);
  assert.ok(!JSON.stringify(result).includes(OUTPUT_MARKER));
});

// [名前, 点検の振る舞い（fireAtOnce は期限をすぐ起こすか）, 理由, 起動する点検の数, 最後の点検の子を止めるか]
const tooLargeStdout = `${'z'.repeat(CODEX_GUARD_CHECK_MAX_STDOUT_BYTES)}${OUTPUT_MARKER}`;
const GUARD_STOP_CASES = [
  ['apps is true', { features: () => fakeCheckChild({ stdout: [featuresStdout({ apps: 'true' })] }) },
    GUARD_UNVERIFIED.featureEnabled, 1],
  ['plugins is true', { features: () => fakeCheckChild({ stdout: [featuresStdout({ plugins: 'true' })] }) },
    GUARD_UNVERIFIED.featureEnabled, 1],
  ['computer use is true', { features: () => fakeCheckChild({ stdout: [featuresStdout({ computer_use: 'true' })] }) },
    GUARD_UNVERIFIED.featureEnabled, 1],
  ['an MCP server is configured', { mcp: () => fakeCheckChild({ stdout: [MCP_ONE_STDOUT] }) },
    GUARD_UNVERIFIED.mcpPresent, 2],
  ['the features rows are missing', { features: () => fakeCheckChild({ stdout: [`${OUTPUT_MARKER}\n`] }) },
    GUARD_UNVERIFIED.outputFormat, 1],
  ['the same feature appears twice',
    { features: () => fakeCheckChild({ stdout: [`${FEATURES_OK_STDOUT}apps stable false\n`] }) },
    GUARD_UNVERIFIED.outputFormat, 1],
  ['the last field is not a boolean', { features: () => fakeCheckChild({ stdout: [featuresStdout({ apps: OUTPUT_MARKER })] }) },
    GUARD_UNVERIFIED.outputFormat, 1],
  ['mcp list is not a JSON array', { mcp: () => fakeCheckChild({ stdout: ['{}\n'] }) },
    GUARD_UNVERIFIED.outputFormat, 2],
  ['mcp list is not JSON', { mcp: () => fakeCheckChild({ stdout: [`${OUTPUT_MARKER}\n`] }) },
    GUARD_UNVERIFIED.outputFormat, 2],
  ['features list exits non-zero', { features: () => fakeCheckChild({ stdout: [FEATURES_OK_STDOUT], code: 1 }) },
    GUARD_UNVERIFIED.exit, 1],
  ['mcp list exits non-zero', { mcp: () => fakeCheckChild({ stdout: [MCP_EMPTY_STDOUT], code: 2 }) },
    GUARD_UNVERIFIED.exit, 2],
  ['a check ends by a signal', { features: () => fakeCheckChild({ stdout: [FEATURES_OK_STDOUT], code: null, signal: 'SIGTERM' }) },
    GUARD_UNVERIFIED.exit, 1],
  ['a check fails to start', { features: () => fakeCheckChild({ error: new Error(OUTPUT_MARKER) }) },
    GUARD_UNVERIFIED.exit, 1, true],
  ['starting a check throws', { features: () => { throw new Error(OUTPUT_MARKER); } }, GUARD_UNVERIFIED.exit, 1],
  ['features list does not finish in time', { features: () => fakeCheckChild({ hang: true }), fireAtOnce: true },
    GUARD_UNVERIFIED.timeout, 1, true],
  ['mcp list does not finish in time', { mcp: () => fakeCheckChild({ hang: true }), fireAtOnce: true },
    GUARD_UNVERIFIED.timeout, 2, true],
  ['features list prints too much', { features: () => fakeCheckChild({ stdout: [tooLargeStdout] }) },
    GUARD_UNVERIFIED.tooLarge, 1, true],
  ['mcp list prints too much', { mcp: () => fakeCheckChild({ stdout: ['[', tooLargeStdout] }) },
    GUARD_UNVERIFIED.tooLarge, 2, true],
];

for (const [name, { features, mcp, fireAtOnce = false }, reason, started, killed = false] of GUARD_STOP_CASES) {
  test(`the guard check stops with ${reason} when ${name}`, async t => {
    const h = await guardHarness(t, { features, mcp, scheduler: checkScheduler({ fireAtOnce }) });
    const result = await h.run(REVIEW_ARGS);
    assertUnverified(result, reason);
    assert.equal(h.isolation.spawnCalls.length, started, 'the later check is not started after a failure');
    const last = h.children.at(-1);
    if (last) assert.deepEqual(last.kills, killed ? ['SIGKILL'] : [], 'a check that ran over is stopped');
    assert.ok(!JSON.stringify(result).includes(OUTPUT_MARKER), 'the result has no output or error text');
    assert.equal(h.isolation.refusedChildProcesses.length, 0);
  });
}

test('every guard check reason word can be produced', () => {
  // 型1 の点検の止まり方の表と、型2 の設定のフォルダの点検の止まり方の表（下の PROJECT_ROOT_CASES と、
  // `.codex` が在る道の project-config）を合わせて、理由の語の全部が出せることを確かめる。
  // フィードバックの設定の点検の止まり方の表（下の FEEDBACK_UNVERIFIED_TEXTS）も合わせる。
  const produced = new Set([...GUARD_STOP_CASES.map(entry => entry[2]),
    ...PROJECT_ROOT_CASES.map(() => GUARD_UNVERIFIED.projectRoot), GUARD_UNVERIFIED.projectConfig,
    ...FEEDBACK_UNVERIFIED_TEXTS.map(([, text]) => judgeFeedbackConfig(text)), checkWorkspaceConfig({ cwd: 'zz', codexHome: 'zz' })]);
  assert.deepEqual([...produced].sort(), Object.values(GUARD_UNVERIFIED).sort());
  assert.deepEqual(Object.values(GUARD_UNVERIFIED).sort(),
    ['exit', 'feature-enabled', 'feedback', 'mcp-present', 'output-format', 'project-config', 'project-root', 'timeout',
      'too-large', 'workspace-config']);
});

test('the guard check reads standard output up to exactly the limit', async t => {
  assert.equal(CODEX_GUARD_CHECK_MAX_STDOUT_BYTES, 64 * 1024);
  const padding = ' '.repeat(CODEX_GUARD_CHECK_MAX_STDOUT_BYTES - Buffer.byteLength(FEATURES_OK_STDOUT));
  const exact = `${FEATURES_OK_STDOUT}${padding}`;
  assert.equal(Buffer.byteLength(exact), CODEX_GUARD_CHECK_MAX_STDOUT_BYTES);
  const half = exact.length / 2;
  const h = await guardHarness(t, {
    features: () => fakeCheckChild({ stdout: [exact.slice(0, half), exact.slice(half)] }),
  });
  const result = await h.run(REVIEW_ARGS);
  assert.equal(result.ok, true);
});

test('the guard check without the first layer starts the checks with only the job -c values', async t => {
  const h = await guardHarness(t);
  const result = await runGuardCheck({
    codexPath: h.codexPath, codexHome: h.codexHome, cwd: h.realWorkDir, env: h.env, spawn: h.isolation.spawn,
    scheduler: h.scheduler, configOverrides: ['model_reasoning_effort=high'], includeFirstLayer: false,
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(h.isolation.spawnCalls.map(call => call.args), [
    ['-c', 'model_reasoning_effort=high', 'features', 'list'],
    ['-c', 'model_reasoning_effort=high', 'mcp', 'list', '--json'],
  ]);
  assert.ok(h.isolation.spawnCalls.every(call => call.options.env.CODEX_HOME === h.codexHome));
});

test('the guard check refuses relative paths and a missing environment before starting anything', async t => {
  const h = await guardHarness(t);
  const base = { codexPath: h.codexPath, codexHome: h.codexHome, cwd: h.realWorkDir, env: h.env, spawn: h.isolation.spawn };
  for (const override of [{ codexPath: 'codex' }, { codexHome: 'zz-home' }, { cwd: 'zz-work' }, { env: null }]) {
    await assert.rejects(runGuardCheck({ ...base, ...override }), TypeError);
  }
  for (const override of [{ codexPath: 'codex' }, { codexHome: 'zz-home' }, { env: undefined }]) {
    await assert.rejects(prepareGuardedLaunch({
      args: REVIEW_ARGS, codexPath: h.codexPath, codexHome: h.codexHome, env: h.env, spawn: h.isolation.spawn, ...override,
    }), TypeError);
  }
  assert.equal(h.isolation.spawnCalls.length, 0);
});

// === 型2 の設定のフォルダの点検 ====================================================================
//
// 根の目印・`.codex`・口座の config・プロジェクトの層の外の置き場は、どれも隔離の一時フォルダの中に作る。
// 点検のファイルの道具は、一時フォルダの外のパスを本物へ渡さない（confinedProjectFs）。

const P = GUARD_UNVERIFIED;

test('the interactive form stops with project-config before starting any check when the working folder has .codex', async t => {
  const h = await guardHarness(t);
  await mkdir(join(h.realWorkDir, '.codex'), { mode: 0o700 });
  for (const caller of [LAUNCH_CALLER.exec, LAUNCH_CALLER.shim]) {
    assertUnverified(await h.run([], { caller }), P.projectConfig);
  }
  assert.equal(h.isolation.spawnCalls.length, 0, 'no codex is started for the folder check or the two checks');
  assert.deepEqual(h.outside, [], 'the folder check stays inside the test folder');
});

test('the exec and version forms do not look for .codex and still run the two checks', async t => {
  const h = await guardHarness(t);
  await mkdir(join(h.realWorkDir, '.codex'), { mode: 0o700 });
  assert.equal((await h.run(REVIEW_ARGS)).ok, true);
  assert.equal((await h.run(['--version'])).ok, true);
  assert.equal(h.isolation.spawnCalls.length, 4, 'two checks for each of the two forms, as before');
});

test('a .codex in any folder from the working folder up to the project root stops the interactive form', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a', 'b');
  const outside = [];
  assert.equal(h.check(cwd, { outside }), null, 'no .codex anywhere: the folder check passes');
  assert.deepEqual(outside, [], 'the root search stops at the marker inside the test folder');
  for (const at of [cwd, join(h.project, 'a'), h.project]) {
    await mkdir(join(at, '.codex'), { mode: 0o700 });
    assert.equal(h.check(cwd), P.projectConfig, `.codex at ${relative(h.root, at)}`);
    await rm(join(at, '.codex'), { recursive: true });
  }
});

test('.codex counts by presence only: a file, a link to a folder, or a broken link', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a');
  const target = await h.dir(h.root, 'zz-link-target');
  const shapes = [
    ['a file', path => writeFile(path, '')],
    ['a link to a folder', path => symlink(target, path)],
    ['a broken link', path => symlink(join(h.root, 'zz-absent'), path)],
  ];
  for (const [name, make] of shapes) {
    await make(join(cwd, '.codex'));
    const reads = [];
    assert.equal(h.check(cwd, { reads }), P.projectConfig, name);
    assert.ok(reads.every(path => !path.includes('.codex')), 'nothing under .codex is read');
    await rm(join(cwd, '.codex'), { recursive: true, force: true });
  }
});

test('a trusted folder and a .codex that only turns on connectors still stop the interactive form', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a');
  await mkdir(join(cwd, '.codex'), { mode: 0o700 });
  await writeFile(join(cwd, '.codex', 'config.toml'), '[features]\nconnectors = true\n');
  await h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
  const reads = [];
  assert.equal(h.check(cwd, { reads }), P.projectConfig);
  assert.ok(reads.every(path => !path.includes('.codex')), 'the contents of .codex are not read');
});

test('a .codex above the project root is not looked at', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a');
  await mkdir(join(h.root, '.codex'), { mode: 0o700 });
  assert.equal(h.check(cwd), null);
});

test('without any root marker only the working folder is looked at', async t => {
  const h = await projectHarness(t);
  const free = await h.dir(h.root, 'zz-free');
  const cwd = await h.dir(free, 'a');
  await mkdir(join(free, '.codex'), { mode: 0o700 });
  const outside = [];
  assert.equal(h.check(cwd, { outside }), null, 'the parent .codex is outside the working folder that is the root');
  assert.ok(outside.length > 0, 'the search went up past the test folder (answered as absent by the test tool)');
  await mkdir(join(cwd, '.codex'), { mode: 0o700 });
  assert.equal(h.check(cwd), P.projectConfig);
});

test('a .git folder without HEAD is not a root marker, so the search goes on to the next marker', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a', 'b');
  await mkdir(join(h.project, 'a', '.git'), { mode: 0o700 });
  await mkdir(join(h.project, '.codex'), { mode: 0o700 });
  assert.equal(h.check(cwd), P.projectConfig, 'the root is the project, so its .codex is looked at');
  await writeFile(join(h.project, 'a', '.git', 'HEAD'), 'ref: refs/heads/zz\n');
  assert.equal(h.check(cwd), null, 'with HEAD the inner .git is the root and the project .codex is above it');
});

test('a root marker that is a link to an existing folder counts', async t => {
  const h = await projectHarness(t);
  const inner = await h.dir(h.project, 'a');
  const cwd = await h.dir(inner, 'b');
  const gitTarget = await h.dir(h.root, 'zz-git-target');
  await writeFile(join(gitTarget, 'HEAD'), 'ref: refs/heads/zz\n');
  await symlink(gitTarget, join(inner, '.git'));
  await mkdir(join(h.project, '.codex'), { mode: 0o700 });
  assert.equal(h.check(cwd), null, 'the linked .git makes the inner folder the root');
});

test('project_root_markers in the account config replaces the default marker', async t => {
  const h = await projectHarness(t);
  const top = await h.dir(h.root, 'zz-custom');
  const inner = await h.dir(top, 'a');
  const cwd = await h.dir(inner, 'b');
  await writeFile(join(top, 'zz-marker'), '');
  await gitRootMarker(inner);
  await mkdir(join(top, '.codex'), { mode: 0o700 });
  assert.equal(h.check(cwd), null, 'with the default marker the root is the inner folder');
  await h.setAccountConfig(`project_root_markers = ["zz-marker"]\n${ACCOUNT_CONFIG_TOML}`);
  assert.equal(h.check(cwd), P.projectConfig, 'with the configured marker the root is the top folder');
});

test('the root markers are read only from one plain line before the first table', () => {
  assert.deepEqual([...readProjectRootMarkers(null)], [...DEFAULT_PROJECT_ROOT_MARKERS]);
  assert.deepEqual([...readProjectRootMarkers(ACCOUNT_CONFIG_TOML)], ['.git']);
  assert.deepEqual([...readProjectRootMarkers('project_root_markers = [".git", \'.hg\'] # zz\n[features]\n')], ['.git', '.hg']);
  for (const text of [
    'project_root_markers = [".git"]\nproject_root_markers = [".hg"]\n',
    '[features]\nproject_root_markers = [".git"]\n',
    'project_root_markers = []\n', 'project_root_markers = ".git"\n', 'project_root_markers = 1\n',
    'project_root_markers = [\n  ".git",\n]\n', 'project_root_markers = [".git", 1]\n', 'project_root_markers = [".git",]\n',
    '"project_root_markers" = [".git"]\n', '# project_root_markers = [".git"]\n', 'project_root_markers = ["a/b"]\n',
    'project_root_markers = [".."]\n', 'project_root_markers = [""]\n', 'project_root_markers = ["a\\"b"]\n',
    '"project_root_\\u006darkers" = ["zz"]\n', '"pro\\u0066ile" = "zz"\n', 'zz = "a\\\\b"\n',
    'zz = """\nproject_root_markers = [".git"]\n"""\n', "zz = '''\nproject_root_markers = [\".git\"]\n'''\n",
    // 複数行に分けた inline table（TOML 1.1）の中の行は、一番上の階層の行と見分けられない。
    'zz = {\n  project_root_markers = ["zz-marker"]\n}\n', 'zz = [\n  {\n    project_root_markers = ["zz-marker"]\n  },\n]\n',
    'zz = { zz-a = "}",\nproject_root_markers = ["zz-marker"]\n}\n',
    // ほかの、決まった単純な形でない行：複数行の配列・日時・inline table の末尾のカンマ・制御文字・BOM。
    'zz = [\n  1,\n]\n', 'zz = 1979-05-27T07:32:00Z\n', 'zz = { zz-a = 1, }\n', 'zz = 1 # \x01\n', '﻿zz = 1\n',
  ]) {
    assert.equal(readProjectRootMarkers(text), null, `undetermined: ${JSON.stringify(text)}`);
  }
});

test('the plain lines that login and Codex write keep the root markers readable', async t => {
  // login が書く全文と、作業フォルダを信頼したときに Codex が書く projects の項（引用した道の付いた表の見出し）。
  const trusted = `${ACCOUNT_CONFIG_TOML}\n[projects."/zz/a b/c#d"]\ntrust_level = "trusted"\n`;
  assert.deepEqual([...readProjectRootMarkers(trusted)], ['.git']);
  assert.deepEqual([...readProjectRootMarkers(trusted.replaceAll('\n', '\r\n'))], ['.git']);
  assert.deepEqual([...readProjectRootMarkers(`project_root_markers = ["zz-marker"]\n${trusted}`)], ['zz-marker']);
  // その行で閉じる配列と inline table、数・真偽・文字列は通す。
  const oneLine = 'zz-a = [1, "}", { zz-b = [true, 0x1F, -1.5e3] }, ]\nzz-c = { "zz d" = \'{\' } # {\n';
  assert.deepEqual([...readProjectRootMarkers(oneLine)], ['.git']);
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a');
  await h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
  assert.equal(h.check(cwd), null, 'a trusted folder without .codex passes the folder check');
});

test('launch arguments that can change the project root or the profile are found', () => {
  assert.equal(launchArgsChangeProjectRoot([...FIRST_LAYER_ARGS, NO_DAEMON_ARG]), false);
  for (const words of [
    ['--profile', 'zz'], ['--profile=zz'], ['-p', 'zz'], ['-pzz'],
    ['-c', 'project_root_markers=["zz"]'], ['--config', 'project_root_markers=[]'],
    ['-c=project_root_markers=[]'], ['--config=project_root_markers=["zz"]'],
  ]) {
    assert.equal(launchArgsChangeProjectRoot(words), true, JSON.stringify(words));
  }
});

// [名前, 作る（h, cwd）, 点検に渡す追加の指定（h）]
const PROJECT_ROOT_CASES = Object.freeze([
  ['the account config names project_root_markers twice',
    h => h.setAccountConfig(`project_root_markers = [".git"]\nproject_root_markers = [".hg"]\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has project_root_markers inside a table',
    h => h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}project_root_markers = [".git"]\n`)],
  ['the account config has an empty marker list', h => h.setAccountConfig(`project_root_markers = []\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a marker value that is not a list',
    h => h.setAccountConfig(`project_root_markers = ".git"\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a profile key', h => h.setAccountConfig(`profile = "zz"\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a profiles table', h => h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}\n[profiles.zz]\nmodel = "zz"\n`)],
  ['the account config has a quoted profiles key', h => h.setAccountConfig(`"profiles".zz.model = "zz"\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config writes the project_root_markers key with a string escape',
    h => h.setAccountConfig(`"project_root_\\u006darkers" = ["zz-marker"]\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config writes the profile key with a string escape', h => h.setAccountConfig(`"pro\\u0066ile" = "zz"\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a project_root_markers line only inside a multi-line string',
    h => h.setAccountConfig(`zz = """\nproject_root_markers = ["zz-marker"]\n"""\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a project_root_markers line only inside an inline table split over lines',
    h => h.setAccountConfig(`zz = {\n  project_root_markers = ["zz-marker"]\n}\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a project_root_markers line only inside an inline table split over lines in an array',
    h => h.setAccountConfig(`zz = [\n  {\n    project_root_markers = ["zz-marker"]\n  },\n]\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config splits an inline table after a string that holds a closing brace',
    h => h.setAccountConfig(`zz = { zz-a = "}",\nproject_root_markers = ["zz-marker"]\n}\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has an array split over lines', h => h.setAccountConfig(`zz = [\n  1,\n]\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config has a date-time value', h => h.setAccountConfig(`zz = 1979-05-27T07:32:00Z\n${ACCOUNT_CONFIG_TOML}`)],
  ['the account config is larger than the limit',
    h => h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}#${'z'.repeat(PROJECT_CHECK_MAX_FILE_BYTES)}\n`)],
  ['the account config is a folder', async h => {
    await rm(join(h.codexHome, 'config.toml'));
    await mkdir(join(h.codexHome, 'config.toml'));
  }],
  ['the account config cannot be read', () => {}, h => ({ fail: { stat: path => (path === join(h.codexHome, 'config.toml') ? 'EACCES' : null) } })],
  ['the cloud config cache is in the account folder', h => writeFile(join(h.codexHome, CLOUD_CONFIG_CACHE_FILE), '')],
  ['the system config sets project_root_markers', async h => {
    await mkdir(dirname(h.paths.systemConfig), { recursive: true });
    await writeFile(h.paths.systemConfig, 'project_root_markers = [".git"]\n');
  }],
  ['the managed config sets project_root_markers', async h => {
    await mkdir(dirname(h.paths.managedConfig), { recursive: true });
    await writeFile(h.paths.managedConfig, 'project_root_markers = [".git"]\n');
  }],
  ...['systemConfig', 'managedConfig'].flatMap(layer => [
    [`the ${layer} file writes the project_root_markers key with a string escape`, async h => {
      await mkdir(dirname(h.paths[layer]), { recursive: true });
      await writeFile(h.paths[layer], '"project_root_\\u006darkers" = ["zz-marker"]\n');
    }],
    [`the ${layer} file has a project_root_markers line only inside a multi-line string`, async h => {
      await mkdir(dirname(h.paths[layer]), { recursive: true });
      await writeFile(h.paths[layer], "zz = '''\nproject_root_markers = [\"zz-marker\"]\n'''\n");
    }],
  ]),
  ['the system config cannot be read', () => {}, h => ({ fail: { stat: path => (path === h.paths.systemConfig ? 'EACCES' : null) } })],
  ['the managed preferences file is in the managed preferences folder', async h => {
    await mkdir(h.paths.managedPreferencesDir, { recursive: true });
    await writeFile(join(h.paths.managedPreferencesDir, MANAGED_PREFERENCES_FILE), '');
  }],
  ['the managed preferences file is in a user folder under it', async h => {
    await mkdir(join(h.paths.managedPreferencesDir, 'zz-user'), { recursive: true });
    await writeFile(join(h.paths.managedPreferencesDir, 'zz-user', MANAGED_PREFERENCES_FILE), '');
  }],
  ['the managed preferences folder cannot be listed', () => {},
    h => ({ fail: { readdir: path => (path === h.paths.managedPreferencesDir ? 'EACCES' : null) } })],
  ['a root marker is a broken link', (h, cwd) => symlink(join(h.root, 'zz-absent'), join(cwd, '.git'))],
  ['HEAD of a .git folder cannot be looked at', () => {},
    h => ({ fail: { stat: path => (path === join(h.project, '.git', 'HEAD') ? 'EACCES' : null) } })],
  ['looking for .codex fails with a permission error', () => {},
    h => ({ fail: { lstat: path => (path.endsWith('/.codex') ? 'EACCES' : null) } })],
  ['the launch arguments name a profile', () => {}, () => ({ args: [...FIRST_LAYER_ARGS, NO_DAEMON_ARG, '--profile', 'zz'] })],
  ['the launch arguments set project_root_markers', () => {},
    () => ({ args: [...FIRST_LAYER_ARGS, NO_DAEMON_ARG, '-c', 'project_root_markers=["zz"]'] })],
]);

for (const [name, make, options = () => ({})] of PROJECT_ROOT_CASES) {
  test(`the interactive folder check stops with project-root when ${name}`, async t => {
    const h = await projectHarness(t);
    const cwd = await h.dir(h.project, 'a');
    assert.equal(h.check(cwd), null, 'the same folder passes before the change');
    await make(h, cwd);
    const reads = [];
    assert.equal(h.check(cwd, { reads, ...options(h) }), P.projectRoot);
    assert.ok(reads.every(path => !path.endsWith(CLOUD_CONFIG_CACHE_FILE) && !path.endsWith(MANAGED_PREFERENCES_FILE)),
      'the cloud cache and the managed preferences file are looked at by presence only');
  });
}

test('the folder check turns any unexpected error into project-root and never throws', async t => {
  const h = await projectHarness(t);
  const cwd = await h.dir(h.project, 'a');
  assert.equal(checkProjectFolders({ cwd, codexHome: h.codexHome, fs: {}, paths: h.paths }), P.projectRoot);
  assert.equal(checkProjectFolders({ cwd: 'zz-relative', codexHome: h.codexHome, paths: h.paths }), P.projectRoot);
  assert.equal(checkProjectFolders({ cwd, codexHome: h.codexHome, launchArgs: 'zz', paths: h.paths }), P.projectRoot);
  assert.deepEqual(Object.keys(PROJECT_LAYER_PATHS), ['systemConfig', 'managedConfig', 'managedPreferencesDir']);
});

test('in a linked worktree the .git file folder is the root and the main checkout side is also looked at', async t => {
  const h = await projectHarness(t);
  const w = await linkedWorktree(h.root);
  const cwd = join(w.wt, 'sub');
  await mkdir(join(w.outer, '.codex'), { mode: 0o700 });
  const outside = [];
  assert.equal(h.check(cwd, { outside }), null, 'the outer .codex is above the worktree root; the main side has none');
  assert.deepEqual(outside, []);
  for (const at of [join(w.main, 'sub'), w.main]) {
    await mkdir(join(at, '.codex'), { recursive: true, mode: 0o700 });
    assert.equal(h.check(cwd), P.projectConfig, `main side .codex at ${relative(h.root, at)}`);
    await rm(join(at, '.codex'), { recursive: true });
  }
  await mkdir(join(w.main, 'sub', 'deeper', '.codex'), { recursive: true });
  assert.equal(h.check(cwd), null, 'a main side folder below the working folder position is not looked at');
});

// [名前, 作業ツリーを壊す（w, h）, 点検に渡す追加の指定（w）]
const WORKTREE_UNDETERMINED_CASES = Object.freeze([
  ['the .git file cannot be read', () => {}, w => ({ fail: { readFile: path => (path === join(w.wt, '.git') ? 'EACCES' : null) } })],
  ['the .git file has no gitdir line', w => writeFile(join(w.wt, '.git'), `zz ${w.gitDir}\n`)],
  ['the gitdir points to a missing folder', w => writeFile(join(w.wt, '.git'), `gitdir: ${join(w.main, '.git', 'worktrees', 'zz-absent')}\n`)],
  ['the worktree is not registered back to this folder', w => writeFile(join(w.gitDir, 'gitdir'), `${join(w.outer, '.git')}\n`)],
  ['the commondir file is missing', w => rm(join(w.gitDir, 'commondir'))],
  ['the commondir points somewhere else', w => writeFile(join(w.gitDir, 'commondir'), '../../..\n')],
  ['the main checkout found from the gitdir path does not have that common folder', async (w, h) => {
    const alias = join(h.root, 'zz-alias');
    await symlink(join(w.main, '.git'), alias);
    await writeFile(join(w.wt, '.git'), `gitdir: ${join(alias, 'worktrees', 'zz-wt')}\n`);
  }],
  ['the .git of the worktree is a link to a file', async w => {
    await writeFile(join(w.wt, 'zz-dot-git'), `gitdir: ${w.gitDir}\n`);
    await rm(join(w.wt, '.git'));
    await symlink(join(w.wt, 'zz-dot-git'), join(w.wt, '.git'));
  }],
]);

for (const [name, breakIt, options = () => ({})] of WORKTREE_UNDETERMINED_CASES) {
  test(`in a linked worktree the folder check stops with project-root when ${name}`, async t => {
    const h = await projectHarness(t);
    const w = await linkedWorktree(h.root);
    const cwd = join(w.wt, 'sub');
    assert.equal(h.check(cwd), null, 'the worktree passes before the change');
    await breakIt(w, h);
    assert.equal(h.check(cwd, options(w)), P.projectRoot);
  });
}

test('the interactive form goes on to the two checks when no .codex is found', async t => {
  const h = await guardHarness(t);
  const result = await h.run([]);
  assert.equal(result.ok, true);
  assert.equal(h.isolation.spawnCalls.length, 2);
  assert.deepEqual(h.outside, []);
});

// === フィードバックの設定の点検 ====================================================================
//
// 口座のフォルダの config.toml は、どれも隔離の一時フォルダの中に作る。点検は codex を起動しない。

const F = GUARD_UNVERIFIED.feedback;
// [feedback] の表の無い全文（フィードバックの設定の点検を足す前の login が書いた全文と同じ）。
const CONFIG_WITHOUT_FEEDBACK =
  `${SECOND_LAYER_ROOT_LINES.join('\n')}\n\n${SECOND_LAYER_FEATURES_TABLE}\n${SECOND_LAYER_FEATURES_LINES.join('\n')}\n`;
// 戻り方で末尾に足す2行。
const FEEDBACK_TWO_LINES = `${SECOND_LAYER_FEEDBACK_TABLE}\n${SECOND_LAYER_FEEDBACK_LINES.join('\n')}\n`;
// 作業フォルダを信頼したときに Codex が書き足す projects の項。
const TRUSTED_PROJECT = '[projects."/zz/a b/c#d"]\ntrust_level = "trusted"\n';
const inFeedbackTable = body => `${CONFIG_WITHOUT_FEEDBACK}\n[feedback]\n${body}`;

test('the feedback check passes the config.toml that login writes and the shapes Codex and the recovery step make', () => {
  assert.equal(`${CONFIG_WITHOUT_FEEDBACK}\n${FEEDBACK_TWO_LINES}`, ACCOUNT_CONFIG_TOML);
  for (const text of [
    ACCOUNT_CONFIG_TOML,
    // Codex が後ろに projects の項を書き足した形。
    `${ACCOUNT_CONFIG_TOML}\n${TRUSTED_PROJECT}`,
    // projects の項の後ろに2行を足した形と、空行を挟まずに足した形。
    `${CONFIG_WITHOUT_FEEDBACK}\n${TRUSTED_PROJECT}${FEEDBACK_TWO_LINES}`,
    `${CONFIG_WITHOUT_FEEDBACK}${FEEDBACK_TWO_LINES}`,
    ACCOUNT_CONFIG_TOML.replaceAll('\n', '\r\n'),
    // 等号の前後の空白・字下げ・行末の注記・表の中の注記と空行（型2 の点検の読み手が受ける形）。
    inFeedbackTable('  enabled\t=\tfalse   # zz\n'),
    inFeedbackTable('enabled=false\n'),
    `${CONFIG_WITHOUT_FEEDBACK}\n[ feedback ]  # zz\n# zz\n\nenabled = false\n`,
    // 字の feedback が、ほかの表の見出しの道や、ほかの表の中の鍵にだけある形（一番上の階層の feedback ではない）。
    `${ACCOUNT_CONFIG_TOML}\n[projects."/zz/feedback"]\ntrust_level = "trusted"\n`,
    `${ACCOUNT_CONFIG_TOML}\n[zz]\nfeedback.enabled = true\n`,
  ]) {
    assert.equal(judgeFeedbackConfig(text), null, `passes: ${JSON.stringify(text)}`);
  }
});

// [名前, 全文]
const FEEDBACK_UNVERIFIED_TEXTS = Object.freeze([
  ['there is no config.toml', null],
  ['the text is not a string', 1],
  ['the config was written before this check (no feedback table)', CONFIG_WITHOUT_FEEDBACK],
  ['the config has the feedback table only after a projects entry without the enabled line',
    `${CONFIG_WITHOUT_FEEDBACK}\n${TRUSTED_PROJECT}[feedback]\n`],
  ['the config is empty', ''],
  ['the feedback table appears twice', `${ACCOUNT_CONFIG_TOML}\n${FEEDBACK_TWO_LINES}`],
  ['the feedback table has no enabled line', inFeedbackTable('')],
  ['the enabled line is only in the next table', inFeedbackTable('[zz]\nenabled = false\n')],
  ['the enabled line is only before the first table', `enabled = false\n${inFeedbackTable('')}`],
  ['enabled appears twice', inFeedbackTable('enabled = false\nenabled = false\n')],
  ['enabled is true', inFeedbackTable('enabled = true\n')],
  ['enabled is the string "false"', inFeedbackTable('enabled = "false"\n')],
  ["enabled is the literal string 'false'", inFeedbackTable("enabled = 'false'\n")],
  ['enabled is a number', inFeedbackTable('enabled = 0\n')],
  ['enabled is an array', inFeedbackTable('enabled = [false]\n')],
  ['enabled is an inline table', inFeedbackTable('enabled = { zz = false }\n')],
  ['the enabled key is quoted', inFeedbackTable('"enabled" = false\n')],
  ['the enabled key is dotted', inFeedbackTable('enabled.zz = false\n')],
  ['the feedback table has another key', inFeedbackTable('enabled = false\nzz = true\n')],
  ['a dotted feedback.enabled is before the first table', `feedback.enabled = false\n${CONFIG_WITHOUT_FEEDBACK}`],
  ['a dotted feedback.enabled before the first table comes with the table', `feedback.enabled = true\n${ACCOUNT_CONFIG_TOML}`],
  ['a quoted dotted feedback key is before the first table', `"feedback".enabled = false\n${CONFIG_WITHOUT_FEEDBACK}`],
  ['an inline feedback table is before the first table', `feedback = { enabled = false }\n${CONFIG_WITHOUT_FEEDBACK}`],
  ['a feedback sub-table header is present', `${ACCOUNT_CONFIG_TOML}\n[feedback.zz]\nenabled = true\n`],
  ['an array of feedback tables is present', `${CONFIG_WITHOUT_FEEDBACK}\n[[feedback]]\nenabled = false\n`],
  ['the feedback header is quoted', `${CONFIG_WITHOUT_FEEDBACK}\n["feedback"]\nenabled = false\n`],
  ['the two lines are only inside a multi-line string', `${CONFIG_WITHOUT_FEEDBACK}zz = '''\n[feedback]\nenabled = false\n'''\n`],
  ['the config has a string escape', `${ACCOUNT_CONFIG_TOML}\n[projects."/zz/a\\"b"]\ntrust_level = "trusted"\n`],
  ['the config has an array split over lines', `${ACCOUNT_CONFIG_TOML}zz = [\n  1,\n]\n`],
  ['the config has an inline table split over lines', `zz = {\n  feedback = { enabled = true }\n}\n${ACCOUNT_CONFIG_TOML}`],
  ['the config has a date-time value', `${ACCOUNT_CONFIG_TOML}zz = 1979-05-27T07:32:00Z\n`],
  ['the config has a byte order mark', `﻿${ACCOUNT_CONFIG_TOML}`],
  ['the config has a control character', `${ACCOUNT_CONFIG_TOML}# \x01\n`],
]);

for (const [name, text] of FEEDBACK_UNVERIFIED_TEXTS) {
  test(`the feedback check stops with feedback when ${name}`, () => {
    assert.equal(judgeFeedbackConfig(text), F);
    assert.equal(formatGuardUnverified(judgeFeedbackConfig(text)), 'guard unverified (feedback)');
  });
}

test('the feedback check reads the account config.toml and stops when it is missing, not a file, too large or unreadable', async t => {
  const h = await projectHarness(t);
  const configPath = join(h.codexHome, 'config.toml');
  const confined = fail => confinedProjectFs(h.root, { fail });
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined() }), null);
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome }), null, 'the real file tools read the same file');
  for (const fail of [{ stat: path => (path === configPath ? 'EACCES' : null) },
    { readFile: path => (path === configPath ? 'EIO' : null) }]) {
    assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined(fail) }), F);
  }
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: {} }), F, 'an unexpected error stops too');
  assert.equal(checkFeedbackConfig({ codexHome: 'zz-relative' }), F);
  assert.equal(checkFeedbackConfig(), F);
  const padding = 'z'.repeat(PROJECT_CHECK_MAX_FILE_BYTES - Buffer.byteLength(ACCOUNT_CONFIG_TOML) - 2);
  await h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}#${padding}\n`);
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined() }), null, 'a file of exactly the limit is read');
  await h.setAccountConfig(`${ACCOUNT_CONFIG_TOML}#${padding}z\n`);
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined() }), F, 'a file over the limit stops');
  await rm(configPath);
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined() }), F, 'a missing file stops');
  await mkdir(configPath);
  assert.equal(checkFeedbackConfig({ codexHome: h.codexHome, fs: confined() }), F, 'a folder stops');
  assert.equal(h.isolation.spawnCalls.length, 0);
});

// [名前, 利用者の引数, 呼出し元]
const FEEDBACK_LAUNCH_CASES = Object.freeze([
  ['the non-interactive exec form', REVIEW_ARGS, LAUNCH_CALLER.exec],
  ['the image job form through the shim', IMAGE_ARGS, LAUNCH_CALLER.shim],
  ['the interactive form', [], LAUNCH_CALLER.exec],
  ['the interactive form through the shim', [], LAUNCH_CALLER.shim],
  ['the version form', ['--version'], LAUNCH_CALLER.exec],
]);

test('every launch form stops with feedback before starting any check when the account config.toml lacks the feedback setting', async t => {
  const h = await guardHarness(t);
  const accountConfigs = [
    ['the config written before this check', () => h.setAccountConfig(CONFIG_WITHOUT_FEEDBACK)],
    ['feedback turned on', () => h.setAccountConfig(inFeedbackTable('enabled = true\n'))],
    ['no config.toml', () => rm(join(h.codexHome, 'config.toml'), { force: true })],
  ];
  for (const [what, make] of accountConfigs) {
    await make();
    for (const [name, args, caller] of FEEDBACK_LAUNCH_CASES) {
      const result = await h.run(args, { caller });
      assert.equal(result.reason, F, `${what}: ${name}`);
      assertUnverified(result, F);
    }
  }
  assert.equal(h.isolation.spawnCalls.length, 0, 'no codex is started for the two checks or the launch');
  assert.deepEqual(h.outside, []);
});

test('the feedback check runs before the interactive folder check', async t => {
  const h = await guardHarness(t);
  await mkdir(join(h.realWorkDir, '.codex'), { mode: 0o700 });
  await h.setAccountConfig(CONFIG_WITHOUT_FEEDBACK);
  assertUnverified(await h.run([]), F);
  await h.setAccountConfig(`${CONFIG_WITHOUT_FEEDBACK}${FEEDBACK_TWO_LINES}`);
  assertUnverified(await h.run([]), GUARD_UNVERIFIED.projectConfig);
  assert.equal(h.isolation.spawnCalls.length, 0);
});

test('with the two lines added after a projects entry every launch form goes on to the two checks as before', async t => {
  const h = await guardHarness(t);
  await h.setAccountConfig(`${CONFIG_WITHOUT_FEEDBACK}\n${TRUSTED_PROJECT}${FEEDBACK_TWO_LINES}`);
  for (const [name, args, caller] of FEEDBACK_LAUNCH_CASES) {
    const result = await h.run(args, { caller });
    assert.equal(result.ok, true, name);
    assert.deepEqual([...result.launch.args.slice(0, FIRST_LAYER_ARGS.length)], [...FIRST_LAYER_ARGS]);
  }
  assert.equal(h.isolation.spawnCalls.length, 2 * FEEDBACK_LAUNCH_CASES.length, 'two checks for each launch');
  assert.ok(h.isolation.spawnCalls.every(call => call.args.includes('feedback.enabled=false')),
    'the checks carry the first layer with feedback off');
});

// ---------------------------------------------------------------------------------------------
// README の守りの節（日英）と実装の突き合わせ
// ---------------------------------------------------------------------------------------------

// README はリポジトリの根のものを、このファイルの場所から読む（テストの作業フォルダに依らない）。
const readReadme = () => readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

// 見出しの行の次から、同じかより上の階層の次の見出しの前までを返す。コードの囲みの中の `#` の行は
// 見出しに数えない。見出しは README の中にちょうど1つあること。
function readmeSection(readme, heading) {
  const lines = readme.split('\n');
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `the README has the heading: ${heading}`);
  assert.equal(lines.lastIndexOf(heading), start, `the heading appears once: ${heading}`);
  const level = heading.indexOf(' ');
  let fenced = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) fenced = !fenced;
    const match = fenced ? null : /^(#+) /.exec(lines[i]);
    if (match && match[1].length <= level) return lines.slice(start + 1, i).join('\n');
  }
  return lines.slice(start + 1).join('\n');
}

// 節の中の、言語の名前が lang のコードの囲みの中身（囲みの字下げを外し、最後に改行を付けたもの）。
function fencedBlocks(section, lang) {
  const blocks = [];
  const lines = section.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^(\s*)```(\S*)$/.exec(lines[i]);
    if (!open || open[2] !== lang) continue;
    const indent = open[1].length;
    const body = [];
    for (i += 1; i < lines.length && !/^\s*```$/.test(lines[i]); i += 1) body.push(lines[i].slice(indent));
    blocks.push(`${body.join('\n')}\n`);
  }
  return blocks;
}

const README_GUARD_SECTIONS = Object.freeze([
  Object.freeze({ heading: '### 口座のフォルダで起動したときの守り', reason: '<理由>', seconds: n => `${n} 秒` }),
  Object.freeze({ heading: '#### Guards When Codex Runs in an Account Folder', reason: '<reason>', seconds: n => `${n} seconds` }),
]);

test('the README guard sections in Japanese and English carry the guards that the implementation applies', () => {
  const readme = readReadme();
  for (const { heading, reason, seconds } of README_GUARD_SECTIONS) {
    const section = readmeSection(readme, heading);
    const has = (text, what) => assert.ok(section.includes(text), `${heading}: ${what}: ${text}`);
    // 第1層は1つのコードの囲みに、この順で並ぶ。第2層は login が書く config.toml の全文と同じ。
    assert.ok(fencedBlocks(section, 'text').includes(`${FIRST_LAYER_ARGS.join(' ')}\n`), `${heading}: the first layer`);
    assert.deepEqual(fencedBlocks(section, 'toml'), [ACCOUNT_CONFIG_TOML], `${heading}: the second layer`);
    // feedback で止まったときの戻り方に、第2層の [feedback] の表の2行がそのまま載る。
    assert.ok(fencedBlocks(section, 'text').includes(`${SECOND_LAYER_FEEDBACK_TABLE}\n${SECOND_LAYER_FEEDBACK_LINES.join('\n')}\n`),
      `${heading}: the two lines to add for feedback`);
    // 起動の型（型1の -s の値と通すキー、型3の語）と、型に当たらないときの1行。
    for (const value of ALLOWED_SANDBOX_VALUES) has(`\`${value}\``, 'a sandbox value of the first form');
    for (const { key } of ALLOWED_CONFIG_OVERRIDES) has(`-c ${key}=`, 'a pass-through config key of the first form');
    has('`--version`', 'the third form');
    has(formatArgumentRejected(), 'the rejection line');
    has(`\`${NO_DAEMON_ARG}\``, 'the option added to the interactive form');
    // 起動ごとの点検の2つの副コマンド・期限・読む上限と、通らなかったときの1行と理由の語の表。
    has(`codex ${GUARD_CHECK_FEATURES_ARGS.join(' ')}`, 'the features check');
    has(`codex ${GUARD_CHECK_MCP_ARGS.join(' ')}`, 'the MCP check');
    has(seconds(CODEX_GUARD_CHECK_TIMEOUT_MS / 1000), 'the time limit of each check');
    has(`${CODEX_GUARD_CHECK_MAX_STDOUT_BYTES / 1024} KiB`, 'the standard output limit of each check');
    has(formatGuardUnverified(reason), 'the guard unverified line');
    const tableWords = section.split('\n').map(line => /^\s*\| `([a-z-]+)` \|/.exec(line)?.[1]).filter(Boolean);
    assert.deepEqual(tableWords, Object.values(GUARD_UNVERIFIED), `${heading}: one table row per reason, in order`);
  }
});
