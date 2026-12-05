import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { credential as claudeCredential } from '../test-support/claude-fixtures';

import { runExecutingCommand } from '../src/app';
import { pollAnthropic } from '../src/auto/anthropic';
import { claudePaths } from '../src/cc-paths';
import { ProbeVerdictMemo, type LiveIdentity } from '../src/cc-resync';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { switchClaude, type ClaudeSwitchDeps } from '../src/cc-switch';
import { createReportCutoverCommand, type ReportCutoverCommandDeps } from '../src/commands/report-cutover';
import { defaultConfig } from '../src/config';
import { appendHealthLog } from '../src/health-log';
import { MockKeychain } from '../src/keychain';
import type { CommandContext } from '../src/registry';
import { raiseRowFloorInConnection } from '../src/row-floor';
import { openStore, type Store } from '../src/store';

const ROOT = join(__dirname, '..', '..');
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const CUTOVER_AT = NOW - 15 * DAY;
const WINDOW_END = CUTOVER_AT + 7 * DAY;
const LATE = WINDOW_END - 1000;

type Subject = { root: string; dbPath: string; output: string[]; context: CommandContext; close(): void };
type ReportRow = { name: string; status: string; message: string };

function fixture(): Subject {
  const root = mkdtempSync(join(tmpdir(), 'qlb-row-floor-'));
  const dbPath = join(root, 'qlb.db');
  openStore(dbPath).close();
  const config = { ...defaultConfig(root), dbPath };
  const output: string[] = [];
  return {
    root, dbPath, output,
    context: { stdout: (line) => output.push(line), stderr: (line) => output.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root }, config, loadConfig: () => config, home: root, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [] },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function withDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function seedPassingWindow(subject: Subject, cutoverAt = CUTOVER_AT): void {
  withDb(subject.dbPath, (db) => {
    db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end, drill_began_at) VALUES ('cutover', ?, ?, ?, ?)`)
      .run(cutoverAt, cutoverAt, cutoverAt + 7 * DAY, cutoverAt);
    db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(cutoverAt + 1);
    for (let index = 0; index < 10; index++) {
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`)
        .run(cutoverAt + 2 + index, `a-${index}`);
    }
    for (const [outcome, detail, trigger, error] of [
      ['ok', 'fault-injection:usage-5xx', 'failover', null],
      ['rolled-back', 'fault-injection:fail-step-8', 'manual', null],
      ['refused', 'fault-injection:breaker-rows', 'failover', 'breaker'],
    ]) db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail, error) VALUES (?, 'anthropic', 'drill', ?, ?, 1, ?, ?)`).run(NOW, trigger, outcome, detail, error);
    db.prepare(`INSERT INTO config (key, value) VALUES ('drill.undoDryRunAt', ?)`).run(String(NOW));
    db.prepare(`INSERT INTO config (key, value) VALUES ('cutover.piDeferredAt', ?)`).run(String(cutoverAt));
  });
}

async function report(subject: Subject): Promise<{ exit: number | null; rows: ReportRow[]; windowFailing: string[] }> {
  subject.output.length = 0;
  const doctor: ReportCutoverCommandDeps['doctor'] = async () => {
    const id = withDb(subject.dbPath, (db) => Number(db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json)
      VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(NOW).lastInsertRowid));
    return { command: 'doctor', overall: 'PASS', checks: [], providers: [], s64: { overall: 'PASS', autoAgent: 'PASS' }, healthLogId: id };
  };
  const exit = await runExecutingCommand({ command: createReportCutoverCommand({ now: () => NOW, doctor }), args: ['--json'] }, subject.context);
  const outcome = JSON.parse(withDb(subject.dbPath, (db) => (db.prepare("SELECT value FROM config WHERE key = 'report.lastOutcome'").get() as { value: string }).value));
  return { exit, rows: JSON.parse(subject.output[0]!).rows, windowFailing: outcome.windowFailing };
}

function status(rows: ReportRow[], name: string): string {
  return rows.find((value) => value.name === name)!.status;
}

function storedFloor(subject: Subject): number {
  return Number(withDb(subject.dbPath, (db) => (db.prepare("SELECT value FROM config WHERE key = 'cutover.rowFloor'").get() as { value: string }).value));
}

const WINDOW_TABLE_INSERT = /\b(?:INSERT|REPLACE)\b(?:\s+OR\s+\w+)?\s+INTO\s+(?:["'`[]?main["'`\]]?\s*\.\s*)?["'`[]?(relogin_events|switch_log|health_log)\b/gi;
const CLAMPED_INSERT = /^INSERT\s+INTO\s+(?:relogin_events|switch_log|health_log)\s*\(\s*ts\s*,[^)]*\)\s*VALUES\s*\(\s*\$\{ROW_FLOOR_TS_SQL\}\s*,/i;

test('T4c-1: every insert into relogin_events, switch_log and health_log in src/ stores its ts through ROW_FLOOR_TS_SQL', () => {
  const clamped: string[] = [];
  const raw: string[] = [];
  for (const file of globSync('src/**/*.ts', { cwd: ROOT })) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const match of text.matchAll(WINDOW_TABLE_INSERT)) {
      const site = `${file}:${text.slice(0, match.index).split('\n').length} ${match[1]!.toLowerCase()}`;
      (CLAMPED_INSERT.test(text.slice(match.index)) ? clamped : raw).push(site);
    }
  }
  assert.deepEqual(raw, [], 'raw window-table inserts');
  assert.deepEqual(new Set(clamped.map((site) => site.split(' ')[1])), new Set(['relogin_events', 'switch_log', 'health_log']));
});

const F = 1_700_000_000_000;

const FLOOR_CASES: Array<[string, string | null | undefined, number, number]> = [
  ['a ts below the floor is raised to it', String(F), F - 1000, F],
  ['a ts at the floor is unchanged', String(F), F, F],
  ['a ts above the floor is unchanged', String(F), F + 1, F + 1],
  ['a ts with more digits than the floor is unchanged', '5', 1000, 1000],
  ['a ts with more digits than a three-digit floor is unchanged', '999', 1000, 1000],
  ['an absent floor leaves the ts unchanged', undefined, F - 1000, F - 1000],
  ['a NULL floor leaves the ts unchanged', null, F - 1000, F - 1000],
  ['an exponent-text floor leaves the ts unchanged', '1e15', F - 1000, F - 1000],
  ['a non-numeric floor leaves the ts unchanged', 'abc', F - 1000, F - 1000],
  ['an empty floor leaves the ts unchanged', '', F - 1000, F - 1000],
  ['a negative floor leaves the ts unchanged', '-5', F - 1000, F - 1000],
  ['a padded floor leaves the ts unchanged', ` ${F}`, F - 1000, F - 1000],
  ['a floor beyond the safe-integer range leaves the ts unchanged', '99999999999999999999', F - 1000, F - 1000],
];

const WRITERS: Array<[string, (store: Store, dbPath: string, ts: number) => void]> = [
  ['relogin_events', (store, _dbPath, ts) => { store.recordRelogin({ ts, provider: 'anthropic', accountId: 'slot-a', kind: 'dead', evidence: 'dead' }); }],
  ['relogin_events', (store, dbPath, ts) => {
    withDb(dbPath, (db) => db.exec('DELETE FROM codex_live_observations'));
    assert.equal(store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-watch', now: ts }).wipedEvent, true);
  }],
  ['switch_log', (store, _dbPath, ts) => { store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'slot-b', trigger: 'manual', outcome: 'rolled-back' }); }],
  ['health_log', (_store, dbPath, ts) => { appendHealthLog(dbPath, { ts, phase: 'cutover', overall: 'FAIL', failing: [], deadSlots: ['slot-a'] }); }],
];

test('T4c-2: each writer stores max(ts, floor), comparing the floor as an integer and ignoring a floor that is not a safe non-negative integer', () => {
  const subject = fixture();
  const store = openStore(subject.dbPath);
  try {
    for (const [table, write] of WRITERS) {
      for (const [name, floor, ts, expected] of FLOOR_CASES) {
        withDb(subject.dbPath, (db) => {
          db.prepare("DELETE FROM config WHERE key = 'cutover.rowFloor'").run();
          if (floor !== undefined) db.prepare("INSERT INTO config (key, value) VALUES ('cutover.rowFloor', ?)").run(floor);
        });
        write(store, subject.dbPath, ts);
        const stored = withDb(subject.dbPath, (db) => db.prepare(`SELECT ts, typeof(ts) AS type FROM ${table} ORDER BY id DESC LIMIT 1`).get() as { ts: number; type: string });
        assert.deepEqual({ ts: stored.ts, type: stored.type }, { ts: expected, type: 'integer' }, `${table}: ${name}`);
      }
    }
  } finally {
    store.close();
    subject.close();
  }
});

test('T4c-2b: a finalize raise replaces a floor that is not a safe non-negative integer and never lowers a valid one', () => {
  const cases: Array<[string, string | null, number]> = [
    ['NULL', null, F], ['exponent text', '1e15', F], ['non-numeric', 'abc', F],
    ['beyond the safe-integer range', '99999999999999999999', F], ['shorter text', '5', F], ['higher', String(F + 5), F + 5],
  ];
  for (const [name, prior, expected] of cases) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare("INSERT INTO config (key, value) VALUES ('cutover.rowFloor', ?)").run(prior);
      raiseRowFloorInConnection(db, F);
      assert.equal((db.prepare("SELECT value FROM config WHERE key = 'cutover.rowFloor'").get() as { value: string | null }).value, String(expected), name);
    } finally { db.close(); }
  }
});

test('T4c-3: a paused inactive poll that captured its clock before window_end dates its dead relogin at or after the finalize', async () => {
  const subject = fixture();
  const store = openStore(subject.dbPath);
  const repository = SqliteClaudeSlotRepository.open(subject.dbPath);
  try {
    seedPassingWindow(subject);
    const nowS = LATE / 1000;
    const home = join(subject.root, 'home');
    const env = { QLB_TEST_MODE: '1', QLB_HOME: subject.root, HOME: home };
    const backend = new MockKeychain();
    const paths = claudePaths({ home, env });
    const slots = new ClaudeSlots({ backend, repository, stashDir: join(subject.root, 'unclaimed'), now: () => LATE });
    await slots.createSlot({ accountId: 'active', credential: claudeCredential('active', { expiresAt: LATE + DAY }), email: 'active@example.test', orgUuid: 'active-org', slotNum: 1, source: 'fixture' });
    await slots.createSlot({ accountId: 'inactive', credential: claudeCredential('inactive', { expiresAt: LATE + DAY }), email: 'inactive@example.test', orgUuid: 'inactive-org', slotNum: 2, source: 'fixture' });
    await slots.writeSlot('inactive', claudeCredential('expired', { expiresAt: LATE - 1000 }), { cause: 'fixture' });
    store.setActiveLogin('anthropic', 'active', 'fixture', LATE);
    store.writeUsagePollPlans('anthropic', { active: { nextDueAt: nowS + 300, pollIntervalS: 300 } });

    let posted!: () => void;
    const postStarted = new Promise<void>((resolve) => { posted = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const polling = pollAnthropic({
      store, slots, now: () => nowS, rng: () => 0.5,
      fetchActiveDeps: {
        live: { backend, paths, account: 'fixture', home, env }, env, now: () => LATE,
        verdicts: new ProbeVerdictMemo(), by: 'qlb-auto' as const, postRefresh: async () => ({ status: 500, body: '' }),
      },
      resyncDeps: {
        live: { backend, paths, account: 'fixture', home, env }, env, now: () => LATE,
        getProfile: async () => ({ status: 500, body: '' }), readLiveIdentity: (): LiveIdentity | null => null, by: 'qlb-auto' as const,
      },
      consumeDeps: {
        postRefresh: async () => {
          posted();
          await released;
          return { status: 400, body: '{"error":"invalid_grant"}' };
        },
      },
      getUsage: async () => ({ status: 200, body: JSON.stringify({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) }),
    });
    await postStarted;
    const first = await report(subject);
    assert.equal(first.exit, 0);
    const floor = storedFloor(subject);
    assert.equal(floor, Math.max(NOW, WINDOW_END + 1));
    release();
    await polling;

    assert.equal(slots.getSlot('inactive')?.dead, true);
    const dead = withDb(subject.dbPath, (db) => db.prepare("SELECT ts FROM relogin_events WHERE account_id = 'inactive' AND kind = 'dead'").all() as Array<{ ts: number }>);
    assert.equal(dead.length, 1);
    assert.ok(dead[0]!.ts >= floor, `dead relogin at ${dead[0]!.ts} precedes the floor ${floor}`);
    const second = await report(subject);
    assert.equal(status(second.rows, 'AC18:relogins'), 'PASS');
    assert.equal(second.exit, 0);
  } finally {
    repository.close();
    store.close();
    subject.close();
  }
});

async function switchFixture(root: string, store: Store) {
  const home = join(root, 'switch-home');
  const env = { QLB_TEST_MODE: '1', HOME: home };
  const paths = claudePaths({ home, env });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = new MockKeychain();
  const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'switch-unclaimed'), now: () => LATE });
  const outgoing = claudeCredential('a', { expiresAt: LATE + DAY });
  await slots.createSlot({ accountId: 'a', credential: outgoing, email: 'a@example.test', orgUuid: 'org-a', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'a' } }), source: 'cswap-import' });
  await slots.createSlot({ accountId: 'b', credential: claudeCredential('b', { expiresAt: LATE + DAY }), email: 'b@example.test', orgUuid: 'org-b', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'b' } }), source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', outgoing);
  writeFileSync(paths.globalConfigPath, `${JSON.stringify({ oauthAccount: { accountUuid: 'a' } })}\n`);
  const failingBackend: ClaudeSwitchDeps['live']['backend'] = {
    kind: 'test-memory',
    get: (service, account) => backend.get(service, account),
    set: async (service, account, value) => {
      if (service === paths.keychainService && value !== outgoing) throw new Error('keychain write failed');
      return backend.set(service, account, value);
    },
    delete: (service, account) => backend.delete(service, account),
    setSync: (service, account, value) => backend.setSync(service, account, value),
    getSync: (service, account) => backend.getSync(service, account),
    deleteSync: (service, account) => backend.deleteSync(service, account),
  };
  const deps: ClaudeSwitchDeps = {
    store: {
      getActiveLogin: () => ({ provider: 'anthropic', accountId: 'a', since: LATE, setBy: 'manual' }),
      getConfig: () => null,
      recordSwitch: (row: Parameters<Store['recordSwitch']>[0]) => store.recordSwitch(row),
      recordRelogin: () => 1,
      recordClaudeSwitchRefusal: () => 1,
      findCommittedSwitchByAttempt: () => null,
      commitClaudeSwitch: () => { throw new Error('the switch must roll back before commit'); },
    } as unknown as ClaudeSwitchDeps['store'],
    slots,
    live: { backend: failingBackend, paths, account: 'fixture-user' },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: { postRefresh: async () => ({ status: 500, body: '' }), withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn() },
    env, home, now: () => LATE, by: 'qlb-cli', attempt: 'late-attempt', journalDir: join(root, 'switch-journal'), journalOwner: { pid: process.pid, lstart: 'fixture' },
  };
  return deps;
}

test('T4c-4: a manual non-injected switch whose rolled-back row commits after the finalize is dated at or after the floor', async () => {
  const subject = fixture();
  const store = openStore(subject.dbPath);
  try {
    seedPassingWindow(subject);
    const deps = await switchFixture(subject.root, store);
    assert.equal((await report(subject)).exit, 0);
    const floor = storedFloor(subject);
    const result = await switchClaude(deps, { to: 'b', trigger: 'manual' });
    assert.equal(result.outcome, 'rolled-back');
    const rows = withDb(subject.dbPath, (db) => db.prepare("SELECT ts, injected FROM switch_log WHERE outcome = 'rolled-back' AND injected = 0").all() as Array<{ ts: number; injected: number }>);
    assert.equal(rows.length, 1);
    assert.ok(rows[0]!.ts >= floor, `rolled-back row at ${rows[0]!.ts} precedes the floor ${floor}`);
    const second = await report(subject);
    assert.equal(status(second.rows, 'AC19:anthropic-switches'), 'PASS');
    assert.equal(second.exit, 0);
  } finally {
    store.close();
    subject.close();
  }
});

test('T4c-5: a doctor that started before window_end and appends its dead-slot row after the finalize is dated at or after the floor, and its FAIL counts against the rerun receipt, not the window', async () => {
  const subject = fixture();
  try {
    seedPassingWindow(subject);
    assert.equal((await report(subject)).exit, 0);
    const floor = storedFloor(subject);
    const id = appendHealthLog(subject.dbPath, { ts: LATE, phase: 'cutover', overall: 'FAIL', failing: ['claude:slots'], deadSlots: ['slot-a'] });
    const stored = withDb(subject.dbPath, (db) => (db.prepare('SELECT ts FROM health_log WHERE id = ?').get(id) as { ts: number }).ts);
    assert.ok(stored >= floor, `health row at ${stored} precedes the floor ${floor}`);
    const second = await report(subject);
    assert.equal(status(second.rows, 'AC21:health-log'), 'PASS');
    assert.equal(status(second.rows, 'AC21:dead-slots'), 'PASS');
    assert.deepEqual(second.windowFailing, []);
    assert.equal(status(second.rows, 'health:final-24h'), 'FAIL');
    assert.equal(second.exit, 1);
  } finally { subject.close(); }
});

test('T4c-6: after a remeasure raises the floor to the new start, a late row captured before it is stored at the new start and counts in the new window', async () => {
  const subject = fixture();
  try {
    const start = NOW - 8 * DAY;
    seedPassingWindow(subject, start);
    withDb(subject.dbPath, (db) => raiseRowFloorInConnection(db, start));
    const store = openStore(subject.dbPath);
    let id: number;
    try { id = store.recordRelogin({ ts: start - 1000, provider: 'anthropic', accountId: 'slot-a', kind: 'dead', evidence: 'dead' }); } finally { store.close(); }
    const stored = withDb(subject.dbPath, (db) => (db.prepare('SELECT ts FROM relogin_events WHERE id = ?').get(id) as { ts: number }).ts);
    assert.equal(stored, start);
    const result = await report(subject);
    assert.equal(result.exit, 1);
    assert.equal(status(result.rows, 'AC18:relogins'), 'FAIL');
    assert.match(result.rows.find((value) => value.name === 'AC18:relogins')!.message, new RegExp(`#${id}@${start} `));
  } finally { subject.close(); }
});
