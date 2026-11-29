import { constants } from 'node:fs';
import * as defaultFs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from 'node:path';

// Fixed refusal codes. Anything else becomes OPERATION_FAILED, so no original
// error text, subprocess output or parser detail can reach a caller.
const CODES = new Set(['DISABLED', 'CONFIG_REQUIRED', 'INVALID_CONFIG', 'UNSAFE_PATH',
  'INVALID_COMMAND', 'LOCKED', 'HUMAN_REVIEW', 'SOURCE_CONSUMED', 'INITIAL_IMPORT_REQUIRED',
  'INITIAL_MISMATCH', 'MISSING_ITEM', 'VAULT_OCCUPIED', 'EXPIRY_UNSAFE', 'LANE_CONFLICT',
  'LANE_CHANGED', 'METADATA_CONFLICT', 'VERIFY_FAILED', 'UNEXPECTED_LANE_WRITE', 'TEST_CONTEXT',
  'KEYCHAIN_FAILED', 'OVERFLOW_UNSUPPORTED', 'PROXY_ENV_ACTIVE', 'DISPLAY_LOCK_BUSY', 'LANE_SYNC_REQUIRED',
  'IDENTITY_MISMATCH', 'INTERRUPTED', 'DISPLAY_LOCK_LOST', 'PROFILE_UNAVAILABLE', 'OPERATION_FAILED']);

export class SeatSwapError extends Error {
  constructor(code) {
    super(CODES.has(code) ? code : 'OPERATION_FAILED');
    this.code = this.message;
  }
}

export function fail(code) { throw new SeatSwapError(code); }

export function safeError(error) {
  return error instanceof SeatSwapError ? new SeatSwapError(error.code) : new SeatSwapError('OPERATION_FAILED');
}

export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const inside = (path, root) => path === root || (!relative(root, path).startsWith('../')
  && relative(root, path) !== '..' && !isAbsolute(relative(root, path)));

export function json(raw) {
  try { return JSON.parse(raw); } catch { fail('OPERATION_FAILED'); }
}

export function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || /[\x00-\x1f]/.test(path)) fail('UNSAFE_PATH');
  return path;
}

// Files this tool writes in a directory it shares with the official client are
// named with this prefix, so the lane exception below can recognise them.
export const TEMPORARY_PREFIX = '.claude-rotator-seat-';
const TEMPORARY = /^\.claude-rotator-seat-[0-9a-f-]{36}\.tmp$/;

export const STATE_FILE_MAX_BYTES = 1024 * 1024;
// The official display file also caches project history and can be large.
export const METADATA_MAX_BYTES = 64 * 1024 * 1024;

const compare = value => process.platform === 'darwin' ? value.toLowerCase() : value;

// Keychain values written by this tool are ASCII-only JSON: every character
// outside printable ASCII is written as a \uXXXX escape, so the value reads
// back byte for byte whatever `security` does with other bytes.
export function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The trees this tool must never touch: the official configuration tree and
 * display file of every home it can see, and the proxy's own configuration,
 * state and data directories. `lane` names the only exception: when seat swap
 * is explicitly enabled, the configured official display file, temporary files
 * of this tool beside it, the display file's lock directory (`.claude.json.lock`,
 * shared with the official client), and its directory (for inspection only)
 * are allowed.
 * Nothing else under these trees, such as settings.json, is ever reachable.
 */
export function protectedRoots(env, homes) {
  const roots = homes.flatMap(home => [join(home, '.claude'), join(home, '.config', 'claude-rotator'),
    join(home, '.local', 'state', 'claude-rotator'), join(home, '.local', 'share', 'claude-rotator')]);
  for (const key of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME']) {
    if (env[key]) roots.push(join(absolute(env[key]), 'claude-rotator'));
  }
  return { roots, files: homes.map(home => join(home, '.claude.json')) };
}

export function homesFor(env, home) {
  const list = [resolve(userInfo().homedir), resolve(absolute(env.HOME))];
  if (home !== undefined) list.push(resolve(absolute(home)));
  return [...new Set(list)];
}

/** All filesystem entry points share the same lexical guard and injectable backend. */
export function createFileAccess(env, { fs = defaultFs, home, lane = null } = {}) {
  const { roots, files } = protectedRoots(env, homesFor(env, home));
  const laneDir = lane ? compare(lane.dir) : null;
  const laneFile = lane ? compare(lane.metadataPath) : null;
  const laneLock = lane ? compare(`${lane.metadataPath}.lock`) : null;

  function allowedLanePath(path) {
    if (!lane) return false;
    const value = compare(path);
    if (value === laneFile || value === laneDir || value === laneLock) return true;
    return compare(dirname(path)) === laneDir && TEMPORARY.test(basename(path));
  }

  function check(path) {
    if (typeof path !== 'string' || /[\x00-\x1f]/.test(path)) fail('UNSAFE_PATH');
    const lexical = normalize(resolve(path));
    if (!allowedLanePath(lexical)) {
      const value = compare(lexical);
      if (files.some(file => value === compare(file)) || roots.some(root => inside(value, compare(root)))) fail('UNSAFE_PATH');
    }
    return absolute(path);
  }

  async function directory(path, { privateDir = false } = {}) {
    check(path);
    let current = parse(path).root;
    for (const component of path.slice(current.length).split('/').filter(Boolean)) {
      current = join(current, component);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_PATH');
    }
    const stat = await fs.lstat(path);
    const canonical = await fs.realpath(path);
    check(canonical);
    if (stat.uid !== process.getuid() || canonical !== path
      || (privateDir && (stat.mode & 0o777) !== 0o700)) fail('UNSAFE_PATH');
  }

  async function fileInfo(path, { optional = false, privateFile = false } = {}) {
    check(path);
    await directory(dirname(path));
    let stat;
    try { stat = await fs.lstat(path); } catch (error) {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.nlink !== 1
      || (privateFile && (stat.mode & 0o777) !== 0o600)) fail('UNSAFE_PATH');
    const canonical = await fs.realpath(path);
    check(canonical);
    if (canonical !== path) fail('UNSAFE_PATH');
    return stat;
  }

  async function readText(path, { optional = false, privateFile = false, maxBytes = STATE_FILE_MAX_BYTES } = {}) {
    if (!await fileInfo(path, { optional, privateFile })) return null;
    const handle = await fs.open(check(path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > maxBytes) fail('UNSAFE_PATH');
      return await handle.readFile('utf8');
    } finally { await handle.close(); }
  }

  // Temporary file in the same directory, fsync, compare (when `expected` is
  // given), rename, then fsync the directory. A replaced file keeps its
  // permission bits; a new file is created 0600.
  async function atomicWrite(path, text, { expected, maxBytes = STATE_FILE_MAX_BYTES } = {}) {
    const existing = await fileInfo(path, { optional: true });
    const mode = existing ? existing.mode & 0o777 : 0o600;
    const temporary = join(dirname(path), `${TEMPORARY_PREFIX}${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(check(temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      if (mode !== 0o600) await handle.chmod(mode);
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      await fileInfo(path, { optional: true });
      if (expected !== undefined && await readText(path, { optional: true, maxBytes }) !== expected) fail('METADATA_CONFLICT');
      await fs.rename(check(temporary), check(path));
      const parent = await fs.open(check(dirname(path)), constants.O_RDONLY);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally {
      if (handle) await handle.close();
      await fs.unlink(check(temporary)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  return Object.freeze({ check, directory, fileInfo, readText, atomicWrite,
    open: async (path, ...args) => {
      check(path); await directory(dirname(path));
      return fs.open(path, ...args);
    },
    unlink: async path => {
      check(path); await directory(dirname(path));
      return fs.unlink(path);
    },
    // Renaming and hard-linking stay inside one checked directory (the state
    // directory's lock file is set aside and restored this way).
    rename: async (from, to) => {
      check(from); check(to); await directory(dirname(from)); await directory(dirname(to));
      return fs.rename(from, to);
    },
    link: async (from, to) => {
      check(from); check(to); await directory(dirname(from)); await directory(dirname(to));
      return fs.link(from, to);
    },
    // A lock directory's modification time, or null when it does not exist.
    lockInfo: async path => {
      check(path); await directory(dirname(path));
      let stat;
      try { stat = await fs.lstat(path); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('UNSAFE_PATH');
      return { mtimeMs: stat.mtimeMs };
    },
    // Lock directories (the display file's `.lock`): create without recursion,
    // refresh the modification time while held, remove when released.
    mkdir: async path => {
      check(path); await directory(dirname(path));
      return fs.mkdir(path, { mode: 0o700 });
    },
    rmdir: async path => {
      check(path); await directory(dirname(path));
      return fs.rmdir(path);
    },
    touch: async (path, at) => {
      check(path);
      return fs.utimes(path, at, at);
    },
  });
}
