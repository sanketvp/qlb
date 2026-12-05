import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { fileState, quoted, type BackupFile } from './backups';
import { parsePiAuthBackup, piAuthBackupPath, piAuthBackupRoot, type PiAuthBackup } from './pi-auth-backup';
import { redactError } from './redact';

const KEEP_RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const HASH_DIR = /^[0-9a-f]{16}$/;
const CYCLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CYCLE_IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export type PiAuthKeepReason = 'recent' | 'rollback-path' | 'journal-referenced' | 'auth-file-present' | 'only-copy';

/** One `writePiAuthBackup` copy; `name` is its path under by-auth. `grant` identifies the login it holds and is never printed. */
export interface PiAuthCopy extends BackupFile {
  key: string;
  authPath: string;
  cycleId: string;
  grant: string;
}

export interface PiAuthPruneScope {
  home: string;
  dbPath: string;
  piAuthJsonPath: string;
  anthropicPoolPath: string;
}

export type PiAuthPrunePlan =
  | { state: 'refused'; dir: string; code: 'pi-auth-dir-not-directory' | 'references-unknown'; message: string }
  | { state: 'ready'; dir: string; prune: PiAuthCopy[]; kept: Array<{ copy: PiAuthCopy; reason: PiAuthKeepReason }>; excluded: string[] };

export interface PiAuthPruneResult {
  pruned: PiAuthCopy[];
  failed: Array<{ copy: PiAuthCopy; reason: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The login a copy holds: the refresh token, else the API key, else the whole entry. */
function grantOf(backup: PiAuthBackup): string {
  const entry = backup.entry;
  const secret = !backup.entryPresent ? 'absent'
    : isRecord(entry) && typeof entry.refresh === 'string' && entry.refresh ? `refresh:${entry.refresh}`
      : isRecord(entry) && typeof entry.key === 'string' && entry.key ? `key:${entry.key}`
        : `entry:${JSON.stringify(entry)}`;
  return createHash('sha256').update(`${backup.key}\0${secret}`, 'utf8').digest('hex');
}

/** A copy exactly as `writePiAuthBackup` writes it, read without following a symlink; anything else is null. */
function readCopy(home: string, path: string, name: string): PiAuthCopy | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile()) return null;
    const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!isRecord(parsed) || typeof parsed.authPath !== 'string' || typeof parsed.key !== 'string') return null;
    if (piAuthBackupPath(parsed.authPath, parsed.key, home) !== path) return null;
    const backup = parsePiAuthBackup(parsed, parsed.authPath, parsed.key);
    if (!CYCLE_ID.test(backup.cycleId)) return null;
    return {
      name, path, dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size,
      key: backup.key, authPath: backup.authPath, cycleId: backup.cycleId.toLowerCase(), grant: grantOf(backup),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function inventory(home: string, dir: string): { copies: PiAuthCopy[]; excluded: string[] } {
  const copies: PiAuthCopy[] = [];
  const excluded: string[] = [];
  for (const hash of readdirSync(dir).sort()) {
    if (!HASH_DIR.test(hash) || !lstatSync(join(dir, hash)).isDirectory()) {
      excluded.push(hash);
      continue;
    }
    for (const file of readdirSync(join(dir, hash)).sort()) {
      const name = join(hash, file);
      const copy = readCopy(home, join(dir, name), name);
      if (copy) copies.push(copy);
      else excluded.push(name);
    }
  }
  return { copies, excluded };
}

/** Every cycle id any text value in qlb.db mentions (`migrations.detail_json` holds `authBackupCycle`). */
function referencedCycles(dbPath: string): Set<string> {
  const cycles = new Set<string>();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name: table } of tables) {
      const columns = db.prepare(`PRAGMA table_info(${quoted(table)})`).all() as Array<{ name: string }>;
      for (const { name: column } of columns) {
        const text = `CAST(${quoted(column)} AS TEXT)`;
        const rows = db.prepare(`SELECT ${text} AS value FROM ${quoted(table)} WHERE ${text} LIKE '%-____-____-____-%'`).all() as Array<{ value: string }>;
        for (const { value } of rows) for (const [id] of value.matchAll(CYCLE_IDS)) cycles.add(id.toLowerCase());
      }
    }
  } finally {
    db.close();
  }
  return cycles;
}

/** False only when the auth file is proven absent; any other lstat failure is unknown and keeps the copy. */
function authFileMayExist(authPath: string): boolean {
  try {
    lstatSync(authPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

interface Evidence {
  rollbackAuthPaths: Set<string>;
  cycles: Set<string>;
  authFileMayExist: (authPath: string) => boolean;
}

function decide(copies: PiAuthCopy[], evidence: Evidence, now: number) {
  const kept: Array<{ copy: PiAuthCopy; reason: PiAuthKeepReason }> = [];
  const unkept: PiAuthCopy[] = [];
  for (const copy of copies) {
    const reason: PiAuthKeepReason | null = now - copy.mtimeMs < KEEP_RECENT_MS ? 'recent'
      : evidence.rollbackAuthPaths.has(copy.authPath) ? 'rollback-path'
        : evidence.cycles.has(copy.cycleId) ? 'journal-referenced'
          : evidence.authFileMayExist(copy.authPath) ? 'auth-file-present'
            : null;
    if (reason) kept.push({ copy, reason });
    else unkept.push(copy);
  }
  // Copies kept by the rules above are slots migrate rewrites or removes, so only another unkept copy may stand in for a pruned one.
  const held = new Set<string>();
  const prune: PiAuthCopy[] = [];
  unkept.sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));
  for (const copy of unkept) {
    if (held.has(copy.grant)) prune.push(copy);
    else {
      held.add(copy.grant);
      kept.push({ copy, reason: 'only-copy' });
    }
  }
  prune.sort((left, right) => left.name.localeCompare(right.name));
  return { prune, kept };
}

export function planPiAuthPrune(scope: PiAuthPruneScope, now: number = Date.now()): PiAuthPrunePlan {
  const dir = piAuthBackupRoot(scope.home);
  for (const path of [join(scope.home, '.qlb', 'backups'), join(scope.home, '.qlb', 'backups', 'pi-auth'), dir]) {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) return { state: 'ready', dir, prune: [], kept: [], excluded: [] };
    if (!stats.isDirectory()) {
      return { state: 'refused', dir, code: 'pi-auth-dir-not-directory', message: `${path} is not a directory; nothing was pruned` };
    }
  }
  const { copies, excluded } = inventory(scope.home, dir);
  if (copies.length === 0) return { state: 'ready', dir, prune: [], kept: [], excluded };
  let cycles: Set<string>;
  try {
    cycles = referencedCycles(scope.dbPath);
  } catch (error) {
    return { state: 'refused', dir, code: 'references-unknown', message: `${scope.dbPath} is missing or could not be read (${redactError(error, [])}), so a migration may still need a Pi auth backup; nothing was pruned` };
  }
  const rollbackAuthPaths = new Set([resolve(scope.piAuthJsonPath), resolve(scope.anthropicPoolPath)]);
  return { state: 'ready', dir, excluded, ...decide(copies, { rollbackAuthPaths, cycles, authFileMayExist }, now) };
}

export function applyPiAuthPrune(plan: Extract<PiAuthPrunePlan, { state: 'ready' }>): PiAuthPruneResult {
  const result: PiAuthPruneResult = { pruned: [], failed: [] };
  for (const copy of plan.prune) {
    const state = fileState(copy);
    if (state === 'changed') {
      result.failed.push({ copy, reason: `${copy.name} changed after it was planned` });
      continue;
    }
    try {
      if (state === 'same') unlinkSync(copy.path);
      result.pruned.push(copy);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.pruned.push(copy);
      else result.failed.push({ copy, reason: redactError(error, []) });
    }
  }
  return result;
}
