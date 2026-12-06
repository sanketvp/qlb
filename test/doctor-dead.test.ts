import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { appendHealthLog, listHealthLog } from '../src/health-log';
import { listReloginEvents, recordRelogin, reloginsInWindow } from '../src/relogin';
import { autoBreakerCheck } from '../src/checks/auto-breaker';
import { claudeActiveCheck } from '../src/checks/claude-active';
import { claudeOauthClientCheck } from '../src/checks/claude-oauth-client';
import { claudeSlotsCheck } from '../src/checks/claude-slots';
import { codexSlotsCheck } from '../src/checks/codex-slots';
import { LIFECYCLE_STATES, lifecyclePhase, lifecyclePhaseCheck } from '../src/checks/lifecycle-phase';
import { relogin7dCheck } from '../src/checks/relogin-7d';
import { openStore } from '../src/store';

const support = join(__dirname, '..', '..', 'test-support');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildV4Store } = require(join(support, 'v4-fixture.cjs')) as {
  buildV4Store: (path: string) => string;
};

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-dead-'));
  const dbPath = join(home, 'qlb.db');
  const store = openStore(dbPath);
  store.close();
  return dbPath;
}

function write(dbPath: string, sql: string, ...args: unknown[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(sql).run(...(args as never[]));
  } finally {
    db.close();
  }
}

describe('A7 doctor health primitives', () => {
  it('reports dead Claude and Codex slots without treating the other provider as dead', () => {
    const dbPath = fixture();
    // These rows intentionally contain no credentials.
    write(dbPath, "INSERT INTO claude_slots (account_id, config_json, dead, dead_reason, added_at) VALUES (?, '{}', 1, 'invalid_grant', ?)", 'claude-dead', Date.now());
    write(dbPath, 'INSERT INTO codex_slots (account_id, chatgpt_user_id, chatgpt_account_id, dead, dead_reason, added_at) VALUES (?, ?, ?, 0, NULL, ?)', 'codex-live', 'user', 'account', Date.now());

    const claude = claudeSlotsCheck(dbPath, 'cutover');
    const codex = codexSlotsCheck(dbPath, 'cutover');
    assert.equal(claude.level, 'FAIL');
    assert.deepEqual(claude.detail, [{ accountId: 'claude-dead', reason: 'invalid_grant' }]);
    assert.equal(codex.level, 'PASS');
  });

  it('fails a dead slot before cutover and keeps relogin not applicable there', () => {
    const dbPath = fixture();
    write(dbPath, "INSERT INTO claude_slots (account_id, config_json, dead, added_at) VALUES (?, '{}', 1, ?)", 'claude-dead', Date.now());

    assert.equal(claudeSlotsCheck(dbPath, 'pre-cutover').level, 'FAIL');
    assert.equal(relogin7dCheck(dbPath, 'pre-cutover').level, 'N/A');
  });

  it('reports the phase-aware Claude active login without reading credentials', () => {
    const dbPath = fixture();
    const since = Date.UTC(2026, 0, 2, 3, 4, 5);

    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'N/A', message: 'no Claude slots exist',
    });

    write(dbPath, "INSERT INTO claude_slots (account_id, email, config_json, dead, added_at) VALUES (?, ?, '{}', 0, ?)", 'live', 'live@example.com', since);
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'FAIL', message: 'active Claude login is unset',
    });

    write(dbPath, "INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('anthropic', ?, ?, 'test')", 'missing', since);
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'FAIL', message: 'active Claude login names a missing slot',
    });

    write(dbPath, "UPDATE active_login SET account_id = NULL WHERE provider = 'anthropic'");
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'FAIL', message: 'active Claude login is unset',
    });

    write(dbPath, "UPDATE active_login SET account_id = 'live' WHERE provider = 'anthropic'");
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'PASS', message: 'active: live@example.com since 2026-01-02T03:04:05.000Z',
    });
    for (const state of LIFECYCLE_STATES) {
      assert.equal(
        claudeActiveCheck(dbPath, state).level,
        ['cutting-over', 'cutover', 'retired'].includes(state) ? 'PASS' : 'N/A',
        state,
      );
    }

    for (const status of ['token-expired', 'relogin-needed']) {
      write(dbPath, `INSERT INTO usage_polls (provider, account_id, last_status, consecutive_failures)
        VALUES ('anthropic', 'live', ?, 0)
        ON CONFLICT(provider, account_id) DO UPDATE SET last_status = excluded.last_status`, status);
      assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
        name: 'claude:active', level: 'WARN', message: `active Claude login requires re-login: ${status}; log in to Claude Code as that account, then qlb claude add --replace live; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command`,
      });
    }

    write(dbPath, "UPDATE usage_polls SET last_status = 'ok' WHERE provider = 'anthropic' AND account_id = 'live'");
    write(dbPath, "UPDATE claude_slots SET dead = 1 WHERE account_id = 'live'");
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'FAIL', message: 'active Claude login names a dead or archived slot',
    });

    write(dbPath, "UPDATE claude_slots SET dead = 0, archived_at = ? WHERE account_id = 'live'", since);
    assert.deepEqual(claudeActiveCheck(dbPath, 'cutover'), {
      name: 'claude:active', level: 'FAIL', message: 'active Claude login names a dead or archived slot',
    });
  });

  it('fails closed for unknown lifecycle states and preserves valid-state behavior', () => {
    const unknownDbPath = fixture();
    write(unknownDbPath, "INSERT INTO lifecycle (state, began_at) VALUES ('cutvoer', ?)", Date.now());
    const unknownPhase = lifecyclePhase(unknownDbPath);
    assert.deepEqual(lifecyclePhaseCheck(unknownPhase), {
      name: 'lifecycle:phase',
      level: 'FAIL',
      message: 'unknown lifecycle state: cutvoer',
    });
    assert.deepEqual(
      [claudeActiveCheck(unknownDbPath, unknownPhase.phase), claudeSlotsCheck(unknownDbPath, unknownPhase.phase), relogin7dCheck(unknownDbPath, unknownPhase.phase)],
      [
        { name: 'claude:active', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' },
        { name: 'claude:slots', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' },
        { name: 'relogin:7d', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' },
      ],
    );

    const unprintableDbPath = fixture();
    write(unprintableDbPath, "INSERT INTO lifecycle (state, began_at) VALUES (?, ?)", 'not printable!', Date.now());
    assert.deepEqual(lifecyclePhaseCheck(lifecyclePhase(unprintableDbPath)), {
      name: 'lifecycle:phase',
      level: 'FAIL',
      message: 'unknown lifecycle state: <unprintable>',
    });
    assert.deepEqual(claudeActiveCheck(unprintableDbPath, lifecyclePhase(unprintableDbPath).phase), {
      name: 'claude:active',
      level: 'WARN',
      message: 'cannot evaluate: unknown lifecycle state',
    });

    for (const state of LIFECYCLE_STATES) {
      const dbPath = fixture();
      write(dbPath, 'INSERT INTO lifecycle (state, began_at) VALUES (?, ?)', state, Date.now());
      const phase = lifecyclePhase(dbPath);
      assert.equal(lifecyclePhaseCheck(phase).level, 'PASS');
      const dependentLevel = ['cutting-over', 'cutover', 'retired'].includes(state) ? 'PASS' : 'N/A';
      assert.equal(claudeActiveCheck(dbPath, phase.phase).level, 'N/A', state);
      assert.equal(claudeSlotsCheck(dbPath, phase.phase).level, dependentLevel, state);
      assert.equal(relogin7dCheck(dbPath, phase.phase).level, dependentLevel, state);
    }
  });

  it('converts missing database failures into safe health rows', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-doctor-missing-')), 'missing.db');
    assert.doesNotThrow(() => {
      const results = [
        claudeActiveCheck(dbPath, 'cutover'),
        claudeSlotsCheck(dbPath, 'cutover'),
        codexSlotsCheck(dbPath, 'cutover'),
        claudeOauthClientCheck(dbPath),
        autoBreakerCheck(dbPath, 'anthropic'),
        lifecyclePhaseCheck(lifecyclePhase(dbPath)),
        relogin7dCheck(dbPath, 'cutover'),
      ];
      assert.deepEqual(results.map((result) => result.level), ['FAIL', 'FAIL', 'FAIL', 'WARN', 'WARN', 'WARN', 'FAIL']);
    });
  });

  it('converts absent v5 tables and invalid relogin windows into FAIL rows', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-doctor-old-schema-')), 'qlb.db');
    const db = new DatabaseSync(dbPath);
    db.close();

    assert.doesNotThrow(() => assert.equal(claudeSlotsCheck(dbPath, 'cutover').level, 'FAIL'));
    assert.doesNotThrow(() => assert.equal(lifecyclePhaseCheck(lifecyclePhase(dbPath)).level, 'WARN'));
    assert.doesNotThrow(() => assert.deepEqual(relogin7dCheck(dbPath, 'cutover', Number.NaN), {
      name: 'relogin:7d',
      level: 'FAIL',
      message: 'check failed: invalid relogin window',
    }));
  });

  it('runs every A7 check in doctor rather than synthesizing a host placeholder', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-runtime-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.setConfig('auto.anthropic.suspendedUntil', String(Date.now() + 60_000));
    recordRelogin(store, { ts: Date.now(), provider: 'anthropic', accountId: 'claude-dead', kind: 'healed' });
    store.close();
    write(config.dbPath, "INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", Date.now());
    write(config.dbPath, "INSERT INTO claude_slots (account_id, config_json, dead, dead_reason, added_at) VALUES (?, '{}', 1, 'invalid_grant', ?)", 'claude-dead', Date.now());

    const report = await doctorQlb(config, { command: () => '', hostCommand: () => '' });
    const a7Rows = ['auto:anthropic:breaker', 'claude:active', 'claude:oauth-client', 'claude:slots', 'codex:slots', 'lifecycle:phase', 'relogin:7d']
      .map((name) => report.checks.find((check) => check.name === name));
    assert.ok(a7Rows.every((check) => check != null));
    assert.ok(a7Rows.every((check) => check?.message !== 'not applicable on this host'));
    assert.equal(report.checks.find((check) => check.name === 'auto:anthropic:breaker')?.level, 'FAIL');
    assert.equal(report.checks.find((check) => check.name === 'claude:slots')?.level, 'FAIL');
    assert.equal(report.checks.find((check) => check.name === 'relogin:7d')?.level, 'FAIL');

    const healthyHome = mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-healthy-'));
    const healthyConfig = defaultConfig(healthyHome);
    const healthyStore = openStore(healthyConfig.dbPath);
    healthyStore.close();
    write(healthyConfig.dbPath, "INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", Date.now());
    const healthy = await doctorQlb(healthyConfig, { command: () => '', hostCommand: () => '' });
    for (const name of ['auto:anthropic:breaker', 'claude:oauth-client', 'claude:slots', 'codex:slots', 'lifecycle:phase', 'relogin:7d']) {
      const check = healthy.checks.find((row) => row.name === name);
      assert.equal(check?.level, 'PASS');
      assert.notEqual(check?.message, 'not applicable on this host');
    }
    assert.deepEqual(healthy.checks.find((row) => row.name === 'claude:active'), {
      name: 'claude:active', level: 'N/A', message: 'no Claude slots exist',
    });
  });

  it('uses one lifecycle read so every A7 row has a consistent phase', async () => {
    const config = defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-one-phase-read-')));
    const store = openStore(config.dbPath);
    store.close();
    let reads = 0;

    const report = await doctorQlb(config, {
      command: () => '',
      hostCommand: () => '',
      readLifecyclePhase: () => {
        reads += 1;
        return reads === 1
          ? { available: true, phase: 'pre-cutover' as const }
          : { available: true, phase: 'cutover' as const };
      },
    });

    assert.equal(reads, 1);
    assert.equal(report.checks.find((row) => row.name === 'lifecycle:phase')?.message, 'phase=pre-cutover');
    assert.deepEqual(
      ['claude:active', 'claude:slots', 'codex:slots', 'relogin:7d'].map((name) => report.checks.find((row) => row.name === name)?.level),
      ['N/A', 'N/A', 'N/A', 'N/A'],
    );
  });

  it('never writes to the store: no relogin scrub, no migration, lifecycle rows WARN when unavailable', async () => {
    const config = defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-readonly-')));
    const store = openStore(config.dbPath);
    store.close();
    write(config.dbPath, "INSERT INTO relogin_events (ts, provider, kind, detail, evidence) VALUES (?, 'anthropic', 'external-login', 'raw note', 'junk')", Date.now());
    write(config.dbPath, "DELETE FROM config WHERE key = 'relogin.scrubbedAt'");
    const read = () => {
      const db = new DatabaseSync(config.dbPath, { readOnly: true });
      try {
        return {
          rows: db.prepare('SELECT detail, evidence FROM relogin_events').all().map((row) => ({ ...row })),
          scrubbed: db.prepare("SELECT value FROM config WHERE key = 'relogin.scrubbedAt'").get() ?? null,
        };
      } finally { db.close(); }
    };
    const before = read();

    await doctorQlb(config, { command: () => '', hostCommand: () => '' });

    assert.deepEqual(read(), before);
    assert.deepEqual(before.rows, [{ detail: 'raw note', evidence: 'junk' }]);

    const missing = await doctorQlb(defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-readonly-missing-'))),
      { command: () => '', hostCommand: () => '' });
    for (const name of ['lifecycle:window', 'lifecycle:drill']) {
      assert.equal(missing.checks.find((row) => row.name === name)?.level, 'WARN');
    }
  });

  it('reports all A7 checks as WARN when the store is missing or real v4', async () => {
    const a7Names = ['auto:anthropic:breaker', 'claude:active', 'claude:oauth-client', 'claude:slots', 'codex:slots', 'lifecycle:phase', 'relogin:7d'];
    for (const makeConfig of [
      () => defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-missing-'))),
      () => {
        const config = defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-a7-v4-')));
        buildV4Store(config.dbPath);
        return config;
      },
    ]) {
      // A signed helper stand-in keeps keychain:helper at WARN (matrix not run), so only A7 rows drive overall.
      const report = await doctorQlb(makeConfig(), {
        command: () => '',
        hostCommand: () => '',
        helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'binary-hash', identityHash: 'identity-hash' }),
      });
      assert.equal(report.overall, 'WARN');
      assert.equal(
        report.checks.find((row) => row.name === 'auto:anthropic:breaker')?.message,
        'store not initialised / not yet v5; automatic anthropic breaker cannot be evaluated',
      );
      assert.equal(
        report.checks.find((row) => row.name === 'claude:oauth-client')?.message,
        'store not initialised / not yet v5; Claude OAuth client cannot be evaluated',
      );
      assert.deepEqual(
        a7Names.map((name) => report.checks.find((row) => row.name === name)?.level),
        ['WARN', 'WARN', 'WARN', 'WARN', 'WARN', 'WARN', 'WARN'],
      );
    }
  });

  it('waits for a brief writer lock before appending the health snapshot', { timeout: 10_000 }, async () => {
    const dbPath = fixture();
    const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('ready\\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 150);
    `, dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve());
      holder.once('error', reject);
      holder.once('exit', (code) => reject(new Error(`lock holder exited early: ${code}`)));
    });
    appendHealthLog(dbPath, { phase: 'cutover', overall: 'PASS', failing: [], deadSlots: [] });
    await new Promise<void>((resolve, reject) => holder.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`lock holder exit: ${code}`))));
    assert.equal(listHealthLog(dbPath).length, 1);
  });

  it('stores S65 classes in evidence and codes or fingerprints in detail without raw text', () => {
    const dbPath = fixture();
    const store = openStore(dbPath);
    store.recordRelogin({
      ts: 1_000,
      provider: 'anthropic',
      accountId: 'claude-dead',
      kind: 'external-login',
      detail: 'dead',
      evidence: 'unattributed-rotation',
    });
    recordRelogin(store, {
      ts: 2_000,
      provider: 'anthropic',
      accountId: 'claude-dead',
      kind: 'healed',
      detail: 'refresh_token=r-xyz',
    });
    assert.throws(
      () => store.recordRelogin({ provider: 'anthropic', kind: 'dead', evidence: 'client_secret=abc' }),
      /invalid relogin evidence class/,
    );
    assert.throws(
      () => store.recordRelogin({ provider: 'anthropic', kind: 'dead', detail: 'raw detail' }),
      /invalid relogin detail/,
    );
    store.close();

    const events = listReloginEvents(dbPath);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.detail, 'dead');
    assert.equal(events[0]?.evidence, 'unattributed-rotation');
    assert.match(events[1]?.detail ?? '', /^sha256:[0-9a-f]{16}$/);
    assert.equal(events[1]?.evidence, null);
    assert.doesNotMatch(JSON.stringify(events), /refresh_token=r-xyz/);
    assert.deepEqual(reloginsInWindow(dbPath, { start: 1_500, end: 2_500 }).map((event) => event.kind), ['healed']);
    const active = relogin7dCheck(dbPath, 'cutover', 1_500, 1_000);
    assert.equal(active.level, 'FAIL');
  });

  describe('S65 relogin rule (TC-13)', () => {
    function relogin(evidence: string, denied: boolean): string {
      const dbPath = fixture();
      const now = Date.now();
      write(dbPath, `INSERT INTO relogin_events (ts, provider, kind, detail, evidence, user_denied_at)
        VALUES (?, 'anthropic', 'external-login', 'sha256:1111111111111111', ?, ?)`, now - 1_000, evidence, denied ? now - 500 : null);
      return dbPath;
    }

    it('relogin:7d counts a denied hard relogin', () => {
      assert.equal(relogin7dCheck(relogin('login-expiry-jump', true), 'cutover').level, 'FAIL');
      assert.equal(relogin7dCheck(relogin('auth-time', true), 'cutover').level, 'FAIL');
    });

    it('relogin:7d excuses a denied soft relogin', () => {
      const dbPath = fixture();
      write(dbPath, `INSERT INTO relogin_events (ts, provider, kind, detail, evidence, user_denied_at)
        VALUES (9_000, 'anthropic', 'external-login', 'sha256:1111111111111111', 'unattributed-rotation', 9_500)`);
      const result = relogin7dCheck(dbPath, 'cutover', 10_000);
      assert.equal(result.level, 'PASS');
      assert.equal(result.message, 'no counted relogin events in the last 7 days; excused by user denial: #1@9000');
    });

    it('relogin:7d names counted relogins when its window is empty', () => {
      const result = relogin7dCheck(fixture(), 'cutover', 10_000);
      assert.equal(result.level, 'PASS');
      assert.equal(result.message, 'no counted relogin events in the last 7 days');
    });

    it('relogin:7d counts an undenied soft relogin', () => {
      assert.equal(relogin7dCheck(relogin('unattributed-rotation', false), 'cutover').level, 'FAIL');
    });
  });

  it('treats a healed relogin inside the window as unhealthy', () => {
    const dbPath = fixture();
    const store = openStore(dbPath);
    recordRelogin(store, { ts: 1_000, provider: 'anthropic', accountId: 'claude-dead', kind: 'dead' });
    recordRelogin(store, { ts: 3_000, provider: 'anthropic', accountId: 'claude-dead', kind: 'healed' });
    store.close();

    const result = relogin7dCheck(dbPath, 'cutover', 3_500, 1_000);
    assert.equal(result.level, 'FAIL');
    assert.deepEqual(result.detail, [{ id: 2, ts: 3_000, provider: 'anthropic', accountId: 'claude-dead', kind: 'healed' }]);
  });

  it('reports an open breaker and systemic OAuth client failure without dead-slot verdicts', () => {
    const dbPath = fixture();
    const now = 10_000;
    const store = openStore(dbPath);
    store.setConfig('auto.anthropic.suspendedUntil', String(now + 1));
    store.close();
    write(dbPath, 'INSERT INTO usage_polls (provider, account_id, last_status) VALUES (?, ?, ?)', 'anthropic', 'claude-live', 'invalid_client');

    assert.equal(autoBreakerCheck(dbPath, 'anthropic', now).level, 'FAIL');
    assert.equal(claudeOauthClientCheck(dbPath).level, 'WARN');
    assert.equal(claudeSlotsCheck(dbPath, 'cutover').level, 'PASS');
  });

  it('reads the open lifecycle phase and appends a redacted authoritative health snapshot', () => {
    const dbPath = fixture();
    write(dbPath, "INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", 1_000);

    assert.equal(lifecyclePhaseCheck(lifecyclePhase(dbPath), 'cutover').level, 'PASS');
    assert.equal(lifecyclePhaseCheck(lifecyclePhase(dbPath), 'retired').level, 'FAIL');
    appendHealthLog(dbPath, {
      ts: 2_000,
      phase: 'cutover',
      overall: 'FAIL',
      failing: [{ name: 'claude:slots', message: 'Bearer abcdefghijklmnopqrstuvwxyz123456' }],
      deadSlots: [{ provider: 'anthropic', accountId: 'claude-dead', lineagePrefix: 'abcd1234' }],
      releaseSha: 'fixture',
    });
    const [row] = listHealthLog(dbPath);
    assert.equal(row?.overall, 'FAIL');
    assert.match(row?.failingJson ?? '', /\[redacted\]/);
    assert.deepEqual(JSON.parse(row?.deadSlotsJson ?? '[]'), [{ provider: 'anthropic', accountId: 'claude-dead', lineagePrefix: 'abcd1234' }]);
  });
});
