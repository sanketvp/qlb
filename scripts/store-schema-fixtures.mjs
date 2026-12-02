#!/usr/bin/env node
// Rebuilds test-support/fixtures/store-schema/*.sql: the stores that past QLB
// builds left behind, each filled with sample rows. Every commit on main that
// changed the store schema is compiled into a temporary folder and opens two
// stores: a fresh one, and one carried forward from the previous commit's.
// Usage: node scripts/store-schema-fixtures.mjs
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const repo = resolve(import.meta.dirname, '..');
const outDir = join(repo, 'test-support', 'fixtures', 'store-schema');
const FROZEN_NOW = Date.UTC(2026, 0, 1);
const SCHEMA_PATTERN = 'CREATE TABLE|ADD COLUMN|addColumnIfMissing|user_version|V5_SCHEMA_DDL|CREATE (UNIQUE )?INDEX';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function schemaCommits() {
  const log = run('git', ['-C', repo, 'log', '--first-parent', 'origin/main', '--reverse', '--format=%H %ad',
    '--date=format:%Y%m%d', '-G', SCHEMA_PATTERN, '--', 'src/store.ts']).stdout.trim();
  const head = run('git', ['-C', repo, 'log', '-1', '--format=%H %ad', '--date=format:%Y%m%d', 'origin/main']).stdout.trim();
  const lines = log.split('\n');
  if (lines.at(-1) !== head) lines.push(head);
  return lines.map((line) => {
    const [sha, date] = line.split(' ');
    return { sha, date };
  });
}

function compile(work, sha) {
  const dir = join(work, sha);
  mkdirSync(dir);
  run('sh', ['-c', `git -C "$0" archive "$1" src tsconfig.json | tar -x -C "$2"`, repo, sha, dir]);
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'));
  run(join(repo, 'node_modules', '.bin', 'tsc'), ['-p', join(dir, 'tsconfig.json'), '--outDir', join(dir, 'out'), '--noEmitOnError', 'false'], { allowFailure: true });
  const store = join(dir, 'out', 'store.js');
  if (!existsSync(store)) throw new Error(`${sha}: store.js did not compile`);
  return store;
}

function openWith(storeModule, dbPath, home) {
  const script = `Date.now = () => ${FROZEN_NOW}; const { Store } = require(process.argv[1]); new Store(process.argv[2]).close();`;
  run(process.execPath, ['-e', script, storeModule, dbPath], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, QLB_HOME: join(home, 'qlb-home'), QLB_TEST_MODE: '1' },
  });
}

const quote = (name) => `"${name.replaceAll('"', '""')}"`;

function literal(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sampleValue(table, column, row) {
  const name = column.name;
  if (name.startsWith('codex_diag_')) return null;
  if (name === 'account_id' || (table === 'accounts' && name === 'id')) return `acct-${row}`;
  if (name === 'provider') return row === 1 ? 'anthropic' : 'openai-codex';
  if (table === 'lifecycle' && name === 'state') return row === 1 ? 'closed' : 'cutover';
  if (name === 'last_status') return row === 1 ? 'consume-consume-gate-unpersisted' : 'ok';
  if (name === 'unpersisted_at') return null;
  if (name === 'source_class') return 'provider-direct';
  if (name === 'comparison_source_class') return 'local';
  if (name === 'resolution') return row === 1 ? 'provider-wins-discrepancy' : 'provider-anomaly-unavailable';
  const type = column.type.toUpperCase();
  if (type.includes('INT')) return column.pk ? 10 + row : 1000 + row;
  if (type.includes('REAL')) return row + 0.5;
  return `${table}.${name}.${row}`;
}

function populate(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
  for (const { name: table } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all();
    const names = columns.map((column) => quote(column.name)).join(', ');
    for (const row of [1, 2]) {
      const values = columns.map((column) => literal(sampleValue(table, column, row))).join(', ');
      db.exec(`INSERT INTO ${quote(table)} (${names}) VALUES (${values})`);
    }
  }
}

function dump(db, header) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
  const lines = [header, `PRAGMA user_version = ${version};`, 'BEGIN;'];
  for (const { sql } of objects) lines.push(`${sql};`);
  for (const { type, name } of objects) {
    if (type !== 'table') continue;
    for (const row of db.prepare(`SELECT * FROM ${quote(name)} ORDER BY rowid`).all()) {
      lines.push(`INSERT INTO ${quote(name)} VALUES (${Object.values(row).map(literal).join(', ')});`);
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()) {
    lines.push('DELETE FROM sqlite_sequence;');
    for (const { name, seq } of db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all()) {
      lines.push(`INSERT INTO sqlite_sequence (name, seq) VALUES (${literal(name)}, ${seq});`);
    }
  }
  lines.push('COMMIT;', '');
  return { version, schema: objects.map(({ sql }) => sql).join('\n'), text: lines.join('\n') };
}

function fixtureFrom(dbPath, work, header) {
  const copy = join(mkdtempSync(join(work, 'fill-')), 'qlb.db');
  const source = new DatabaseSync(dbPath);
  source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  source.close();
  copyFileSync(dbPath, copy);
  const db = new DatabaseSync(copy);
  try {
    populate(db);
    return dump(db, header);
  } finally {
    db.close();
  }
}

const work = mkdtempSync(join(tmpdir(), 'qlb-schema-history-'));
try {
  const chainHome = mkdtempSync(join(work, 'chain-'));
  const chainDb = join(chainHome, 'qlb.db');
  const seen = new Map();
  mkdirSync(outDir, { recursive: true });
  for (const file of readdirSync(outDir, { withFileTypes: true })) {
    if (file.isFile() && /^v\d+-.*\.sql$/.test(file.name)) rmSync(join(outDir, file.name));
  }
  for (const { sha, date } of schemaCommits()) {
    const store = compile(work, sha);
    const freshHome = mkdtempSync(join(work, 'fresh-'));
    const freshDb = join(freshHome, 'qlb.db');
    openWith(store, freshDb, freshHome);
    openWith(store, chainDb, chainHome);
    for (const [route, dbPath] of [['fresh', freshDb], ['upgraded', chainDb]]) {
      const fixture = fixtureFrom(dbPath, work, `-- ${route} store left by ${sha} (${date}); regenerate with scripts/store-schema-fixtures.mjs`);
      const name = `v${fixture.version}-${date}-${sha.slice(0, 8)}-${route}`;
      const key = `${fixture.version}\n${fixture.schema}`;
      if (seen.has(key)) {
        console.log(`${name}: same schema as ${seen.get(key)}`);
        continue;
      }
      seen.set(key, name);
      writeFileSync(join(outDir, `${name}.sql`), fixture.text);
      console.log(`${name}: written`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
