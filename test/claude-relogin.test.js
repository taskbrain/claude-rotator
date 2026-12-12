// `claude-rotator relogin`. Everything runs against a temporary HOME/XDG tree,
// an in-memory fake of `security`, a fake `claude` (an injected spawn, or a
// small script for the real-process cases) and a fake server. Nothing here
// reaches the real Keychain, a real account or the real proxy port.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  decideCredentialMode,
  everydayCredentialReference,
  parseCredentialModeHealth,
  reloginChildEnvironment,
  reloginCommandFor,
  reloginTier,
  RELOGIN_EXIT,
  runReloginCommand,
  VERIFIED_CLAUDE_CODE_VERSIONS,
} from '../src/claude-relogin.js';
import { claudeKeychainServiceName } from '../src/claude-keychain.js';
import { claudeLoginOverrideSource, runCli } from '../src/cli.js';
import { AccountManager } from '../src/account-manager.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { createProxyServer } from '../src/proxy-server.js';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

const TARGET_UUID = 'uuid-target-0001';
const EVERYDAY_UUID = 'uuid-everyday-0002';
const NEW_ACCESS = 'test-access-NEW-0001';
const NEW_REFRESH = 'test-refresh-NEW-0001';
const OLD_SECRET = { accessToken: 'test-access-OLD', refreshToken: 'test-refresh-OLD', expiresAt: 1 };
const SENTINEL_SERVICES = ['Claude Code-credentials', 'Claude Code-credentials-deadbeef', 'claude-rotator:acct_b'];
const CERTAIN = { type: 'oauth_refresh_failed', cause: 'invalid_grant' };
const sha = buffer => createHash('sha256').update(buffer).digest('hex');

function newCredentialJson() {
  return JSON.stringify({ claudeAiOauth: { accessToken: NEW_ACCESS, refreshToken: NEW_REFRESH, expiresAt: 9_999_999_999_999 } });
}

function cdatString(ms) {
  const d = new Date(ms);
  const pad = v => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

// In-memory `security`. Lookups go by service only, like the real ones that
// pass `-s` without `-a`. Several items can share one service name (different
// account names); find and delete act on the first, as `security` does.
function createFakeKeychain(now = Date.now) {
  const store = new Map();
  const items = {
    has: service => (store.get(service) || []).length > 0,
    delete: service => store.delete(service),
    count: service => (store.get(service) || []).length,
  };
  const calls = [];
  const missing = () => Object.assign(new Error('Keychain command failed'), {
    code: 44,
    stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
  });
  const security = async args => {
    calls.push([...args]);
    const [command] = args;
    const service = args[args.indexOf('-s') + 1];
    if (command === 'find-generic-password') {
      if (!items.has(service)) throw missing();
      const item = store.get(service)[0];
      if (args.includes('-w')) return { stdout: `${item.secret}\n`, stderr: '' };
      return {
        stdout: `keychain: "/fake.keychain-db"\nattributes:\n    "acct"<blob>="${item.account}"\n`
          + `    "cdat"<timedate>=0x00 "${cdatString(item.cdat)}\\000"\n`
          + `    "mdat"<timedate>=0x00 "${cdatString(item.mdat ?? item.cdat)}\\000"\n`
          + `    "svce"<blob>="${service}"\n`,
        stderr: '',
      };
    }
    if (command === 'delete-generic-password') {
      if (!items.has(service)) throw missing();
      store.get(service).shift();
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected security command ${command}`);
  };
  const add = (service, secret = 'sentinel-value', { cdat = now(), account = 'someone-else' } = {}) => {
    store.set(service, [...(store.get(service) || []), { secret, cdat, account }]);
  };
  return { items, calls, security, add };
}

// A child process stand-in. `behavior` runs on the next tick with the env and
// args the real child would get.
function createFakeSpawn(keychain, behavior = 'login') {
  const spawned = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.killed = [];
    child.kill = signal => {
      child.killed.push(signal);
      if (child.onKill) child.onKill(signal);
      return true;
    };
    spawned.push({ command, args, options, child });
    setImmediate(async () => {
      const env = options.env;
      const service = claudeKeychainServiceName(env.CLAUDE_CONFIG_DIR);
      if (typeof behavior === 'function') {
        await behavior({ env, args, child, service, keychain });
        return;
      }
      if (behavior === 'login') {
        // Written under a Keychain account name other than USER on purpose.
        keychain.add(service, newCredentialJson(), { account: 'not-the-user' });
        child.emit('exit', 0, null);
      }
    });
    return child;
  };
  return { spawn, spawned };
}

async function setup(options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relogin-test-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(bin, { recursive: true });
  const claudePath = join(bin, 'claude');
  await writeFile(claudePath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    PATH: bin,
    HOME: home,
    USER: 'tester',
    LANG: 'C.UTF-8',
    TERM: 'xterm',
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    ANTHROPIC_API_KEY: 'must-not-reach-the-child',
    ANTHROPIC_BASE_URL: 'http://must-not-reach.invalid',
    CLAUDE_CODE_OAUTH_TOKEN: 'must-not-reach-the-child',
    ...(options.env || {}),
  };
  const configPath = join(root, 'config', 'claude-rotator', 'config.json');
  const config = options.config || {
    // Port 1 is never a server; requests here go through the injected fake.
    proxy: { port: 1 },
    accounts: [
      { id: 'acct_a', name: 'alpha@example.com', type: 'oauth', accountUuid: TARGET_UUID, credentialRevision: 'rev-a', note: 'keep-me' },
      { id: 'acct_b', name: 'bravo@example.com', type: 'oauth', accountUuid: 'uuid-b', credentialRevision: 'rev-b' },
      { id: 'current', name: 'live@example.com', type: 'oauth', credentialSource: 'claude-code-current' },
      { id: 'acct_noid', name: 'noid@example.com', type: 'oauth', credentialRevision: 'rev-n' },
      { id: 'acct_key', name: 'key', type: 'apikey' },
    ],
  };
  await mkdir(join(root, 'config', 'claude-rotator'), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // Gateway settings in the default Claude settings file: the estimate says "not live".
  const settings = options.settings === undefined ? { env: { ANTHROPIC_AUTH_TOKEN: 'gateway-placeholder' } } : options.settings;
  if (settings) await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  if (options.installState) {
    await writeFile(join(root, 'config', 'claude-rotator', 'install-state.json'), JSON.stringify(options.installState));
  }
  const everyday = options.everyday === undefined
    ? { oauthAccount: { accountUuid: EVERYDAY_UUID, organizationUuid: 'org-1', emailAddress: 'me@example.com' } }
    : options.everyday;
  if (everyday) await writeFile(join(home, '.claude.json'), JSON.stringify(everyday));

  const keychain = createFakeKeychain();
  for (const service of SENTINEL_SERVICES) keychain.add(service);
  const fake = createFakeSpawn(keychain, options.behavior);
  const store = options.store || new MemorySecretStore();
  if (!options.store) {
    await store.set('acct_a', OLD_SECRET);
    await store.set('acct_b', { accessToken: 'b-access', refreshToken: 'b-refresh' });
  }
  const server = {
    health: options.health === undefined
      ? { ok: true, currentAccount: 'acct_b', features: ['session-status', 'credential-mode'], allowLiveClaudeCodeCredentials: false, credentialOwnershipRestartRequired: false }
      : options.health,
    reasons: { acct_a: CERTAIN, acct_b: null, acct_noid: CERTAIN, ...(options.reasons || {}) },
    reload: options.reload || { status: 200, body: { ok: true } },
    refresh: options.refresh || null,
    clearOnReload: options.clearOnReload ?? true,
    calls: [],
  };
  const request = async (method, path) => {
    server.calls.push(`${method} ${path}`);
    const route = options.routes?.[`${method} ${path}`];
    if (route) return route(server);
    if (path === '/internal/health') {
      if (server.health instanceof Error) throw server.health;
      return { status: 200, body: server.health };
    }
    if (path === '/internal/status') {
      if (server.statusError) throw server.statusError;
      return { status: 200, body: { accounts: Object.entries(server.reasons).map(([id, unavailableReason]) => ({ id, unavailableReason })) } };
    }
    if (path === '/internal/reload') {
      if (server.reload instanceof Error) throw server.reload;
      if (server.clearOnReload && server.reload.status === 200) server.reasons.acct_a = null;
      return server.reload;
    }
    if (path === '/internal/refresh-usage') {
      return server.refresh || { status: 200, body: { ok: true, accounts: [{ account: 'acct_a', ok: true }] } };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  let output = '';
  let errors = '';
  const signals = new EventEmitter();
  const deps = {
    env,
    home,
    platform: options.platform || 'darwin',
    write: text => { output += text; },
    error: text => { errors += text; },
    isInteractive: options.interactive ?? false,
    confirm: options.confirm || (async () => { throw new Error('confirm must not be asked'); }),
    security: keychain.security,
    spawn: fake.spawn,
    claudeVersion: async () => '2.1.341 (Claude Code)\n',
    authStatus: async () => '{"loggedIn":true}',
    verifiedVersions: options.verifiedVersions || [{ version: '2.1.341', prefillEmail: false }],
    secretStore: store,
    fetchProfile: options.fetchProfile || (async () => ({
      accountUuid: TARGET_UUID, email: 'alpha@example.com', organizationName: 'Alpha Org', organizationType: 'claude_max',
    })),
    request: options.useRealHttp ? undefined : request,
    claudeLoginOverrideSource,
    signals,
    killGraceMs: options.killGraceMs ?? 20,
    statusWaitMs: 50,
    statusPollMs: 5,
    sleep: async () => {},
  };
  const configBytes = () => readFile(configPath);
  return {
    root, home, env, configPath, deps, keychain, fake, store, server, signals, claudePath,
    output: () => output,
    errors: () => errors,
    all: () => output + errors,
    configBytes,
    readConfig: async () => JSON.parse((await configBytes()).toString('utf8')),
    reloginDir: join(root, 'data', 'claude-rotator', 'relogin'),
    backupDir: join(root, 'config', 'claude-rotator', 'backups'),
    run: argv => runReloginCommand(argv, deps),
  };
}

function assertNoSecretLeak(t) {
  const text = t.all();
  for (const secret of [NEW_ACCESS, NEW_REFRESH, OLD_SECRET.accessToken, OLD_SECRET.refreshToken, TARGET_UUID, EVERYDAY_UUID]) {
    assert.ok(!text.includes(secret), `output must not include ${secret}`);
  }
}

function assertSentinelsKept(t) {
  for (const service of SENTINEL_SERVICES) assert.ok(t.keychain.items.has(service), `${service} must not be deleted`);
  const deletes = t.keychain.calls.filter(call => call[0] === 'delete-generic-password');
  for (const call of deletes) {
    assert.ok(!call.includes('-a'), 'delete never passes -a');
    assert.match(call[call.indexOf('-s') + 1], /^Claude Code-credentials-[0-9a-f]{8}$/);
    assert.ok(!SENTINEL_SERVICES.includes(call[call.indexOf('-s') + 1]));
  }
}

async function runDirs(t) {
  try {
    return (await readdir(t.reloginDir)).filter(name => !name.startsWith('.'));
  } catch {
    return [];
  }
}

async function assertNothingWritten(t, beforeBytes) {
  assert.equal(sha(await t.configBytes()), sha(beforeBytes), 'config.json is unchanged');
  assert.deepEqual(await t.store.get('acct_a'), OLD_SECRET, 'the stored credential is unchanged');
  assert.ok(!t.server.calls.includes('POST /internal/reload'), 'no reload');
}

describe('relogin: tiers and guidance', () => {
  it('sorts unavailable reasons into tiers', () => {
    assert.equal(reloginTier(CERTAIN), 'certain');
    assert.equal(reloginTier({ type: 'oauth_refresh_failed', cause: 'NATIVE_REFRESH_REAUTH_REQUIRED' }), 'certain');
    assert.equal(reloginTier({ type: 'oauth_refresh_failed', cause: 'http-500' }), 'probable');
    assert.equal(reloginTier({ type: 'authentication_error' }), 'probable');
    assert.equal(reloginTier({ type: 'oauth_refresh_rate_limit' }), 'temporary');
    assert.equal(reloginTier({ type: 'temporary_upstream_error', statusCode: 403 }), 'temporary');
    assert.equal(reloginTier({ type: 'quota_exhausted', window: '5h' }), 'normal');
    assert.equal(reloginTier(null), 'normal');
    assert.equal(reloginCommandFor('acct_a', 'certain'), 'claude-rotator relogin acct_a');
    assert.equal(reloginCommandFor('acct_a', 'probable'), 'claude-rotator relogin acct_a');
    assert.equal(reloginCommandFor('acct_a', 'temporary'), 'claude-rotator relogin acct_a --force');
  });

  it('keeps the old "sign in to Claude Code, then claude-rotator login" steps out of the re-login guidance', async () => {
    for (const file of ['src/monitor.js', 'src/alert-watch.js']) {
      const body = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
      assert.ok(!body.includes('claude-rotator login --id'), `${file} still points to login --id`);
      assert.ok(!/claude auth login[^\n]*\n[^\n]*claude-rotator login/.test(body), `${file} still has the old steps`);
    }
    const cli = await readFile(new URL('../src/cli.js', import.meta.url), 'utf8');
    assert.ok(!cli.includes('Run claude auth login --claudeai, then retry claude-rotator login'));
    assert.ok(!cli.includes('Run claude auth login --claudeai and retry'));
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    assert.ok(!readme.includes('run: claude-rotator login'), 'status guidance in README points to relogin');
    assert.ok(!readme.includes('macOS の通知には id の全部と `claude-rotator login'), 'notification guidance (ja) points to relogin');
    assert.ok(!readme.includes('carries the whole id and `claude-rotator login'), 'notification guidance (en) points to relogin');
    assert.ok(!/claude auth login --claudeai\nclaude-rotator login\nclaude-rotator refresh-usage/.test(readme), 'the expired-login recovery steps use relogin');
    assert.ok(!readme.includes('run `claude auth login --claudeai` again and retry'));
    assert.ok(!readme.includes('`claude auth login --claudeai` をやり直してから再実行'));
  });
});

describe('relogin: credential mode decision', () => {
  const base = { cliReference: 'Claude Code-credentials', everydayUuid: 'u-everyday', targetUuid: 'u-target' };

  it('reads the health fields only when the credential-mode marker is there', () => {
    assert.equal(parseCredentialModeHealth({ features: ['session-status'], allowLiveClaudeCodeCredentials: true, credentialOwnershipRestartRequired: false }), null);
    assert.equal(parseCredentialModeHealth({ features: ['credential-mode'] }), null);
    assert.equal(parseCredentialModeHealth(null), null);
    assert.deepEqual(
      parseCredentialModeHealth({ features: ['credential-mode'], allowLiveClaudeCodeCredentials: true, credentialOwnershipRestartRequired: false, credentialReference: 'x' }),
      { live: true, restartRequired: false, reference: 'x' },
    );
  });

  it('refuses when a restart is already required, or the start-up mode differs from the settings', () => {
    assert.equal(decideCredentialMode({ ...base, server: { live: false, restartRequired: true }, settingsLive: false }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, server: { live: false, restartRequired: false }, settingsLive: true }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, server: { live: true, restartRequired: false }, settingsLive: false }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, server: { live: false, restartRequired: false }, settingsLive: false }).action, 'proceed');
  });

  it('allows the live exception only when the reference matches and the uuids differ', () => {
    const server = { live: true, restartRequired: false, reference: 'Claude Code-credentials' };
    assert.equal(decideCredentialMode({ ...base, server, settingsLive: true }).action, 'proceed');
    assert.equal(decideCredentialMode({ ...base, server: { ...server, reference: null }, settingsLive: true }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, server: { ...server, reference: claudeKeychainServiceName('/Users/x/.claude') }, settingsLive: true }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, everydayUuid: 'u-target', server, settingsLive: true }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, everydayUuid: null, server, settingsLive: true }).action, 'refuse');
    assert.equal(decideCredentialMode({ ...base, targetUuid: null, server, settingsLive: true }).action, 'refuse');
  });

  it('estimates without the server: live is refused, gateway asks with the 409 warning', () => {
    assert.equal(decideCredentialMode({ ...base, server: null, settingsLive: true }).action, 'refuse');
    const different = decideCredentialMode({ ...base, server: null, settingsLive: false });
    assert.equal(different.action, 'confirm');
    assert.equal(different.warnings.length, 1);
    assert.match(different.warnings[0], /409 \(restart_required\).*503/);
    for (const everydayUuid of ['u-target', null]) {
      const warned = decideCredentialMode({ ...base, everydayUuid, server: null, settingsLive: false });
      assert.equal(warned.action, 'confirm');
      assert.equal(warned.warnings.length, 2);
      assert.match(warned.warnings[1], /overwritten/);
    }
  });

  it('compares references by value: the default folder given through CLAUDE_CONFIG_DIR is a different item', () => {
    assert.equal(everydayCredentialReference({ platform: 'darwin', home: '/Users/x' }), 'Claude Code-credentials');
    assert.notEqual(claudeKeychainServiceName('/Users/x/.claude'), 'Claude Code-credentials');
    assert.equal(everydayCredentialReference({ platform: 'linux', home: '/home/x' }), '/home/x/.claude/.credentials.json');
  });
});

describe('relogin <id>: success', () => {
  it('signs in through an isolated folder, saves only the target row and cleans up', async () => {
    const t = await setup();
    const before = await t.readConfig();
    const code = await t.run(['acct_a']);
    assert.equal(code, RELOGIN_EXIT.RECOVERED, t.all());

    const after = await t.readConfig();
    const row = after.accounts.find(account => account.id === 'acct_a');
    assert.equal(row.accountUuid, TARGET_UUID);
    assert.equal(row.name, 'alpha@example.com');
    assert.equal(row.note, 'keep-me', 'other keys of the row are kept');
    assert.notEqual(row.credentialRevision, 'rev-a');
    assert.deepEqual(after.accounts.filter(a => a.id !== 'acct_a'), before.accounts.filter(a => a.id !== 'acct_a'));
    assert.equal((await t.store.get('acct_a')).refreshToken, NEW_REFRESH);

    // The child: official command, allowlisted env, isolated folders.
    const [{ command, args, options }] = t.fake.spawned;
    assert.equal(command, t.claudePath);
    assert.deepEqual(args, ['auth', 'login', '--claudeai']);
    assert.equal(options.stdio, 'inherit');
    const env = options.env;
    assert.ok(env.CLAUDE_CONFIG_DIR.startsWith(`${t.reloginDir}/`));
    assert.match(env.CLAUDE_CONFIG_DIR, /\/relogin\/[0-9a-f]{16}-[0-9a-f]{16}$/);
    assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
    assert.equal(env.HOME, t.home, 'macOS keeps the real HOME');
    assert.equal(env.DISABLE_AUTOUPDATER, '1');
    for (const name of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR', 'CLAUDE_TMPDIR']) {
      assert.ok(env[name].startsWith(env.CLAUDE_CONFIG_DIR), `${name} is inside the run folder`);
    }
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      assert.equal(env[name], undefined, `${name} is not passed`);
    }
    assert.ok(options.cwd.startsWith(env.CLAUDE_CONFIG_DIR));

    // Temporary item and folder are gone; nothing else was deleted.
    const service = claudeKeychainServiceName(env.CLAUDE_CONFIG_DIR);
    assert.ok(!t.keychain.items.has(service));
    assertSentinelsKept(t);
    assert.deepEqual(await runDirs(t), []);
    // Reading the secret never passes -a.
    const secretRead = t.keychain.calls.find(call => call.includes('-w'));
    assert.ok(secretRead && !secretRead.includes('-a'));

    // Backup.
    const backups = await readdir(t.backupDir);
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^config\.json\.relogin-\d{8}-\d{6}\.bak$/);
    assert.equal((await stat(join(t.backupDir, backups[0]))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(t.backupDir, backups[0]), 'utf8')), before);

    assert.deepEqual(t.server.calls.filter(call => call.startsWith('POST')), ['POST /internal/reload', 'POST /internal/refresh-usage']);
    assertNoSecretLeak(t);
  });

  it('pre-fills the registered email only for a version verified for it', async () => {
    const t = await setup({ verifiedVersions: [{ version: '2.1.341', prefillEmail: true }] });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.deepEqual(t.fake.spawned[0].args, ['auth', 'login', '--claudeai', '--email', 'alpha@example.com']);
  });

  it('keeps at most five relogin backups', async () => {
    const t = await setup();
    await mkdir(t.backupDir, { recursive: true });
    for (let i = 0; i < 6; i += 1) await writeFile(join(t.backupDir, `config.json.relogin-2026010${i}-000000.bak`), '{}');
    await writeFile(join(t.backupDir, 'other.bak'), '{}');
    assert.equal(await t.run(['acct_a']), 0, t.all());
    const left = await readdir(t.backupDir);
    assert.equal(left.filter(name => name.startsWith('config.json.relogin-')).length, 5);
    assert.ok(left.includes('other.bak'));
  });

  it('reads and deletes the plaintext fallback on Linux', async () => {
    let seenEnv = null;
    const t = await setup({
      platform: 'linux',
      behavior: async ({ env, child }) => {
        seenEnv = env;
        await writeFile(join(env.CLAUDE_CONFIG_DIR, '.credentials.json'), newCredentialJson(), { mode: 0o600 });
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.equal((await t.store.get('acct_a')).refreshToken, NEW_REFRESH);
    assert.ok(seenEnv.HOME.startsWith(seenEnv.CLAUDE_CONFIG_DIR), 'Linux uses a HOME inside the run folder');
    assert.deepEqual(await runDirs(t), []);
    assert.equal(t.keychain.calls.filter(call => call[0] !== 'find-generic-password' || call.includes('-w')).length, 0);
    assertNoSecretLeak(t);
  });

  it('accepts --verify-by-email for a row without accountUuid, and refuses without it', async () => {
    const profile = async () => ({ accountUuid: 'uuid-noid', email: 'NOID@example.com' });
    const t = await setup({ fetchProfile: profile });
    await t.store.set('acct_noid', OLD_SECRET);
    // Without accountUuid on the row the live exception cannot apply, but the
    // server here is not live, so it goes ahead to the identity check.
    t.server.reasons.acct_noid = CERTAIN;
    assert.equal(await t.run(['acct_noid']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /--verify-by-email/);
    t.server.calls.length = 0;
    const code = await t.run(['acct_noid', '--verify-by-email']);
    assert.equal(code, RELOGIN_EXIT.SAVED_UNVERIFIED, t.all());
    const row = (await t.readConfig()).accounts.find(account => account.id === 'acct_noid');
    assert.equal(row.accountUuid, 'uuid-noid');
  });
});

describe('relogin <id>: refusals write nothing', () => {
  it('stops with code 2 when a different account signed in', async () => {
    const t = await setup({ fetchProfile: async () => ({ accountUuid: 'someone-else', email: 'other@example.com' }) });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.IDENTITY_MISMATCH);
    await assertNothingWritten(t, before);
    assert.match(t.errors(), /expected: acct_a \/ actual: a different account/);
    assert.ok(!t.all().includes('other@example.com'));
    assert.deepEqual(await runDirs(t), []);
    assertSentinelsKept(t);
  });

  it('stops when the profile cannot be read, without the response body', async () => {
    const t = await setup({ fetchProfile: async () => { throw new Error('Profile fetch failed (401): body-with-secret-detail'); } });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    await assertNothingWritten(t, before);
    assert.match(t.errors(), /HTTP 401/);
    assert.ok(!t.all().includes('body-with-secret-detail'));
    assertNoSecretLeak(t);
  });

  it('stops when the same account is registered under another id', async () => {
    const t = await setup({ fetchProfile: async () => ({ accountUuid: 'uuid-b', email: 'bravo@example.com' }) });
    const config = await t.readConfig();
    config.accounts.find(a => a.id === 'acct_a').accountUuid = 'uuid-b';
    await writeFile(t.configPath, JSON.stringify(config));
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    await assertNothingWritten(t, before);
  });

  for (const [label, verifiedVersions] of [['no verified version', []], ['another version', [{ version: '9.9.9', prefillEmail: false }]]]) {
    it(`stops before anything is created when claude is not verified (${label})`, async () => {
      const t = await setup({ verifiedVersions });
      const before = await t.configBytes();
      assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
      await assertNothingWritten(t, before);
      assert.match(t.errors(), /not a version verified for relogin/);
      assert.equal(t.fake.spawned.length, 0);
      await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
    });
  }

  it('lists Claude Code 2.1.345 as verified with email pre-fill (checked on a real machine 2026-12-12)', () => {
    assert.deepEqual(
      VERIFIED_CLAUDE_CODE_VERSIONS.filter(entry => entry.version === '2.1.345'),
      [{ version: '2.1.345', prefillEmail: true }],
    );
    assert.ok(Object.isFrozen(VERIFIED_CLAUDE_CODE_VERSIONS));
    for (const entry of VERIFIED_CLAUDE_CODE_VERSIONS) {
      assert.match(entry.version, /^\d+\.\d+\.\d+$/);
      assert.equal(typeof entry.prefillEmail, 'boolean');
    }
  });

  it('accepts 2.1.345 from the built-in verified list and pre-fills the email', async () => {
    const t = await setup();
    t.deps.verifiedVersions = VERIFIED_CLAUDE_CODE_VERSIONS;
    t.deps.claudeVersion = async () => '2.1.345 (Claude Code)\n';
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.deepEqual(t.fake.spawned[0].args, ['auth', 'login', '--claudeai', '--email', 'alpha@example.com']);
  });

  it('stops before anything is created for a version that is not in the built-in verified list', async () => {
    const t = await setup();
    t.deps.verifiedVersions = VERIFIED_CLAUDE_CODE_VERSIONS;
    t.deps.claudeVersion = async () => '2.1.341 (Claude Code)\n';
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    await assertNothingWritten(t, before);
    assert.match(t.errors(), /not a version verified for relogin/);
    assert.equal(t.fake.spawned.length, 0);
    await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
  });

  it('does not accept a pre-release build such as 2.1.345-beta.1 as the verified version 2.1.345', async () => {
    for (const reported of ['2.1.345-beta.1 (Claude Code)\n', '2.1.345+build (Claude Code)\n', '2.1.346-beta.1 (Claude Code)\nPrevious version: 2.1.345\n']) {
      const t = await setup();
      t.deps.verifiedVersions = VERIFIED_CLAUDE_CODE_VERSIONS;
      t.deps.claudeVersion = async () => reported;
      const before = await t.configBytes();
      assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED, reported);
      await assertNothingWritten(t, before);
      assert.match(t.errors(), /not a version verified for relogin/);
      assert.equal(t.fake.spawned.length, 0);
      await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
    }
  });

  it('uses a verified version from the native installer folder before PATH', async () => {
    const t = await setup({ verifiedVersions: [{ version: '2.1.340', prefillEmail: false }] });
    const versioned = join(t.home, '.local', 'share', 'claude', 'versions', '2.1.340');
    await mkdir(join(t.home, '.local', 'share', 'claude', 'versions'), { recursive: true });
    await writeFile(versioned, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    t.deps.claudeVersion = async path => (path === versioned ? '2.1.340 (Claude Code)\n' : '2.1.341 (Claude Code)\n');
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.equal(t.fake.spawned[0].command, versioned);
  });

  it('stops when the file in the versions folder reports another version', async () => {
    const t = await setup({ verifiedVersions: [{ version: '2.1.340', prefillEmail: false }] });
    const versioned = join(t.home, '.local', 'share', 'claude', 'versions', '2.1.340');
    await mkdir(join(t.home, '.local', 'share', 'claude', 'versions'), { recursive: true });
    await writeFile(versioned, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    t.deps.claudeVersion = async () => '2.1.999 (Claude Code)\n';
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /the file for 2\.1\.340 reports version 2\.1\.999/);
    assert.equal(t.fake.spawned.length, 0);
    await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
  });

  for (const id of ['current', 'acct_key', 'missing']) {
    it(`refuses ${id} without creating anything`, async () => {
      const t = await setup();
      assert.equal(await t.run([id]), RELOGIN_EXIT.REFUSED);
      assert.equal(t.fake.spawned.length, 0);
      await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
    });
  }

  it('refuses when the temporary Keychain name is already taken, and deletes nothing', async () => {
    const t = await setup();
    const original = t.keychain.security;
    t.deps.security = async args => {
      const service = args[args.indexOf('-s') + 1];
      if (args[0] === 'find-generic-password' && /-[0-9a-f]{8}$/.test(service) && !t.keychain.items.has(service)) {
        t.keychain.add(service, 'other-process-item', { cdat: Date.now() - 60_000 });
      }
      return original(args);
    };
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    await assertNothingWritten(t, before);
    assert.equal(t.fake.spawned.length, 0);
    assert.equal(t.keychain.calls.filter(call => call[0] === 'delete-generic-password').length, 0);
    assert.deepEqual(await runDirs(t), []);
  });

  it('refuses a parent folder that is a symbolic link', async () => {
    const t = await setup();
    const elsewhere = join(t.root, 'elsewhere');
    await mkdir(elsewhere, { mode: 0o700 });
    await mkdir(join(t.root, 'data', 'claude-rotator'), { recursive: true, mode: 0o700 });
    const { symlink } = await import('node:fs/promises');
    await symlink(elsewhere, t.reloginDir);
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.equal(t.fake.spawned.length, 0);
  });

  it('does not require the data folder above relogin/ to be 0700', async () => {
    const t = await setup();
    await mkdir(join(t.root, 'data', 'claude-rotator'), { recursive: true });
    await chmod(join(t.root, 'data', 'claude-rotator'), 0o755);
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.equal((await stat(t.reloginDir)).mode & 0o777, 0o700);
  });

  it('refuses a parent folder that is not 0700', async () => {
    const t = await setup();
    await mkdir(t.reloginDir, { recursive: true });
    await chmod(t.reloginDir, 0o755);
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.equal(t.fake.spawned.length, 0);
  });

  it('stops with code 3 when config.json changed while signing in', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        const config = JSON.parse(await readFile(t.configPath, 'utf8'));
        config.accounts.push({ id: 'acct_new', name: 'new', type: 'oauth' });
        await writeFile(t.configPath, JSON.stringify(config));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.CONFIG_CHANGED);
    assert.deepEqual(await t.store.get('acct_a'), OLD_SECRET);
    assert.ok(!t.server.calls.includes('POST /internal/reload'));
    assert.deepEqual(await runDirs(t), []);
  });

  it('stops when a second relogin is started while one is running', async () => {
    let release;
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        await new Promise(done => { release = done; });
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    const first = t.run(['acct_a']);
    for (let i = 0; i < 200 && !release; i += 1) await new Promise(done => setTimeout(done, 5));
    assert.ok(release, 'the first run is waiting for its child');
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /another relogin is already running/);
    release();
    assert.equal(await first, 0, t.all());
  });
});

describe('relogin <id>: server credential mode', () => {
  it('refuses before the browser when the start-up mode differs from the settings (no reload)', async () => {
    const t = await setup({ settings: {} });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /409/);
    assert.equal(t.fake.spawned.length, 0);
    assert.ok(!t.server.calls.includes('POST /internal/reload'));
  });

  it('refuses when the server already requires a restart', async () => {
    const t = await setup();
    t.server.health.credentialOwnershipRestartRequired = true;
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /503/);
    assert.equal(t.fake.spawned.length, 0);
  });

  it('refuses a live server unless the reference matches and the uuids differ', async () => {
    const live = { ok: true, features: ['session-status', 'credential-mode'], allowLiveClaudeCodeCredentials: true, credentialOwnershipRestartRequired: false };
    const cases = [
      [{ ...live }, RELOGIN_EXIT.REFUSED, 'no reference'],
      [{ ...live, credentialReference: claudeKeychainServiceName('/somewhere/.claude') }, RELOGIN_EXIT.REFUSED, 'suffixed reference'],
      [{ ...live, credentialReference: 'Claude Code-credentials' }, RELOGIN_EXIT.RECOVERED, 'same reference, other uuid'],
    ];
    for (const [health, expected, label] of cases) {
      const t = await setup({ settings: {}, health });
      assert.equal(await t.run(['acct_a']), expected, `${label}: ${t.all()}`);
      if (expected !== 0) assert.equal(t.fake.spawned.length, 0, label);
    }
    const same = await setup({
      settings: {},
      health: { ...live, credentialReference: 'Claude Code-credentials' },
      everyday: { oauthAccount: { accountUuid: TARGET_UUID } },
    });
    assert.equal(await same.run(['acct_a']), RELOGIN_EXIT.REFUSED);
  });

  it('a default folder given as CLAUDE_CONFIG_DIR on darwin never passes the exception', async () => {
    const t = await setup({ settings: {} });
    const serverHome = t.home;
    t.server.health = {
      ok: true,
      features: ['session-status', 'credential-mode'],
      allowLiveClaudeCodeCredentials: true,
      credentialOwnershipRestartRequired: false,
      credentialReference: claudeKeychainServiceName(join(serverHome, '.claude')),
    };
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
  });

  for (const [label, health] of [
    ['an old server without the marker', { ok: true, features: ['session-status'] }],
    ['no server', Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })],
  ]) {
    it(`estimates from the settings with ${label}`, async () => {
      // Gateway settings: confirm needed. Not a terminal: stop.
      const t = await setup({ health });
      assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
      assert.match(t.output(), /409 \(restart_required\)/);
      assert.equal(t.fake.spawned.length, 0);
      // A terminal that agrees: goes ahead, and the overwrite warning is not shown (uuids differ).
      const questions = [];
      const yes = await setup({ health, interactive: true, confirm: async q => { questions.push(q); return true; } });
      assert.equal(await yes.run(['acct_a']), 0, yes.all());
      assert.equal(questions.length, 1, 'asked once');
      assert.match(yes.output(), /409 \(restart_required\)/);
      assert.ok(!yes.output().includes('overwritten'));
      // No gateway settings: refused without asking.
      const liveEstimate = await setup({ health, settings: {} });
      assert.equal(await liveEstimate.run(['acct_a']), RELOGIN_EXIT.REFUSED);
      assert.equal(liveEstimate.fake.spawned.length, 0);
    });
  }

  for (const [label, everyday] of [['the same uuid', { oauthAccount: { accountUuid: TARGET_UUID } }], ['an unreadable login', null]]) {
    it(`warns about overwriting when the everyday login has ${label}`, async () => {
      const t = await setup({ health: { ok: true, features: ['session-status'] }, everyday, interactive: true, confirm: async () => false });
      assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.ABORTED);
      assert.match(t.output(), /overwritten/);
      assert.match(t.output(), /409 \(restart_required\)/);
      assert.equal(t.fake.spawned.length, 0);
    });
  }

  it('estimates from the install record, not from the caller\'s CLAUDE_CONFIG_DIR', async () => {
    // No install record; the caller points CLAUDE_CONFIG_DIR at a folder whose
    // settings have no gateway. The estimate must still read ~/.claude/settings.json.
    const t = await setup({ health: { ok: true, features: ['session-status'] } });
    const elsewhere = join(t.root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'settings.json'), '{}');
    t.deps.env = { ...t.deps.env, CLAUDE_CONFIG_DIR: elsewhere };
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.output(), /409 \(restart_required\)/, 'gateway estimate (confirm), not the live refusal');

    // With an install record, its settingsPath wins over ~/.claude/settings.json.
    const recorded = join(t.root, 'recorded-settings.json');
    await writeFile(recorded, '{}');
    const u = await setup({ health: { ok: true, features: ['session-status'] }, installState: { settingsPath: recorded } });
    assert.equal(await u.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(u.errors(), /reads the everyday Claude Code login directly/);
  });
});

describe('relogin <id>: state tiers', () => {
  it('needs --force and a confirmation for a working account', async () => {
    const t = await setup({ reasons: { acct_a: null } });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /--force/);
    const forced = await setup({ reasons: { acct_a: null } });
    assert.equal(await forced.run(['acct_a', '--force']), RELOGIN_EXIT.REFUSED, 'not a terminal');
    assert.match(forced.output(), /sessions tied to acct_a/);
    const agreed = await setup({ reasons: { acct_a: null }, interactive: true, confirm: async () => true });
    assert.equal(await agreed.run(['acct_a', '--force']), 0, agreed.all());
  });

  it('asks before opening the browser for a probably expired account', async () => {
    const t = await setup({ reasons: { acct_a: { type: 'authentication_error' } }, interactive: true, confirm: async () => false });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.ABORTED);
    assert.match(t.output(), /may not be signed out/);
    assert.equal(t.fake.spawned.length, 0);
  });

  it('treats an unreachable status as unknown and asks for --force', async () => {
    const t = await setup();
    t.server.statusError = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /state: unknown/);
  });
});

describe('relogin <id>: child process', () => {
  it('saves nothing and cleans up when claude exits with an error', async () => {
    const t = await setup({ behavior: async ({ child }) => child.emit('exit', 1, null) });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    await assertNothingWritten(t, before);
    assert.deepEqual(await runDirs(t), []);
  });

  it('forwards SIGINT to the child and stops with code 4', async () => {
    const t = await setup({
      behavior: async ({ child }) => {
        child.onKill = signal => setImmediate(() => child.emit('exit', null, signal));
        t.signals.emit('SIGINT');
      },
    });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.ABORTED);
    assert.deepEqual(t.fake.spawned[0].child.killed, ['SIGINT']);
    await assertNothingWritten(t, before);
    assert.equal(t.signals.listenerCount('SIGINT'), 0, 'handlers are removed');
  });

  it('sends SIGTERM on the timeout, then SIGKILL when the child does not end', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        // A half-finished login left an item behind.
        keychain.add(service, newCredentialJson());
        child.onKill = signal => { if (signal === 'SIGKILL') setImmediate(() => child.emit('exit', null, 'SIGKILL')); };
      },
    });
    const code = await t.run(['acct_a', '--timeout', '1']);
    assert.equal(code, RELOGIN_EXIT.ABORTED);
    assert.deepEqual(t.fake.spawned[0].child.killed, ['SIGTERM', 'SIGKILL']);
    assert.match(t.errors(), /timed out/);
    assert.deepEqual(await runDirs(t), [], 'the item made by this run is deleted, and the folder with it');
    assertSentinelsKept(t);
  });

  it('runs a real child process and escalates to SIGKILL (fake claude script)', async () => {
    const t = await setup();
    // A fake `claude` that ignores SIGTERM. It is a temp-dir script, never the real claude.
    await writeFile(t.claudePath, '#!/bin/sh\ntrap "" TERM\nwhile :; do /bin/sleep 1; done\n', { mode: 0o755 });
    const { spawn } = await import('node:child_process');
    t.deps.spawn = (command, args, options) => spawn(command, args, { ...options, stdio: 'ignore' });
    t.deps.killGraceMs = 200;
    const code = await t.run(['acct_a', '--timeout', '1']);
    assert.equal(code, RELOGIN_EXIT.ABORTED, t.all());
    assert.deepEqual(await runDirs(t), []);
  });

  it('stops with code 12 when the everyday login changes during sign-in', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        await writeFile(join(t.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone-new', organizationUuid: 'org-1' } }));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED);
    assert.match(t.output(), /saved: no/);
    await assertNothingWritten(t, before);
    assertNoSecretLeak(t);
  });

  it('stops with code 12 when the default Keychain item disappears', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        keychain.items.delete('Claude Code-credentials');
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED);
  });

  it('does not treat a changed mtime alone as a change of the everyday login', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        const body = await readFile(join(t.home, '.claude.json'), 'utf8');
        await writeFile(join(t.home, '.claude.json'), JSON.stringify({ ...JSON.parse(body), numStartups: 99 }));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), 0, t.all());
  });
});

describe('relogin <id>: write failures', () => {
  it('returns code 13 and keeps the new secret when the config row could not be written', async () => {
    const t = await setup();
    const store = t.store;
    const original = store.replaceLinkedCredentialAndRun.bind(store);
    store.replaceLinkedCredentialAndRun = (id, secret, afterWrite) => original(id, secret, async () => {
      // Someone writes config.json between the secret and the row.
      const config = JSON.parse(await readFile(t.configPath, 'utf8'));
      config.touched = true;
      await writeFile(t.configPath, JSON.stringify(config));
      await afterWrite();
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.PARTIAL_WRITE);
    assert.equal((await t.store.get('acct_a')).refreshToken, NEW_REFRESH, 'the secret is not rolled back');
    assert.equal((await t.readConfig()).accounts.find(a => a.id === 'acct_a').credentialRevision, 'rev-a');
    assert.match(t.errors(), /relogin acct_a --force/);
    assert.ok(!t.server.calls.includes('POST /internal/reload'));
    assertNoSecretLeak(t);
  });

  it('returns code 1 when the secret write failed before anything changed', async () => {
    const t = await setup();
    t.store.replaceLinkedCredentialAndRun = async () => { throw new Error('locked'); };
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
    assert.match(t.errors(), /nothing was changed/);
    await assertNothingWritten(t, before);
  });
});

describe('relogin <id>: reload and recovery', () => {
  it('returns code 14 with its own message when reload answers 409 restart_required', async () => {
    const t = await setup({ reload: { status: 409, body: { type: 'error', error: { type: 'restart_required', message: 'x' } } } });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.RESTART_REQUIRED);
    assert.match(t.errors(), /refuses requests until it is restarted/);
    assert.match(t.errors(), /\/internal\/status/);
    assert.ok(!/no need to sign in again/i.test(t.errors()));
    assert.ok(!t.server.calls.includes('POST /internal/refresh-usage'));
  });

  it('returns code 11 for any other refused reload and when the server is down', async () => {
    const t = await setup({ reload: { status: 500, body: {} } });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.SAVED_NOT_RELOADED);
    const down = await setup({ reload: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
    assert.equal(await down.run(['acct_a']), RELOGIN_EXIT.SAVED_NOT_RELOADED);
    assert.match(down.errors(), /not in effect yet/);
    const lost = await setup({ reload: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    assert.equal(await lost.run(['acct_a']), RELOGIN_EXIT.SAVED_NOT_RELOADED);
    assert.match(lost.errors(), /unknown/);
  });

  it('returns code 10 when the refresh result is stale or the reason stays', async () => {
    const stale = await setup({ refresh: { status: 200, body: { accounts: [{ account: 'acct_a', ok: true, stale: true }] } } });
    assert.equal(await stale.run(['acct_a']), RELOGIN_EXIT.SAVED_UNVERIFIED);
    const stays = await setup({ clearOnReload: false });
    assert.equal(await stays.run(['acct_a']), RELOGIN_EXIT.SAVED_UNVERIFIED);
  });

  it('talks to a fake HTTP server: reload 409 gives code 14, not 11', async () => {
    const calls = [];
    const fakeServer = http.createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      req.resume();
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/internal/health') return send(200, { ok: true, features: ['session-status', 'credential-mode'], allowLiveClaudeCodeCredentials: false, credentialOwnershipRestartRequired: false });
      if (req.url === '/internal/status') return send(200, { accounts: [{ id: 'acct_a', unavailableReason: CERTAIN }] });
      if (req.url === '/internal/reload') return send(409, { type: 'error', error: { type: 'restart_required', message: 'restart' } });
      return send(404, {});
    });
    await new Promise(done => fakeServer.listen(0, '127.0.0.1', done));
    cleanups.push(() => new Promise(done => fakeServer.close(done)));
    const t = await setup({ useRealHttp: true });
    const config = await t.readConfig();
    config.proxy = { port: fakeServer.address().port };
    await writeFile(t.configPath, JSON.stringify(config));
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.RESTART_REQUIRED, t.all());
    assert.deepEqual(calls, ['GET /internal/health', 'GET /internal/status', 'POST /internal/reload']);
  });
});

describe('relogin: left-overs of killed runs', () => {
  async function plantStale(t, { cdatOffsetMs, pidAlive = false }) {
    await mkdir(t.reloginDir, { recursive: true, mode: 0o700 });
    await chmod(join(t.root, 'data', 'claude-rotator'), 0o700);
    const dir = join(t.reloginDir, '00112233aabbccdd-0123456789abcdef');
    await mkdir(dir, { mode: 0o700 });
    const real = await realpath(dir);
    const service = claudeKeychainServiceName(real);
    const startedAt = Date.now() - 3 * 60 * 60_000;
    await writeFile(join(dir, '.relogin-owner'), JSON.stringify({ pid: 999_999, startedAt, service, timeoutMs: 600_000 }));
    await writeFile(join(dir, '.credentials.json'), newCredentialJson());
    t.keychain.add(service, newCredentialJson(), { cdat: startedAt + cdatOffsetMs });
    t.deps.processAlive = () => pidAlive;
    return { dir, service };
  }

  it('removes the item and folder of a dead run inside the time window', async () => {
    const t = await setup();
    const { service } = await plantStale(t, { cdatOffsetMs: 60_000 });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.ok(!t.keychain.items.has(service));
    assert.deepEqual(await runDirs(t), []);
    assertSentinelsKept(t);
  });

  it('keeps an item created outside the window and its marker folder', async () => {
    const t = await setup();
    const { dir, service } = await plantStale(t, { cdatOffsetMs: -60_000 });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.ok(t.keychain.items.has(service));
    assert.ok(await lstat(join(dir, '.relogin-owner')));
    assert.match(t.errors(), /could not be confirmed removed/);
  });

  it('leaves the folder of a run whose process is still alive', async () => {
    const t = await setup();
    const { service } = await plantStale(t, { cdatOffsetMs: 60_000, pidAlive: true });
    // The current run's own pid must look alive to its lock check, so only the planted pid is "alive" here.
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.ok(t.keychain.items.has(service));
  });
});

describe('relogin: first review round', () => {
  const lockPath = t => join(t.reloginDir, '.run.lock');
  const blockingBehavior = holder => async ({ service, keychain, child }) => {
    await new Promise(done => { holder.release = done; });
    keychain.add(service, newCredentialJson());
    child.emit('exit', 0, null);
  };

  it('F1: re-reads the creation time before every delete and keeps a same-name item made outside the window', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        keychain.add(service, newCredentialJson());
        // Another item under the same name, made before this run started.
        keychain.add(service, 'not-ours', { cdat: Date.now() - 60 * 60_000 });
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    const service = claudeKeychainServiceName(t.fake.spawned[0].options.env.CLAUDE_CONFIG_DIR);
    assert.equal(t.keychain.items.count(service), 1, 'only the item made by this run was deleted');
    const deletes = t.keychain.calls.filter(call => call[0] === 'delete-generic-password');
    assert.equal(deletes.length, 1);
    // Every delete is preceded by an attribute read of the same service.
    const index = t.keychain.calls.indexOf(deletes[0]);
    assert.deepEqual(t.keychain.calls[index - 1], ['find-generic-password', '-s', service]);
    assert.match(t.errors(), /could not be confirmed removed/);
    const dirs = await runDirs(t);
    assert.equal(dirs.length, 1, 'the folder is kept for the next cleanup');
    assert.deepEqual(await readdir(join(t.reloginDir, dirs[0])), ['.relogin-owner']);
  });

  for (const [label, behavior, extra] of [
    ['a cancelled sign-in', ({ child }) => { child.onKill = signal => setImmediate(() => child.emit('exit', null, signal)); }, 'signal'],
    ['a timed-out sign-in', ({ child }) => { child.onKill = signal => { if (signal === 'SIGTERM') setImmediate(() => child.emit('exit', null, 'SIGTERM')); }; }, 'timeout'],
    ['a sign-in that exits with an error', ({ child }) => child.emit('exit', 1, null), null],
  ]) {
    it(`F2: returns 12 when the everyday login changed during ${label}`, async () => {
      let t;
      t = await setup({
        behavior: async args => {
          await writeFile(join(t.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone-new' } }));
          behavior(args);
          if (extra === 'signal') t.signals.emit('SIGINT');
        },
      });
      const argv = extra === 'timeout' ? ['acct_a', '--timeout', '1'] : ['acct_a'];
      assert.equal(await t.run(argv), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, t.all());
      assert.match(t.output(), /saved: no/);
      assert.deepEqual(await t.store.get('acct_a'), OLD_SECRET);
      await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
    });
  }

  it('F2: returns 12 with "saved: unknown" when the save fails part-way after the everyday login changed', async () => {
    const t = await setup();
    const original = t.store.replaceLinkedCredentialAndRun.bind(t.store);
    t.store.replaceLinkedCredentialAndRun = (id, secret, afterWrite) => original(id, secret, async () => {
      await writeFile(join(t.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone-new' } }));
      await writeFile(t.configPath, '{"accounts":[]}');
      await afterWrite();
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, t.all());
    assert.match(t.output(), /saved: unknown/);
    assert.match(t.errors(), /relogin acct_a --force/, 'the write failure is still reported');
  });

  it('F2: returns 12 with "saved: yes" when the change shows up only at the end', async () => {
    const t = await setup({
      routes: {
        'POST /internal/refresh-usage': async () => {
          await writeFile(join(t.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone-new' } }));
          return { status: 200, body: { accounts: [{ account: 'acct_a', ok: true }] } };
        },
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, t.all());
    assert.match(t.output(), /saved: yes/);
  });

  it('F3: a signal at the confirmation releases the lock and stops with 4', async () => {
    const t = await setup({
      reasons: { acct_a: { type: 'authentication_error' } },
      interactive: true,
      confirm: async (question, { signal }) => {
        t.signals.emit('SIGINT');
        await new Promise(done => { if (signal.aborted) done(); else signal.addEventListener('abort', done); });
        return false;
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.ABORTED);
    await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
    assert.equal(t.signals.listenerCount('SIGINT'), 0);
    assert.equal(t.fake.spawned.length, 0);
  });

  it('a signal while the state is read stops with 4 before the confirmation and releases the lock', async () => {
    const asked = [];
    const t = await setup({
      reasons: { acct_a: { type: 'authentication_error' } },
      interactive: true,
      confirm: async question => { asked.push(question); return true; },
    });
    const inner = t.deps.request;
    let sent = false;
    t.deps.request = async (method, path, options) => {
      if (!sent && path === '/internal/status') {
        const locked = await lstat(lockPath(t)).then(() => true, () => false);
        if (locked) {
          sent = true;
          t.signals.emit('SIGTERM');
        }
      }
      return inner(method, path, options);
    };
    assert.equal(await t.run(['acct_a', '--force']), RELOGIN_EXIT.ABORTED, t.all());
    assert.ok(sent, 'the signal was sent while the state was read');
    assert.deepEqual(asked, [], 'the confirmation was not asked');
    assert.equal(t.fake.spawned.length, 0);
    await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
  });

  it('F3: a signal after the sign-in stops before saving, cleans up and releases the lock', async () => {
    const t = await setup({
      fetchProfile: async () => {
        t.signals.emit('SIGTERM');
        return { accountUuid: TARGET_UUID, email: 'alpha@example.com' };
      },
    });
    const before = await t.configBytes();
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.ABORTED);
    await assertNothingWritten(t, before);
    await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
    assert.deepEqual(await runDirs(t), []);
    assertSentinelsKept(t);
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(t.signals.listenerCount(name), 0);
  });

  it('F3: a signal during the save lets the save finish, skips the reload and returns 11', async () => {
    const t = await setup();
    const original = t.store.replaceLinkedCredentialAndRun.bind(t.store);
    t.store.replaceLinkedCredentialAndRun = (id, secret, afterWrite) => {
      t.signals.emit('SIGHUP');
      return original(id, secret, afterWrite);
    };
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.SAVED_NOT_RELOADED, t.all());
    assert.equal((await t.store.get('acct_a')).refreshToken, NEW_REFRESH);
    assert.notEqual((await t.readConfig()).accounts.find(a => a.id === 'acct_a').credentialRevision, 'rev-a');
    assert.ok(!t.server.calls.includes('POST /internal/reload'));
    await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
  });

  it('F4: two runs reclaiming the same stale lock: only one gets it', async () => {
    const holder = {};
    const t = await setup({ behavior: blockingBehavior(holder) });
    await mkdir(t.reloginDir, { recursive: true, mode: 0o700 });
    await chmod(join(t.root, 'data', 'claude-rotator'), 0o700);
    await writeFile(lockPath(t), JSON.stringify({ pid: 999_999, startedAt: Date.now() - 3 * 60 * 60_000, timeoutMs: 600_000, nonce: 'old' }));
    t.deps.processAlive = pid => pid !== 999_999;
    // Whichever run is refused first lets the other one's sign-in finish, so
    // the test does not depend on which of the two takes the lock.
    const runAndRelease = async () => {
      const code = await t.run(['acct_a']);
      for (let i = 0; i < 400 && !holder.release; i += 1) await new Promise(done => setTimeout(done, 5));
      holder.release?.();
      return { code };
    };
    const results = await Promise.all([runAndRelease(), runAndRelease()]);
    const codes = results.map(result => result.code).sort();
    assert.deepEqual(codes, [RELOGIN_EXIT.RECOVERED, RELOGIN_EXIT.REFUSED], t.all());
    assert.equal(t.fake.spawned.length, 1, 'only one browser sign-in');
    await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
  });

  it('F4: release leaves a lock that is not ours', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        await writeFile(lockPath(t), '{"pid":1,"startedAt":1,"nonce":"someone-else"}');
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.equal(await readFile(lockPath(t), 'utf8'), '{"pid":1,"startedAt":1,"nonce":"someone-else"}');
  });

  it('F4: a lock with unreadable content is judged by its age', async () => {
    const t = await setup();
    await mkdir(t.reloginDir, { recursive: true, mode: 0o700 });
    await chmod(join(t.root, 'data', 'claude-rotator'), 0o700);
    await writeFile(lockPath(t), 'not json');
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED, 'a fresh broken lock still blocks');
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(lockPath(t), old, old);
    assert.equal(await t.run(['acct_a']), 0, t.all());
  });

  for (const [label, change] of [
    ['the server port', config => { config.proxy = { port: 2 }; }],
    ['the target row', config => { config.accounts.find(a => a.id === 'acct_a').accountUuid = 'uuid-changed'; }],
  ]) {
    it(`F5: stops before the browser when ${label} changed between the checks and the lock`, async () => {
      const t = await setup({
        routes: {
          'GET /internal/health': async server => {
            const config = JSON.parse(await readFile(t.configPath, 'utf8'));
            change(config);
            await writeFile(t.configPath, JSON.stringify(config));
            return { status: 200, body: server.health };
          },
        },
      });
      assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.REFUSED);
      assert.match(t.errors(), /changed while relogin was checking it/);
      assert.equal(t.fake.spawned.length, 0);
      assert.ok(!t.server.calls.includes('POST /internal/reload'));
      await assert.rejects(lstat(lockPath(t)), { code: 'ENOENT' });
    });
  }

  it('F7: signs in an account whose id is an email address', async () => {
    const config = {
      proxy: { port: 1 },
      accounts: [{ id: 'alpha@example.com', name: 'alpha@example.com', type: 'oauth', accountUuid: TARGET_UUID, credentialRevision: 'rev-a' }],
    };
    const t = await setup({ config, reasons: { 'alpha@example.com': CERTAIN }, store: new MemorySecretStore() });
    await t.store.set('alpha@example.com', OLD_SECRET);
    t.deps.request = async (method, path) => {
      t.server.calls.push(`${method} ${path}`);
      if (path === '/internal/health') return { status: 200, body: t.server.health };
      if (path === '/internal/status') return { status: 200, body: { accounts: [{ id: 'alpha@example.com', unavailableReason: t.server.calls.includes('POST /internal/reload') ? null : CERTAIN }] } };
      if (path === '/internal/reload') return { status: 200, body: { ok: true } };
      return { status: 200, body: { accounts: [{ account: 'alpha@example.com', ok: true }] } };
    };
    assert.equal(await t.run(['alpha@example.com']), 0, t.all());
    assert.equal((await t.store.get('alpha@example.com')).refreshToken, NEW_REFRESH);
    const dir = t.fake.spawned[0].options.env.CLAUDE_CONFIG_DIR;
    assert.ok(!dir.includes('@'), 'the folder name does not carry the id');
    assert.match(dir, /\/[0-9a-f]{16}-[0-9a-f]{16}$/);
    assert.deepEqual(await runDirs(t), []);
  });

  it('F8: each status request gets only what is left of the wait', async () => {
    let clock = 1_000_000;
    const timeouts = [];
    const t = await setup({ clearOnReload: false });
    t.deps.now = () => clock;
    t.deps.statusWaitMs = 60_000;
    t.deps.statusPollMs = 2_000;
    t.deps.sleep = async ms => { clock += ms; };
    const inner = t.deps.request;
    t.deps.request = async (method, path, options) => {
      if (path === '/internal/status' && t.server.calls.includes('POST /internal/refresh-usage')) {
        timeouts.push(options.timeoutMs);
        clock += 25_000;
      }
      return inner(method, path, options);
    };
    // Keychain items are dated by the fake clock too.
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.SAVED_UNVERIFIED, t.all());
    assert.ok(timeouts.length >= 2);
    assert.equal(timeouts[0], 60_000);
    assert.ok(timeouts.every(ms => ms <= 60_000 && ms > 0));
    assert.ok(timeouts[timeouts.length - 1] < 60_000);
  });

  it('F9: a side that could not be read is "not comparable", not a change', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        await writeFile(join(t.home, '.claude.json'), '{ half written');
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    t.deps.authStatus = async () => { throw new Error('not available'); };
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.match(t.output(), /could not be compared before and after/);
  });

  it('identity fields that disappear from a parsed file are a change (12)', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        await writeFile(join(t.home, '.claude.json'), JSON.stringify({ numStartups: 1 }));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, t.all());
    assert.ok(!t.output().includes('could not be compared before and after'));
  });

  it('identity fields that appear in a parsed file are a change (12)', async () => {
    const t = await setup({
      everyday: { numStartups: 1 },
      behavior: async ({ service, keychain, child }) => {
        await writeFile(join(t.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone-new' } }));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), RELOGIN_EXIT.NORMAL_LOGIN_CHANGED, t.all());
  });

  it('F10: prints the reference line about times, size and mdat without values', async () => {
    const t = await setup({
      behavior: async ({ service, keychain, child }) => {
        const body = JSON.parse(await readFile(join(t.home, '.claude.json'), 'utf8'));
        await writeFile(join(t.home, '.claude.json'), JSON.stringify({ ...body, numStartups: 12345 }));
        keychain.add(service, newCredentialJson());
        child.emit('exit', 0, null);
      },
    });
    assert.equal(await t.run(['acct_a']), 0, t.all());
    assert.match(t.output(), /note \(reference only, not a warning\): ~\/\.claude\.json modified: (yes|no), size changed: yes; default credential item modified: no/);
    assert.ok(!t.output().includes('12345'));
  });
});

describe('relogin: list and --check', () => {
  it('lists accounts by tier with the next command and does not start a login when not a terminal', async () => {
    const t = await setup({
      reasons: {
        acct_a: CERTAIN,
        acct_b: { type: 'authentication_error' },
        acct_noid: { type: 'oauth_refresh_rate_limit' },
        current: CERTAIN,
      },
    });
    assert.equal(await t.run([]), RELOGIN_EXIT.REFUSED);
    assert.match(t.output(), /acct_a\tcertain\tnext: claude-rotator relogin acct_a\n/);
    assert.match(t.output(), /acct_b\tprobable\tnext: claude-rotator relogin acct_b\n/);
    assert.match(t.output(), /acct_noid\ttemporary\tnext: claude-rotator relogin acct_noid --force\n/);
    assert.ok(!t.output().includes('current'));
    assert.equal(t.fake.spawned.length, 0);
    assert.ok(!t.all().includes('@example.com'), 'no email when not a terminal');
  });

  it('offers the single certain account once on a terminal, including the estimate warning', async () => {
    const questions = [];
    const t = await setup({
      health: { ok: true, features: ['session-status'] },
      interactive: true,
      confirm: async question => { questions.push(question); return true; },
    });
    assert.equal(await t.run([]), RELOGIN_EXIT.REFUSED, 'two certain accounts (acct_a, acct_noid): list only');
    assert.equal(questions.length, 0);
    t.server.reasons.acct_noid = null;
    assert.equal(await t.run([]), 0, t.all());
    assert.equal(questions.length, 1);
    assert.match(questions[0], /Open the sign-in screen for acct_a \(alpha@example\.com\)\?/);
    assert.match(t.output(), /409 \(restart_required\)/);
  });

  it('says the list cannot be shown when the server is down', async () => {
    const t = await setup();
    t.server.statusError = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    assert.equal(await t.run([]), RELOGIN_EXIT.REFUSED);
    assert.match(t.output(), /relogin <id> --force/);
  });

  it('--check reads config.json only: no folders, Keychain, server or child', async () => {
    const t = await setup();
    assert.equal(await t.run(['acct_a', '--check']), 0);
    assert.equal(t.keychain.calls.length, 0);
    assert.equal(t.server.calls.length, 0);
    assert.equal(t.fake.spawned.length, 0);
    await assert.rejects(lstat(t.reloginDir), { code: 'ENOENT' });
    assert.match(t.output(), /account: acct_a/);
    assert.match(t.output(), /verified version: yes/);
    assert.match(t.output(), /email prefill: no/);
    assert.match(t.output(), /does not ask the server/);
  });

  it('rejects unknown options', async () => {
    const t = await setup();
    assert.equal(await t.run(['acct_a', '--keep']), RELOGIN_EXIT.REFUSED);
    assert.equal(await t.run(['acct_a', '--timeout', 'x']), RELOGIN_EXIT.REFUSED);
  });
});

describe('relogin: child environment', () => {
  it('passes only the allowlist', () => {
    const env = reloginChildEnvironment({
      source: { PATH: '/bin', TERM: 'xterm-256color', SECRET_THING: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CONFIG_DIR: '/other', HOME: '/h' },
      runDir: '/r',
      platform: 'darwin',
      home: '/h',
    });
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.CLAUDE_CONFIG_DIR, '/r');
    assert.equal(env.SECRET_THING, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.HOME, '/h');
    assert.equal(reloginChildEnvironment({ source: {}, runDir: '/r', platform: 'linux', home: '/h' }).HOME, '/r/home');
  });
});

describe('login: everyday login warning', () => {
  function io() {
    let text = '';
    return { write: c => { text += c; }, error: c => { text += c; }, output: () => text };
  }
  const loginDeps = saved => ({
    readCurrentCredentials: async () => ({ accessToken: 'a', refreshToken: 'r' }),
    fetchProfile: async () => ({ email: 'p@example.com', accountUuid: 'u-1' }),
    loadConfig: async () => ({ accounts: [] }),
    saveImportedAccount: async account => saved.push(account.id),
    reloadServer: async () => {},
  });

  it('warns and continues for a script', async () => {
    const out = io();
    const saved = [];
    assert.equal(await runCli(['login'], { ...out, ...loginDeps(saved), env: {}, isInteractive: false }), 0);
    assert.match(out.output(), /changes the everyday Claude Code login.*claude-rotator relogin <id>/);
    assert.deepEqual(saved, ['p-example-com']);
  });

  it('asks on a terminal and does nothing on N', async () => {
    const out = io();
    const saved = [];
    assert.equal(await runCli(['login'], { ...out, ...loginDeps(saved), env: {}, isInteractive: true, confirm: async () => false }), 1);
    assert.deepEqual(saved, []);
  });

  it('does not warn when CLAUDE_CONFIG_DIR is set, nor for --json', async () => {
    const out = io();
    const saved = [];
    assert.equal(await runCli(['login'], { ...out, ...loginDeps(saved), env: { CLAUDE_CONFIG_DIR: '/x' }, isInteractive: true }), 0);
    assert.ok(!out.output().includes('everyday'));
  });

  it('lists relogin in the help text', async () => {
    const out = io();
    await runCli(['help'], out);
    assert.match(out.output(), /claude-rotator relogin \[<id>\] \[--check\] \[--force\] \[--verify-by-email\] \[--timeout <seconds>\]/);
    assert.match(out.output(), /to sign in to a registered account again, use relogin/);
  });
});

describe('proxy: /internal/health credential-mode fields', () => {
  async function start(options) {
    const accountManager = new AccountManager({ accounts: [{ id: 'acct_1', type: 'oauth' }] });
    const secretStore = new MemorySecretStore();
    await secretStore.set('acct_1', { accessToken: 'test-access' });
    const server = createProxyServer({
      accountManager,
      secretStore,
      config: { upstream: 'http://127.0.0.1:1', usagePolling: { enabled: false } },
      logger: () => {},
      ...options,
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    cleanups.push(() => new Promise(done => server.close(done)));
    return `http://127.0.0.1:${server.address().port}`;
  }
  const get = url => new Promise((done, fail) => {
    http.get(`${url}/internal/health`, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }).on('error', fail);
  });

  it('adds the marker and the read-only fields, keeping the existing ones', async () => {
    const url = await start({ allowLiveClaudeCodeCredentials: false, credentialReference: 'Claude Code-credentials-0a1b2c3d', serviceGeneration: 'gen-1' });
    const { status, json } = await get(url);
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.currentAccount, 'acct_1');
    assert.equal(json.serviceGeneration, 'gen-1');
    assert.ok(json.features.includes('session-status'));
    assert.ok(json.features.includes('credential-mode'));
    assert.equal(json.unattributedRateLimitCap, 'observe');
    assert.equal(json.allowLiveClaudeCodeCredentials, false);
    assert.equal(json.credentialOwnershipRestartRequired, false);
    assert.equal(json.credentialReference, 'Claude Code-credentials-0a1b2c3d');
    // Reading health twice does not change the answer.
    assert.deepEqual((await get(url)).json, json);
  });

  it('omits the reference when none was given, and reports a pending restart after a mode change', async () => {
    const url = await start({
      allowLiveClaudeCodeCredentials: true,
      reloadAccounts: async () => ({ accounts: [{ id: 'acct_1', type: 'oauth' }], allowLiveClaudeCodeCredentials: false }),
    });
    const first = (await get(url)).json;
    assert.equal(first.allowLiveClaudeCodeCredentials, true);
    assert.equal('credentialReference' in first, false);
    const reload = await new Promise((done, fail) => {
      const req = http.request(`${url}/internal/reload`, { method: 'POST' }, res => { res.resume(); res.on('end', () => done(res.statusCode)); });
      req.on('error', fail);
      req.end('{}');
    });
    assert.equal(reload, 409);
    const after = (await get(url)).json;
    assert.equal(after.credentialOwnershipRestartRequired, true);
    assert.equal(after.allowLiveClaudeCodeCredentials, true, 'the start-up mode is reported, not the new one');
  });
});
