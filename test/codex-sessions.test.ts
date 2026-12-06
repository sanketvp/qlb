import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { constants as fsConstants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeCodexSwitchJournal, type CodexSwitchJournal } from '../src/codex-switch-journal';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendObservation,
  codexIdentityParts,
  holderEras,
  holderSets,
  codexHomeIdentity,
  inspectCodexProcess,
  installedCodexBinary,
  launchedHome,
  launchLiveness,
  livenessOf,
  list,
  provenLiveness,
  sightProcess,
  type LaunchSighting,
  type Liveness,
  readCodexSessionBinding,
  trustedCodexBinary,
  codexPaneEnv,
  type CodexPaneLaunch,
  readCodexSwitchHistory,
  renewers,
  stillTheSameProcess,
  type CodexProcess,
  type CodexSessionFacts,
  type CodexSwitchLogRow,
  runPsDefault,
  type PsRunner,
} from '../src/codex-sessions';
import { codexIdentityKey, type CodexIdentity } from '../src/codex-auth';
import { installedCodexVersion } from '../src/codex-session-refusal';

/** How long a live-process test lets one real ps or lsof run; past it the test skips rather than reading a killed lookup. */
const LIVE_LOOKUP_MS = 60_000;

const identityA: CodexIdentity = { chatgpt_user_id: 'user-a', account_id: 'account-a' };
const identityB: CodexIdentity = { chatgpt_user_id: 'user-b', account_id: 'account-b' };
const identityC: CodexIdentity = { chatgpt_user_id: 'user-c', account_id: 'account-c' };
const A = codexIdentityKey(identityA);
const B = codexIdentityKey(identityB);
const C = codexIdentityKey(identityC);
const D = 'user-d:account-d';
const E = 'user-e:account-e';
const T0 = Date.parse('2026-10-24T12:00:00.000Z');

function row(
  id: number,
  fromAccountId: string | null,
  toAccountId: string,
  outcome: CodexSwitchLogRow['outcome'],
  publishedAt: number | null,
  attemptedAt: number | null = publishedAt,
  provider = 'openai-codex',
): CodexSwitchLogRow {
  return { id, provider, fromAccountId, toAccountId, outcome, publishedAt, attemptedAt };
}

function journalFixture(overrides: Partial<CodexSwitchJournal> = {}): CodexSwitchJournal {
  return {
    v: 2,
    attemptId: 'attempt-in-flight',
    from: A,
    to: B,
    target: { identity: identityB, fingerprint: 'fingerprint-b' },
    adoptingTarget: [],
    trigger: 'manual',
    decision: null,
    openSessions: [{ pid: 501, lstart: 'Sat Oct 24 11:59:50 2026', host: 'codex' }],
    outgoing: { sha256: 'outgoing-sha', inode: 123 },
    publishedAt: T0,
    owner: { pid: 999999, lstart: 'Sat Oct 24 11:59:00 2026', state: 'released' },
    ...overrides,
  };
}

function psLine(pid: number, lstart: string, command: string): string {
  return `${pid} ${lstart} ${command}`;
}

const lstarts = {
  before: 'Sat Oct 24 11:59:50 2026',
  afterFirst: 'Sat Oct 24 12:00:05 2026',
  afterSecond: 'Sat Oct 24 12:00:20 2026',
  afterThird: 'Sat Oct 24 12:00:30 2026',
};

const switchRows = [
  row(1, A, B, 'ok', T0),
  row(2, B, A, 'ok', T0 + 15_000),
  row(3, A, C, 'ok', T0 + 25_000),
];

function fenceHistoryDb(dir: string, fenceValue?: unknown): string {
  const dbPath = join(dir, 'qlb.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE switch_log (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
      from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
      detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
    );
    CREATE TABLE codex_live_observations (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
      lineage_fp TEXT, by TEXT NOT NULL
    );
    CREATE TABLE config (key TEXT PRIMARY KEY, value);
    CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);`);
    db.prepare('INSERT INTO codex_slots (account_id) VALUES (?), (?), (?)').run(A, B, C);
    if (fenceValue !== undefined) {
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('codex.recoveryFence', fenceValue as string | number | null);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function openIdentities(rows: readonly CodexSwitchLogRow[]): string[] {
  return holderEras(rows).filter((era) => era.endsAt === null).map((era) => era.identity).sort();
}


describe('Codex session process list and holder eras', () => {
  it('uses Codex auth’s canonical composite key for holder-era lookups', () => {
    assert.equal(A, 'user-a:account-a');
  });

  it('readCodexSwitchHistory returns only openai-codex rows ordered by published_at, ts, id', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-history-');
    const dbPath = join(dir, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);
      INSERT INTO switch_log VALUES
        (8, 5, 'openai-codex', 'user-b:account-b', 'user-c:account-c', 'ok', 'last', 100, '{"attempt":"third"}', NULL),
        (3, 30, 'openai-codex', 'user-a:account-a', 'user-b:account-b', 'failed', 'first', NULL, '{"attempt":"first"}', NULL),
        (5, 5, 'openai-codex', 'user-c:account-c', 'user-a:account-a', 'rolled-back', 'middle', 100, '{"attempt":"second"}', NULL),
        (2, 1, 'anthropic', 'other', 'ignored', 'ok', 'ignored', 0, '{}', NULL);
      INSERT INTO codex_live_observations VALUES (1, 9, 'user-a:account-a', 'lineage-a', 'test');`);
    } finally {
      db.close();
    }
    try {
      const history = readCodexSwitchHistory(dbPath);
      assert.deepEqual(history.rows.map((entry) => entry.id), [3, 5, 8]);
      assert.deepEqual(history.rows.map((entry) => ({
        detail: entry.detail, published_at: entry.published_at, steps_json: entry.steps_json,
      })), [
        { detail: 'first', published_at: null, steps_json: '{"attempt":"first"}' },
        { detail: 'middle', published_at: 100, steps_json: '{"attempt":"second"}' },
        { detail: 'last', published_at: 100, steps_json: '{"attempt":"third"}' },
      ]);
      assert.deepEqual(history.observations, [
        { ts: 9, identity: A, lineageFp: 'lineage-a', by: 'test' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an on-disk journal keeps both sides live in holderSets', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-journal-history-');
    const dbPath = join(dir, 'qlb.db');
    const journalDir = join(dir, 'journal');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);`);
      db.prepare('INSERT INTO codex_slots (account_id) VALUES (?), (?)').run(A, B);
    } finally {
      db.close();
    }
    try {
      writeCodexSwitchJournal(journalFixture(), { journalDir });
      const history = readCodexSwitchHistory(dbPath, { journalDir });
      assert.equal(history.rows.length, 1);
      assert.equal(history.rows[0].outcome, 'in-flight');
      assert.deepEqual([...new Set(holderSets(history.rows, []).flatMap((set) => set.identities))].sort(), [A, B]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a surviving journal whose attempt wrote a not-published row keeps both sides live (C6-13 r1)', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-journal-q1-');
    const journalDir = join(dir, 'journal');
    try {
      const dbPath = fenceHistoryDb(dir);
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare(`INSERT INTO switch_log (id, ts, provider, from_account, to_account, outcome, detail, published_at, steps_json, open_sessions_json)
          VALUES (1, ?, 'openai-codex', ?, ?, 'failed', 'not-published', NULL, ?, '[]')`)
          .run(T0, A, B, JSON.stringify({ attempt: 'attempt-in-flight', via: 'switch' }));
      } finally {
        db.close();
      }
      // The attempt crashed after its failure row and before deleting its journal.
      writeCodexSwitchJournal(journalFixture(), { journalDir });
      const history = readCodexSwitchHistory(dbPath, { journalDir });
      assert.deepEqual([...new Set(holderSets(history.rows, []).flatMap((held) => held.identities))].sort(), [A, B]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a not-published failed row whose published_at is malformed is never skipped (C6-13 r1)', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-malformed-published-');
    try {
      const dbPath = fenceHistoryDb(dir);
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare(`INSERT INTO switch_log (id, ts, provider, from_account, to_account, outcome, detail, published_at, steps_json, open_sessions_json)
          VALUES (1, ?, 'openai-codex', ?, ?, 'failed', 'not-published', 'not-a-time', NULL, '[]')`).run(T0, A, B);
      } finally {
        db.close();
      }
      const history = readCodexSwitchHistory(dbPath, { journalDir: join(dir, 'journal') });
      assert.throws(() => holderEras(history.rows), /Invalid Codex switch-log row time/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a recovery fence keeps every involved account live, including a third slot', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-fence-history-');
    const dbPath = join(dir, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);`);
      db.prepare('INSERT INTO codex_slots (account_id) VALUES (?), (?), (?)').run(A, B, C);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 81, attempt: 'fence-attempt', from: A, to: B,
        publishedAt: T0, reason: 'slot-split', involvedAccounts: [A, B, C], since: T0 + 1,
      }));
    } finally {
      db.close();
    }
    try {
      const history = readCodexSwitchHistory(dbPath, { journalDir: join(dir, 'journal') });
      assert.deepEqual(holderEras(history.rows).filter((era) => era.endsAt === null), [
        // The fence's source keeps its prehistory: processes already holding it stay renewers.
        { identity: A, startsAt: null, endsAt: null },
        { identity: B, startsAt: T0, endsAt: null },
        { identity: C, startsAt: T0, endsAt: null },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a recovery fence and an uncommitted journal keep the union of their involved accounts live', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-fence-journal-history-');
    const dbPath = join(dir, 'qlb.db');
    const journalDir = join(dir, 'journal');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);`);
      db.prepare('INSERT INTO codex_slots (account_id) VALUES (?), (?), (?)').run(A, B, C);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 81, attempt: 'fence-attempt', from: A, to: B,
        publishedAt: T0, reason: 'slot-split', involvedAccounts: [A, B], since: T0 + 1,
      }));
    } finally {
      db.close();
    }
    try {
      writeCodexSwitchJournal(journalFixture({ unresolved: { reason: 'target-ancestor', involvedAccounts: [C], since: T0 + 2 } }), { journalDir });
      const history = readCodexSwitchHistory(dbPath, { journalDir });
      assert.equal(history.rows.filter((row) => row.outcome === 'in-flight').length, 1, 'one synthetic row');
      assert.deepEqual(holderEras(history.rows).filter((era) => era.endsAt === null).map((era) => era.identity).sort(), [A, B, C].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a malformed on-disk journal keeps every slot live instead of reading as absent', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-malformed-journal-history-');
    try {
      const dbPath = fenceHistoryDb(dir);
      const journalDir = join(dir, 'journal');
      mkdirSync(journalDir, { recursive: true });
      writeFileSync(join(journalDir, 'switch-openai-codex.json'), '{"v":2');
      assert.deepEqual(openIdentities(readCodexSwitchHistory(dbPath, { journalDir }).rows), [A, B, C].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a NULL recovery fence value keeps every slot live', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-null-fence-history-');
    try {
      const dbPath = fenceHistoryDb(dir, null);
      assert.deepEqual(openIdentities(readCodexSwitchHistory(dbPath, { journalDir: join(dir, 'journal') }).rows), [A, B, C].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a malformed journal keeps a valid fence account that is no longer a slot', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-malformed-journal-fence-history-');
    try {
      const D = 'user-d:account-d';
      const dbPath = fenceHistoryDb(dir, JSON.stringify({
        v: 1, switchId: 81, attempt: 'fence-attempt', from: A, to: B,
        publishedAt: T0, reason: 'slot-split', involvedAccounts: [A, B, D], since: T0 + 1,
      }));
      const journalDir = join(dir, 'journal');
      mkdirSync(journalDir, { recursive: true });
      writeFileSync(join(journalDir, 'switch-openai-codex.json'), '{"v":2');
      assert.deepEqual(openIdentities(readCodexSwitchHistory(dbPath, { journalDir }).rows), [A, B, C, D].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a malformed fence keeps a wildcard journal endpoint that is no longer a slot', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-malformed-fence-journal-endpoint-');
    try {
      const D = 'user-d:account-d';
      const dbPath = fenceHistoryDb(dir, 'not-json');
      const journalDir = join(dir, 'journal');
      writeCodexSwitchJournal(journalFixture({ to: D, unresolved: { reason: 'slot-split', involvedAccounts: '*', since: T0 + 1 } }), { journalDir });
      assert.deepEqual(openIdentities(readCodexSwitchHistory(dbPath, { journalDir }).rows), [A, B, C, D].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a stored in-flight row without an involved set is not a permanent fence', () => {
    const stored: CodexSwitchLogRow = {
      id: 7, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'in-flight',
      publishedAt: T0, attemptedAt: T0,
    };
    const ok: CodexSwitchLogRow = {
      id: 8, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'ok',
      publishedAt: T0 + 60_000, attemptedAt: T0 + 60_000,
    };
    assert.deepEqual(openIdentities([stored, ok]), [B]);
  });

  it('a non-string recovery fence value keeps every slot live', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-numeric-fence-history-');
    try {
      const dbPath = fenceHistoryDb(dir, 42);
      assert.deepEqual(openIdentities(readCodexSwitchHistory(dbPath, { journalDir: join(dir, 'journal') }).rows), [A, B, C].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a standing fence is not shrunk by a later ok switch or a later observation', () => {
    const fence: CodexSwitchLogRow = {
      id: -1, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'in-flight',
      publishedAt: T0, attemptedAt: T0, involved: [A, B, C],
    };
    const ok: CodexSwitchLogRow = {
      id: 81, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'ok',
      publishedAt: T0, attemptedAt: T0,
    };
    assert.deepEqual(openIdentities([fence, ok]), [A, B, C].sort());
    const sets = holderSets([fence, ok], [{ ts: T0 + 60_000, identity: B, lineageFp: null, by: 'test' }]);
    assert.deepEqual(sets.at(-1)?.identities, [A, B, C].sort());
  });

  it('a process started before an unresolved switch published still renews its source account', () => {
    const fence: CodexSwitchLogRow = {
      id: -1, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'in-flight',
      publishedAt: T0, attemptedAt: T0, involved: [A, B],
    };
    const before = { pid: 501, lstart: 'Sat Oct 24 11:59:50 2026', host: 'codex' };
    assert.deepEqual(renewers(A, [before], [fence]), [before]);
  });

  it('a malformed recovery fence keeps every slot live', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-malformed-fence-history-');
    const dbPath = join(dir, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);`);
      db.prepare('INSERT INTO codex_slots (account_id) VALUES (?), (?), (?)').run(A, B, C);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 82, attempt: 'malformed-attempt', from: A, to: B,
        publishedAt: T0, reason: 'slot-split', involvedAccounts: [A, B], since: T0 + 1,
        extra: 'not-allowed',
      }));
    } finally {
      db.close();
    }
    try {
      const history = readCodexSwitchHistory(dbPath, { journalDir: join(dir, 'journal') });
      assert.deepEqual(holderSets(history.rows, []).flatMap((set) => set.identities).sort(), [A, B, C]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a journal whose attempt is committed adds no synthetic row', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-committed-journal-history-');
    const dbPath = join(dir, 'qlb.db');
    const journalDir = join(dir, 'journal');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);
      INSERT INTO switch_log VALUES (81, ${T0 + 2}, 'openai-codex', '${A}', '${B}', 'ok', NULL, ${T0}, '{"attempt":"attempt-in-flight"}', '[]');`);
    } finally {
      db.close();
    }
    try {
      writeCodexSwitchJournal(journalFixture(), { journalDir });
      const history = readCodexSwitchHistory(dbPath, { journalDir });
      assert.deepEqual(history.rows.map(({ id, outcome }) => ({ id, outcome })), [{ id: 81, outcome: 'ok' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('codexIdentityParts splits at the first colon', () => {
    assert.deepEqual(codexIdentityParts('user-a:account:with:colons'), {
      chatgpt_user_id: 'user-a', account_id: 'account:with:colons',
    });
  });

  it('codex refresh holder sets are unchanged after the move', () => {
    const dir = mkdtempSync('/tmp/qlb-codex-holders-');
    const dbPath = join(dir, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL,
        from_account TEXT, to_account TEXT NOT NULL, outcome TEXT NOT NULL,
        detail TEXT, published_at INTEGER, steps_json TEXT, open_sessions_json TEXT
      );
      CREATE TABLE codex_live_observations (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, identity TEXT,
        lineage_fp TEXT, by TEXT NOT NULL
      );
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE codex_slots (account_id TEXT PRIMARY KEY);
      INSERT INTO switch_log VALUES
        (1, ${T0}, 'openai-codex', '${A}', '${B}', 'ok', NULL, ${T0}, NULL, NULL),
        (2, ${T0 + 15_000}, 'openai-codex', '${B}', '${A}', 'ok', NULL, ${T0 + 15_000}, NULL, NULL);`);
    } finally {
      db.close();
    }
    try {
      const history = readCodexSwitchHistory(dbPath);
      const holders = renewers(B, [
        { pid: 811, lstart: lstarts.afterFirst, host: 'codex' },
        { pid: 812, lstart: lstarts.afterThird, host: 'codex' },
      ], history.rows, history.observations);
      assert.deepEqual(holders.map(({ pid }) => pid), [811]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists only Codex processes from injected ps output without running ps in tests', async () => {
    const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const sessions = await list({
      runPs: async (command, args, options) => {
        calls.push({ command, args, env: options.env });
        return [
          psLine(101, lstarts.before, '/opt/homebrew/bin/codex'),
          psLine(102, lstarts.afterFirst, '/usr/bin/node'),
          psLine(103, lstarts.afterSecond, 'codex'),
          '',
        ].join('\n');
      },
    });

    assert.deepEqual(sessions, [
      { pid: 101, lstart: lstarts.before, host: 'codex' },
      { pid: 103, lstart: lstarts.afterSecond, host: 'codex' },
    ]);
    assert.deepEqual(calls[0].args, ['-axo', 'pid=,lstart=,comm=']);
    assert.equal(calls[0].env.LC_ALL, 'C');
    assert.equal(calls[0].env.TZ, 'UTC');
  });

  it('uses the lstart fingerprint to reject a recycled pid', async () => {
    const recorded: CodexProcess = { pid: 4411, lstart: lstarts.before, host: 'codex' };
    assert.equal(await stillTheSameProcess(recorded, { runPs: async () => lstarts.before }), true);
    assert.equal(await stillTheSameProcess(recorded, { runPs: async () => lstarts.afterThird }), false);
  });

  it('treats only ps exit 1 as a gone process and surfaces other ps failures', async () => {
    const recorded: CodexProcess = { pid: 4411, lstart: lstarts.before, host: 'codex' };
    await assert.doesNotReject(async () => {
      const gone = await stillTheSameProcess(recorded, {
        runPs: async () => { throw Object.assign(new Error('process missing'), { code: 1 }); },
      });
      assert.equal(gone, false);
    });
    await assert.rejects(
      stillTheSameProcess(recorded, {
        runPs: async () => { throw Object.assign(new Error('ps unavailable'), { code: 'EACCES' }); },
      }),
      /ps unavailable/,
    );
  });

  describe('provenLiveness', () => {
    const started = 'Sat Oct 25 11:59:50 2025';
    const later = 'Sat Oct 25 12:00:30 2025';
    const prints = (answer: string) => async () => answer;
    const exits = (code: number | string) => async () => { throw Object.assign(new Error('ps failed'), { code }); };
    const held = (runPs: () => Promise<string>, lstart = started) => provenLiveness({ pid: process.pid, lstart }, { runPs });

    it('is alive when the pid is held by a process with the same start time', async () => {
      assert.equal(await held(prints(`${started}    \n`)), 'alive');
      assert.equal(await held(prints('Sun Nov  2 08:00:00 2025\n'), 'Sun Nov 02 08:00:00 2025'), 'alive');
      assert.equal(await provenLiveness({ pid: 1, lstart: started }, { runPs: prints(started) }), 'alive');
    });

    it('is dead when no process holds the pid, or when its holder started later', async () => {
      const gone = spawnSync(process.execPath, ['--version']);
      assert.equal(await provenLiveness({ pid: gone.pid, lstart: started }, { runPs: exits(2) }), 'dead');
      assert.equal(await held(prints(later)), 'dead');
    });

    for (const [name, answer] of [
      ['nothing', ''],
      ['something else', 'unavailable'],
      ['a date without its year', later.slice(0, -5)],
      ['two dates', `${later}\n${later}`],
      ['an impossible day and time', 'Tue Dec 99 99:99:99 2026'],
      ['a day the month does not have', 'Mon Feb 30 12:00:00 2026'],
      ['an hour the day does not have', 'Sat Oct 25 24:00:00 2025'],
      ['a weekday the date does not have', 'Sun Oct 25 12:00:30 2025'],
      ['a month that does not exist', 'Sat Okt 25 12:00:30 2025'],
      ['a start before the recorded one', 'Sat Oct 25 11:59:49 2025'],
      ['a start in the future', 'Fri Jan  1 00:00:00 2100'],
    ] as const) {
      it(`is unknown when ps prints ${name}`, async () => {
        assert.equal(await held(prints(answer)), 'unknown');
      });
    }

    for (const code of [1, 2, 'EACCES']) {
      it(`is unknown when ps fails with ${code}`, async () => {
        assert.equal(await held(exits(code)), 'unknown');
      });
    }

    for (const recorded of ['not a start time', 'Tue Dec 99 99:99:99 2024', 'Sun Oct 25 11:59:50 2025']) {
      it(`is unknown when the recorded start time is ${recorded}`, async () => {
        assert.equal(await held(prints(later), recorded), 'unknown');
      });
    }

    it('is unknown when the pid cannot be signalled for another reason than its absence', async () => {
      assert.equal(await provenLiveness({ pid: 2 ** 31, lstart: started }, { runPs: prints(later) }), 'unknown');
    });
  });

  it('retains ordinary ok-era ordering for diagnostics', () => {
    assert.deepEqual(holderEras(switchRows), [
      { identity: A, startsAt: null, endsAt: T0 },
      { identity: B, startsAt: T0, endsAt: T0 + 15_000 },
      { identity: A, startsAt: T0 + 15_000, endsAt: T0 + 25_000 },
      { identity: C, startsAt: T0 + 25_000, endsAt: null },
    ]);
  });

  it('a failed row marked not-published opens no era for either side', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      { ...row(2, C, D, 'failed', null, T0 + 10_000), detail: 'not-published', published_at: null },
    ];

    assert.deepEqual(holderEras(rows), [
      { identity: A, startsAt: null, endsAt: T0 },
      { identity: B, startsAt: T0, endsAt: null },
    ]);
    assert.deepEqual(
      [...new Set(holderSets(rows, []).flatMap((set) => set.identities))].sort(),
      [A, B],
    );
  });

  it('a failed row with published_at set keeps both sides live', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      { ...row(2, C, D, 'failed', T0 + 10_000), detail: 'not-published', published_at: T0 + 10_000 },
    ];

    assert.deepEqual(openIdentities(rows), [B, C, D].sort());
    assert.ok(holderSets(rows, []).some((set) => set.identities.includes(C) && set.identities.includes(D)));
  });

  it('an in-flight row is never skipped', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      {
        ...row(2, C, D, 'in-flight', null, T0 + 10_000), detail: 'not-published', published_at: null,
        involved: [E],
      },
    ];

    assert.deepEqual(openIdentities(rows), [B, C, D, E].sort());
    assert.ok(holderSets(rows, []).some((set) => set.identities.includes(E)));
  });

  it('keeps both sides of failed, rolled-back, and reverted switches live until an ok replacement', () => {
    for (const outcome of ['failed', 'rolled-back', 'reverted-by-codex'] as const) {
      const rows = [
        row(1, A, B, outcome, T0),
        row(2, B, C, 'ok', T0 + 10_000),
      ];
      const process = [{ pid: 201, lstart: lstarts.afterFirst, host: 'codex' }];
      assert.deepEqual(renewers(A, process, rows).map(({ pid }) => pid), [201], outcome);
      assert.deepEqual(renewers(B, process, rows).map(({ pid }) => pid), [201], outcome);
    }
  });

  it('finds the holders of a slot id without a colon', () => {
    const rows = [row(1, A, 'codex-default', 'ok', T0)];
    const process = [{ pid: 210, lstart: lstarts.afterFirst, host: 'codex' }];
    assert.deepEqual(renewers('codex-default', process, rows).map(({ pid }) => pid), [210]);
  });

  it('counts a process whose lstart names an impossible date as a holder of every identity', () => {
    const rows = [row(1, A, B, 'ok', T0)];
    for (const lstart of ['Mon Feb 30 12:00:00 2026', 'Sat Oct 24 24:00:00 2026']) {
      const process = [{ pid: 211, lstart, host: 'codex' }];
      assert.deepEqual(renewers(A, process, rows).map(({ pid }) => pid), [211], lstart);
      assert.deepEqual(renewers(B, process, rows).map(({ pid }) => pid), [211], lstart);
    }
  });

  it('keeps the source of a single failed switch and adds its target as a possible holder', () => {
    const rows = [row(1, A, B, 'failed', T0)];
    const before = [{ pid: 202, lstart: lstarts.before, host: 'codex' }];
    const after = [{ pid: 203, lstart: lstarts.afterFirst, host: 'codex' }];
    assert.deepEqual(renewers(A, before, rows).map(({ pid }) => pid), [202]);
    assert.deepEqual(renewers(B, after, rows).map(({ pid }) => pid), [203]);
  });

  it('retains the intermediate target after an ok switch is later reversed', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      row(2, B, A, 'ok', T0 + 15_000),
    ];
    const between = [{ pid: 204, lstart: lstarts.afterFirst, host: 'codex' }];
    const before = [{ pid: 205, lstart: lstarts.before, host: 'codex' }];
    assert.deepEqual(renewers(B, between, rows).map(({ pid }) => pid), [204]);
    assert.deepEqual(renewers(A, before, rows).map(({ pid }) => pid), [205]);
  });

  it('retains an ok source reintroduced by a later ok row as a possible holder', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      row(2, A, C, 'ok', T0 + 60_000),
    ];
    const process = [{ pid: 208, lstart: 'Sat Oct 24 12:00:30 2026', host: 'codex' }];

    assert.deepEqual(renewers(A, process, rows).map(({ pid }) => pid), [208]);
  });

  it('retains an ok source absent from prior rows as a possible holder', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      row(2, C, 'account-d', 'ok', T0 + 60_000),
    ];
    const process = [{ pid: 209, lstart: 'Sat Oct 24 12:00:30 2026', host: 'codex' }];

    assert.deepEqual(renewers(C, process, rows).map(({ pid }) => pid), [209]);
  });

  it('excludes a process starting at the one-second safe boundary after definite replacement', () => {
    const rows = [row(1, A, B, 'ok', T0)];
    const process = [{ pid: 206, lstart: 'Sat Oct 24 12:00:01 2026', host: 'codex' }];
    assert.deepEqual(renewers(A, process, rows), []);
  });

  it('rejects a missing writing-row time, a foreign provider, and an unsafe row id', () => {
    assert.throws(() => holderEras([row(1, A, B, 'failed', null, null)]), /row time/);
    assert.throws(
      () => holderEras([row(1, A, B, 'ok', T0, T0, 'anthropic')]),
      /Non-Codex provider/,
    );
    assert.throws(() => holderEras([row(Number.MAX_SAFE_INTEGER + 1, A, B, 'ok', T0)]), /row id/);
  });

  it('orders matching row times with safe integer ids rather than input order', () => {
    const rows = [
      row(20, B, C, 'ok', T0),
      row(10, A, B, 'ok', T0),
    ];
    assert.deepEqual(holderEras(rows), [
      { identity: A, startsAt: null, endsAt: T0 },
      { identity: B, startsAt: T0, endsAt: T0 },
      { identity: C, startsAt: T0, endsAt: null },
    ]);
  });

  it('fails safe by treating an unparseable process start as a renewer', () => {
    assert.deepEqual(
      renewers(A, [{ pid: 207, lstart: 'unparseable', host: 'codex' }], switchRows)
        .map(({ pid }) => pid),
      [207],
    );
  });

  it('uses the published-at transition interval for conservative holder sets (AC56)', () => {
    const rows = [row(1, A, B, 'ok', T0, T0 + 5_000)];
    const processes: CodexProcess[] = [
      { pid: 301, lstart: 'Sat Oct 24 11:59:58 2026', host: 'codex' },
      { pid: 302, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' },
      { pid: 303, lstart: 'Sat Oct 24 12:00:03 2026', host: 'codex' },
      { pid: 304, lstart: 'Sat Oct 24 12:00:07 2026', host: 'codex' },
    ];

    assert.deepEqual(holderSets(rows, []).map(({ identities }) => identities), [
      [A], [A, B], [B],
    ]);
    assert.deepEqual(
      processes.map((process) => holderSets(rows, []).find((set) =>
        (set.startsAt === null || Date.parse(`${process.lstart} UTC`) >= set.startsAt)
        && (set.endsAt === null || Date.parse(`${process.lstart} UTC`) < set.endsAt),
      )?.identities),
      [[A], [A, B], [B], [B]],
    );
    assert.deepEqual(renewers(B, processes, rows).map(({ pid }) => pid), [302, 303, 304]);
  });

  it('widens an ok row without published_at around its attempted-at boundary', () => {
    const rows = [row(1, A, B, 'ok', null, T0)];
    const processes: CodexProcess[] = [
      { pid: 401, lstart: 'Sat Oct 24 11:59:59 2026', host: 'codex' },
      { pid: 402, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' },
      { pid: 403, lstart: 'Sat Oct 24 12:00:01 2026', host: 'codex' },
    ];

    assert.deepEqual(renewers(A, processes, rows).map(({ pid }) => pid), [401, 402]);
  });

  it('does not add observation drift ambiguity when an ok switch explains the transition', () => {
    const rows = [row(1, A, B, 'ok', T0)];
    const observations = [
      { ts: T0 - 60_000, identity: A, lineageFp: 'a', by: 'tool' },
      { ts: T0 + 5_000, identity: B, lineageFp: 'b', by: 'tool' },
    ];
    const processes: CodexProcess[] = [
      { pid: 411, lstart: 'Sat Oct 24 11:59:58 2026', host: 'codex' },
      { pid: 412, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' },
      { pid: 413, lstart: 'Sat Oct 24 12:00:03 2026', host: 'codex' },
      { pid: 414, lstart: 'Sat Oct 24 12:00:07 2026', host: 'codex' },
    ];
    const sets = holderSets(rows, observations);

    assert.deepEqual(processes.map((process) => sets.find((set) => {
      const startedAt = Date.parse(`${process.lstart} UTC`);
      return (set.startsAt === null || startedAt >= set.startsAt)
        && (set.endsAt === null || startedAt < set.endsAt);
    })?.identities), [[A], [A, B], [B], [B]]);
  });

  it('widens observation boundaries for whole-second process starts', () => {
    const observations = [
      { ts: T0 + 500, identity: A, lineageFp: 'a', by: 'tool' },
      { ts: T0 + 1_000, identity: B, lineageFp: 'b', by: 'tool' },
    ];
    const process = [{ pid: 421, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' }];

    assert.deepEqual(renewers(B, process, [], observations).map(({ pid }) => pid), [421]);
  });

  it('keeps same-timestamp observation identities possible independent of input order', () => {
    const first = [
      { ts: T0, identity: A, lineageFp: 'a', by: 'tool' },
      { ts: T0, identity: B, lineageFp: 'b', by: 'tool' },
    ];
    const second = [...first].reverse();
    const atBoundary = (sets: ReturnType<typeof holderSets>) => sets.find((set) =>
      (set.startsAt === null || T0 >= set.startsAt) && (set.endsAt === null || T0 < set.endsAt),
    )?.identities;

    assert.deepEqual(holderSets([], first), holderSets([], second));
    assert.deepEqual(atBoundary(holderSets([], first)), [A, B]);
  });

  it('does not close a later switch-log era from an earlier observation', () => {
    const rows = [row(1, A, B, 'ok', T0)];
    const observations = [{ ts: T0 - 60_000, identity: A, lineageFp: 'a', by: 'tool' }];
    const processes: CodexProcess[] = [
      { pid: 441, lstart: 'Sat Oct 24 12:00:07 2026', host: 'codex' },
      { pid: 442, lstart: 'Sat Oct 24 12:30:00 2026', host: 'codex' },
    ];

    assert.ok(holderSets(rows, observations).some((set) =>
      set.identities.includes(B) && set.startsAt === T0 - 1_000 && set.endsAt === null,
    ));
    assert.deepEqual(renewers(B, processes, rows, observations).map(({ pid }) => pid), [441, 442]);
  });

  it('does not close a later target era from an observation between ok switches', () => {
    const rows = [
      row(1, A, B, 'ok', T0),
      row(2, B, C, 'ok', T0 + 20_000),
    ];
    const observations = [{ ts: T0 + 10_000, identity: B, lineageFp: 'b', by: 'tool' }];
    const process = [{ pid: 451, lstart: 'Sat Oct 24 12:00:25 2026', host: 'codex' }];

    assert.ok(holderSets(rows, observations).some((set) =>
      set.identities.includes(C) && set.startsAt === T0 + 19_000 && set.endsAt === null,
    ));
    assert.deepEqual(renewers(C, process, rows, observations).map(({ pid }) => pid), [451]);
  });

  it('lets later observations close a stale open switch-log holder era', () => {
    const rows = [row(1, A, B, 'ok', T0)];
    const observations = [
      { ts: T0 + 10_000, identity: B, lineageFp: 'b', by: 'tool' },
      { ts: T0 + 20_000, identity: C, lineageFp: 'c', by: 'tool' },
    ];
    const process = [{ pid: 431, lstart: 'Sat Oct 24 12:00:22 2026', host: 'codex' }];

    assert.deepEqual(renewers(B, process, rows, observations), []);
    assert.deepEqual(renewers(C, process, rows, observations).map(({ pid }) => pid), [431]);
  });

  it('uses observations to bound drift ambiguity and persists observations without credential values', () => {
    const observations = [
      { ts: T0, identity: A, lineageFp: 'a-fingerprint', by: 'tool' as const },
      { ts: T0 + 10_000, identity: B, lineageFp: 'b-fingerprint', by: 'tool' as const },
    ];
    assert.deepEqual(holderSets([], observations), [
      { identities: [A], startsAt: null, endsAt: T0 - 1_000, prehistory: true },
      { identities: [A, B], startsAt: T0 - 1_000, endsAt: T0 + 11_000, prehistory: false },
      { identities: [B], startsAt: T0 + 11_000, endsAt: null, prehistory: false },
    ]);

    const dir = mkdtempSync('/tmp/qlb-codex-observation-');
    const db = new DatabaseSync(join(dir, 'qlb.db'));
    try {
      db.exec('CREATE TABLE codex_live_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, identity TEXT, lineage_fp TEXT, by TEXT NOT NULL)');
      appendObservation(db, observations[0]);
      assert.deepEqual({ ...db.prepare('SELECT ts, identity, lineage_fp, by FROM codex_live_observations').get() as object }, {
        ts: T0, identity: A, lineage_fp: 'a-fingerprint', by: 'tool',
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex session binding (C9 pane 1)', () => {
  const expected = { codexBinary: '/install/codex/bin/codex', codexHome: '/home/watched/.codex' };
  const bound: CodexSessionFacts = { exe: '/install/codex/bin/codex', args: ['--no-daemon'], codexHome: '/home/watched/.codex' };

  it('is bound only when the binary, --no-daemon and the Codex home all match', () => {
    assert.equal(readCodexSessionBinding(bound, expected), 'bound');
    assert.equal(readCodexSessionBinding({ ...bound, exe: '/other/codex' }, expected), 'foreign');
    assert.equal(readCodexSessionBinding({ ...bound, args: ['resume'] }, expected), 'foreign');
    assert.equal(readCodexSessionBinding({ ...bound, args: [] }, expected), 'foreign');
    assert.equal(readCodexSessionBinding({ ...bound, codexHome: '/home/other/.codex' }, expected), 'foreign');
  });

  it('is unknown when a fact cannot be read, and foreign beats unknown', () => {
    assert.equal(readCodexSessionBinding({ ...bound, exe: null }, expected), 'unknown');
    assert.equal(readCodexSessionBinding(bound, { ...expected, codexBinary: null }), 'unknown');
    assert.equal(readCodexSessionBinding({ ...bound, args: null }, expected), 'unknown');
    assert.equal(readCodexSessionBinding({ ...bound, codexHome: null }, expected), 'unknown');
    assert.equal(readCodexSessionBinding({ exe: null, args: null, codexHome: '/home/other/.codex' }, expected), 'foreign');
  });

  it('is never bound when --no-daemon shares the argument list, since ps joins argv and loses its boundaries', () => {
    for (const args of [['explain', '--no-daemon'], ['--no-daemon', 'resume'], ['--', '--no-daemon'], ['-c', 'note=x', '--no-daemon']]) {
      assert.equal(readCodexSessionBinding({ ...bound, args }, expected), 'unknown', args.join(' '));
    }
  });
});

describe('inspectCodexProcess', () => {
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-inspect-'));
    const binary = join(root, 'cask', 'bin', 'codex');
    mkdirSync(join(root, 'cask', 'bin'), { recursive: true });
    writeFileSync(binary, '');
    const other = join(root, 'tools', 'sleep');
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(other, '');
    const home = join(root, 'watched-home');
    mkdirSync(join(home, 'log'), { recursive: true });
    writeFileSync(join(home, 'log', 'codex-tui.log'), '');
    writeFileSync(join(home, 'state_5.sqlite'), '');
    return { root, binary, other, home };
  }

  function runner(answers: Record<string, string | Error>, calls: Array<[string, string[]]> = []): PsRunner {
    return async (command, args) => {
      calls.push([command, args]);
      const answer = answers[`${command} ${args.join(' ')}`];
      if (answer === undefined || answer instanceof Error) throw answer ?? new Error('unexpected call');
      return answer;
    };
  }

  const LSOF = (pid: number): string => `lsof -a -p ${pid} -w -n -P -Fn`;
  const ARGS = (pid: number): string => `ps -p ${pid} -o args=`;

  it('reads the program file from lsof and the arguments from ps, and no Codex home from any file it holds open', async () => {
    const f = layout();
    try {
      const linkedHome = join(f.root, 'linked-home');
      symlinkSync(f.home, linkedHome);
      const calls: Array<[string, string[]]> = [];
      const answers = {
        [ARGS(4242)]: 'codex --no-daemon\n',
        [LSOF(4242)]: `p4242\nfcwd\nn${f.root}\nftxt\nn${f.binary}\nftxt\nn/usr/lib/dyld\nf3\nn/dev/ttys001\n`
          + `f12\nn${linkedHome}/log/codex-tui.log\nf13\nn${f.home}/state_5.sqlite\n`,
      };
      const facts = await inspectCodexProcess(4242, { runPs: runner(answers, calls), runLsof: runner(answers, calls) });
      assert.deepEqual(facts, { exe: realpathSync.native(f.binary), args: ['--no-daemon'] });
      assert.deepEqual(calls.map(([command, args]) => `${command} ${args.join(' ')}`).sort(), Object.keys(answers).sort());
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('reads no executable unless exactly one resolvable program file named codex is mapped', async () => {
    const f = layout();
    try {
      const ps = { [ARGS(7)]: '/opt/homebrew/bin/codex --no-daemon' };
      const exeFor = async (txt: string[]): Promise<string | null> => (await inspectCodexProcess(7, {
        runPs: runner(ps),
        runLsof: runner({ [LSOF(7)]: `p7\n${txt.map((path) => `ftxt\nn${path}\n`).join('')}` }),
      })).exe;
      assert.equal(await exeFor([f.other, '/usr/lib/dyld']), null, 'an argv[0] naming codex is not the program');
      assert.equal(await exeFor([join(f.root, 'gone', 'codex')]), null, 'a program file replaced since it started');
      const second = join(f.root, 'second', 'codex');
      mkdirSync(join(f.root, 'second'));
      writeFileSync(second, '');
      assert.equal(await exeFor([f.binary, second]), null, 'two program files named codex');
      assert.equal(await exeFor([f.binary]), realpathSync.native(f.binary));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('reads no arguments when ps fails', async () => {
    const facts = await inspectCodexProcess(9, { runPs: runner({}), runLsof: runner({ [LSOF(9)]: '' }) });
    assert.deepEqual(facts, { exe: null, args: null });
  });

  it('reads no program file when lsof is killed at its deadline', async () => {
    const killed = Object.assign(new Error('Command failed: lsof'), { killed: true, signal: 'SIGKILL' });
    const facts = await inspectCodexProcess(9, { runPs: runner({ [ARGS(9)]: 'codex --no-daemon\n' }), runLsof: runner({ [LSOF(9)]: killed }) });
    assert.deepEqual(facts, { exe: null, args: ['--no-daemon'] });
  });

  it('reads a live process\'s program file, not the argv[0] it was started with', { skip: process.platform !== 'darwin' && 'macOS only' }, async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-codex-live-')));
    const codex = join(root, 'bin', 'codex');
    mkdirSync(join(root, 'bin'));
    // macOS refuses to run a copied platform binary, so the program file is a clone of this Node binary.
    copyFileSync(realpathSync.native(process.execPath), codex, fsConstants.COPYFILE_FICLONE);
    const idle = ['-e', 'setInterval(() => {}, 1000)'];
    const real = spawn(codex, idle, { argv0: 'codex', stdio: 'ignore' });
    const spoofed = spawn(process.execPath, idle, { argv0: codex, stdio: 'ignore' });
    // A loaded machine can hold one lsof past PS_DEADLINE_MS, which production reads as unknown. This test is
    // about which file the answer names, so it gives the real lookups longer and requires that each one answered.
    const unanswered: string[] = [];
    const liveRun: PsRunner = async (command, args, options) => {
      try {
        return await runPsDefault(command, args, options, LIVE_LOOKUP_MS);
      } catch (error) {
        unanswered.push(`${command}: ${(error as { killed?: boolean }).killed ? 'timed out' : String(error)}`);
        throw error;
      }
    };
    try {
      await Promise.all([once(real, 'spawn'), once(spoofed, 'spawn')]);
      const live = { runPs: liveRun, runLsof: liveRun };
      const realFacts = await inspectCodexProcess(real.pid!, live);
      const spoofedFacts = await inspectCodexProcess(spoofed.pid!, live);
      if (unanswered.length > 0 && unanswered.every((reason) => reason.endsWith('timed out'))) {
        t.skip(`ps or lsof ran past ${LIVE_LOOKUP_MS} ms on this machine, so neither answer can be checked`);
        return;
      }
      assert.deepEqual(unanswered, []);
      assert.equal(realFacts.exe, codex);
      assert.equal(spoofedFacts.exe, null);
    } finally {
      real.kill();
      spoofed.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('installedCodexBinary', () => {
  it('resolves the first codex on PATH to its real path, skipping relative and empty entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-path-'));
    try {
      const target = join(root, 'Caskroom', 'codex', '0.174.0', 'bin', 'codex');
      mkdirSync(join(root, 'Caskroom', 'codex', '0.174.0', 'bin'), { recursive: true });
      writeFileSync(target, '');
      mkdirSync(join(root, 'bin'));
      symlinkSync(target, join(root, 'bin', 'codex'));
      mkdirSync(join(root, 'empty'));
      const second = join(root, 'second');
      mkdirSync(second);
      writeFileSync(join(second, 'codex'), '');
      const path = ['relative', '', join(root, 'empty'), join(root, 'bin'), second].join(delimiter);
      assert.equal(installedCodexBinary(path), realpathSync.native(target));
      assert.equal(installedCodexBinary(['relative', join(root, 'empty')].join(delimiter)), null);
      assert.equal(installedCodexBinary(''), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('launchedHome', () => {
  it('names the watched home only for the launched pid and start time, while the row is open and the home is the same directory', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-codex-launched-')));
    try {
      const home = join(root, 'watched');
      mkdirSync(home);
      const launch: CodexPaneLaunch = {
        pid: 4242, lstart: 'Wed Mar 5 11:50:00 2031', exe: '/install/codex/bin/codex', codexHome: home,
        homeId: codexHomeIdentity(home)!, parentPid: 4141, parentLstart: 'Wed Mar 5 11:49:00 2031', launchedAt: 1, endedAt: null,
      };
      const pane = { pid: 4242, lstart: launch.lstart };
      const alive: LaunchSighting = { pane: 'alive', supervisor: 'alive' };
      assert.equal(launchedHome(launch, pane, home, alive), home);
      assert.equal(launchedHome(null, pane, home, alive), null, 'no launch row');
      assert.equal(launchedHome(launch, { ...pane, pid: 4243 }, home, alive), null, 'another pid');
      assert.equal(launchedHome(launch, { ...pane, lstart: 'Wed Mar 5 11:55:00 2031' }, home, alive), null, 'the pid was reused');
      assert.equal(launchedHome({ ...launch, endedAt: 2 }, pane, home, alive), null, 'the launched child exited');
      assert.equal(launchedHome(launch, pane, join(root, 'other'), alive), null, 'QLB now watches another home');
      assert.equal(launchedHome(launch, pane, home, null), null, 'pane 1 and the qlb that launched it were not sighted');
      for (const seen of [
        { pane: 'alive', supervisor: 'exited' }, { pane: 'alive', supervisor: 'unknown' },
        { pane: 'exited', supervisor: 'alive' }, { pane: 'unknown', supervisor: 'alive' },
      ] as const) assert.equal(launchedHome(launch, pane, home, seen), null, `pane ${seen.pane}, launching qlb ${seen.supervisor}`);
      renameSync(home, join(root, 'old-watched'));
      mkdirSync(home);
      assert.equal(launchedHome(launch, pane, home, alive), null, 'the home directory was replaced');
      rmSync(home, { recursive: true });
      assert.equal(launchedHome(launch, pane, home, alive), null, 'the home is gone');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sightProcess', () => {
  const fakePs = (answer: string | Error, calls: string[][] = []): PsRunner => async (command, args) => {
    calls.push([command, ...args]);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const failed = (code: unknown): Error => Object.assign(new Error(`ps failed: ${String(code)}`), { code });

  it('reads the state and start time of one pid in one ps call', async () => {
    const calls: string[][] = [];
    assert.deepEqual(await sightProcess(4242, { runPs: fakePs('Ss   Wed Mar  5 11:50:00 2031    \n', calls) }), { state: 'running', lstart: 'Wed Mar 5 11:50:00 2031' });
    assert.deepEqual(calls, [['ps', '-p', '4242', '-o', 'stat=,lstart=']]);
    for (const stat of ['R', 'S+', 'I', 'T', 'U', 'D', 'Ss<']) {
      assert.deepEqual(await sightProcess(4242, { runPs: fakePs(`${stat}    Wed Mar  5 11:50:00 2031\n`) }), { state: 'running', lstart: 'Wed Mar 5 11:50:00 2031' }, stat);
    }
  });

  it('reads a zombie, which ps still shows with its start time, as exited', async () => {
    for (const stat of ['Z', 'Z+', 'Zs']) {
      assert.deepEqual(await sightProcess(4242, { runPs: fakePs(`${stat}    Wed Mar  5 11:50:00 2031\n`) }), { state: 'exited' }, stat);
    }
  });

  it('reads ps exiting 1 as exited only when signal 0 finds no such pid: ps also exits 1 when it is refused (Kimi P1 on #616)', async () => {
    const refused = Object.assign(new Error('ps: permission denied'), { code: 1 });
    const gone = spawnSync(process.execPath, ['--version']).pid;
    assert.deepEqual(await sightProcess(gone, { runPs: fakePs(refused) }), { state: 'exited' }, 'a reaped child');
    assert.deepEqual(await sightProcess(process.pid, { runPs: fakePs(refused) }), { state: 'unknown' }, 'this running process');
    assert.deepEqual(await sightProcess(2 ** 31, { runPs: fakePs(refused) }), { state: 'unknown' }, 'a pid signal 0 cannot check');
  });

  it('reads a failed lookup or output it cannot parse as unknown', async () => {
    for (const error of [failed('EAGAIN'), failed(2), failed(undefined)]) {
      assert.deepEqual(await sightProcess(4242, { runPs: fakePs(error) }), { state: 'unknown' }, String((error as { code?: unknown }).code));
    }
    for (const output of ['', '\n', 'Ss\n', 'Wed Mar  5 11:50:00 2031\n', 'Q    Wed Mar  5 11:50:00 2031\n', '?    Wed Mar  5 11:50:00 2031\n',
      // macOS shows a process that is still exiting, not yet a zombie, as `?E`.
      '?E   Wed Mar  5 11:50:00 2031\n',
      'Ss   tomorrow\n', 'Ss   Wed Mar  5 11:50:00 2031\nSs   Wed Mar  5 11:50:00 2031\n', 'Ss   Thu Feb 30 11:50:00 2031\n']) {
      assert.deepEqual(await sightProcess(4242, { runPs: fakePs(output) }), { state: 'unknown' }, JSON.stringify(output));
    }
  });

  it('reads a real child that exited unreaped as exited', { timeout: 60_000 }, async () => {
    // `exec sleep` never reaps, so once `ps` shows the child as a zombie it stays one until the holder dies.
    const holder = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const [chunk] = await once(holder.stdout, 'data') as [Buffer];
      const zombie = Number(String(chunk).trim());
      const stat = (): string => spawnSync('ps', ['-p', String(zombie), '-o', 'stat='], { encoding: 'utf8', env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } }).stdout;
      const deadline = performance.now() + 30_000;
      while (!/^\s*Z/.test(stat()) && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(stat(), /^\s*Z/, 'ps lists the child as a zombie');
      assert.deepEqual(await sightProcess(zombie), { state: 'exited' });
    } finally {
      holder.kill('SIGKILL');
    }
  });
});

describe('livenessOf and launchLiveness', () => {
  it('names a recorded process alive only while ps shows that pid running with the recorded start time', () => {
    const lstart = 'Wed Mar 5 11:50:00 2031';
    assert.equal(livenessOf({ state: 'running', lstart }, lstart), 'alive');
    assert.equal(livenessOf({ state: 'running', lstart: 'Wed Mar 5 11:51:00 2031' }, lstart), 'exited', 'the pid now names another process');
    assert.equal(livenessOf({ state: 'exited' }, lstart), 'exited');
    assert.equal(livenessOf({ state: 'unknown' }, lstart), 'unknown');
  });

  it('calls a launch exited when either process is confirmed gone, and unknown when neither is gone but one is unread', () => {
    const cases: Array<[Liveness, Liveness, Liveness]> = [
      ['alive', 'alive', 'alive'],
      ['exited', 'alive', 'exited'], ['alive', 'exited', 'exited'], ['exited', 'unknown', 'exited'], ['unknown', 'exited', 'exited'],
      ['alive', 'unknown', 'unknown'], ['unknown', 'alive', 'unknown'], ['unknown', 'unknown', 'unknown'],
    ];
    for (const [pane, supervisor, expected] of cases) assert.equal(launchLiveness({ pane, supervisor }), expected, `pane ${pane}, launching qlb ${supervisor}`);
  });
});

describe('codexPaneEnv', () => {
  it('drops every CODEX_, OPENAI_ and SPIFFE_ENDPOINT_SOCKET variable but the CA bundle, keeps the rest, sets CODEX_HOME and leaves its input alone', () => {
    const env = {
      PATH: '/fixture/bin', HOME: '/fixture/home', TERM: 'xterm-256color', CODEX_HOME: '/fixture/elsewhere', CODEX_ACCESS_TOKEN: 'fixture-token',
      CODEX_API_KEY: 'fixture-key', CODEX_SQLITE_HOME: '/fixture/sqlite', OPENAI_API_KEY: 'fixture-openai', OPENAI_SPIFFE_ID: 'fixture-spiffe',
      SPIFFE_ENDPOINT_SOCKET: 'unix:///fixture.sock', CODEX_CA_CERTIFICATE: '/fixture/ca.pem', CODEX_CA_CERTIFICATE_EXTRA: '/fixture/other.pem',
    };
    assert.deepEqual(codexPaneEnv(env, '/fixture/watched'), {
      PATH: '/fixture/bin', HOME: '/fixture/home', TERM: 'xterm-256color', CODEX_CA_CERTIFICATE: '/fixture/ca.pem', CODEX_HOME: '/fixture/watched',
    });
    assert.equal(env.CODEX_ACCESS_TOKEN, 'fixture-token');
  });
});

describe('trustedCodexBinary', () => {
  it('trusts only a binary its package manifest names as the entrypoint', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-codex-trusted-')));
    try {
      const binary = join(root, 'cask', 'bin', 'codex');
      mkdirSync(join(root, 'cask', 'bin'), { recursive: true });
      writeFileSync(binary, '');
      assert.equal(trustedCodexBinary(binary), null, 'no manifest');
      writeFileSync(join(root, 'cask', 'codex-package.json'), JSON.stringify({ version: '0.174.0', entrypoint: 'bin/other' }));
      assert.equal(trustedCodexBinary(binary), null, 'the manifest names another entrypoint');
      writeFileSync(join(root, 'cask', 'codex-package.json'), JSON.stringify({ version: '0.174.0', entrypoint: 'bin/codex' }));
      assert.equal(trustedCodexBinary(binary), binary);
      assert.equal(trustedCodexBinary(null), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a manifest-owned binary whose path has whitespace, since ps output cannot match it', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-codex-trusted-')));
    try {
      const binary = join(root, 'my cask', 'bin', 'codex');
      mkdirSync(join(root, 'my cask', 'bin'), { recursive: true });
      writeFileSync(binary, '');
      writeFileSync(join(root, 'my cask', 'codex-package.json'), JSON.stringify({ version: '0.174.0', entrypoint: 'bin/codex' }));
      assert.equal(installedCodexVersion(binary), '0.174.0', 'the manifest owns it');
      assert.equal(trustedCodexBinary(binary), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
