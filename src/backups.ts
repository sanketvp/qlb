import { lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { redactError } from './redact';

const KEEP_NEWEST = 10;
const KEEP_RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNABLE_SNAPSHOT_FILE = /^(db-\d+(-\d+)?\.sqlite)(-wal|-shm|-journal)?$/;
const SNAPSHOT_REFERENCE = /db-\d+(?:-\d+)?\.sqlite/g;

export type BackupKind = 'db-release' | 'db-migrate';
export type KeepReason = 'newest' | 'recent' | 'referenced' | 'lifecycle-baseline' | 'predates-db';

interface BackupFile {
  name: string;
  path: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}

export interface BackupGroup {
  name: string;
  kind: BackupKind;
  files: BackupFile[];
  mtimeMs: number;
  bytes: number;
  complete: boolean;
}

export type BackupPrunePlan =
  | { state: 'refused'; dir: string; code: 'backups-dir-not-directory' | 'references-unknown'; message: string }
  | {
    state: 'ready';
    dir: string;
    prune: BackupGroup[];
    kept: Array<{ group: BackupGroup; reason: KeepReason }>;
    excluded: string[];
  };

export interface BackupPruneResult {
  pruned: BackupGroup[];
  failed: Array<{ group: BackupGroup; reason: string }>;
}

type References =
  | { state: 'known'; names: Set<string>; openLifecycleSince: number[]; dbBornAt: number }
  | { state: 'unknown'; reason: string };

export function backupsDirFor(dbPath: string): string {
  return join(dirname(dbPath), 'backups');
}

function inventory(dir: string): { groups: BackupGroup[]; excluded: string[] } {
  const groups = new Map<string, BackupGroup>();
  const notRegular = new Set<string>();
  const excluded: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) continue;
    const match = PRUNABLE_SNAPSHOT_FILE.exec(name);
    if (!match) {
      excluded.push(name);
      continue;
    }
    if (!stats.isFile()) {
      notRegular.add(match[1]);
      excluded.push(name);
      continue;
    }
    const group = groups.get(match[1]) ?? {
      name: match[1], kind: match[2] ? 'db-migrate' : 'db-release', files: [], mtimeMs: 0, bytes: 0, complete: false,
    };
    group.files.push({ name, path, dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size });
    group.mtimeMs = Math.max(group.mtimeMs, stats.mtimeMs);
    group.bytes += stats.size;
    groups.set(match[1], group);
  }
  const prunable: BackupGroup[] = [];
  for (const group of groups.values()) {
    if (notRegular.has(group.name)) {
      excluded.push(...group.files.map((file) => file.name));
      continue;
    }
    group.files.sort((left, right) => left.name.length - right.name.length);
    const main = group.files.find((file) => file.name === group.name);
    if (main) group.mtimeMs = main.mtimeMs;
    group.complete = main !== undefined;
    prunable.push(group);
  }
  return { groups: prunable, excluded: excluded.sort() };
}

function quoted(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function probeSnapshotReferences(dbPath: string): References {
  const dbStats = statSync(dbPath, { throwIfNoEntry: false });
  if (!dbStats) return { state: 'unknown', reason: `${dbPath} is missing, so the backups may be its only copy` };
  if (!(dbStats.birthtimeMs > 0)) return { state: 'unknown', reason: `${dbPath} has no creation time on this file system` };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    const { user_version: userVersion } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (userVersion < 1) return { state: 'unknown', reason: `${dbPath} holds no QLB store, so the backups may be its only copy` };
    const names = new Set<string>();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name: table } of tables) {
      const columns = db.prepare(`PRAGMA table_info(${quoted(table)})`).all() as Array<{ name: string }>;
      for (const { name: column } of columns) {
        const text = `CAST(${quoted(column)} AS TEXT)`;
        const rows = db.prepare(`SELECT ${text} AS value FROM ${quoted(table)} WHERE ${text} LIKE '%.sqlite%'`).all() as Array<{ value: string }>;
        for (const { value } of rows) for (const [name] of value.matchAll(SNAPSHOT_REFERENCE)) names.add(name);
      }
    }
    const openLifecycleSince = tables.some(({ name }) => name === 'lifecycle')
      ? (db.prepare('SELECT began_at FROM lifecycle WHERE closed_at IS NULL').all() as Array<{ began_at: number }>).map((row) => Number(row.began_at))
      : [];
    return { state: 'known', names, openLifecycleSince, dbBornAt: dbStats.birthtimeMs };
  } catch (error) {
    return { state: 'unknown', reason: `${dbPath} could not be read: ${redactError(error, [])}` };
  } finally {
    db?.close();
  }
}

function decide(groups: BackupGroup[], references: Extract<References, { state: 'known' }>, now: number) {
  const prune: BackupGroup[] = [];
  const kept: Array<{ group: BackupGroup; reason: KeepReason }> = [];
  for (const kind of ['db-release', 'db-migrate'] as const) {
    const newestFirst = groups
      .filter((group) => group.kind === kind)
      .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
    const complete = newestFirst.filter((group) => group.complete);
    const newestComplete = complete.slice(0, KEEP_NEWEST);
    const baselines = new Set(references.openLifecycleSince.map((since) => complete.find((group) => group.mtimeMs <= since)));
    newestFirst.forEach((group) => {
      const reason: KeepReason | null = newestComplete.includes(group) ? 'newest'
        : now - group.mtimeMs < KEEP_RECENT_MS ? 'recent'
          : references.names.has(group.name) ? 'referenced'
            : baselines.has(group) ? 'lifecycle-baseline'
              : group.mtimeMs < references.dbBornAt ? 'predates-db'
                : null;
      if (reason) kept.push({ group, reason });
      else prune.push(group);
    });
  }
  prune.sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  return { prune, kept };
}

export function planBackupPrune(dbPath: string, now: number = Date.now()): BackupPrunePlan {
  const dir = backupsDirFor(dbPath);
  const stats = lstatSync(dir, { throwIfNoEntry: false });
  if (!stats) return { state: 'ready', dir, prune: [], kept: [], excluded: [] };
  if (!stats.isDirectory()) {
    return { state: 'refused', dir, code: 'backups-dir-not-directory', message: `${dir} is not a directory; nothing was pruned` };
  }
  const { groups, excluded } = inventory(dir);
  if (groups.length === 0) return { state: 'ready', dir, prune: [], kept: [], excluded };
  const references = probeSnapshotReferences(dbPath);
  if (references.state === 'unknown') {
    return { state: 'refused', dir, code: 'references-unknown', message: `${references.reason}; nothing was pruned` };
  }
  return { state: 'ready', dir, ...decide(groups, references, now), excluded };
}

function fileState(file: BackupFile): 'same' | 'gone' | 'changed' {
  const stats = lstatSync(file.path, { throwIfNoEntry: false });
  if (!stats) return 'gone';
  return stats.isFile() && stats.dev === file.dev && stats.ino === file.ino
    && stats.mtimeMs === file.mtimeMs && stats.size === file.size ? 'same' : 'changed';
}

export function applyBackupPrune(plan: Extract<BackupPrunePlan, { state: 'ready' }>): BackupPruneResult {
  const result: BackupPruneResult = { pruned: [], failed: [] };
  for (const group of plan.prune) {
    const changed = group.files.find((file) => fileState(file) === 'changed');
    if (changed) {
      result.failed.push({ group, reason: `${changed.name} changed after it was planned` });
      continue;
    }
    try {
      for (const file of group.files) {
        try { unlinkSync(file.path); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      result.pruned.push(group);
    } catch (error) {
      result.failed.push({ group, reason: redactError(error, []) });
    }
  }
  return result;
}

export function backupsUsage(dir: string): { files: number; bytes: number } {
  const usage = { files: 0, bytes: 0 };
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        usage.files += 1;
        usage.bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
      }
    }
  };
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) visit(dir);
  return usage;
}

export function totalBytes(groups: BackupGroup[]): number {
  return groups.reduce((total, group) => total + group.bytes, 0);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
