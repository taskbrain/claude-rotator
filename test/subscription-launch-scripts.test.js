import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AccountManager } from '../src/account-manager.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { createProxyServer } from '../src/proxy-server.js';

// scripts/statusline-session-account.sh と scripts/launch-subscription-via-proxy.sh の振る舞い。
// どちらも一時フォルダの HOME と、テストの中で立てたプロキシ・偽の claude だけを使う。

const LAUNCH = join(process.cwd(), 'scripts', 'launch-subscription-via-proxy.sh');
const HELPER = join(process.cwd(), 'scripts', 'statusline-session-account.sh');

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref?.();
  cleanups.push(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'rotator-launch-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(command, args, { env, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function baseEnv(home, extra = {}) {
  return { PATH: process.env.PATH, HOME: home, ...extra };
}

async function startRotator() {
  const upstream = await listen(http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-7d-utilization': '0.37',
        'anthropic-ratelimit-unified-7d-reset': '4102444800',
      });
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5',
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  }));
  const secretStore = new MemorySecretStore();
  await secretStore.set('acct_1', { accessToken: 'access-token-acct_1' });
  const accountManager = new AccountManager({
    accounts: [{ id: 'acct_1', name: 'one@example.com', type: 'oauth' }],
    now: () => Date.now(),
  });
  return listen(createProxyServer({
    accountManager,
    secretStore,
    config: { upstream, usagePolling: { enabled: false }, sessionAffinity: { mode: 'on' } },
    logger: () => {},
  }));
}

function postMessage(url, sessionId) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${url}/v1/messages`);
    const req = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }));
  });
}

describe('scripts/statusline-session-account.sh', () => {
  it('prints the serving account and its quota for this session', async () => {
    const home = await tempDir();
    const url = await startRotator();
    const sessionId = 'session-statusline-0001';
    assert.equal(await postMessage(url, sessionId), 200);

    const result = await run('bash', [HELPER], {
      env: baseEnv(home, { ANTHROPIC_BASE_URL: url }),
      input: JSON.stringify({ session_id: sessionId, model: { id: 'claude-haiku-5-5' } }),
    });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['one@example.com', '37', '4102444800', '', '0']);
  });

  it('exits 1 without output when the session is unknown', async () => {
    const home = await tempDir();
    const url = await startRotator();
    const result = await run('bash', [HELPER], {
      env: baseEnv(home, { ANTHROPIC_BASE_URL: url }),
      input: JSON.stringify({ session_id: 'never-seen-0001' }),
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
  });

  it('never asks an old proxy (no session-status feature) for /internal/session/', async () => {
    const home = await tempDir();
    const paths = [];
    const url = await listen(http.createServer((req, res) => {
      paths.push(req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, currentAccount: 'acct_1' }));
    }));
    const result = await run('bash', [HELPER], {
      env: baseEnv(home, { ANTHROPIC_BASE_URL: url }),
      input: JSON.stringify({ session_id: 'session-old-0001' }),
    });
    assert.equal(result.code, 1);
    assert.deepEqual(paths, ['/internal/health']);
  });

  it('refuses non-loopback base URLs and odd session ids without any request', async () => {
    const home = await tempDir();
    for (const [base, sessionId] of [
      ['https://api.anthropic.com', 'session-0001'],
      ['http://127.0.0.1:1/path', 'session-0001'],
      ['http://127.0.0.1:1', 'bad id with spaces'],
    ]) {
      const result = await run('bash', [HELPER], {
        env: baseEnv(home, { ANTHROPIC_BASE_URL: base }),
        input: JSON.stringify({ session_id: sessionId }),
      });
      assert.equal(result.code, 1, base);
      assert.equal(result.stdout, '');
    }
  });
});

describe('scripts/launch-subscription-via-proxy.sh', () => {
  async function fixture() {
    const home = await tempDir();
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'statusline.sh'), 'echo statusline\n');
    const configDir = join(home, '.claude-rotator-test-x');
    await mkdir(configDir, { recursive: true });
    const fakeClaude = join(home, 'fake-claude');
    const record = join(home, 'record.json');
    await writeFile(fakeClaude, [
      '#!/usr/bin/env bash',
      `node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), env: { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null, ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null, ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null } }))' "${record}" "$@"`,
      '',
    ].join('\n'));
    await chmod(fakeClaude, 0o755);
    return { home, configDir, fakeClaude, record };
  }

  it('settings-json prints only a statusLine setting', async () => {
    const { home, configDir, fakeClaude } = await fixture();
    const result = await run('bash', [LAUNCH, 'settings-json'], {
      env: baseEnv(home, { CLAUDE_ROTATOR_TEST_CONFIG_DIR: configDir, CLAUDE_BIN: fakeClaude }),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      statusLine: { type: 'command', command: 'bash $HOME/.claude/statusline.sh' },
    });
  });

  it('settings-json escapes quotes and backslashes, rejects control characters, and can be turned off', async () => {
    const { home, configDir, fakeClaude } = await fixture();
    const env = extra => baseEnv(home, { CLAUDE_ROTATOR_TEST_CONFIG_DIR: configDir, CLAUDE_BIN: fakeClaude, ...extra });
    const quoted = await run('bash', [LAUNCH, 'settings-json'], { env: env({ CLAUDE_ROTATOR_STATUSLINE_COMMAND: 'printf "a\\b"' }) });
    assert.equal(JSON.parse(quoted.stdout).statusLine.command, 'printf "a\\b"');
    const newline = await run('bash', [LAUNCH, 'settings-json'], { env: env({ CLAUDE_ROTATOR_STATUSLINE_COMMAND: 'a\nb' }) });
    assert.equal(newline.code, 1);
    const off = await run('bash', [LAUNCH, 'settings-json'], { env: env({ CLAUDE_ROTATOR_STATUSLINE_COMMAND: '' }) });
    assert.equal(off.code, 0);
    assert.match(off.stdout, /渡さない/);
  });

  it('proxy mode passes --settings with statusLine, the proxy URL, and no auth token', { skip: process.platform !== 'darwin' && 'nc -G は macOS の書式' }, async () => {
    const { home, configDir, fakeClaude, record } = await fixture();
    const proxyUrl = await listen(http.createServer((req, res) => res.end()));
    const result = await run('bash', [LAUNCH, 'proxy', '--model', 'haiku'], {
      env: baseEnv(home, {
        CLAUDE_ROTATOR_TEST_CONFIG_DIR: configDir,
        CLAUDE_BIN: fakeClaude,
        CLAUDE_ROTATOR_PROXY_URL: proxyUrl,
        ANTHROPIC_AUTH_TOKEN: 'must-not-pass',
      }),
    });
    assert.equal(result.code, 0, result.stderr);
    const seen = JSON.parse(await readFile(record, 'utf8'));
    assert.deepEqual(seen.args, [
      '--settings', '{"statusLine":{"type":"command","command":"bash $HOME/.claude/statusline.sh"}}',
      '--model', 'haiku',
    ]);
    assert.equal(seen.env.CLAUDE_CONFIG_DIR, configDir);
    assert.equal(seen.env.ANTHROPIC_BASE_URL, proxyUrl);
    assert.equal(seen.env.ANTHROPIC_AUTH_TOKEN, null);
  });

  it('proxy mode leaves a caller-supplied --settings alone', { skip: process.platform !== 'darwin' && 'nc -G は macOS の書式' }, async () => {
    const { home, configDir, fakeClaude, record } = await fixture();
    const proxyUrl = await listen(http.createServer((req, res) => res.end()));
    const result = await run('bash', [LAUNCH, 'proxy', '--settings', '{}'], {
      env: baseEnv(home, { CLAUDE_ROTATOR_TEST_CONFIG_DIR: configDir, CLAUDE_BIN: fakeClaude, CLAUDE_ROTATOR_PROXY_URL: proxyUrl }),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(record, 'utf8')).args, ['--settings', '{}']);
  });
});
