/*
 * Ported from claude-swap 0.28.0.
 * Upstream file(s): src/claude_swap/fsutil.py:106-131,134-246.
 * License: MIT.
 * Modified for QLB. See NOTICE.
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

const FSYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
const TEMP_PREFIX_CHARS = 40;
const MAX_SYMLINKS = 40;
// This exactly mirrors createTemp(): a basename prefix (at most 40 code units),
// then the decimal owner PID and a 16-character lowercase-hex random suffix.
const STRAY_TEMP = /^\.qlb-([\s\S]{0,40})\.([1-9]\d*)\.([a-f0-9]{16})\.tmp$/;
// QLB addition: retain recent temps so a concurrent writer can finish.
const STRAY_TEMP_MIN_AGE_MS = 60_000;
// Builds before A8b (#37) named temps without an owner PID. Only names that
// STRAY_TEMP rejects are treated as legacy: a legacy stem ending in `.digits`
// is byte-identical to a current temp, so it keeps the PID rule. Legacy temps
// have no PID to probe and are swept by age alone, after a grace long enough
// to cover a paused pre-#37 writer.
const LEGACY_STRAY_TEMP = /^\.qlb-([\s\S]{0,40})\.([a-f0-9]{16})\.tmp$/;
const LEGACY_STRAY_TEMP_MIN_AGE_MS = 24 * 60 * 60_000;

export type AtomicWriteOptions = {
  mode?: number;
  followSymlinks?: boolean;
  chmod?: 'required' | 'best-effort';
  beforeRename?: () => void;
} & (
  | { reportEveryFailure?: boolean; syncDirectory?: undefined }
  | { reportEveryFailure: true; syncDirectory: (dir: string) => void }
);

export function errno(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

export function isAbsent(path: string): boolean {
  try { lstatSync(path); return false; } catch (error) { return errno(error) === 'ENOENT'; }
}

/** Whether `name` is a temp the atomic writer made, or a pre-#37 build made, for a file named `target`. */
export function isAtomicTempOf(name: string, target: string): boolean {
  const stem = (STRAY_TEMP.exec(name) ?? LEGACY_STRAY_TEMP.exec(name))?.[1];
  return stem === basename(target).slice(0, TEMP_PREFIX_CHARS);
}

/** Windows and some filesystems cannot open or fsync directory handles. */
function isUnsupportedDirectoryFsync(error: unknown): boolean {
  const code = errno(error);
  return code === 'EISDIR' || code === 'EPERM' || FSYNC_UNSUPPORTED.has(code ?? '');
}

function eloop(path: string): NodeJS.ErrnoException {
  const error = new Error(`too many symbolic links resolving '${path}'`) as NodeJS.ErrnoException;
  error.code = 'ELOOP';
  return error;
}

function splitPath(path: string): string[] {
  return path.split(sep).filter(Boolean);
}

/**
 * Resolve a symlink chain while allowing only its final referent to be absent.
 * Node's realpath is used for the ordinary case; this fallback preserves the
 * upstream ALLOW_MISSING behavior for a dangling final link.
 */
function resolveAllowMissing(path: string): string {
  const absolute = resolve(path);
  let resolved = parse(absolute).root;
  let pending = splitPath(absolute.slice(resolved.length));
  let links = 0;

  while (pending.length > 0) {
    const segment = pending.shift()!;
    if (segment === '.') continue;
    if (segment === '..') {
      resolved = dirname(resolved);
      continue;
    }

    const candidate = join(resolved, segment);
    let entry;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      if (errno(error) === 'ENOENT') return join(candidate, ...pending);
      throw error;
    }

    if (!entry.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }

    if (++links > MAX_SYMLINKS) throw eloop(path);
    const target = readlinkSync(candidate);
    if (isAbsolute(target)) {
      resolved = parse(target).root;
      pending = [...splitPath(target.slice(resolved.length)), ...pending];
    } else {
      pending = [...splitPath(target), ...pending];
    }
  }

  return resolved;
}

/**
 * Return the actual destination for a publish. A symlink is written through,
 * not replaced, because rename replaces directory entries rather than follows
 * their links.
 */
export function publishTarget(path: string): string {
  try {
    if (!lstatSync(path).isSymbolicLink()) return path;
  } catch (error) {
    if (errno(error) === 'ENOENT') return path;
    throw error;
  }

  try {
    return realpathSync.native(path);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    return resolveAllowMissing(path);
  }
}

function createTemp(target: string): { fd: number; path: string } {
  const parent = dirname(target);
  const stem = basename(target).slice(0, TEMP_PREFIX_CHARS);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const path = join(parent, `.qlb-${stem}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    try {
      // The temp is private from creation, before fchmod applies the requested
      // final mode. O_EXCL also prevents a pre-existing path from being reused.
      return {
        fd: openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600),
        path,
      };
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
    }
  }
  throw new Error(`could not allocate unique temporary file beside '${target}'`);
}

function writeAll(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    if (written === 0) {
      const error = new Error('write made no progress') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
    offset += written;
  }
}

/**
 * Atomically publish bytes beside `path` and return the inode of the published
 * file. Failures before rename leave the destination untouched and remove the
 * private temporary file.
 */
export function atomicWriteBytes(path: string, data: Uint8Array, options: AtomicWriteOptions = {}): number {
  const { mode = 0o600, followSymlinks = true, chmod = 'required', reportEveryFailure = false, beforeRename, syncDirectory } = options;
  const target = followSymlinks ? publishTarget(path) : path;
  const temp = createTemp(target);
  let fd = temp.fd;

  try {
    writeAll(fd, data);
    try {
      fchmodSync(fd, mode);
    } catch (error) {
      if (chmod === 'required') throw error;
      warnChmodRefused(target, error, () => fstatSync(fd).mode);
    }
    try {
      fsyncSync(fd);
    } catch (error) {
      if (reportEveryFailure || !FSYNC_UNSUPPORTED.has(errno(error) ?? '')) throw error;
    }
    const inode = fstatSync(fd).ino;
    closeSync(fd);
    fd = -1;
    beforeRename?.();
    renameSync(temp.path, target);
    syncDirectory?.(dirname(target));
    return inode;
  } catch (error) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the original write failure.
      }
    }
    try {
      unlinkSync(temp.path);
    } catch (cleanup) {
      // It may already have been removed by a failed or successful rename.
      if (reportEveryFailure && errno(cleanup) !== 'ENOENT') {
        throw new Error(`${(error as Error).message}; its temporary file is left at ${temp.path}`, { cause: error });
      }
    }
    throw error;
  }
}

/** Windows cannot fsync a directory handle, so there it does nothing. */
export function fsyncDirSync(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return;
  syncDir(dir, () => false);
}

export function fsyncDirOrWarn(dir: string): void {
  try {
    fsyncDirSync(dir);
  } catch (error) {
    warnNotDurable(dir, error);
  }
}

export function warnNotDurable(dir: string, error: unknown): void {
  console.warn(`qlb: the write in ${dir} is kept, but the directory could not be synced (${errno(error) ?? 'unknown error'}); a crash may lose it`);
}

export type ParentSync = 'created-levels' | 'created-levels-and-parent';

export function mkdirDurable(
  dir: string,
  mode: number,
  syncDirectory: (dir: string) => void = fsyncDirSync,
  parentSync: ParentSync = 'created-levels-and-parent',
): void {
  const target = resolve(dir);
  const firstCreated = mkdirSync(target, { recursive: true, mode });
  if (firstCreated === undefined && parentSync === 'created-levels') return;
  const outermost = dirname(firstCreated ?? target);
  for (let parent = dirname(target); ; parent = dirname(parent)) {
    syncDirectory(parent);
    if (parent === outermost || parent === dirname(parent)) return;
  }
}

export function fsyncFileSync(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch (error) {
    warnChmodRefused(path, error, () => statSync(path).mode);
  }
}

function warnChmodRefused(path: string, error: unknown, currentMode: () => number): void {
  let outcome: string;
  try {
    outcome = `it stays at mode ${(currentMode() & 0o777).toString(8).padStart(3, '0')}`;
  } catch (statError) {
    outcome = `its mode could not be read (${errno(statError) ?? 'unknown error'})`;
  }
  console.warn(`qlb: the filesystem refused chmod on ${path} (${errno(error) ?? 'unknown error'}); ${outcome}`);
}

export function fsyncDirIfSupported(dir: string): void {
  syncDir(dir, isUnsupportedDirectoryFsync);
}

function syncDir(dir: string, tolerated: (error: unknown) => boolean): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch (error) {
    if (!tolerated(error)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function atomicWriteText(path: string, text: string, options: AtomicWriteOptions = {}): number {
  return atomicWriteBytes(path, Buffer.from(text, 'utf8'), options);
}

export type ListStrayTempsOptions = {
  /** Injectable for tests; false means that the owner PID is known to be dead. */
  isProcessAlive?: (pid: number) => boolean;
};

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM and unexpected errors are conservatively treated as live; only
    // ESRCH establishes that an old temp's owner is gone.
    return errno(error) !== 'ESRCH';
  }
}

/**
 * List QLB atomic-write temps older than 60 seconds immediately below `dir`.
 * This is a QLB addition (the upstream helper has no sweep); lstat avoids
 * following symlinks. The owner PID is checked instead of extending the grace
 * period so an indefinitely stalled live writer is never returned. Legacy
 * PID-less temps are listed by age alone once they are older than 24 hours.
 */
export function listStrayTemps(dir: string, options: ListStrayTempsOptions = {}): string[] {
  const isProcessAlive = options.isProcessAlive ?? processIsAlive;
  const paths: string[] = [];
  const now = Date.now();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const match = STRAY_TEMP.exec(entry.name);
    let ownerPid: number | undefined;
    if (match !== null) {
      ownerPid = Number(match[2]);
      if (!Number.isSafeInteger(ownerPid)) continue;
    } else if (!LEGACY_STRAY_TEMP.test(entry.name)) {
      continue;
    }
    const path = join(dir, entry.name);
    let metadata;
    try {
      metadata = lstatSync(path);
    } catch (error) {
      if (errno(error) === 'ENOENT') continue;
      throw error;
    }
    const minAge = ownerPid === undefined ? LEGACY_STRAY_TEMP_MIN_AGE_MS : STRAY_TEMP_MIN_AGE_MS;
    if (!metadata.isFile() || metadata.mtimeMs > now - minAge) continue;
    if (ownerPid === undefined) {
      paths.push(path);
      continue;
    }
    let ownerIsAlive: boolean;
    try {
      ownerIsAlive = isProcessAlive(ownerPid);
    } catch {
      // A failed custom probe cannot prove the owner dead.
      ownerIsAlive = true;
    }
    if (!ownerIsAlive) paths.push(path);
  }
  return paths;
}

/** Remove QLB atomic-write temps selected by listStrayTemps. */
export function sweepStrayTemps(dir: string, options: ListStrayTempsOptions = {}): number {
  let removed = 0;
  for (const path of listStrayTemps(dir, options)) {
    try {
      unlinkSync(path);
      removed += 1;
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }
  return removed;
}
