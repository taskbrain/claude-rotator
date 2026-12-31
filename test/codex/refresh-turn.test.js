// 期限切れの口座を起動する順番の札（src/codex/refresh-turn.js）のテスト。札は隔離の一時フォルダにだけ作る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshTurnsDir, takeRefreshTurn } from '../../src/codex/refresh-turn.js';

const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
const alive = () => true;

async function envOf(t) {
  const root = await mkdtemp(join(tmpdir(), 'zz-refresh-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { HOME: root };
}

test('one holder at a time, per label; the next one goes after release or after the holder is gone', async t => {
  const env = await envOf(t);
  const first = takeRefreshTurn({ env, label: 'alpha', pid: 123456789, kill: alive });
  assert.notEqual(first, null);
  assert.equal(takeRefreshTurn({ env, label: 'alpha', kill: alive }), null);
  assert.notEqual(takeRefreshTurn({ env, label: 'alpha.1', kill: alive }), null, 'a label that looks like a turn is separate');
  first.release();
  assert.notEqual(takeRefreshTurn({ env, label: 'alpha', kill: alive }), null);
  assert.equal(takeRefreshTurn({ env, label: 'alpha', kill: alive }), null);
  assert.notEqual(takeRefreshTurn({ env, label: 'alpha', kill: gone }), null);
  assert.deepEqual((await readdir(refreshTurnsDir(env))).sort(), ['alpha.1.1', 'alpha.3'], 'old turns and drafts are removed');
});

test('a turn from before this boot is not held; an unreadable one is', async t => {
  const env = await envOf(t);
  const dir = refreshTurnsDir(env);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'alpha.7'), '1');
  await utimes(join(dir, 'alpha.7'), 1000, 1000);
  assert.notEqual(takeRefreshTurn({ env, label: 'alpha', kill: alive }), null);
  await writeFile(join(dir, 'beta.1'), 'zz');
  assert.equal(takeRefreshTurn({ env, label: 'beta', kill: gone }), null);
});

test('a folder that cannot be made gives no turn', async t => {
  const env = await envOf(t);
  await writeFile(join(env.HOME, '.local'), '');
  assert.equal(takeRefreshTurn({ env, label: 'alpha' }), null);
});

test('many processes taking over a dead turn at the same moment: exactly one gets it', async t => {
  const env = await envOf(t);
  const dir = refreshTurnsDir(env);
  await mkdir(dir, { recursive: true });
  const module = new URL('../../src/codex/refresh-turn.js', import.meta.url).href;
  const script = `const { takeRefreshTurn } = await import(${JSON.stringify(module)});
    while (Date.now() < Number(process.argv[1])) {}
    const turn = takeRefreshTurn({ env: { HOME: ${JSON.stringify(env.HOME)} }, label: 'alpha' });
    process.stdout.write(turn ? 'T' : '-'); process.stdin.resume();`;
  await writeFile(join(dir, 'alpha.1'), 'released');
  const startAt = Date.now() + 1500;
  const children = Array.from({ length: 8 }, () =>
    spawn(process.execPath, ['--input-type=module', '-e', script, String(startAt)], { env: { PATH: process.env.PATH } }));
  // 全部が答えるまで、どの子も終わらせない（勝った子が先に消えると、遅い子が正しく引き継ぐため）。
  t.after(() => { for (const child of children) child.stdin.end(); });
  const outputs = await Promise.all(children.map(child => new Promise((resolveOut, rejectOut) => {
    child.on('error', rejectOut);
    child.once('exit', () => rejectOut(new Error('a child ended before every child answered')));
    child.stdout.once('data', chunk => resolveOut(String(chunk)));
  })));
  assert.equal(outputs.filter(out => out === 'T').length, 1, outputs.join(' '));
});
