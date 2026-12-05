import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// scripts/launch-subscription-via-proxy.sh の standard モード（案④を普段の設定で起動）。
// 一時フォルダの HOME と、テストの中で立てた受け口・偽の claude だけを使う。

const LAUNCH = join(process.cwd(), 'scripts', 'launch-subscription-via-proxy.sh');
const darwinOnly = { skip: process.platform !== 'darwin' && 'nc -G は macOS の書式' };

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

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [LAUNCH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

async function fixture({ loggedIn = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'rotator-standard-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.claude'), { recursive: true });
  if (loggedIn) await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
  const fakeClaude = join(home, 'fake-claude');
  const record = join(home, 'record.json');
  await writeFile(fakeClaude, [
    '#!/usr/bin/env bash',
    `node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), env: { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null, ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null } }))' "${record}" "$@"`,
    '',
  ].join('\n'));
  await chmod(fakeClaude, 0o755);
  const env = extra => ({ PATH: process.env.PATH, HOME: home, CLAUDE_BIN: fakeClaude, ...extra });
  return { home, record, env };
}

describe('launch-subscription-via-proxy.sh standard', () => {
  it('passes the token-clearing and feedback-disabling settings, and drops CLAUDE_CONFIG_DIR', darwinOnly, async () => {
    const { record, env } = await fixture();
    const proxyUrl = await listen(http.createServer((req, res) => res.end()));
    const result = await run(['standard', '--model', 'haiku'], env({
      CLAUDE_ROTATOR_PROXY_URL: proxyUrl,
      CLAUDE_CONFIG_DIR: '/tmp/should-be-removed',
      ANTHROPIC_AUTH_TOKEN: 'must-not-pass',
    }));
    assert.equal(result.code, 0, result.stderr);
    const seen = JSON.parse(await readFile(record, 'utf8'));
    assert.deepEqual(seen.args, [
      '--settings', '{"env":{"ANTHROPIC_AUTH_TOKEN":"","DISABLE_FEEDBACK_COMMAND":"1"}}',
      '--model', 'haiku',
    ]);
    assert.equal(seen.env.CLAUDE_CONFIG_DIR, null);
    assert.equal(seen.env.ANTHROPIC_AUTH_TOKEN, null);
    assert.match(result.stderr, /someone@example\.com/);
  });

  it('does not run the test-config-dir checks', darwinOnly, async () => {
    const { record, env } = await fixture();
    const proxyUrl = await listen(http.createServer((req, res) => res.end()));
    const result = await run(['standard'], env({ CLAUDE_ROTATOR_PROXY_URL: proxyUrl, CLAUDE_ROTATOR_TEST_CONFIG_DIR: 'relative/dir/' }));
    assert.equal(result.code, 0, result.stderr);
    await access(record);
  });

  it('refuses a caller-supplied --settings before launching', async () => {
    const { record, env } = await fixture();
    for (const args of [['standard', '--settings', '{}'], ['standard', '--settings={}']]) {
      const result = await run(args, env({ CLAUDE_ROTATOR_PROXY_URL: 'http://127.0.0.1:1' }));
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, /--settings は渡せません/);
    }
    await assert.rejects(access(record));
  });

  it('refuses when there is no claude.ai login in ~/.claude.json', async () => {
    const { record, env } = await fixture({ loggedIn: false });
    const result = await run(['standard'], env({ CLAUDE_ROTATOR_PROXY_URL: 'http://127.0.0.1:1' }));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /ログインがありません/);
    await assert.rejects(access(record));
  });

  it('refuses when the proxy does not answer', darwinOnly, async () => {
    const { record, env } = await fixture();
    const result = await run(['standard'], env({ CLAUDE_ROTATOR_PROXY_URL: 'http://127.0.0.1:1' }));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /プロキシが応答しません/);
    await assert.rejects(access(record));
  });
});
