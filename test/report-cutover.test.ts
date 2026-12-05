import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { defaultConfig } from '../src/config';
import { createReportCutoverCommand, type ReportCutoverCommandDeps } from '../src/commands/report-cutover';
import { runExecutingCommand } from '../src/app';
import { evaluateRetirementGates, type CswapRetireDependencies } from '../src/cswap-retire';
import { doctorQlb } from '../src/diagnostics';
import type { CommandContext } from '../src/registry';
import { MockKeychain } from '../src/keychain';
import { openStore } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 20 * DAY;

function fixture(): { root: string; dbPath: string; output: string[]; context: CommandContext; close(): void } {
  const root = mkdtempSync(join(tmpdir(), 'qlb-report-cutover-'));
  const dbPath = join(root, 'qlb.db');
  const store = openStore(dbPath);
  store.close();
  const config = { ...defaultConfig(root), dbPath };
  const output: string[] = [];
  return {
    root, dbPath, output,
    context: { stdout: (line) => output.push(line), stderr: (line) => output.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root }, config, loadConfig: () => config, home: root, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [] },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function seed(subject: ReturnType<typeof fixture>, options: { piDeferred?: boolean; switches?: number; deadSlots?: string[]; drill?: boolean; healthOverall?: 'PASS' | 'FAIL' } = {}): void {
  const db = new DatabaseSync(subject.dbPath);
  try {
    const cutoverAt = NOW - 15 * DAY;
    const windowEnd = cutoverAt + 7 * DAY;
    db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end) VALUES ('cutover', ?, ?, ?)`)
      .run(cutoverAt, cutoverAt, windowEnd);
    db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', ?, '[]', ?)`)
      .run(cutoverAt + 1, options.healthOverall ?? 'PASS', JSON.stringify(options.deadSlots ?? []));
    for (let index = 0; index < (options.switches ?? 10); index++) {
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`)
        .run(cutoverAt + 2 + index, `a-${index}`);
    }
    if (options.piDeferred) db.prepare(`INSERT INTO config (key, value) VALUES ('cutover.piDeferredAt', ?)`).run(String(cutoverAt));
  } finally { db.close(); }
  if (options.drill) seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000, facts: IN_WINDOW, markerAt: WINDOW_START + 2_000 });
}

function passingDoctor(dbPath: string, options: { overall?: 'PASS' | 'FAIL'; autoAgent?: 'PASS' | 'FAIL' } = {}): ReportCutoverCommandDeps['doctor'] {
  return async () => {
    const db = new DatabaseSync(dbPath);
    try {
      const result = db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json)
        VALUES (?, 'cutover', ?, '[]', '[]')`).run(NOW, options.overall ?? 'PASS');
      return {
        command: 'doctor', overall: options.overall ?? 'PASS', checks: [], providers: [],
        s64: { overall: options.overall ?? 'PASS', autoAgent: options.autoAgent ?? 'PASS' },
        healthLogId: Number(result.lastInsertRowid),
      };
    } finally { db.close(); }
  };
}

function run(subject: ReturnType<typeof fixture>, deps: ReportCutoverCommandDeps = {}): Promise<number | null> {
  return runExecutingCommand({ command: createReportCutoverCommand({ now: () => NOW, doctor: passingDoctor(subject.dbPath), ...deps }), args: ['--json'] }, subject.context);
}

function runText(subject: ReturnType<typeof fixture>): Promise<number | null> {
  return runExecutingCommand({ command: createReportCutoverCommand({ now: () => NOW, doctor: passingDoctor(subject.dbPath) }), args: [] }, subject.context);
}

async function runProduction(subject: ReturnType<typeof fixture>, doctorOptions: Omit<Parameters<typeof doctorQlb>[1], 'appendHealthLog' | 'now'>): Promise<number | null> {
  const priorTestMode = process.env.QLB_TEST_MODE;
  const priorHome = process.env.QLB_HOME;
  process.env.QLB_TEST_MODE = '1';
  process.env.QLB_HOME = subject.root;
  try {
    return await runExecutingCommand({ command: createReportCutoverCommand({
      now: () => NOW,
      doctor: (config, options) => doctorQlb(config, { ...options, ...doctorOptions }),
    }), args: ['--json'] }, subject.context);
  } finally {
    if (priorTestMode === undefined) delete process.env.QLB_TEST_MODE;
    else process.env.QLB_TEST_MODE = priorTestMode;
    if (priorHome === undefined) delete process.env.QLB_HOME;
    else process.env.QLB_HOME = priorHome;
  }
}

async function retirementGates(subject: ReturnType<typeof fixture>) {
  const store = openStore(subject.dbPath);
  try {
    store.recordLineage({ provider: 'anthropic', accountId: 'slot-a', fromFp: 'source-a', toFp: 'current-a', cause: 'post', by: 'qlb' });
    const deps: CswapRetireDependencies = {
      now: () => NOW, stateDir: subject.root, backupsDir: join(subject.root, 'backups'), journalDir: join(subject.root, 'journal'),
      doctor: async () => ({ overall: 'PASS', autoAgent: 'PASS' }), reportReceiptPasses: () => true, drillRowsPresent: () => true,
      hasUnadoptedStash: () => false, claudeSlotsPass: () => true,
      slots: () => [{ accountId: 'slot-a', source: 'cswap-import', sourceFingerprint: 'source-a', currentFingerprint: 'current-a' }],
      cswapItems: () => [{ id: 'cswap-a', fingerprint: 'source-a' }], readSlotFingerprint: async () => 'current-a',
      effects: { drainCswap: () => ({ ok: true }), archiveCswap: () => {}, deleteCswapItems: () => {}, uninstallCswap: () => {}, removeCswapLaunchArtifacts: () => {}, deletePiBaselines: () => {}, archiveExpiredStash: () => {} },
    };
    return await evaluateRetirementGates(store, deps);
  } finally { store.close(); }
}

function setPiMigrated(db: DatabaseSync, lastServedAt?: number): void {
  for (const provider of ['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter']) {
    db.prepare(`INSERT INTO config (key, value) VALUES (?, 'migrated')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(`pi.${provider}.state`);
    if (lastServedAt != null) db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(`pi.${provider}.lastServedAt`, String(lastServedAt));
  }
}

test('refuses before the window ends and when a rollback is recorded', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare('UPDATE lifecycle SET cutover_at = ?, window_end = ?').run(NOW + 1 - 7 * DAY, NOW + 1);
    db.close();
    assert.equal(await run(subject), 3);
    assert.match(subject.output[0]!, /window-not-ended/);
    assert.match(subject.output[0]!, new RegExp(new Date(NOW + 1).toISOString()));
    subject.output.length = 0;
    const db2 = new DatabaseSync(subject.dbPath);
    db2.prepare('UPDATE lifecycle SET window_end = ?, rollback_at = ?').run(NOW - 1, NOW);
    db2.close();
    assert.equal(await run(subject), 3);
    assert.match(subject.output[0]!, /rollback-recorded/);
  } finally { subject.close(); }
});

test('ten non-injected automatic rows pass AC19 despite an injected rollback in the window', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', 'drill', 'failover', 'rolled-back', 1)`)
      .run(NOW - 14 * DAY);
    const injected = db.prepare('SELECT id FROM switch_log ORDER BY id DESC LIMIT 1').get() as { id: number };
    db.close();
    assert.equal(await run(subject), 1, 'strict Pi/Codex rows still fail without the marker');
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'PASS');
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC19:anthropic-switches').status, 'PASS');
    const injectedRow = report.rows.find((value: { name: string }) => value.name === 'injected:switches');
    assert.equal(injectedRow.status, 'PASS');
    assert.match(injectedRow.message, new RegExp(`rolled-back#${injected.id}`));
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').code, 'codex-coverage-missing');
    assert.equal(report.rows.filter((value: { name: string }) => value.name.startsWith('pi:')).every((value: { status: string; code: string }) => value.status === 'FAIL' && value.code === 'pi-deferred'), true);
  } finally { subject.close(); }
});

test('nine rows extend once, and a later miss fails extended-once', async () => {
  const subject = fixture();
  try {
    seed(subject, { switches: 9, drill: true, piDeferred: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', 'injected', 'proactive', 'ok', 1)`)
      .run(NOW - 9 * DAY);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', 'manual', 'manual', 'ok', 0)`)
      .run(NOW - 9 * DAY);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail) VALUES (?, 'anthropic', 'republish', 'proactive', 'ok', 0, 'republish')`)
      .run(NOW - 9 * DAY);
    db.close();
    assert.equal(await run(subject), 1);
    let report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'EXTEND');
    assert.equal(report.lifecycle.windowEnd, NOW - 15 * DAY + 14 * DAY);
    assert.equal(report.lifecycle.extendedAt, NOW);
    subject.output.length = 0;
    assert.equal(await run(subject), 1);
    report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').code, 'extended-once');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('the deferred marker makes missing Pi and Codex coverage advisory but not drill evidence', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').status, 'DEFERRED');
    assert.equal(report.rows.filter((value: { name: string }) => value.name.startsWith('pi:')).every((value: { status: string }) => value.status === 'DEFERRED'), true);
  } finally { subject.close(); }
});

test('a deferred marker from another lifecycle does not soften strict coverage', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("UPDATE config SET value = ? WHERE key = 'cutover.piDeferredAt'").run(String(NOW - 16 * DAY));
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').code, 'codex-coverage-missing');
    assert.equal(report.rows.filter((value: { name: string }) => value.name.startsWith('pi:')).every((value: { status: string }) => value.status === 'FAIL'), true);
  } finally { subject.close(); }
});

test('an aborted lifecycle reports its recorded rollback', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("UPDATE lifecycle SET state = 'aborted', cutover_at = NULL, window_end = NULL, rollback_at = ?").run(NOW);
    db.close();
    assert.equal(await run(subject), 3);
    assert.match(subject.output[0]!, /rollback-recorded/);
  } finally { subject.close(); }
});

test('strict Pi and Codex coverage passes only with a valid L13 receipt and real switch', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    setPiMigrated(db, NOW);
    db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(String(NOW));
    db.prepare("INSERT INTO config (key, value) VALUES ('report.receiptDeferred', '1')").run();
    db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'from', 'to', 'proactive', 'ok', 0)`).run(NOW - 9 * DAY);
    db.close();
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').status, 'PASS');
    assert.equal(report.rows.filter((value: { name: string }) => value.name.startsWith('pi:')).every((value: { status: string }) => value.status === 'PASS'), true);
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptDeferred'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('a receipt is created for lifecycle-bound deferred Pi/Codex coverage when doctor passes', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 0);
    const db = new DatabaseSync(subject.dbPath, { readOnly: true });
    const receiptAt = db.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string };
    const receiptId = db.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string };
    const deferred = db.prepare("SELECT value FROM config WHERE key = 'report.receiptDeferred'").get() as { value: string };
    const health = db.prepare('SELECT overall FROM health_log WHERE id = ?').get(Number(receiptId.value)) as { overall: string };
    db.close();
    assert.equal(receiptAt.value, String(NOW));
    assert.equal(health.overall, 'PASS');
    assert.equal(deferred.value, '1');
    assert.deepEqual(await retirementGates(subject), { ok: false, code: 'report-receipt-deferred' });
  } finally { subject.close(); }
});

test('a deferred receipt becomes an all-PASS receipt after real post-window evidence', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    assert.equal(await run(subject), 0);
    subject.output.length = 0;
    const db = new DatabaseSync(subject.dbPath);
    setPiMigrated(db, NOW);
    db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(NOW));
    db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'from', 'to', 'proactive', 'ok', 0)`).run(NOW);
    db.close();
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.every((value: { status: string }) => value.status === 'PASS'), true);
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptDeferred'").get() as { value: string }).value, '');
    after.close();
    assert.equal((await retirementGates(subject)).ok, true);
  } finally { subject.close(); }
});

test('the production doctor call writes a receipt for advisory window and parked rows', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("INSERT INTO config (key, value) VALUES ('auto.heartbeatAt', ?)").run(String(NOW));
    db.prepare("INSERT INTO config (key, value) VALUES ('auto.anthropic.parkedUntil', ?)").run(String(NOW + 60_000));
    db.close();
    assert.equal(await runProduction(subject, {
      command: () => '', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
      cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [], keychain: new MockKeychain(),
    }), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'doctor:S64').status, 'PASS');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.notEqual((after.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('a production keychain-helper warning prevents a receipt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("INSERT INTO config (key, value) VALUES ('auto.heartbeatAt', ?)").run(String(NOW));
    db.close();
    assert.equal(await runProduction(subject, {
      command: () => '', hostCommand: () => '', hostPlatform: 'darwin', piProcessList: () => '',
      cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [], keychain: new MockKeychain(),
      configReader: (key: string) => key === 'keychain.liveItemsReadAuthorizedAt'
        ? String(NOW)
        : key === 'keychain.liveItemsReadAuthorizedIdentityHash' ? 'fixture' : null,
      helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'fixture', identityHash: 'fixture' }),
    }), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'doctor:S64').code, 'doctor-s64-failed');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('a production stale automatic-agent verdict prevents a receipt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("INSERT INTO config (key, value) VALUES ('auto.heartbeatAt', ?)").run(String(NOW - 5 * 60 * 1000 - 1));
    db.close();
    assert.equal(await runProduction(subject, {
      command: () => '', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
      cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [], keychain: new MockKeychain(),
    }), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'doctor:auto-agent').code, 'doctor-auto-agent-failed');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('strict missing Pi or Codex evidence remains receipt-ineligible without the lifecycle deferred marker', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 1);
    const db = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((db.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    db.close();
  } finally { subject.close(); }
});

test('a missing doctor health-log receipt fails the report and clears the receipt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const doctor: ReportCutoverCommandDeps['doctor'] = async () => ({
      command: 'doctor', overall: 'PASS', checks: [], providers: [],
      s64: { overall: 'PASS', autoAgent: 'PASS' }, healthLogError: 'fixture append failed',
    });
    assert.equal(await run(subject, { doctor }), 1);
    const report = JSON.parse(subject.output[0]!);
    const healthLog = report.rows.find((value: { name: string }) => value.name === 'doctor:health-log');
    assert.equal(healthLog.code, 'doctor-health-log-missing');
    assert.equal(healthLog.message, 'fixture append failed');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptDeferred'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('a FAIL after the final-24-hour PASS prevents a receipt even when the report doctor passes', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', ?, '[]', '[]')`).run(NOW - 3 * 60 * 60 * 1000, 'PASS');
    db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', ?, '[]', '[]')`).run(NOW - 2 * 60 * 60 * 1000, 'FAIL');
    db.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'health:final-24h').code, 'health-history-failed');
    const after = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    assert.equal((after.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    after.close();
  } finally { subject.close(); }
});

test('a failing doctor clears a prior receipt and a later passing run replaces it', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 0);
    let db = new DatabaseSync(subject.dbPath, { readOnly: true });
    const originalId = (db.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value;
    db.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath, { overall: 'FAIL', autoAgent: 'FAIL' }) }), 1);
    db = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((db.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    assert.equal((db.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    db.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 1);
    db = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((db.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    db.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 0);
    db = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((db.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, String(NOW));
    assert.notEqual((db.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, originalId);
    db.close();
  } finally { subject.close(); }
});

test('a migrated Pi provider requires service in the final 24 hours for a receipt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO config (key, value) VALUES ('pi.anthropic.state', 'migrated')`).run();
    db.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 1);
    let report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'pi:anthropic:recent-service').code, 'no-recent-pi-service');
    let receipt = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((receipt.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, '');
    assert.equal((receipt.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    receipt.close();
    subject.output.length = 0;
    const db2 = new DatabaseSync(subject.dbPath);
    db2.prepare("INSERT INTO config (key, value) VALUES ('pi.anthropic.lastServedAt', ?)").run(String(NOW));
    db2.close();
    assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath) }), 0);
    report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'pi:anthropic:recent-service').status, 'PASS');
    receipt = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((receipt.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, String(NOW));
    assert.notEqual((receipt.prepare("SELECT value FROM config WHERE key = 'report.receiptHealthLogId'").get() as { value: string }).value, '');
    receipt.close();
  } finally { subject.close(); }
});

test('a Pi service recorded during doctor does not invalidate the receipt snapshot', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    setPiMigrated(db, NOW - 1);
    db.close();
    const baseDoctor = passingDoctor(subject.dbPath)!;
    const doctor: ReportCutoverCommandDeps['doctor'] = async (config, options) => {
      const result = await baseDoctor(config, options);
      const duringDoctor = new DatabaseSync(subject.dbPath);
      duringDoctor.prepare("UPDATE config SET value = ? WHERE key = 'pi.anthropic.lastServedAt'").run(String(NOW + 1));
      duringDoctor.close();
      return result;
    };
    assert.equal(await run(subject, { doctor }), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'pi:anthropic:recent-service').status, 'PASS');
    const receipt = new DatabaseSync(subject.dbPath, { readOnly: true });
    assert.equal((receipt.prepare("SELECT value FROM config WHERE key = 'report.receiptAt'").get() as { value: string }).value, String(NOW));
    receipt.close();
  } finally { subject.close(); }
});

test('an invalid L13 receipt does not satisfy strict Codex coverage', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    setPiMigrated(db);
    db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', '')").run();
    db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'from', 'to', 'proactive', 'ok', 0)`).run(NOW - 9 * DAY);
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').code, 'codex-coverage-missing');
  } finally { subject.close(); }
});

test('no health log in the window fails AC21 rather than passing', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.exec('DELETE FROM health_log');
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC21:health-log').code, 'no-health-log');
  } finally { subject.close(); }
});

test('text and JSON report output redact token-shaped values after control characters', async () => {
  const subject = fixture();
  const secrets = [
    'sk-ant-oat01-' + 'a'.repeat(64),
    'sk-ant-api03-' + 'b'.repeat(64),
    'xai-' + 'c'.repeat(32),
    'eyJ' + 'd'.repeat(12) + '.' + 'e'.repeat(24) + '.' + 'f'.repeat(24),
    'Bearer ' + 'g'.repeat(24),
  ];
  const failureBody = `${'failure-body-prefix '.repeat(96)}\n${secrets[0]}\t${secrets[1]}\r${secrets[2]}\n${secrets[3]}\t${secrets[4]}${' failure-body-suffix'.repeat(96)}`;
  try {
    assert.ok(Buffer.byteLength(failureBody) >= 2_048);
    seed(subject, { piDeferred: true, deadSlots: [failureBody], drill: true });
    assert.equal(await run(subject), 1);
    for (const secret of secrets) assert.equal(subject.output.join('\n').includes(secret), false, 'JSON output leaked fixture secret');
    subject.output.length = 0;
    const code = await runText(subject);
    assert.equal(code, 1);
    for (const secret of secrets) assert.equal(subject.output.join('\n').includes(secret), false, 'text output leaked fixture secret');
  } finally { subject.close(); }
});

test('a dead health-log slot fails AC21 even when its overall is FAIL for another reason', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, deadSlots: ['dead-slot'], drill: true, healthOverall: 'FAIL' });
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    const deadSlots = report.rows.find((value: { name: string }) => value.name === 'AC21:dead-slots');
    assert.equal(deadSlots.code, 'dead-slot-in-window');
    assert.match(deadSlots.message, new RegExp(`dead-slot@${NOW - 15 * DAY + 1}`));
  } finally { subject.close(); }
});

test('every correctness failure prevents consuming the one permitted coverage extension', async () => {
  const cases: Array<[string, (db: DatabaseSync) => void, string]> = [
    ['Anthropic switch', (db) => {
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', 'failed', 'auto', 'rolled-back', 0)`)
        .run(NOW - 14 * DAY);
    }, 'anthropic-switch-failed'],
    ['missing health log', (db) => { db.exec('DELETE FROM health_log'); }, 'no-health-log'],
    ['dead slot', (db) => { db.prepare("UPDATE health_log SET dead_slots_json = '[\"dead-slot\"]'").run(); }, 'dead-slot-in-window'],
    ['relogin', (db) => {
      db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence)
        VALUES (?, 'anthropic', 'external-login', 'dead', 'dead')`).run(NOW - 9 * DAY);
    }, 'relogin-in-window'],
  ];
  for (const [name, arrange, correctnessCode] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, switches: 9, drill: true });
      const db = new DatabaseSync(subject.dbPath);
      arrange(db);
      db.close();
      assert.equal(await run(subject), 1, name);
      const report = JSON.parse(subject.output[0]!);
      assert.equal(report.rows.some((value: { code?: string }) => value.code === correctnessCode), true, name);
      assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'FAIL', name);
      assert.equal(report.lifecycle.windowEnd, NOW - 8 * DAY, name);
      assert.equal(report.lifecycle.extendedAt, null, name);
      const after = new DatabaseSync(subject.dbPath, { readOnly: true });
      const lifecycle = after.prepare('SELECT window_end, extended_at FROM lifecycle').get() as { window_end: number; extended_at: number | null };
      after.close();
      assert.equal(lifecycle.window_end, NOW - 8 * DAY, name);
      assert.equal(lifecycle.extended_at, null, name);
    } finally { subject.close(); }
  }
});

test('missing fire-drill facts fail the report', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000, facts: {}, markerAt: WINDOW_START + 2_000 });
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'drill:four-facts').code, 'drill-rows-missing');
  } finally { subject.close(); }
});

test('breaker seed rows do not satisfy the fire-drill breaker fact', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`UPDATE switch_log SET detail = 'fault-injection:breaker-rows:seed' WHERE detail = 'fault-injection:breaker-rows'`)
      .run();
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'drill:four-facts').code, 'drill-rows-missing');
  } finally { subject.close(); }
});

type DrillFact = 'usage-5xx' | 'fail-step-8' | 'breaker-rows';
const DRILL_FACT_ROWS: Record<DrillFact, [outcome: string, detail: string, trigger: string, error: string | null, steps: string | null]> = {
  'usage-5xx': ['ok', 'fault-injection:usage-5xx', 'failover', null, null],
  'fail-step-8': ['rolled-back', 'fault-injection:fail-step-8', 'manual', 'injected', JSON.stringify({ reversed: ['config', 7], restoreFailures: [] })],
  'breaker-rows': ['refused', 'fault-injection:breaker-rows', 'failover', 'breaker', null],
};
const WINDOW_START = NOW - 15 * DAY;

function insertDrillFact(db: DatabaseSync, fact: DrillFact, ts: number): void {
  const [outcome, detail, trigger, error, steps] = DRILL_FACT_ROWS[fact];
  db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail, error, steps_json)
    VALUES (?, 'anthropic', 'drill', ?, ?, 1, ?, ?, ?)`).run(ts, trigger, outcome, detail, error, steps);
}

function seedDrillAttempt(subject: ReturnType<typeof fixture>, options: {
  beganAt: number; doneAt: number | null; facts: Partial<Record<DrillFact, number>>; factsBefore?: Partial<Record<DrillFact, number>>;
  markerAt: number; marker?: (lifecycleId: number, ts: number) => string;
}): void {
  const db = new DatabaseSync(subject.dbPath);
  try {
    for (const [fact, ts] of Object.entries(options.factsBefore ?? {})) insertDrillFact(db, fact as DrillFact, ts);
    const { id } = db.prepare('SELECT id FROM lifecycle ORDER BY id DESC LIMIT 1').get() as { id: number };
    const { afterSwitchId } = db.prepare('SELECT COALESCE(MAX(id), 0) AS afterSwitchId FROM switch_log').get() as { afterSwitchId: number };
    db.prepare('UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ? WHERE id = ?').run(options.beganAt, options.doneAt, id);
    db.prepare(`INSERT INTO config (key, value) VALUES ('drill.attempt', ?)`).run(JSON.stringify({ token: 'attempt-1', afterSwitchId }));
    for (const [fact, ts] of Object.entries(options.facts)) insertDrillFact(db, fact as DrillFact, ts);
    const marker = options.marker?.(id, options.markerAt) ?? `${id}:0:attempt-1:${options.markerAt}`;
    db.prepare(`INSERT INTO config (key, value) VALUES ('drill.undoDryRunAt', ?)`).run(marker);
  } finally { db.close(); }
}

const IN_WINDOW = { 'usage-5xx': WINDOW_START + 2_000, 'fail-step-8': WINDOW_START + 2_000, 'breaker-rows': WINDOW_START + 2_000 };

async function drillRow(subject: ReturnType<typeof fixture>): Promise<{ status: string; code?: string; message: string }> {
  subject.output.length = 0;
  await run(subject);
  return JSON.parse(subject.output[0]!).rows.find((value: { name: string }) => value.name === 'drill:four-facts');
}

test('T3: the four facts of the done attempt inside the window pass drill:four-facts', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000, facts: IN_WINDOW, markerAt: WINDOW_START + 2_000 });
    assert.equal((await drillRow(subject)).status, 'PASS');
  } finally { subject.close(); }
});

test('T3 test 6: four bound facts with drill_done_at NULL fail drill:four-facts as drill-not-recorded', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: null, facts: IN_WINDOW, markerAt: WINDOW_START + 2_000 });
    const drill = await drillRow(subject);
    assert.deepEqual([drill.status, drill.code], ['FAIL', 'drill-not-recorded']);
  } finally { subject.close(); }
});

test('T3: a drill_done_at outside the window fails drill:four-facts as drill-not-recorded', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_END + 1, facts: IN_WINDOW, markerAt: WINDOW_START + 2_000 });
    const drill = await drillRow(subject);
    assert.deepEqual([drill.status, drill.code], ['FAIL', 'drill-not-recorded']);
  } finally { subject.close(); }
});

test('T3 (Sol #581): a late injected breaker row clamped after window_end never supplies the breaker fact on a rerun', async () => {
  for (const doneAt of [null, WINDOW_START + 3_000]) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true });
      seedDrillAttempt(subject, {
        beganAt: WINDOW_START + 1_000, doneAt,
        facts: { 'usage-5xx': WINDOW_START + 2_000, 'fail-step-8': WINDOW_START + 2_000 }, markerAt: WINDOW_START + 2_000,
      });
      const first = await drillRow(subject);
      assert.equal(first.status, 'FAIL', `done ${doneAt}`);
      const store = openStore(subject.dbPath);
      try {
        const [outcome, detail, trigger, error] = DRILL_FACT_ROWS['breaker-rows'];
        const id = store.recordSwitch({ ts: WINDOW_START + 2_000, provider: 'anthropic', toAccount: 'drill', trigger, outcome, injected: true, detail, error });
        const stored = (store as unknown as { db: DatabaseSync }).db.prepare('SELECT ts FROM switch_log WHERE id = ?').get(id) as { ts: number };
        assert.ok(stored.ts > WINDOW_END, 'the report finalize raised the row floor past window_end');
      } finally { store.close(); }
      const rerun = await drillRow(subject);
      assert.deepEqual([rerun.status, rerun.code], doneAt === null ? ['FAIL', 'drill-not-recorded'] : ['FAIL', 'drill-rows-missing'], `done ${doneAt}`);
      if (doneAt !== null) assert.match(rerun.message, /missing fire-drill facts: breaker-rows$/);
    } finally { subject.close(); }
  }
});

test('T3: a fact written after drill-done is not a fact of the attempt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, {
      beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000,
      facts: { ...IN_WINDOW, 'usage-5xx': WINDOW_START + 4_000 }, markerAt: WINDOW_START + 2_000,
    });
    const drill = await drillRow(subject);
    assert.deepEqual([drill.status, drill.message], ['FAIL', 'missing fire-drill facts: usage-5xx']);
  } finally { subject.close(); }
});

test('T3: an injected switch committed before the attempt began is not a fact of it, even inside its time span', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    seedDrillAttempt(subject, {
      beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000,
      factsBefore: { 'usage-5xx': WINDOW_START + 2_000 },
      facts: { 'fail-step-8': WINDOW_START + 2_000, 'breaker-rows': WINDOW_START + 2_000 }, markerAt: WINDOW_START + 2_000,
    });
    const drill = await drillRow(subject);
    assert.deepEqual([drill.status, drill.message], ['FAIL', 'missing fire-drill facts: usage-5xx']);
  } finally { subject.close(); }
});

test('T3: an undo marker bound to another lifecycle row, another generation, or a bare timestamp does not count', async () => {
  const markers: Array<[string, (lifecycleId: number, ts: number) => string]> = [
    ['another lifecycle row', (id, ts) => `${id + 1}:0:attempt-1:${ts}`],
    ['another generation', (id, ts) => `${id}:1:attempt-1:${ts}`],
    ['another token', (id, ts) => `${id}:0:attempt-0:${ts}`],
    ['a bare timestamp', (_id, ts) => String(ts)],
  ];
  for (const [name, marker] of markers) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true });
      seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000, facts: IN_WINDOW, markerAt: WINDOW_START + 2_000, marker });
      const drill = await drillRow(subject);
      assert.deepEqual([drill.status, drill.message], ['FAIL', 'missing fire-drill facts: undo-dry-run'], name);
    } finally { subject.close(); }
  }
});

test('T3: an undo marker dated after drill-done or outside the window does not count', async () => {
  for (const markerAt of [WINDOW_START + 4_000, WINDOW_START - 1]) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true });
      seedDrillAttempt(subject, { beganAt: WINDOW_START + 1_000, doneAt: WINDOW_START + 3_000, facts: IN_WINDOW, markerAt });
      const drill = await drillRow(subject);
      assert.deepEqual([drill.status, drill.message], ['FAIL', 'missing fire-drill facts: undo-dry-run'], String(markerAt));
    } finally { subject.close(); }
  }
});

test('republish failures do not count against AC19', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail)
      VALUES (?, 'anthropic', 'republish', 'manual', 'rolled-back', 0, 'republish:step-7')`).run(NOW - 9 * DAY);
    db.close();
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC19:anthropic-switches').status, 'PASS');
  } finally { subject.close(); }
});

test('relogin evidence fails only for Anthropic and Codex events', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    for (const [provider, kind, detail, evidence] of [
      ['anthropic', 'external-login', 'sha256:1111111111111111', 'login-expiry-jump'],
      ['anthropic', 'external-login', 'sha256:2222222222222222', 'unattributed-rotation'],
      ['openai-codex', 'external-login', 'sha256:3333333333333333', 'dead'],
      ['xai', 'dead', 'dead', 'dead'],
    ]) db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence) VALUES (?, ?, ?, ?, ?)`)
      .run(NOW - 9 * DAY, provider, kind, detail, evidence);
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    const relogins = report.rows.find((value: { name: string }) => value.name === 'AC18:relogins');
    assert.equal(relogins.code, 'relogin-in-window');
    assert.match(relogins.message, /#1@.*anthropic:external-login:sha256:1111111111111111 \[login-expiry-jump\]/);
    assert.match(relogins.message, /#2@.*anthropic:external-login:sha256:2222222222222222 \[unattributed-rotation\]/);
    assert.match(relogins.message, /#3@.*openai-codex:external-login:sha256:3333333333333333 \[dead\]/);
    assert.doesNotMatch(relogins.message, /xai/);
  } finally { subject.close(); }
});

function insertRelogin(subject: ReturnType<typeof fixture>, evidence: string, denied: boolean): void {
  const db = new DatabaseSync(subject.dbPath);
  try {
    db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence, user_denied_at)
      VALUES (?, 'anthropic', 'external-login', 'sha256:1111111111111111', ?, ?)`).run(NOW - 9 * DAY, evidence, denied ? NOW - 9 * DAY + 1 : null);
  } finally { db.close(); }
}

function configRow(subject: ReturnType<typeof fixture>, key: string): string | undefined {
  const db = new DatabaseSync(subject.dbPath, { readOnly: true });
  try {
    return (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  } finally { db.close(); }
}

function lifecycleRow(subject: ReturnType<typeof fixture>): { window_end: number; extended_at: number | null } {
  const db = new DatabaseSync(subject.dbPath, { readOnly: true });
  try {
    return { ...(db.prepare('SELECT window_end, extended_at FROM lifecycle').get() as { window_end: number; extended_at: number | null }) };
  } finally { db.close(); }
}

async function ac18(evidence: string, denied: boolean): Promise<string> {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    insertRelogin(subject, evidence, denied);
    await run(subject);
    return JSON.parse(subject.output[0]!).rows.find((value: { name: string }) => value.name === 'AC18:relogins').status;
  } finally { subject.close(); }
}

test('AC18 counts a denied hard relogin', async () => {
  assert.equal(await ac18('login-expiry-jump', true), 'FAIL');
  assert.equal(await ac18('auth-time', true), 'FAIL');
});

test('AC18 excuses a denied soft relogin', async () => {
  assert.equal(await ac18('unattributed-rotation', true), 'PASS');
});

test('AC18 counts an undenied soft relogin', async () => {
  assert.equal(await ac18('unattributed-rotation', false), 'FAIL');
});

test('report cutover with only a denied soft relogin can pass and write its receipt', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    insertRelogin(subject, 'unattributed-rotation', true);
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC18:relogins').message,
      `no counted Anthropic or Codex relogin events; excused by user denial: #1@${NOW - 9 * DAY}`);
    assert.equal(configRow(subject, 'report.receiptAt'), String(NOW));
  } finally { subject.close(); }
});

test('report cutover names counted relogins when AC18 has no rows', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC18:relogins').message,
      'no counted Anthropic or Codex relogin events');
  } finally { subject.close(); }
});

test('report cutover with a denied hard relogin fails AC18, writes no receipt and clears an earlier one', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("INSERT INTO config (key, value) VALUES ('report.receiptAt', '123')").run();
    db.close();
    insertRelogin(subject, 'login-expiry-jump', true);
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC18:relogins').code, 'relogin-in-window');
    assert.equal(configRow(subject, 'report.receiptAt'), '');
  } finally { subject.close(); }
});

test('an ended, unextended window with nine qualifying switches and only a denied soft relogin reports EXTEND and records extended_at', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true, switches: 9 });
    insertRelogin(subject, 'unattributed-rotation', true);
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'EXTEND');
    assert.equal(lifecycleRow(subject).extended_at, NOW);
  } finally { subject.close(); }
});

test('the same window with a denied hard relogin fails and leaves extended_at unchanged', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true, switches: 9 });
    insertRelogin(subject, 'login-expiry-jump', true);
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'FAIL');
    assert.deepEqual(lifecycleRow(subject), { window_end: NOW - 8 * DAY, extended_at: null });
  } finally { subject.close(); }
});

test('text output includes lifecycle dates and report codes', async () => {
  const subject = fixture();
  try {
    seed(subject, { switches: 9, piDeferred: true, drill: true });
    assert.equal(await runText(subject), 1);
    assert.match(subject.output[0]!, new RegExp(`windowEnd=${new Date(NOW - DAY).toISOString()}`));
    assert.match(subject.output[0]!, new RegExp(`extendedAt=${new Date(NOW).toISOString()}`));
    assert.equal(subject.output.some((line) => line.includes('[insufficient-anthropic-coverage]')), true);
    assert.equal(subject.output.some((line) => line.includes('[codex-deferred]')), true);
  } finally { subject.close(); }
});

test('pre-window and post-window correctness rows do not affect the report', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    const cutoverAt = NOW - 15 * DAY;
    const windowEnd = NOW - 8 * DAY;
    for (const ts of [cutoverAt - 1, windowEnd + 1]) {
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected)
        VALUES (?, 'anthropic', 'outside', 'proactive', 'rolled-back', 0)`).run(ts);
      db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json)
        VALUES (?, 'cutover', 'FAIL', '[]', '["outside"]')`).run(ts);
      db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence)
        VALUES (?, 'anthropic', 'external-login', 'dead', 'dead')`).run(ts);
    }
    db.close();
    assert.equal(await run(subject), 0);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.filter((value: { group: string }) => value.group === 'correctness').every((value: { status: string }) => value.status === 'PASS'), true);
  } finally { subject.close(); }
});

test('post-window automatic switches do not satisfy Anthropic coverage', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true, switches: 9 });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected)
      VALUES (?, 'anthropic', 'outside', 'proactive', 'ok', 0)`).run(NOW - 8 * DAY + 1);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected)
      VALUES (?, 'anthropic', 'before', 'proactive', 'ok', 0)`).run(NOW - 15 * DAY - 1);
    db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected)
      VALUES (?, 'xai', 'other', 'proactive', 'ok', 0)`).run(NOW - 9 * DAY);
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'anthropic:automatic-switches').status, 'EXTEND');
  } finally { subject.close(); }
});

test('only a successful non-injected Codex account change satisfies AC20', async () => {
  const subject = fixture();
  try {
    seed(subject, { drill: true });
    const db = new DatabaseSync(subject.dbPath);
    setPiMigrated(db);
    db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(String(NOW));
    for (const [from, to, outcome, injected] of [
      ['same', 'same', 'ok', 0],
      ['from', 'to', 'ok', 1],
      ['from', 'other', 'failed', 0],
    ]) db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', ?, ?, 'proactive', ?, ?)`).run(NOW - 9 * DAY, from, to, outcome, injected);
    db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'before', 'after', 'proactive', 'ok', 0)`).run(NOW - 15 * DAY - 1);
    db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'after', 'later', 'proactive', 'ok', 0)`).run(NOW - 8 * DAY + 1);
    db.close();
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'codex:L13-switch').code, 'codex-coverage-missing');
  } finally { subject.close(); }
});

test('AC19 includes failed Anthropic rows but not other providers', async () => {
  for (const [provider, outcome, expected] of [
    ['anthropic', 'failed', 'FAIL'],
    ['xai', 'failed', 'PASS'],
  ]) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      const db = new DatabaseSync(subject.dbPath);
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected)
        VALUES (?, ?, 'row', 'proactive', ?, 0)`).run(NOW - 9 * DAY, provider, outcome);
      db.close();
      assert.equal(await run(subject), expected === 'FAIL' ? 1 : 0);
      const report = JSON.parse(subject.output[0]!);
      assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC19:anthropic-switches').status, expected);
    } finally { subject.close(); }
  }
});

test('report cutover is refused while undo is in progress', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    db.prepare("UPDATE lifecycle SET state = 'undoing'").run();
    db.close();
    assert.equal(await run(subject), 3);
    assert.match(subject.output[0]!, /undo-in-progress/);
  } finally { subject.close(); }
});

const CUTOVER_AT = NOW - 15 * DAY;
const WINDOW_END = CUTOVER_AT + 7 * DAY;
const PUBLISHED_KEYS = ['report.receiptAt', 'report.receiptHealthLogId', 'report.receiptDeferred', 'report.lastOutcome', 'cutover.rowFloor'];

function lastOutcome(subject: ReturnType<typeof fixture>): unknown {
  const raw = configRow(subject, 'report.lastOutcome');
  return raw === undefined ? undefined : JSON.parse(raw);
}

function published(subject: ReturnType<typeof fixture>): Record<string, string | undefined> {
  return Object.fromEntries(PUBLISHED_KEYS.map((key) => [key, configRow(subject, key)]));
}

function seedPublished(subject: ReturnType<typeof fixture>): Record<string, string | undefined> {
  const db = new DatabaseSync(subject.dbPath);
  try {
    for (const [key, value] of [['report.receiptAt', '111'], ['report.receiptHealthLogId', '7'], ['report.receiptDeferred', '1'],
      ['report.lastOutcome', '{"earlier":true}'], ['cutover.rowFloor', '5']]) {
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, value);
    }
  } finally { db.close(); }
  return published(subject);
}

function changeDuringDoctor(subject: ReturnType<typeof fixture>, change: (db: DatabaseSync) => void): ReportCutoverCommandDeps['doctor'] {
  const doctor = passingDoctor(subject.dbPath)!;
  return async (config, options) => {
    const db = new DatabaseSync(subject.dbPath);
    try { change(db); } finally { db.close(); }
    return doctor(config, options);
  };
}

test('T4a-1: PASS, EXTEND and FAIL bind lastOutcome to the measured window and split window from receipt failures', async () => {
  const cases: Array<{ name: string; seed: Parameters<typeof seed>[1]; autoAgent: 'PASS' | 'FAIL'; exit: number; outcome: string; windowFailing: string[]; receiptFailing: string[] }> = [
    { name: 'PASS', seed: { piDeferred: true, drill: true }, autoAgent: 'PASS', exit: 0, outcome: 'PASS', windowFailing: [], receiptFailing: [] },
    { name: 'EXTEND', seed: { piDeferred: true, drill: true, switches: 9 }, autoAgent: 'PASS', exit: 1, outcome: 'EXTEND', windowFailing: [], receiptFailing: [] },
    { name: 'window FAIL', seed: { piDeferred: true }, autoAgent: 'PASS', exit: 1, outcome: 'FAIL', windowFailing: ['drill:four-facts'], receiptFailing: [] },
    { name: 'receipt FAIL', seed: { piDeferred: true, drill: true }, autoAgent: 'FAIL', exit: 1, outcome: 'FAIL', windowFailing: [], receiptFailing: ['doctor:auto-agent'] },
  ];
  for (const value of cases) {
    const subject = fixture();
    try {
      seed(subject, value.seed);
      assert.equal(await run(subject, { doctor: passingDoctor(subject.dbPath, { autoAgent: value.autoAgent }) }), value.exit, value.name);
      assert.deepEqual(lastOutcome(subject), {
        lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: WINDOW_END, outcome: value.outcome,
        windowFailing: value.windowFailing, receiptFailing: value.receiptFailing, at: NOW,
      }, value.name);
      assert.equal(configRow(subject, 'cutover.rowFloor'), String(NOW), value.name);
    } finally { subject.close(); }
  }
});

test('T4a-2: a window changed during the doctor await refuses window-changed and publishes nothing', async () => {
  const cases: Array<[string, (db: DatabaseSync) => void, { window_end: number; extended_at: number | null }]> = [
    ['extension', (db) => db.prepare('UPDATE lifecycle SET window_end = ?, extended_at = ?').run(CUTOVER_AT + 14 * DAY, NOW - 1),
      { window_end: CUTOVER_AT + 14 * DAY, extended_at: NOW - 1 }],
    ['moved end', (db) => db.prepare('UPDATE lifecycle SET window_end = ?').run(NOW + 7 * DAY), { window_end: NOW + 7 * DAY, extended_at: null }],
  ];
  for (const [name, change, lifecycle] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      const before = seedPublished(subject);
      assert.equal(await run(subject, { doctor: changeDuringDoctor(subject, change) }), 3, name);
      assert.match(subject.output.join('\n'), /report cutover refused: window-changed/, name);
      assert.deepEqual(published(subject), before, name);
      assert.deepEqual(lifecycleRow(subject), lifecycle, name);
    } finally { subject.close(); }
  }
});

test('T4a-3: a rollback or undo recorded during the doctor await refuses and publishes nothing', async () => {
  const cases: Array<[string, (db: DatabaseSync) => void, RegExp]> = [
    ['rollback', (db) => db.prepare("UPDATE lifecycle SET state = 'rolled-back', undo_began_at = ?, pre_fence_state = 'cutover', rollback_at = ?").run(NOW - 2, NOW - 1),
      /report cutover refused: rollback-recorded/],
    ['undo begun', (db) => db.prepare("UPDATE lifecycle SET state = 'undoing', undo_began_at = ?, pre_fence_state = 'cutover'").run(NOW - 1),
      /report cutover refused: undo-in-progress/],
  ];
  for (const [name, change, refusal] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      const before = seedPublished(subject);
      assert.equal(await run(subject, { doctor: changeDuringDoctor(subject, change) }), 3, name);
      assert.match(subject.output.join('\n'), refusal, name);
      assert.deepEqual(published(subject), before, name);
      assert.deepEqual(lifecycleRow(subject), { window_end: WINDOW_END, extended_at: null }, name);
    } finally { subject.close(); }
  }
});

test('T4a-4: an in-window relogin committed during the doctor await fails AC18 in the published verdict', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const late = changeDuringDoctor(subject, (db) => db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence)
      VALUES (?, 'anthropic', 'external-login', 'sha256:1111111111111111', 'login-expiry-jump')`).run(CUTOVER_AT + DAY));
    assert.equal(await run(subject, { doctor: late }), 1);
    const report = JSON.parse(subject.output[0]!);
    assert.equal(report.rows.find((value: { name: string }) => value.name === 'AC18:relogins').status, 'FAIL');
    assert.deepEqual(lastOutcome(subject), {
      lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: WINDOW_END, outcome: 'FAIL',
      windowFailing: ['AC18:relogins'], receiptFailing: [], at: NOW,
    });
    assert.equal(configRow(subject, 'report.receiptAt'), '');
  } finally { subject.close(); }
});

test('T4a-5: two reports extending the same window at once leave exactly one extension', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true, switches: 9 });
    const doctor = passingDoctor(subject.dbPath)!;
    let release!: () => void;
    const bothWaiting = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    const gated: ReportCutoverCommandDeps['doctor'] = async (config, options) => {
      waiting += 1;
      if (waiting === 2) release();
      await bothWaiting;
      return doctor(config, options);
    };
    const exits = await Promise.all([run(subject, { now: () => NOW, doctor: gated }), run(subject, { now: () => NOW + 1, doctor: gated })]);
    assert.deepEqual([...exits].sort(), [1, 3]);
    assert.equal(subject.output.filter((line) => line === 'report cutover refused: window-changed').length, 1);
    const extended = lifecycleRow(subject);
    assert.equal(extended.window_end, CUTOVER_AT + 14 * DAY);
    assert.equal(extended.extended_at, exits[0] === 1 ? NOW : NOW + 1);
    assert.equal((lastOutcome(subject) as { at: number }).at, extended.extended_at);
  } finally { subject.close(); }
});

test('T4a-6: the extending finalize commits on the store connection of a file-backed store in under a second', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true, switches: 9 });
    const started = performance.now();
    assert.equal(await run(subject), 1);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `finalize took ${elapsed} ms`);
    assert.equal(subject.output.some((line) => /database is locked/.test(line)), false);
    assert.deepEqual(lifecycleRow(subject), { window_end: CUTOVER_AT + 14 * DAY, extended_at: NOW });
    assert.equal((lastOutcome(subject) as { outcome: string }).outcome, 'EXTEND');
    assert.equal(configRow(subject, 'cutover.rowFloor'), String(NOW));
  } finally { subject.close(); }
});

test('T4a-7: the finalize raises cutover.rowFloor to max(now, end + 1) and never lowers it', async () => {
  const cases: Array<[string, number, string | null, number]> = [
    ['ended before the report', WINDOW_END, null, NOW],
    ['report at exactly window_end', NOW, null, NOW + 1],
    ['shorter text floor', WINDOW_END, '5', NOW],
    ['higher floor kept', WINDOW_END, String(NOW + 5 * DAY), NOW + 5 * DAY],
  ];
  for (const [name, windowEnd, priorFloor, expected] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      const db = new DatabaseSync(subject.dbPath);
      db.prepare('UPDATE lifecycle SET cutover_at = ?, window_end = ?').run(windowEnd - 7 * DAY, windowEnd);
      if (priorFloor !== null) db.prepare("INSERT INTO config (key, value) VALUES ('cutover.rowFloor', ?)").run(priorFloor);
      db.close();
      assert.notEqual(await run(subject), 3, name);
      assert.equal(configRow(subject, 'cutover.rowFloor'), String(expected), name);
      assert.equal((lastOutcome(subject) as { end: number }).end, windowEnd, name);
    } finally { subject.close(); }
  }
});

const HOUR = DAY / 24;
const GEN1_START = WINDOW_END + 1;
const GEN1_END = GEN1_START + 7 * DAY;
const NO_ROWS = { switchLog: 0, healthLog: 0, reloginEvents: 0 };
const REPLACED_GEN0 = {
  lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: WINDOW_END, extendedAt: null, drillBeganAt: null, drillDoneAt: null,
  outcome: 'FAIL', windowFailing: ['AC18:relogins'], replacedAt: GEN1_START, note: 'a relogin nobody typed', lastRowIds: NO_ROWS,
};

function remeasure(subject: ReturnType<typeof fixture>, history: unknown = [REPLACED_GEN0], windowEnd = GEN1_END, extendedAt: number | null = null): void {
  const db = new DatabaseSync(subject.dbPath);
  try {
    if (history !== null) {
      db.prepare(`INSERT INTO config (key, value) VALUES ('cutover.remeasures', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(typeof history === 'string' ? history : JSON.stringify(history));
    }
    db.prepare('UPDATE lifecycle SET window_end = ?, extended_at = ?').run(windowEnd, extendedAt);
  } finally { db.close(); }
}

function reportRow(report: { rows: CutoverReportRowJson[] }, name: string): CutoverReportRowJson | undefined {
  return report.rows.find((value) => value.name === name);
}
type CutoverReportRowJson = { group: string; name: string; status: string; code?: string; message: string };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

test('T4b-1..5: a generation-1 report counts only the new window, extends from its start and lists the replaced window as INFO', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    const db = new DatabaseSync(subject.dbPath);
    try {
      const replaced = CUTOVER_AT + DAY;
      db.prepare(`INSERT INTO relogin_events (ts, provider, kind, detail, evidence)
        VALUES (?, 'anthropic', 'external-login', 'sha256:1111111111111111', 'login-expiry-jump')`).run(replaced);
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', 'x', 'failover', 'failed', 0)`).run(replaced);
      db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '["slot-dead"]')`).run(replaced);
      db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(GEN1_START + 1);
    } finally { db.close(); }
    remeasure(subject);
    assert.equal(await run(subject), 1);
    const report = JSON.parse(subject.output[0]!) as { lifecycle: unknown; rows: CutoverReportRowJson[] };
    assert.deepEqual(report.lifecycle, {
      id: 1, state: 'cutover', cutoverAt: CUTOVER_AT, generation: 1, start: GEN1_START, windowEnd: GEN1_START + 14 * DAY, extendedAt: NOW,
    });
    for (const name of ['AC19:anthropic-switches', 'AC21:dead-slots', 'AC18:relogins']) assert.equal(reportRow(report, name)?.status, 'PASS', name);
    assert.deepEqual(reportRow(report, 'AC21:health-log'), { group: 'correctness', name: 'AC21:health-log', status: 'PASS', message: '1 health log row(s) in cutover window' });
    const coverage = reportRow(report, 'anthropic:automatic-switches')!;
    assert.deepEqual([coverage.status, coverage.message.split(' ')[0]], ['EXTEND', '0/10']);
    assert.deepEqual([reportRow(report, 'drill:four-facts')?.status, reportRow(report, 'drill:four-facts')?.code], ['FAIL', 'drill-not-recorded']);
    for (const name of ['codex:L13-switch', 'pi:anthropic', 'pi:openrouter']) assert.equal(reportRow(report, name)?.status, 'DEFERRED', name);
    assert.deepEqual(reportRow(report, 'history:window-0'), {
      group: 'history', name: 'history:window-0', status: 'INFO',
      message: `window 0 ${iso(CUTOVER_AT)} to ${iso(WINDOW_END)}, replaced at ${iso(GEN1_START)}; failing: AC18:relogins`,
    });
    assert.deepEqual(lifecycleRow(subject), { window_end: GEN1_START + 14 * DAY, extended_at: NOW });
    assert.deepEqual(lastOutcome(subject), {
      lifecycleId: 1, generation: 1, start: GEN1_START, end: GEN1_END, outcome: 'EXTEND',
      windowFailing: ['drill:four-facts'], receiptFailing: [], at: NOW,
    });
  } finally { subject.close(); }
});

test('T4b-1: a generation-1 window passes on its own rows, and only a marker bound to generation 1 counts as the undo fact', async () => {
  const cases: Array<[number, number]> = [[1, 0], [0, 1]];
  for (const [markerGeneration, exit] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true });
      remeasure(subject);
      const db = new DatabaseSync(subject.dbPath);
      try {
        db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(GEN1_START + 1);
        for (let index = 0; index < 10; index++) {
          db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`)
            .run(GEN1_START + 2 + index, `g1-${index}`);
        }
      } finally { db.close(); }
      seedDrillAttempt(subject, {
        beganAt: GEN1_START + 1_000, doneAt: GEN1_START + 3_000, markerAt: GEN1_START + 2_000,
        facts: { 'usage-5xx': GEN1_START + 2_000, 'fail-step-8': GEN1_START + 2_000, 'breaker-rows': GEN1_START + 2_000 },
        marker: (id, ts) => `${id}:${markerGeneration}:attempt-1:${ts}`,
      });
      assert.equal(await run(subject), exit, `marker generation ${markerGeneration}`);
      const report = JSON.parse(subject.output[0]!) as { ok: boolean; rows: CutoverReportRowJson[] };
      assert.equal(reportRow(report, 'history:window-0')?.status, 'INFO');
      const drill = reportRow(report, 'drill:four-facts')!;
      if (markerGeneration === 1) {
        assert.equal(report.ok, true);
        assert.equal(drill.status, 'PASS');
      } else {
        assert.deepEqual([drill.status, drill.message], ['FAIL', 'missing fire-drill facts: undo-dry-run']);
      }
    } finally { subject.close(); }
  }
});

test('T4b: the text header prints the generation and its start', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true });
    remeasure(subject);
    assert.equal(await runText(subject), 1);
    assert.match(subject.output[0]!, new RegExp(`^lifecycle cutoverAt=${iso(CUTOVER_AT)} generation=1 start=${iso(GEN1_START)} windowEnd=`));
    assert.equal(subject.output.some((line) => line.startsWith('INFO history history:window-0: window 0 ')), true);
  } finally { subject.close(); }
});

test('T4b-6/7: a history the lifecycle row does not support refuses window-state-invalid and publishes nothing', async () => {
  const cases: Array<[string, unknown, number?, (number | null)?]> = [
    ['a generation out of order', [{ ...REPLACED_GEN0, generation: 1 }]],
    ['a generation-0 start that is not cutover_at', [{ ...REPLACED_GEN0, start: CUTOVER_AT - 3 * DAY, end: CUTOVER_AT + 4 * DAY, replacedAt: CUTOVER_AT + 4 * DAY + 1 }], CUTOVER_AT + 11 * DAY + 1],
    ['an end before its start', [{ ...REPLACED_GEN0, end: CUTOVER_AT - 1 }]],
    ['a replacement before the end', [{ ...REPLACED_GEN0, replacedAt: WINDOW_END - 1 }], WINDOW_END - 1 + 7 * DAY],
    ['two entries', [REPLACED_GEN0, { ...REPLACED_GEN0, generation: 1, start: GEN1_START, end: GEN1_END, replacedAt: GEN1_END + 1 }], GEN1_END + 1 + 7 * DAY],
    ['a replacement at the end of the window it replaces', [{ ...REPLACED_GEN0, replacedAt: WINDOW_END }], WINDOW_END + 7 * DAY],
    ['a zero-width replaced window', [{ ...REPLACED_GEN0, end: CUTOVER_AT, replacedAt: CUTOVER_AT }], WINDOW_END],
    ['a replaced window 1 ms wide', [{ ...REPLACED_GEN0, end: CUTOVER_AT + 1, replacedAt: CUTOVER_AT + 2 }], CUTOVER_AT + 2 + 7 * DAY],
    ['another lifecycle\'s end before its start', [{ ...REPLACED_GEN0, lifecycleId: 2, end: CUTOVER_AT - 1 }], WINDOW_END],
    ['another lifecycle\'s replacement at its end', [{ ...REPLACED_GEN0, lifecycleId: 2, replacedAt: WINDOW_END }], WINDOW_END],
    ['a current window of 9 days', [REPLACED_GEN0], GEN1_START + 9 * DAY],
    ['a generation-0 window of 9 days', null, CUTOVER_AT + 9 * DAY],
    ['14 days without an extension', [REPLACED_GEN0], GEN1_START + 14 * DAY],
    ['7 days marked extended', [REPLACED_GEN0], GEN1_END, NOW - 1],
    ['malformed JSON', '[{"generation":'],
    ['an object, not an array', { ...REPLACED_GEN0 }],
    ['an entry that is not an object', [7]],
    ['a bound that is not a number', [{ ...REPLACED_GEN0, end: String(WINDOW_END) }]],
    ['an entry with no lifecycle id', [{ ...REPLACED_GEN0, lifecycleId: undefined }]],
    ['failing names that are not strings', [{ ...REPLACED_GEN0, windowFailing: [1] }]],
    ['an entry with no row ids', [{ ...REPLACED_GEN0, lastRowIds: undefined }]],
    ['row ids that are not an object', [{ ...REPLACED_GEN0, lastRowIds: 7 }]],
    ['row ids as an array', [{ ...REPLACED_GEN0, lastRowIds: [0, 0, 0] }]],
    ['row ids missing a table', [{ ...REPLACED_GEN0, lastRowIds: { switchLog: 0, healthLog: 0 } }]],
    ['a negative row id', [{ ...REPLACED_GEN0, lastRowIds: { ...NO_ROWS, healthLog: -1 } }]],
    ['a fractional row id', [{ ...REPLACED_GEN0, lastRowIds: { ...NO_ROWS, switchLog: 1.5 } }]],
    ['a row id as a string', [{ ...REPLACED_GEN0, lastRowIds: { ...NO_ROWS, reloginEvents: '0' } }]],
    ['another lifecycle\'s entry with no row ids', [{ ...REPLACED_GEN0, lifecycleId: 2, lastRowIds: undefined }], WINDOW_END],
  ];
  for (const [name, history, windowEnd = GEN1_END, extendedAt = null] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      remeasure(subject, history, windowEnd, extendedAt);
      const before = seedPublished(subject);
      assert.equal(await run(subject), 3, name);
      assert.deepEqual(subject.output, ['report cutover refused: window-state-invalid'], name);
      assert.deepEqual(published(subject), before, name);
      assert.deepEqual(lifecycleRow(subject), { window_end: windowEnd, extended_at: extendedAt }, name);
    } finally { subject.close(); }
  }
});

test('Sol P1-2: a switch committed at the replaced window\'s end never counts for the next generation', async () => {
  const cases: Array<[string, number, number]> = [
    ['a replacement recorded at that end', WINDOW_END, 3],
    ['a replacement 1 ms after that end', WINDOW_END + 1, 1],
  ];
  for (const [name, replacedAt, exit] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, switches: 0 });
      const db = new DatabaseSync(subject.dbPath);
      try {
        const insertSwitch = db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`);
        insertSwitch.run(WINDOW_END, 'g0-end');
        db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(replacedAt + 1);
        for (let index = 0; index < 9; index++) insertSwitch.run(replacedAt + 2 + index, `g1-${index}`);
      } finally { db.close(); }
      seedDrillAttempt(subject, {
        beganAt: replacedAt + 1_000, doneAt: replacedAt + 3_000, markerAt: replacedAt + 2_000,
        facts: { 'usage-5xx': replacedAt + 2_000, 'fail-step-8': replacedAt + 2_000, 'breaker-rows': replacedAt + 2_000 },
        marker: (id, ts) => `${id}:1:attempt-1:${ts}`,
      });
      remeasure(subject, [{ ...REPLACED_GEN0, replacedAt }], replacedAt + 7 * DAY);
      const before = seedPublished(subject);
      assert.equal(await run(subject), exit, name);
      if (exit === 3) {
        assert.deepEqual(subject.output, ['report cutover refused: window-state-invalid'], name);
        assert.deepEqual(published(subject), before, name);
      } else {
        const report = JSON.parse(subject.output[0]!) as { rows: CutoverReportRowJson[] };
        assert.match(reportRow(report, 'anthropic:automatic-switches')!.message, /^9\/10 /, name);
      }
    } finally { subject.close(); }
  }
});

function lastRowIds(db: DatabaseSync): typeof NO_ROWS {
  const last = (table: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
  return { switchLog: last('switch_log'), healthLog: last('health_log'), reloginEvents: last('relogin_events') };
}

/** Generation 1 passes on rows committed after the replacement alone: a health row, ten automatic switches and a done drill. */
function seedGeneration1(subject: ReturnType<typeof fixture>, rowsBefore: (db: DatabaseSync) => void, rowsAfter: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(subject.dbPath);
  let fence: typeof NO_ROWS;
  try {
    db.prepare(`INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', '1')`).run();
    rowsBefore(db);
    fence = lastRowIds(db);
    const insertHealth = db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`);
    insertHealth.run(GEN1_START + 1);
    insertHealth.run(NOW - 2 * HOUR);
    for (let index = 0; index < 10; index++) {
      db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`)
        .run(GEN1_START + 2 + index, `g1-${index}`);
    }
    rowsAfter(db);
  } finally { db.close(); }
  seedDrillAttempt(subject, {
    beganAt: GEN1_START + 1_000, doneAt: GEN1_START + 3_000, markerAt: GEN1_START + 2_000,
    facts: { 'usage-5xx': GEN1_START + 2_000, 'fail-step-8': GEN1_START + 2_000, 'breaker-rows': GEN1_START + 2_000 },
    marker: (id, ts) => `${id}:1:attempt-1:${ts}`,
  });
  remeasure(subject, [{ ...REPLACED_GEN0, lastRowIds: fence }]);
}

test('Sol P1: a row committed before the replacement never counts for generation 1, whatever its ts; committed after, it counts', async () => {
  const at = GEN1_START + DAY;
  const insert = (statement: string, ...values: Array<string | number>) => (db: DatabaseSync) => { db.prepare(statement).run(...values); };
  const health = (ts: number, overall: string, deadSlots: string) => insert(
    `INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', ?, '[]', ?)`, ts, overall, deadSlots);
  const anthropicSwitch = (outcome: string, injected: number) => insert(
    `INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail) VALUES (?, 'anthropic', 'x', 'proactive', ?, ?, 'pre-replacement')`,
    at, outcome, injected);
  const cases: Array<[string, (db: DatabaseSync) => void, string, [string, RegExp], [string, RegExp]]> = [
    ['a failed Anthropic switch', anthropicSwitch('failed', 0), 'AC19:anthropic-switches', ['PASS', /^no /], ['FAIL', /failed#/]],
    ['an automatic Anthropic switch', anthropicSwitch('ok', 0), 'anthropic:automatic-switches', ['PASS', /^10 /], ['PASS', /^11 /]],
    ['an injected switch', anthropicSwitch('ok', 1), 'injected:switches', ['PASS', /^(?!.*pre-replacement)/], ['PASS', /pre-replacement/]],
    ['a Codex switch', insert(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, injected)
      VALUES (?, 'openai-codex', 'a', 'b', 'proactive', 'ok', 0)`, at), 'codex:L13-switch', ['DEFERRED', /deferred/], ['PASS', /recorded/]],
    ['a health row', health(at, 'PASS', '[]'), 'AC21:health-log', ['PASS', /^1 /], ['PASS', /^2 /]],
    ['a health row naming a dead slot', health(at, 'PASS', '["slot-x"]'), 'AC21:dead-slots', ['PASS', /^no /], ['FAIL', /slot-x/]],
    ['a FAIL after the last PASS of the final 24 hours', health(NOW - HOUR, 'FAIL', '[]'), 'health:final-24h', ['PASS', /^no /], ['FAIL', /follows/]],
    ['an Anthropic relogin', insert(`INSERT INTO relogin_events (ts, provider, account_id, kind) VALUES (?, 'anthropic', 'x', 'external-login')`, at),
      'AC18:relogins', ['PASS', /^no /], ['FAIL', /external-login/]],
  ];
  for (const [name, row, check, fenced, counted] of cases) {
    for (const committed of ['before', 'after'] as const) {
      const subject = fixture();
      try {
        seed(subject, { piDeferred: true, switches: 0 });
        seedGeneration1(subject, committed === 'before' ? row : () => {}, committed === 'after' ? row : () => {});
        const exit = await run(subject);
        const shown = reportRow(JSON.parse(subject.output[0]!), check)!;
        const [status, message] = committed === 'before' ? fenced : counted;
        assert.equal(shown.status, status, `${name} committed ${committed}: ${shown.message}`);
        assert.match(shown.message, message, `${name} committed ${committed}`);
        if (committed === 'before') assert.equal(exit, 0, `${name}: ${subject.output.join('\n')}`);
      } finally { subject.close(); }
    }
  }
});

test('Sol P1: drill facts committed before the replacement never complete a generation-1 drill, even under a binding older than them', async () => {
  for (const committed of ['before', 'after'] as const) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, switches: 0 });
      const drill = () => seedDrillAttempt(subject, {
        beganAt: GEN1_START + 1_000, doneAt: GEN1_START + 3_000, markerAt: GEN1_START + 2_000,
        facts: { 'usage-5xx': GEN1_START + 2_000, 'fail-step-8': GEN1_START + 2_000, 'breaker-rows': GEN1_START + 2_000 },
        marker: (id, ts) => `${id}:1:attempt-1:${ts}`,
      });
      if (committed === 'before') drill();
      const db = new DatabaseSync(subject.dbPath);
      let fence: typeof NO_ROWS;
      try {
        fence = lastRowIds(db);
        db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(GEN1_START + 1);
        for (let index = 0; index < 10; index++) {
          db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`)
            .run(GEN1_START + 2 + index, `g1-${index}`);
        }
      } finally { db.close(); }
      if (committed === 'after') drill();
      remeasure(subject, [{ ...REPLACED_GEN0, lastRowIds: fence }]);
      assert.equal(await run(subject), committed === 'before' ? 1 : 0, subject.output.join('\n'));
      const shown = reportRow(JSON.parse(subject.output[0]!), 'drill:four-facts')!;
      assert.deepEqual([shown.status, shown.code], committed === 'before' ? ['FAIL', 'drill-rows-missing'] : ['PASS', undefined], committed);
    } finally { subject.close(); }
  }
});

test('T4b: history entries of another lifecycle leave this one at generation 0', async () => {
  const subject = fixture();
  try {
    seed(subject, { piDeferred: true, drill: true });
    remeasure(subject, [{ ...REPLACED_GEN0, lifecycleId: 2 }], WINDOW_END);
    assert.equal(await run(subject), 0);
    assert.equal(reportRow(JSON.parse(subject.output[0]!), 'history:window-0'), undefined);
    assert.deepEqual(lastOutcome(subject), {
      lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: WINDOW_END, outcome: 'PASS', windowFailing: [], receiptFailing: [], at: NOW,
    });
  } finally { subject.close(); }
});

test('T4b: a history changed during the doctor await refuses and publishes nothing, even with the row unchanged', async () => {
  const sameStart = [{ ...REPLACED_GEN0, end: CUTOVER_AT, replacedAt: CUTOVER_AT }];
  const cases: Array<[string, string, string]> = [
    ['a zero-width replacement that keeps the start and end', JSON.stringify(sameStart), 'window-state-invalid'],
    ['an unreadable history', '{', 'window-state-invalid'],
  ];
  for (const [name, history, code] of cases) {
    const subject = fixture();
    try {
      seed(subject, { piDeferred: true, drill: true });
      const before = seedPublished(subject);
      const doctor = changeDuringDoctor(subject, (db) => db.prepare(`INSERT INTO config (key, value) VALUES ('cutover.remeasures', ?)`).run(history));
      assert.equal(await run(subject, { doctor }), 3, name);
      assert.match(subject.output.join('\n'), new RegExp(`report cutover refused: ${code}`), name);
      assert.deepEqual(published(subject), before, name);
      assert.deepEqual(lifecycleRow(subject), { window_end: WINDOW_END, extended_at: null }, name);
    } finally { subject.close(); }
  }
});
