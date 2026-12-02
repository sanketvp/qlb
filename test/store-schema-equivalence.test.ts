import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openStore, openStoreConnection, readOnlySchemaRefusal } from '../src/store';

const fixtures = join(__dirname, '..', '..', 'test-support', 'fixtures', 'store-schema');
const goldenPath = join(fixtures, 'golden.json');
const writeGolden = process.env.QLB_TEST_WRITE_STORE_SCHEMA_GOLDEN === '1';

type SchemaEntry = { type: string; name: string; tbl_name: string; sql: string | null };

interface Outcome {
  refusalBefore: string | null;
  openError: string | null;
  userVersion: number;
  schema: string;
  rows: string;
  backups: [number, number];
  refusalAfter: string | null;
}

interface Golden {
  outcomes: Record<string, Outcome>;
  schemas: Record<string, SchemaEntry[]>;
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

function refusal(dbPath: string): string | null {
  if (!existsSync(dbPath)) return 'absent';
  const db = openStoreConnection(dbPath, true);
  try {
    return readOnlySchemaRefusal(db);
  } catch (error) {
    return `throws: ${(error as Error).message}`;
  } finally {
    db.close();
  }
}

function backupCount(dbPath: string): number {
  const dir = join(dbPath, '..', 'backups');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.sqlite')).length : 0;
}

function read(dbPath: string, window: [number, number]): { userVersion: number; schema: SchemaEntry[]; rows: unknown } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const nowish = (value: unknown): unknown => {
      const number = typeof value === 'string' && /^\d{13}$/.test(value) ? Number(value) : value;
      return typeof number === 'number' && number >= window[0] && number <= window[1] ? '<now>' : value;
    };
    const schema = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type, name`).all() as unknown as SchemaEntry[];
    const rows = Object.fromEntries(schema.filter(({ type }) => type === 'table').map(({ name }) => [
      name,
      db.prepare(`SELECT * FROM ${quote(name)} ORDER BY rowid`).all().map((row) => Object.fromEntries(
        Object.entries(row).map(([column, value]) => [column, nowish(value)]),
      )),
    ]));
    const { user_version: userVersion } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    return { userVersion, schema: schema.map((entry) => ({ ...entry })), rows };
  } finally {
    db.close();
  }
}

function openOnce(dbPath: string): string | null {
  try {
    openStore(dbPath).close();
    return null;
  } catch (error) {
    return (error as Error).message.replaceAll(join(dbPath, '..'), '<dir>');
  }
}

function openTwice(dbPath: string): { outcome: Outcome; schema: SchemaEntry[] } {
  const refusalBefore = refusal(dbPath);
  const start = Date.now();
  const openError = openOnce(dbPath);
  const first = read(dbPath, [start, Date.now()]);
  const firstBackups = backupCount(dbPath);
  assert.equal(openOnce(dbPath), openError, 'a second open fails the same way');
  const second = read(dbPath, [start, Date.now()]);
  assert.deepEqual(second, first, 'a second open changes nothing');
  return {
    schema: first.schema,
    outcome: {
      refusalBefore,
      openError,
      userVersion: first.userVersion,
      schema: digest(first.schema),
      rows: digest(first.rows),
      backups: [firstBackups, backupCount(dbPath)],
      refusalAfter: refusal(dbPath),
    },
  };
}

function storeFrom(sql: string): string {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-schema-eq-')), 'qlb.db');
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
  return dbPath;
}

function walStoreFrom(sql: string, extra: string): string {
  const source = storeFrom(sql);
  const writer = new DatabaseSync(source);
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  writer.exec(extra);
  const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-schema-wal-')), 'qlb.db');
  copyFileSync(source, dbPath);
  copyFileSync(`${source}-wal`, `${dbPath}-wal`);
  writer.close();
  const mainOnly = join(mkdtempSync(join(tmpdir(), 'qlb-schema-main-')), 'qlb.db');
  copyFileSync(dbPath, mainOnly);
  const check = new DatabaseSync(mainOnly);
  try {
    assert.equal(check.prepare("SELECT count(*) AS n FROM config WHERE key = 'wal.frame'").get()?.n, 0, 'the WAL frames are not checkpointed');
  } finally {
    check.close();
  }
  assert.ok(statSync(`${dbPath}-wal`).size > 0);
  return dbPath;
}

const APPENDED_COLUMNS: Record<string, string[]> = {
  decisions: ['strategy', 'provider'],
  usage_polls: ['poll_interval_s', 'codex_diag_class', 'codex_diag_http_status', 'codex_diag_endpoint', 'codex_diag_fallback_attempted', 'codex_diag_parser_shape', 'codex_diag_entitlement_evidence'],
  claude_slots: ['archived_at'],
  codex_slots: ['pending_adopt', 'archived_at'],
  switch_log: ['injected', 'detail', 'published_at', 'committed_at'],
  relogin_events: ['evidence', 'user_denied_at'],
  lineage_log: ['evidence'],
  lifecycle: ['drill_began_at', 'pre_fence_state'],
  pi_export_targets: ['recorded_by'],
};

function withoutAppendedColumns(sql: string): string {
  const dbPath = storeFrom(sql);
  const db = new DatabaseSync(dbPath);
  for (const [table, columns] of Object.entries(APPENDED_COLUMNS)) {
    for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  db.close();
  return dbPath;
}

const fixtureSql = (name: string): string => readFileSync(join(fixtures, `${name}.sql`), 'utf8');
const fixtureNames = readdirSync(fixtures).filter((name) => name.endsWith('.sql')).map((name) => name.slice(0, -4)).sort();
const latest = (version: string): string => fixtureNames.filter((name) => name.startsWith(`${version}-`)).at(-1)!;
const WAL_ROWS = `INSERT INTO config (key, value) VALUES ('wal.frame', '1');
  INSERT INTO decisions (ts, session, mode, reason) VALUES (1700000000000, 'wal', 'route', 'uncheckpointed');`;

const cases: Array<[string, () => string]> = [
  ['fresh', () => join(mkdtempSync(join(tmpdir(), 'qlb-schema-fresh-')), 'qlb.db')],
  ...fixtureNames.map((name): [string, () => string] => [name, () => storeFrom(fixtureSql(name))]),
  ['wal-v6', () => walStoreFrom(fixtureSql(latest('v6')), WAL_ROWS)],
  ['wal-v5', () => walStoreFrom(fixtureSql(latest('v5')), WAL_ROWS)],
  ['newer-v7', () => storeFrom(fixtureSql(latest('v6')).replace('PRAGMA user_version = 6;', 'PRAGMA user_version = 7;'))],
  ['v6-without-appended-columns', () => withoutAppendedColumns(fixtureSql(latest('v6')))],
];

describe('every store QLB can meet opens to the recorded schema and data', () => {
  const golden: Golden = writeGolden ? { outcomes: {}, schemas: {} } : JSON.parse(readFileSync(goldenPath, 'utf8'));

  it('has a recorded outcome for every case and no stale ones', () => {
    if (writeGolden) return;
    assert.deepEqual(Object.keys(golden.outcomes).sort(), cases.map(([name]) => name).sort());
  });

  for (const [name, make] of cases) {
    it(name, () => {
      const { outcome, schema } = openTwice(make());
      if (writeGolden) {
        golden.outcomes[name] = outcome;
        golden.schemas[outcome.schema] = schema;
        return;
      }
      const expected = golden.outcomes[name];
      assert.deepEqual(schema, golden.schemas[expected.schema], `${name}: sqlite_master`);
      assert.deepEqual(outcome, expected, name);
    });
  }

  it('records the golden file when asked', () => {
    if (writeGolden) writeFileSync(goldenPath, `${JSON.stringify(golden, null, 2)}\n`);
  });
});
