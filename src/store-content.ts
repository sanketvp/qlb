// Read-only check that a QLB home holds nothing a fresh home would not (Linux
// port plan r3, C-G steps 2 and 3). It opens every database read-only and
// never through Store, so it cannot create, migrate or back up anything.

import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { LINUX_CREDENTIALS_FILENAME } from './credential-backends';
import { validatePiOwnerDocument } from './pi-owner-document';
import { readUserVersion, SCHEMA_VERSION } from './schema-version';
import { LINEAGE_MARKS_SINCE_KEY, openStoreConnection, STORE_TABLE_NAMES } from './store';
import { errorText, overallTraceState, readOrAbsent, traceSurface, type TraceFinding, type TraceSink, type TraceState } from './trace-state';

export type StoreContentSurface = 'database' | 'backups' | 'credential-store' | 'stashes' | 'journals' | 'pi-owner';

export interface StoreContentPaths {
  dbPath: string;
  qlbDir: string;
  piOwnerPath: string;
}

export interface StoreContent {
  state: TraceState;
  findings: TraceFinding<StoreContentSurface>[];
}

/**
 * Rows a fresh home may hold. None carries credential, lifecycle or switch
 * state. Measured on a test home after `export`, `why` and `doctor`: only
 * `health_log` (doctor) and the two config keys every store open writes; the
 * helper pin is the row `release install` writes. Every other row refuses.
 */
const FRESH_HOME_TABLES: ReadonlySet<string> = new Set([
  'health_log', 'usage_polls', 'usage_discrepancies', 'snapshots', 'decisions', 'leases', 'policies',
]);
const FRESH_HOME_CONFIG_KEYS: ReadonlySet<string> = new Set([
  LINEAGE_MARKS_SINCE_KEY, 'relogin.scrubbedAt', 'keychain.helperCheckIdentityHash',
]);

const DB_BACKUP = /^db-.+\.sqlite$/;
const DB_BACKUP_SIDECAR = /^(db-.+\.sqlite)-(wal|shm)$/;
const MAX_DEPTH = 8;

export function storeContentPaths(home: string, dbPath = join(home, '.qlb', 'qlb.db')): StoreContentPaths {
  return { dbPath, qlbDir: join(home, '.qlb'), piOwnerPath: join(home, '.pi', 'agent', 'qlb-owner.json') };
}

export function checkStoreContent(paths: StoreContentPaths): StoreContent {
  const backupDirs = [...new Set([join(dirname(paths.dbPath), 'backups'), join(paths.qlbDir, 'backups')])];
  const findings = [
    traceSurface('database', (sink) => checkDatabaseFile(sink, paths.dbPath)),
    traceSurface('backups', (sink) => backupDirs.forEach((dir) => checkBackups(sink, dir))),
    traceSurface('credential-store', (sink) => checkCredentialStore(sink, paths.qlbDir)),
    traceSurface('stashes', (sink) => checkNoFiles(sink, join(paths.qlbDir, 'unclaimed'), 0)),
    traceSurface('journals', (sink) => checkNoFiles(sink, join(paths.qlbDir, 'journal'), 0)),
    traceSurface('pi-owner', (sink) => checkPiOwner(sink, paths.piOwnerPath)),
  ];
  return { state: overallTraceState(findings), findings };
}

export function storeContentRefusal(content: StoreContent): 'store-not-empty' | 'store-state-unknown' | null {
  if (content.state === 'present') return 'store-not-empty';
  return content.state === 'unknown' ? 'store-state-unknown' : null;
}

function listDir(sink: TraceSink, dir: string): Dirent[] {
  return readOrAbsent(sink, dir, () => readdirSync(dir, { withFileTypes: true })) ?? [];
}

function checkDatabaseFile(sink: TraceSink, path: string): void {
  const stats = readOrAbsent(sink, path, () => lstatSync(path));
  if (stats === undefined) return;
  if (!stats.isFile()) {
    sink.unknown(`${path}: not a regular file`);
    return;
  }
  let db: DatabaseSync;
  try {
    db = openStoreConnection(path, true);
  } catch (error) {
    sink.unknown(`${path}: cannot open read-only: ${errorText(error)}`);
    return;
  }
  try {
    checkDatabaseRows(sink, path, db);
  } catch (error) {
    sink.unknown(`${path}: unreadable: ${errorText(error)}`);
  } finally {
    db.close();
  }
}

function checkDatabaseRows(sink: TraceSink, path: string, db: DatabaseSync): void {
  const version = readUserVersion(db);
  if (version > SCHEMA_VERSION) {
    sink.present(`${path}: schema ${version} is newer than this build's ${SCHEMA_VERSION}`);
    return;
  }
  const objects = db.prepare(
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') ORDER BY name",
  ).all() as { type: string; name: string }[];
  for (const { type, name } of objects) {
    // SQLite reserves the sqlite_ prefix for its own bookkeeping, such as AUTOINCREMENT counters.
    if (name.startsWith('sqlite_') || FRESH_HOME_TABLES.has(name)) continue;
    if (type !== 'table' || !STORE_TABLE_NAMES.has(name)) {
      sink.present(`${path}: ${type} ${name} is not in this build's schema`);
    } else if (name === 'config') {
      const keys = db.prepare('SELECT key FROM config ORDER BY key').all() as { key: string }[];
      for (const { key } of keys) {
        if (!FRESH_HOME_CONFIG_KEYS.has(key)) sink.present(`${path}: config key ${key}`);
      }
    } else {
      const { count } = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as { count: number };
      if (count > 0) sink.present(`${path}: ${count} ${name} row(s)`);
    }
  }
}

/** A backup directory may hold only migration backups that pass the content rule, and their WAL sidecars. */
function checkBackups(sink: TraceSink, dir: string): void {
  const entries = listDir(sink, dir);
  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    const sidecarOf = DB_BACKUP_SIDECAR.exec(entry.name)?.[1];
    if (DB_BACKUP.test(entry.name) && entry.isFile()) checkDatabaseFile(sink, path);
    else if (sidecarOf === undefined || !names.has(sidecarOf)) sink.present(path);
  }
}

function checkCredentialStore(sink: TraceSink, qlbDir: string): void {
  // A .credkey alone holds no credential; the item file, or an atomic-write temp of it, does.
  for (const entry of listDir(sink, qlbDir)) {
    if (entry.name.includes(LINUX_CREDENTIALS_FILENAME)) sink.present(join(qlbDir, entry.name));
  }
}

/** Empty directories carry nothing; any other entry, at any depth, is state. */
function checkNoFiles(sink: TraceSink, dir: string, depth: number): void {
  if (depth > MAX_DEPTH) {
    sink.unknown(`${dir}: nested deeper than ${MAX_DEPTH}`);
    return;
  }
  for (const entry of listDir(sink, dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) checkNoFiles(sink, path, depth + 1);
    else sink.present(path);
  }
}

function checkPiOwner(sink: TraceSink, ownerPath: string): void {
  const prefix = `${basename(ownerPath)}.`;
  for (const entry of listDir(sink, dirname(ownerPath))) {
    if (entry.name.startsWith(prefix) && entry.name.endsWith('.staging')) sink.present(join(dirname(ownerPath), entry.name));
  }
  const text = readOrAbsent(sink, ownerPath, () => readFileSync(ownerPath, 'utf8'));
  if (text === undefined) return;
  let owner: Record<string, unknown>;
  try {
    owner = validatePiOwnerDocument(JSON.parse(text));
  } catch {
    sink.unknown(`${ownerPath}: malformed owner document`);
    return;
  }
  for (const provider of Object.keys((owner.providers ?? {}) as Record<string, unknown>)) {
    sink.present(`${ownerPath} claims ${provider}`);
  }
  if ('owner' in owner) sink.present(`${ownerPath} is a legacy owner document`);
}
