import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { checkStoreContent, storeContentPaths, storeContentRefusal, type StoreContent, type StoreContentSurface } from '../src/store-content';
import { openStore } from '../src/store';
import type { TraceState } from '../src/trace-state';

const ROOT_IGNORES_MODES = process.getuid?.() === 0 && 'root ignores file modes';

function freshHome(): string {
  return mkdtempSync(join(process.env.QLB_HOME!, 'store-home-'));
}

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function seededStore(home: string, sql = ''): string {
  const { dbPath } = storeContentPaths(home);
  mkdirSync(dirname(dbPath), { recursive: true });
  openStore(dbPath).close();
  if (sql) {
    const db = new DatabaseSync(dbPath);
    try { db.exec(sql); } finally { db.close(); }
  }
  return dbPath;
}

function check(home: string): StoreContent {
  return checkStoreContent(storeContentPaths(home));
}

function assertFinding(content: StoreContent, surface: StoreContentSurface, state: TraceState, mention?: string): void {
  const found = content.findings.find((finding) => finding.surface === surface);
  assert.ok(found, `surface ${surface} missing`);
  assert.equal(found.state, state, `${surface}: ${JSON.stringify(found.evidence)}`);
  if (mention !== undefined) {
    assert.ok(found.evidence.some((line) => line.includes(mention)), `${surface} evidence ${JSON.stringify(found.evidence)} lacks ${mention}`);
  }
}

function runCli(home: string, args: string[]): number {
  const result = spawnSync(process.execPath, [join(__dirname, '..', 'src', 'cli.js'), ...args], {
    env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home },
    stdio: 'ignore',
    timeout: 60_000,
  });
  return result.status ?? -1;
}

test('the default paths are the QLB home, its database and the Pi owner file', () => {
  assert.deepEqual(storeContentPaths('/home/u'), {
    dbPath: '/home/u/.qlb/qlb.db',
    qlbDir: '/home/u/.qlb',
    piOwnerPath: '/home/u/.pi/agent/qlb-owner.json',
  });
  assert.equal(storeContentPaths('/home/u', '/data/qlb.db').dbPath, '/data/qlb.db');
});

test('a home with nothing in it is empty', () => {
  const content = check(freshHome());
  assert.equal(content.state, 'absent');
  assert.equal(storeContentRefusal(content), null);
  assert.deepEqual(content.findings.map((finding) => finding.surface).sort(),
    ['backups', 'credential-store', 'database', 'journals', 'pi-owner', 'stashes']);
});

test('a fresh store after export, doctor and why passes, with the empty backup its first open made', () => {
  const home = freshHome();
  for (const args of [['export', '--cache-only', '--json'], ['doctor'], ['why'], ['doctor'], ['why', '--json'], ['export', '--cache-only', '--json']]) {
    runCli(home, args);
  }
  const backups = readdirSync(join(home, '.qlb', 'backups'));
  assert.ok(backups.some((name) => /^db-.+\.sqlite$/.test(name)), `no fresh-open backup in ${backups.join(', ')}`);
  const db = new DatabaseSync(join(home, '.qlb', 'qlb.db'), { readOnly: true });
  try {
    assert.ok((db.prepare('SELECT COUNT(*) AS n FROM health_log').get() as { n: number }).n > 0, 'doctor wrote no health_log row');
  } finally { db.close(); }

  const content = check(home);
  assert.equal(content.state, 'absent', JSON.stringify(content.findings));
});

test('the check opens nothing for writing', () => {
  const home = freshHome();
  const dbPath = seededStore(home, "INSERT INTO lifecycle (state, began_at, closed_at) VALUES ('closed', 1, 2)");
  const backupsDir = join(home, '.qlb', 'backups');
  const before = { bytes: readFileSync(dbPath), mtime: statSync(dbPath).mtimeMs, backups: readdirSync(backupsDir).filter((name) => name.endsWith('.sqlite')) };
  check(home);
  assert.deepEqual(readFileSync(dbPath), before.bytes);
  assert.equal(statSync(dbPath).mtimeMs, before.mtime);
  assert.deepEqual(readdirSync(backupsDir).filter((name) => name.endsWith('.sqlite')), before.backups);
});

test('the helper pin and usage, snapshot, decision, lease and policy rows are allowed', () => {
  const home = freshHome();
  seededStore(home, `
    INSERT INTO config (key, value) VALUES ('keychain.helperCheckIdentityHash', 'abc');
    INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (1, 'pre-cutover', 'FAIL', '[]', '[]');
    INSERT INTO usage_polls (provider, account_id) VALUES ('anthropic', 'a');
    INSERT INTO snapshots (account_id, bucket, used_pct) VALUES ('a', '5h', 10);
    INSERT INTO decisions (ts, mode) VALUES (1, 'route');
    INSERT INTO leases (name, holder_pid) VALUES ('poll', 1);
    INSERT INTO policies (harness, virtual_model) VALUES ('pi', 'm');
  `);
  const content = check(home);
  assert.equal(content.state, 'absent', JSON.stringify(content.findings));
});

test('any lifecycle row refuses, including a closed one', () => {
  const home = freshHome();
  seededStore(home, "INSERT INTO lifecycle (state, began_at, closed_at) VALUES ('closed', 1, 2)");
  const content = check(home);
  assertFinding(content, 'database', 'present', 'lifecycle');
  assert.equal(storeContentRefusal(content), 'store-not-empty');
});

test('a NATIVE migration row refuses', () => {
  const home = freshHome();
  seededStore(home, "INSERT INTO migrations (store, state, updated_at) VALUES ('pi-pool', 'NATIVE', 1)");
  assertFinding(check(home), 'database', 'present', 'migrations');
});

test('rows in other state tables refuse', () => {
  const rows: Record<string, string> = {
    claude_slots: "INSERT INTO claude_slots (account_id, slot_num, config_json, added_at) VALUES ('a', 1, '{}', 1)",
    codex_stage_events: "INSERT INTO codex_stage_events (kind, recorded_at) VALUES ('initialize', 1)",
    accounts: "INSERT INTO accounts (id, provider) VALUES ('a', 'anthropic')",
    lineage_log: "INSERT INTO lineage_log (ts, provider, account_id, to_fp, cause, by) VALUES (1, 'anthropic', 'a', 'fp', 'add', 'test')",
  };
  for (const [table, sql] of Object.entries(rows)) {
    const home = freshHome();
    seededStore(home, sql);
    assertFinding(check(home), 'database', 'present', table);
  }
});

test('state config keys refuse', () => {
  for (const key of ['credentials.backend', 'lifecycle.greenfieldEvidence', 'pi.codex.observation', 'keychain.cswapAuthorized', 'auto.agentTick']) {
    const home = freshHome();
    seededStore(home, `INSERT INTO config (key, value) VALUES ('${key}', '{}')`);
    assertFinding(check(home), 'database', 'present', key);
  }
});

test('an unknown table or a newer schema refuses', () => {
  const extra = freshHome();
  seededStore(extra, 'CREATE TABLE extra_state (x TEXT)');
  assertFinding(check(extra), 'database', 'present', 'extra_state');

  const newer = freshHome();
  seededStore(newer, 'PRAGMA user_version = 99');
  assertFinding(check(newer), 'database', 'present', '99');
});

test('a database it cannot read is unknown', () => {
  const home = freshHome();
  put(join(home, '.qlb', 'qlb.db'), 'this is not a database, and it is long enough to have a header\n'.repeat(4));
  const content = check(home);
  assertFinding(content, 'database', 'unknown');
  assert.equal(storeContentRefusal(content), 'store-state-unknown');
});

test('a backup holding slots refuses', () => {
  const home = freshHome();
  const backup = join(home, '.qlb', 'backups', 'db-1700000000000-42.sqlite');
  mkdirSync(dirname(backup), { recursive: true });
  const db = new DatabaseSync(backup);
  try {
    db.exec("CREATE TABLE claude_slots (account_id TEXT PRIMARY KEY, slot_num INTEGER, config_json TEXT NOT NULL, added_at INTEGER NOT NULL); INSERT INTO claude_slots VALUES ('a', 1, '{}', 1)");
  } finally { db.close(); }
  assertFinding(check(home), 'backups', 'present', 'db-1700000000000-42.sqlite');
});

test('backups beside a relocated database are checked', () => {
  const home = freshHome();
  const dbPath = join(home, 'elsewhere', 'qlb.db');
  const backup = join(home, 'elsewhere', 'backups', 'db-1.sqlite');
  mkdirSync(dirname(backup), { recursive: true });
  const db = new DatabaseSync(backup);
  try { db.exec("CREATE TABLE migrations (store TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL, detail_json TEXT); INSERT INTO migrations VALUES ('pi-pool', 'NATIVE', 1, NULL)"); } finally { db.close(); }
  assertFinding(checkStoreContent(storeContentPaths(home, dbPath)), 'backups', 'present', 'db-1.sqlite');
});

test('a Pi baseline or any other backups entry refuses', () => {
  const home = freshHome();
  put(join(home, '.qlb', 'backups', 'pi-auth', 'anthropic.json'), '{}');
  assertFinding(check(home), 'backups', 'present', 'pi-auth');
});

test('an unreadable backups directory is unknown', { skip: ROOT_IGNORES_MODES }, (t) => {
  const home = freshHome();
  const backups = join(home, '.qlb', 'backups');
  mkdirSync(backups, { recursive: true });
  chmodSync(backups, 0o000);
  t.after(() => chmodSync(backups, 0o700));
  assertFinding(check(home), 'backups', 'unknown');
});

test('credentials-linux.json refuses, with or without a key; a .credkey alone passes', () => {
  const paired = freshHome();
  put(join(paired, '.qlb', 'credentials-linux.json'), '{}');
  put(join(paired, '.qlb', '.credkey'), 'k'.repeat(44));
  assertFinding(check(paired), 'credential-store', 'present', 'credentials-linux.json');

  for (const name of ['.qlb-credentials-linux.json.123.0123456789abcdef.tmp', '.qlb-credentials-linux.json.0123456789abcdef.tmp']) {
    const temp = freshHome();
    put(join(temp, '.qlb', name), '{}');
    assertFinding(check(temp), 'credential-store', 'present', name);
  }

  const otherTemp = freshHome();
  put(join(otherTemp, '.qlb', '.qlb-config.json.123.0123456789abcdef.tmp'), '{}');
  assertFinding(check(otherTemp), 'credential-store', 'absent');

  const keyOnly = freshHome();
  put(join(keyOnly, '.qlb', '.credkey'), 'k'.repeat(44));
  const content = check(keyOnly);
  assert.equal(content.state, 'absent', JSON.stringify(content.findings));
});

test('a stash or journal file refuses; empty stash directories pass', () => {
  const stash = freshHome();
  put(join(stash, '.qlb', 'unclaimed', 'openai-codex', '20260101T000000Z.json'), '{}');
  assertFinding(check(stash), 'stashes', 'present', '20260101T000000Z.json');

  const journal = freshHome();
  put(join(journal, '.qlb', 'journal', 'pi-migrate-anthropic.json'), '{}');
  assertFinding(check(journal), 'journals', 'present', 'pi-migrate-anthropic.json');

  const emptyDirs = freshHome();
  mkdirSync(join(emptyDirs, '.qlb', 'unclaimed', 'index', 'anthropic'), { recursive: true });
  mkdirSync(join(emptyDirs, '.qlb', 'journal'), { recursive: true });
  assert.equal(check(emptyDirs).state, 'absent');
});

test('a Pi owner file that claims a provider refuses; one that claims none passes; a malformed one is unknown', () => {
  const owner = (home: string) => join(home, '.pi', 'agent', 'qlb-owner.json');

  const claims = freshHome();
  put(owner(claims), JSON.stringify({ providers: { anthropic: { mode: 'qlb', since: 1 } } }));
  assertFinding(check(claims), 'pi-owner', 'present', 'anthropic');

  const legacy = freshHome();
  put(owner(legacy), JSON.stringify({ owner: 'qlb', accounts: [] }));
  assertFinding(check(legacy), 'pi-owner', 'present');

  const staging = freshHome();
  put(`${owner(staging)}.anthropic.staging`, '{}');
  assertFinding(check(staging), 'pi-owner', 'present', 'staging');

  const none = freshHome();
  put(owner(none), JSON.stringify({ providers: {} }));
  assert.equal(check(none).state, 'absent');

  const malformed = freshHome();
  put(owner(malformed), '{');
  assertFinding(check(malformed), 'pi-owner', 'unknown');
});
