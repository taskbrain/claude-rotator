// 期限切れの口座を起動する順番の札。Codex CLI は、期限切れのログインを起動の後に自分で更新するが、その錠は
// プロセスの中だけにある。同じ口座で2つ同時に起動すると、同じ更新用トークンを2回使って再ログインが要る状態に
// なりうるので、codex-rotator の側で口座ごとに1つずつにする。
//
// 札は `<状態のフォルダ>/refresh-turns/<ラベル>.<番号>` のファイルで、一番大きい番号だけが効く。中身は持ち主の
// プロセスの番号（起動した codex があれば、その番号も並べる。exec だけが強制終了されて codex が残っても、札は
// 持たれたままになる）か `released`。次の番号は、一番大きい番号の札が返されたか、持ち主がもう居ないときだけ、
// 「同じ名前が在れば失敗する」リンクで作る。古い札を消してから作り直す形にすると、2つのプロセスが同時に
// 引き継いだときに両方が持ち主になりうるので、番号を進める。一番大きい番号の札は消さない（番号を戻さない）。
//
// 札に入れるのはプロセスの番号と決まった語だけで、口座のフォルダと資格情報には触れない。
import { randomBytes } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { codexRotatorStateDir } from './paths.js';

const RELEASED = 'released';
// 上書きで前の中身が残らないように、そろえる長さ（番号2つと空白が入る）。
const TURN_TEXT_LENGTH = 32;

export const refreshTurnsDir = env => join(codexRotatorStateDir(env), 'refresh-turns');

const quietUnlink = path => { try { unlinkSync(path); } catch { /* 残っても、番号の小さい札は効かない */ } };

function numbersOf(dir, label) {
  const prefix = `${label}.`;
  return readdirSync(dir)
    .filter(name => name.startsWith(prefix) && /^[1-9]\d{0,14}$/.test(name.slice(prefix.length)))
    .map(name => Number(name.slice(prefix.length)));
}

function isAlive(pid, kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

// 札がまだ持たれているか。読めない・形が分からないときは、持たれているとみなす。
function isHeld(path, { kill, bootMs }) {
  const text = readFileSync(path, 'utf8').trim();
  if (text === RELEASED) return false;
  if (!/^[1-9]\d*( [1-9]\d*)?$/.test(text)) return true;
  // この機械が起動する前の札の持ち主は、同じ番号のプロセスが居ても別のもの（1分は時計のずれの分）。
  if (lstatSync(path).mtimeMs < bootMs - 60_000) return false;
  return text.split(' ').some(pid => isAlive(Number(pid), kill));
}

/**
 * 順番を1つ取る。取れたら { addChild, release }、ほかのプロセスが持っている・取れなかったときは null（待たない）。
 * addChild には、起動した codex のプロセスの番号を渡す。
 * @param {{ env: object, label: string, pid?: number, kill?: Function, bootMs?: number }} options
 */
export function takeRefreshTurn({ env, label, pid = process.pid, kill = (target, signal) => process.kill(target, signal),
  bootMs = Date.now() - uptime() * 1000 }) {
  let draft = null;
  try {
    const dir = refreshTurnsDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pathOf = number => join(dir, `${label}.${number}`);
    const top = Math.max(0, ...numbersOf(dir, label));
    if (top > 0 && isHeld(pathOf(top), { kill, bootMs })) return null;
    const mine = top + 1;
    // 中身の入ったファイルを作ってからリンクするので、空の札は見えない。
    draft = join(dir, `.draft-${pid}-${randomBytes(6).toString('hex')}`);
    writeFileSync(draft, String(pid), { mode: 0o600, flag: 'wx' });
    linkSync(draft, pathOf(mine));
    const numbers = numbersOf(dir, label);
    // 番号を見てから作るまでの間に、ほかのプロセスが先へ進んで片付けまで終えていた。
    if (Math.max(...numbers) !== mine) {
      quietUnlink(pathOf(mine));
      return null;
    }
    for (const number of numbers) if (number < mine) quietUnlink(pathOf(number));
    const write = text => {
      // 書けなくても、このプロセスが生きている間は持ち主のままで、終われば持ち主が居なくなる。
      try { writeFileSync(pathOf(mine), text.padEnd(TURN_TEXT_LENGTH), { flag: 'r+' }); } catch { /* 上のとおり */ }
    };
    return Object.freeze({
      addChild(childPid) {
        if (Number.isSafeInteger(childPid) && childPid > 0) write(`${pid} ${childPid}`);
      },
      release() { write(RELEASED); },
    });
  } catch {
    return null;
  } finally {
    if (draft !== null) quietUnlink(draft);
  }
}
