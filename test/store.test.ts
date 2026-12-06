import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openStore } from '../src/store';

const support = join(__dirname, '..', '..', 'test-support');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildV4Store } = require(join(support, 'v4-fixture.cjs')) as {
  buildV4Store: (path: string, rows?: Array<Record<string, unknown>>) => string;
};

function userVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | number | undefined;
    if (typeof row === 'number') return row;
    return row?.user_version ?? 0;
  } finally {
    db.close();
  }
}

function columns(path: string, table: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } finally {
    db.close();
  }
}

describe('store decision columns', () => {
  it('v4 fixture migrates to v5, gains strategy/provider columns, rows readable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-v4-'));
    const path = join(dir, 'qlb.db');
    buildV4Store(path, [
      {
        ts: 1000,
        requested_model: 'claude-sonnet-5',
        account_id: 'acc',
        mode: 'headroom',
        reason: 'ok',
        snapshot_json: JSON.stringify({ provider: 'anthropic' }),
      },
    ]);
    assert.equal(userVersion(path), 4);
    assert.ok(!columns(path, 'decisions').includes('strategy'));

    const store = openStore(path);
    try {
      assert.equal(userVersion(path), 6);
      const cols = columns(path, 'decisions');
      assert.ok(cols.includes('strategy'));
      assert.ok(cols.includes('provider'));
      const rows = store.listDecisions();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.mode, 'headroom');
      assert.equal(rows[0]?.strategy, null);
    } finally {
      store.close();
    }
  });

  it('ensureDecisionColumns idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-idemp-'));
    const path = join(dir, 'qlb.db');
    buildV4Store(path);
    const a = openStore(path);
    a.close();
    const b = openStore(path);
    try {
      assert.equal(userVersion(path), 6);
      const cols = columns(path, 'decisions');
      assert.equal(cols.filter((c) => c === 'strategy').length, 1);
      assert.equal(cols.filter((c) => c === 'provider').length, 1);
    } finally {
      b.close();
    }
  });

  it('v-next adds drill_began_at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-drill-began-'));
    const path = join(dir, 'qlb.db');
    const initial = openStore(path);
    initial.close();
    const db = new DatabaseSync(path);
    db.exec('ALTER TABLE lifecycle DROP COLUMN drill_began_at');
    db.close();

    const repaired = openStore(path);
    repaired.close();
    const reopened = openStore(path);
    reopened.close();

    assert.equal(columns(path, 'lifecycle').filter((column) => column === 'drill_began_at').length, 1);
  });

  it('v4 writer process holding a prepared insert keeps inserting after another process migrates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-xproc-'));
    const dbPath = join(dir, 'qlb.db');
    const ready = join(dir, 'ready');
    const go = join(dir, 'go');
    const fixture = join(support, 'v4-fixture.cjs');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
          const { writeFileSync, existsSync } = require('node:fs');
          const { DatabaseSync } = require('node:sqlite');
          const { buildV4Store } = require(${JSON.stringify(fixture)});
          buildV4Store(${JSON.stringify(dbPath)});
          const db = new DatabaseSync(${JSON.stringify(dbPath)});
          const stmt = db.prepare(
            'INSERT INTO decisions (ts, session, harness, requested_model, effort, served_model, account_id, mode, reason, snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          );
          stmt.run(1, null, null, 'claude-sonnet-5', null, null, 'a', 'headroom', 'one', '{}');
          writeFileSync(${JSON.stringify(ready)}, '1');
          const start = Date.now();
          while (!existsSync(${JSON.stringify(go)}) && Date.now() - start < 10000) {}
          stmt.run(2, null, null, 'claude-sonnet-5', null, null, 'b', 'headroom', 'two', '{}');
          db.close();
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    const waitUntil = async (file: string, ms: number) => {
      const start = Date.now();
      while (!existsSync(file) && Date.now() - start < ms) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitUntil(ready, 10_000);
    assert.ok(existsSync(ready), Buffer.concat(stderr).toString());
    const migrator = openStore(dbPath);
    writeFileSync(go, '1');
    const code: number = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c) => resolve(c ?? 1));
    });
    assert.equal(code, 0, Buffer.concat(stderr).toString());
    try {
      assert.equal(migrator.listDecisions().length, 2);
    } finally {
      migrator.close();
    }
  });

  it('v4 fixture with a pre-existing provider column completes the additive v5 migration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-rollback-'));
    const path = join(dir, 'qlb.db');
    buildV4Store(path, [
      {
        ts: 42,
        requested_model: 'claude-sonnet-5',
        account_id: 'keep',
        mode: 'headroom',
        reason: 'keep-me',
        snapshot_json: '{}',
      },
    ]);
    const db = new DatabaseSync(path);
    db.exec('ALTER TABLE decisions ADD COLUMN provider TEXT');
    db.close();

    const migrated = openStore(path);
    migrated.close();
    assert.equal(userVersion(path), 6);
    const cols = columns(path, 'decisions');
    assert.ok(cols.includes('strategy'));
    assert.ok(cols.includes('provider'));
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      const row = check.prepare('SELECT account_id, reason FROM decisions').get() as {
        account_id: string;
        reason: string;
      };
      assert.equal(row.account_id, 'keep');
      assert.equal(row.reason, 'keep-me');
    } finally {
      check.close();
    }
  });
});

describe('Codex observations', () => {
  function openObservationStore() {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-observations-'));
    return openStore(join(dir, 'qlb.db'));
  }

  function privateDb(store: ReturnType<typeof openStore>): DatabaseSync {
    return (store as unknown as { db: DatabaseSync }).db;
  }

  function observationCount(store: ReturnType<typeof openStore>): number {
    return Number((privateDb(store).prepare('SELECT COUNT(*) AS count FROM codex_live_observations').get() as { count: number }).count);
  }

  function reloginCount(store: ReturnType<typeof openStore>): number {
    return Number((privateDb(store).prepare('SELECT COUNT(*) AS count FROM relogin_events').get() as { count: number }).count);
  }

  it('an unchanged read updates lastObservedAt and appends nothing', () => {
    const store = openObservationStore();
    try {
      store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-a', by: 'qlb-switch', now: 100 });
      const result = store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-a', by: 'qlb-watch', now: 200 });

      assert.deepEqual(result, { appended: false, wipedEvent: false });
      assert.equal(store.getConfig('codex.lastObservedAt'), '200');
      assert.equal(observationCount(store), 1);
      assert.equal(reloginCount(store), 0);
    } finally {
      store.close();
    }
  });

  it('recordCodexObservation accepts by=qlb-active, qlb-gate and qlb-verify-l13 and appends on an identity change', () => {
    const store = openObservationStore();
    try {
      const active = store.recordCodexObservation({ identity: 'active:account', lineageFp: 'lineage-a', by: 'qlb-active', now: 100 });
      const gate = store.recordCodexObservation({ identity: 'gate:account', lineageFp: 'lineage-a', by: 'qlb-gate', now: 200 });
      const verify = store.recordCodexObservation({ identity: 'verify:account', lineageFp: 'lineage-a', by: 'qlb-verify-l13', now: 300 });

      assert.deepEqual([active, gate, verify], [
        { appended: true, wipedEvent: false },
        { appended: true, wipedEvent: false },
        { appended: true, wipedEvent: false },
      ]);
      assert.equal(observationCount(store), 3);
    } finally {
      store.close();
    }
  });

  it('a changed lineage appends one row', () => {
    const store = openObservationStore();
    try {
      store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-a', by: 'qlb-switch', now: 100 });
      const result = store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-b', by: 'qlb-watch', now: 200 });

      assert.deepEqual(result, { appended: true, wipedEvent: false });
      assert.equal(observationCount(store), 2);
      assert.deepEqual(
        { ...(privateDb(store).prepare('SELECT ts, identity, lineage_fp, by FROM codex_live_observations ORDER BY ts DESC, id DESC LIMIT 1').get() as object) },
        { ts: 200, identity: 'user:account', lineage_fp: 'lineage-b', by: 'qlb-watch' },
      );
    } finally {
      store.close();
    }
  });

  it('a wipe appends one observation and one wiped event atomically', () => {
    const store = openObservationStore();
    try {
      store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-a', by: 'qlb-switch', now: 100 });
      const result = store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-watch', now: 200 });

      assert.deepEqual(result, { appended: true, wipedEvent: true });
      assert.equal(observationCount(store), 2);
      assert.deepEqual(
        { ...(privateDb(store).prepare('SELECT ts, provider, account_id, kind, detail, evidence, user_denied_at FROM relogin_events').get() as object) },
        { ts: 200, provider: 'openai-codex', account_id: null, kind: 'wiped', detail: 'wiped', evidence: 'wiped', user_denied_at: null },
      );
    } finally {
      store.close();
    }
  });

  it('a repeated wipe writes neither', () => {
    const store = openObservationStore();
    try {
      store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-switch', now: 100 });
      const result = store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-reconcile', now: 200 });

      assert.deepEqual(result, { appended: false, wipedEvent: false });
      assert.equal(store.getConfig('codex.lastObservedAt'), '200');
      assert.equal(observationCount(store), 1);
      assert.equal(reloginCount(store), 1);
    } finally {
      store.close();
    }
  });

  it('a failure inside the transaction writes neither row', () => {
    const store = openObservationStore();
    try {
      store.recordCodexObservation({ identity: 'user:account', lineageFp: 'lineage-a', by: 'qlb-switch', now: 100 });
      privateDb(store).exec(`CREATE TEMP TRIGGER fail_wiped_event BEFORE INSERT ON relogin_events
        BEGIN SELECT RAISE(ABORT, 'x'); END`);

      assert.throws(
        () => store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-watch', now: 200 }),
        /x/,
      );
      assert.equal(store.getConfig('codex.lastObservedAt'), '100');
      assert.equal(observationCount(store), 1);
      assert.equal(reloginCount(store), 0);
    } finally {
      store.close();
    }
  });
});

describe('Codex switch commit primitive', () => {
  function openCommitStore() {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-store-commit-codex-switch-'));
    return openStore(join(dir, 'qlb.db'));
  }

  function commitInput(overrides: Partial<Parameters<ReturnType<typeof openStore>['commitCodexSwitch']>[0]> = {}) {
    return {
      now: 1_000,
      accountId: 'to:account',
      setBy: 'auto' as const,
      fromAccount: 'from:account',
      toAccount: 'to:account',
      trigger: 'proactive',
      outcome: 'ok',
      attempt: 'attempt-1',
      via: 'switch' as const,
      openSessionsJson: '[{"pid":44}]',
      publishedAt: 900,
      published: { fp: 'sha256:published-to', adoptedExternal: false } as { fp: string; adoptedExternal: boolean } | null,
      committedAt: 1_000,
      detail: 'verified',
      outgoing: 'from:account',
      target: 'to:account',
      observation: { identity: 'to:account', lineageFp: 'lineage-to' },
      decision: { leftHeadroom: 23, leftRecoveryAt: 2_000, leftTrigger: 'headroom' },
      ...overrides,
    };
  }

  function commitDb(store: ReturnType<typeof openStore>): DatabaseSync {
    return (store as unknown as { db: DatabaseSync }).db;
  }

  function tableCount(store: ReturnType<typeof openStore>, table: string): number {
    return Number((commitDb(store).prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count);
  }

  it('commitCodexSwitch writes every step-5 effect in one transaction', () => {
    const store = openCommitStore();
    try {
      const id = store.commitCodexSwitch(commitInput());
      assert.equal(id, 1);
      assert.deepEqual(store.getActiveLogin('openai-codex'), {
        provider: 'openai-codex', accountId: 'to:account', since: 1_000, setBy: 'auto',
      });
      for (const [key, value] of Object.entries({
        'cooldown.openai-codex': '301000',
        'auto.openai-codex.lastSwitchFrom': 'from:account',
        'auto.openai-codex.lastSwitchTo': 'to:account',
        'auto.openai-codex.leftHeadroom': '23',
        'auto.openai-codex.leftRecoveryAt': '2000',
        'auto.openai-codex.leftTrigger': 'headroom',
        'codex.lastObservedAt': '1000',
      })) assert.equal(store.getConfig(key), value, key);
      assert.deepEqual(
        { ...(commitDb(store).prepare('SELECT provider, from_account, to_account, trigger, outcome, steps_json, open_sessions_json, published_at, committed_at, detail FROM switch_log').get() as object) },
        {
          provider: 'openai-codex', from_account: 'from:account', to_account: 'to:account', trigger: 'proactive', outcome: 'ok',
          steps_json: '{"attempt":"attempt-1","via":"switch","publishedFp":"sha256:published-to","lifecycle":"none"}', open_sessions_json: '[{"pid":44}]',
          published_at: 900, committed_at: 1_000, detail: 'verified',
        },
      );
      assert.deepEqual(
        { ...(commitDb(store).prepare('SELECT identity, lineage_fp, by, ts FROM codex_live_observations').get() as object) },
        { identity: 'to:account', lineage_fp: 'lineage-to', by: 'qlb-switch', ts: 1_000 },
      );
      assert.deepEqual(
        { ...(commitDb(store).prepare('SELECT switch_id, provider, outgoing, target, next_at, until FROM codex_watch').get() as object) },
        { switch_id: id, provider: 'openai-codex', outgoing: 'from:account', target: 'to:account', next_at: 121_000, until: 301_000 },
      );
    } finally {
      store.close();
    }
  });

  it('ok writes auto.openai-codex.lastSwitchFrom and lastSwitchTo and a manual switch deletes lastSwitchTo', () => {
    const store = openCommitStore();
    try {
      store.commitCodexSwitch(commitInput());
      assert.equal(store.getConfig('auto.openai-codex.lastSwitchFrom'), 'from:account');
      assert.equal(store.getConfig('auto.openai-codex.lastSwitchTo'), 'to:account');
      store.commitCodexSwitch(commitInput({
        now: 2_000, attempt: 'attempt-2', trigger: 'manual', setBy: 'manual',
        fromAccount: 'to:account', toAccount: 'from:account', outgoing: 'to:account', target: 'from:account',
      }));
      assert.equal(store.getConfig('auto.openai-codex.lastSwitchFrom'), 'to:account');
      assert.equal(store.getConfig('auto.openai-codex.lastSwitchTo'), null);
    } finally {
      store.close();
    }
  });

  it('null S45 values delete their keys', () => {
    const store = openCommitStore();
    try {
      for (const key of [
        'auto.openai-codex.lastSwitchTo',
        'auto.openai-codex.leftHeadroom',
        'auto.openai-codex.leftRecoveryAt',
        'auto.openai-codex.leftTrigger',
      ]) store.setConfig(key, 'stale');
      store.commitCodexSwitch(commitInput({
        trigger: 'manual', setBy: 'manual',
        decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null },
      }));
      for (const key of [
        'auto.openai-codex.lastSwitchTo',
        'auto.openai-codex.leftHeadroom',
        'auto.openai-codex.leftRecoveryAt',
        'auto.openai-codex.leftTrigger',
      ]) assert.equal(store.getConfig(key), null, key);
    } finally {
      store.close();
    }
  });

  it('a failure in any statement writes none of them', () => {
    const failures: Array<[string, (db: DatabaseSync) => void]> = [
      ['active login', (db) => db.exec("CREATE TEMP TRIGGER fail_active BEFORE INSERT ON active_login BEGIN SELECT RAISE(ABORT, 'active'); END")],
      ['cooldown', (db) => db.exec("CREATE TEMP TRIGGER fail_cooldown BEFORE INSERT ON config WHEN NEW.key = 'cooldown.openai-codex' BEGIN SELECT RAISE(ABORT, 'cooldown'); END")],
      ['last switch from', (db) => db.exec("CREATE TEMP TRIGGER fail_from BEFORE INSERT ON config WHEN NEW.key = 'auto.openai-codex.lastSwitchFrom' BEGIN SELECT RAISE(ABORT, 'from'); END")],
      ['last switch to', (db) => db.exec("CREATE TEMP TRIGGER fail_to BEFORE INSERT ON config WHEN NEW.key = 'auto.openai-codex.lastSwitchTo' BEGIN SELECT RAISE(ABORT, 'to'); END")],
      ['left headroom', (db) => db.exec("CREATE TEMP TRIGGER fail_headroom BEFORE INSERT ON config WHEN NEW.key = 'auto.openai-codex.leftHeadroom' BEGIN SELECT RAISE(ABORT, 'headroom'); END")],
      ['left recovery', (db) => db.exec("CREATE TEMP TRIGGER fail_recovery BEFORE INSERT ON config WHEN NEW.key = 'auto.openai-codex.leftRecoveryAt' BEGIN SELECT RAISE(ABORT, 'recovery'); END")],
      ['left trigger', (db) => db.exec("CREATE TEMP TRIGGER fail_trigger BEFORE INSERT ON config WHEN NEW.key = 'auto.openai-codex.leftTrigger' BEGIN SELECT RAISE(ABORT, 'trigger'); END")],
      ['switch row', (db) => db.exec("CREATE TEMP TRIGGER fail_switch BEFORE INSERT ON switch_log BEGIN SELECT RAISE(ABORT, 'switch'); END")],
      ['observation timestamp', (db) => db.exec("CREATE TEMP TRIGGER fail_observed BEFORE INSERT ON config WHEN NEW.key = 'codex.lastObservedAt' BEGIN SELECT RAISE(ABORT, 'observed'); END")],
      ['observation', (db) => db.exec("CREATE TEMP TRIGGER fail_observation BEFORE INSERT ON codex_live_observations BEGIN SELECT RAISE(ABORT, 'observation'); END")],
      ['watch', (db) => db.exec("CREATE TEMP TRIGGER fail_watch BEFORE INSERT ON codex_watch BEGIN SELECT RAISE(ABORT, 'watch'); END")],
    ];
    for (const [name, inject] of failures) {
      const store = openCommitStore();
      try {
        inject(commitDb(store));
        const before = Object.fromEntries(
          ['active_login', 'switch_log', 'codex_live_observations', 'codex_watch', 'config']
            .map((table) => [table, tableCount(store, table)]),
        );
        assert.throws(() => store.commitCodexSwitch(commitInput()), Error, name);
        for (const [table, count] of Object.entries(before)) {
          assert.equal(tableCount(store, table), count, `${name}: ${table}`);
        }
      } finally {
        store.close();
      }
    }
  });

  it("listCodexWatches returns every codex_watch row as a CodexWatch with the switch row's attempt, trigger, publishedAt and openSessions", () => {
    const store = openCommitStore();
    try {
      const firstId = store.commitCodexSwitch(commitInput({
        openSessionsJson: '[{"pid":44,"lstart":"2026-01-01 00:00:00","host":"first"}]',
      }));
      const secondId = store.commitCodexSwitch(commitInput({
        now: 2_000,
        attempt: 'attempt-2',
        fromAccount: 'to:account',
        toAccount: 'third:account',
        outgoing: 'to:account',
        target: 'third:account',
        trigger: 'manual',
        publishedAt: 1_900,
        openSessionsJson: '[{"pid":45,"lstart":"2026-01-02 00:00:00","host":"second"}]',
      }));

      assert.deepEqual(store.listCodexWatches(), [
        {
          switchId: firstId,
          outgoing: 'from:account',
          target: 'to:account',
          until: 301_000,
          trigger: 'proactive',
          publishedAt: 900,
          attempt: 'attempt-1',
          openSessions: [{ pid: 44, lstart: '2026-01-01 00:00:00', host: 'first' }],
        },
        {
          switchId: secondId,
          outgoing: 'to:account',
          target: 'third:account',
          until: 302_000,
          trigger: 'manual',
          publishedAt: 1_900,
          attempt: 'attempt-2',
          openSessions: [{ pid: 45, lstart: '2026-01-02 00:00:00', host: 'second' }],
        },
      ]);
    } finally {
      store.close();
    }
  });

  it('findCommittedSwitchByAttempt finds the committed row', () => {
    const store = openCommitStore();
    try {
      const id = store.commitCodexSwitch(commitInput());
      assert.deepEqual(store.findCommittedSwitchByAttempt('openai-codex', 'attempt-1'), {
        id, ts: 1_000, provider: 'openai-codex', fromAccount: 'from:account', toAccount: 'to:account',
        trigger: 'proactive', outcome: 'ok', detail: 'verified',
        stepsJson: '{"attempt":"attempt-1","via":"switch","publishedFp":"sha256:published-to","lifecycle":"none"}', openSessionsJson: '[{"pid":44}]',
        publishedAt: 900, committedAt: 1_000,
      });
      assert.equal(store.findCommittedSwitchByAttempt('openai-codex', 'missing'), null);
    } finally {
      store.close();
    }
  });
  it('findCommittedSwitchByAttempt ignores a malformed steps_json row and still finds the committed row', () => {
    const store = openCommitStore();
    try {
      const id = store.commitCodexSwitch(commitInput());
      commitDb(store).prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, steps_json)
        VALUES (2000, 'openai-codex', 'to:account', 'manual', 'refused', 'not json')`).run();
      assert.equal(store.findCommittedSwitchByAttempt('openai-codex', 'attempt-1')?.id, id);
      assert.equal(store.findCommittedSwitchByAttempt('openai-codex', 'missing'), null);
    } finally {
      store.close();
    }
  });

  it('findCommittedSwitchByAttempt skips a refusal row with the same attempt', () => {
    const store = openCommitStore();
    try {
      const id = store.commitCodexSwitch(commitInput());
      store.recordSwitch({
        ts: 2_000, provider: 'openai-codex', fromAccount: 'from:account', toAccount: 'to:account',
        trigger: 'manual', outcome: 'refused', detail: 'switch-busy',
        stepsJson: JSON.stringify({ attempt: 'attempt-1', via: 'switch' }), publishedAt: null,
      });
      assert.equal(store.findCommittedSwitchByAttempt('openai-codex', 'attempt-1')?.id, id);
      store.recordSwitch({
        ts: 3_000, provider: 'openai-codex', fromAccount: 'from:account', toAccount: 'to:account',
        trigger: 'manual', outcome: 'refused', detail: 'switch-busy',
        stepsJson: JSON.stringify({ attempt: 'attempt-only-refused', via: 'switch' }), publishedAt: null,
      });
      assert.equal(store.findCommittedSwitchByAttempt('openai-codex', 'attempt-only-refused'), null);
    } finally {
      store.close();
    }
  });

  it('a journal-recovery commit records its observation by qlb-reconcile', () => {
    const store = openCommitStore();
    try {
      store.commitCodexSwitch(commitInput({ via: 'journal', setBy: 'journal' }));
      assert.equal(
        (commitDb(store).prepare('SELECT by FROM codex_live_observations').get() as { by: string }).by,
        'qlb-reconcile',
      );
    } finally {
      store.close();
    }
  });
});

describe('Codex recovery fence resolution — C6-20', () => {
  function openFenceStore() { return openStore(join(mkdtempSync(join(tmpdir(), 'qlb-store-fence-')), 'qlb.db')); }
  function fenceFor(store: ReturnType<typeof openStore>) {
    const id = store.commitCodexSwitch({ now: 100, accountId: 'to:account', setBy: 'manual', fromAccount: 'from:account',
      toAccount: 'to:account', trigger: 'manual', outcome: 'ok', attempt: 'switch-attempt', via: 'switch', openSessionsJson: '[]',
      publishedAt: 90, published: { fp: 'to-fp', adoptedExternal: false }, committedAt: 100, outgoing: 'from:account', target: 'to:account',
      observation: { identity: 'to:account', lineageFp: 'to-fp' }, decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null } });
    return { v: 1 as const, switchId: id, attempt: 'fence-attempt', from: 'from:account', to: 'to:account', publishedAt: 90,
      reason: 'slot-split', involvedAccounts: ['from:account', 'to:account'], since: 101 };
  }
  function fenceState(store: ReturnType<typeof openStore>) {
    const db = (store as unknown as { db: DatabaseSync }).db;
    return {
      fence: store.getConfig('codex.recoveryFence'),
      active: { ...(db.prepare("SELECT account_id, set_by, since FROM active_login WHERE provider = 'openai-codex'").get() as object) },
      watches: (db.prepare('SELECT switch_id FROM codex_watch ORDER BY switch_id').all() as Array<{ switch_id: number }>).map((row) => row.switch_id),
      rows: (db.prepare(`SELECT ts, from_account, to_account, trigger, outcome, detail, published_at, committed_at, steps_json
        FROM switch_log ORDER BY id`).all() as object[]).map((row) => ({ ...row })),
    };
  }

  it('commitFenceResolution writes the effect row with the fence\'s published_at and via fence, deletes the fence and the codex_watch row, in one transaction', () => {
    const store = openFenceStore();
    try {
      const fence = fenceFor(store); store.setRecoveryFence(fence);
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (999, 'openai-codex', 'x:account', 'y:account', 1, 2)").run();
      const before = fenceState(store);
      assert.deepEqual(before.watches, [fence.switchId, 999]);
      const resolve = () => store.commitFenceResolution({ fence, effect: { outcome: 'reverted-by-codex', accountId: 'from:account' },
        setActive: 'from:account', attempt: fence.attempt, now: 200 });
      // One transaction: a failure in its last statement (the codex_watch delete) undoes every earlier write.
      db.exec("CREATE TEMP TRIGGER fail_watch_delete BEFORE DELETE ON codex_watch BEGIN SELECT RAISE(ABORT, 'watch'); END");
      assert.throws(resolve, /watch/);
      assert.deepEqual(fenceState(store), before);
      db.exec('DROP TRIGGER fail_watch_delete');

      const id = resolve();
      const after = fenceState(store);
      assert.equal(after.fence, null);
      assert.equal(store.hasConfig('codex.recoveryFence'), false);
      assert.deepEqual(after.watches, [999]);
      assert.deepEqual(after.active, { account_id: 'from:account', set_by: 'adopt', since: 200 });
      assert.deepEqual(after.rows, [...before.rows, { ts: 200, from_account: 'from:account', to_account: 'to:account', trigger: 'manual',
        outcome: 'reverted-by-codex', detail: null, published_at: 90, committed_at: null, steps_json: '{"attempt":"fence-attempt","via":"fence"}' }]);
      assert.equal((db.prepare('SELECT MAX(id) AS id FROM switch_log').get() as { id: number }).id, id);
    } finally { store.close(); }
  });

  it('a failure inside commitFenceResolution leaves the fence', () => {
    const store = openFenceStore();
    try {
      const fence = fenceFor(store); store.setRecoveryFence(fence);
      const db = (store as unknown as { db: DatabaseSync }).db;
      const before = fenceState(store);
      db.exec("CREATE TEMP TRIGGER fail_fence_delete BEFORE DELETE ON config WHEN OLD.key = 'codex.recoveryFence' BEGIN SELECT RAISE(ABORT, 'fence'); END");
      assert.throws(() => store.commitFenceResolution({ fence, effect: { outcome: 'failed', detail: 'wiped' },
        setActive: null, attempt: fence.attempt, now: 200 }), /fence/);
      // The fence, the active login, the watch row and switch_log are exactly as before.
      assert.deepEqual(fenceState(store), before);
      assert.deepEqual(JSON.parse(store.getConfig('codex.recoveryFence')!), fence);
    } finally { store.close(); }
  });

  it('setRecoveryFence never narrows a stored \'*\' fence to an account list (C6-20 r1)', () => {
    const store = openFenceStore();
    try {
      const fence = fenceFor(store);
      store.setRecoveryFence({ ...fence, reason: 'logged-out', involvedAccounts: '*' });
      store.setRecoveryFence({ ...fence, reason: 'target-ancestor', involvedAccounts: ['from:account', 'to:account'] });
      assert.deepEqual(JSON.parse(store.getConfig('codex.recoveryFence')!), { ...fence, reason: 'target-ancestor', involvedAccounts: '*' });
    } finally { store.close(); }
  });

  it('setRecoveryFence keeps a stored target-changed reason until the fence is cleared (C6-20 r2)', () => {
    const store = openFenceStore();
    try {
      const fence = fenceFor(store);
      store.setRecoveryFence({ ...fence, reason: 'target-changed' });
      store.setRecoveryFence({ ...fence, reason: 'slot-split', involvedAccounts: ['from:account', 'to:account', 'c:account'] });
      assert.deepEqual(JSON.parse(store.getConfig('codex.recoveryFence')!), { ...fence, reason: 'target-changed',
        involvedAccounts: ['c:account', 'from:account', 'to:account'] });
      // A non-target-changed reason still follows the latest verdict.
      store.clearRecoveryFence();
      store.setRecoveryFence({ ...fence, reason: 'slot-split' });
      store.setRecoveryFence({ ...fence, reason: 'target-ancestor' });
      assert.equal(JSON.parse(store.getConfig('codex.recoveryFence')!).reason, 'target-ancestor');
    } finally { store.close(); }
  });
});

describe('Pi export target provenance', () => {
  it('pi_export_targets rows carry recorded_by: replace keeps each row\'s tag, recordIfEmpty tags pool-inventory, delete removes only one tag\'s rows', () => {
    const store = openStore(':memory:');
    try {
      store.replacePiExportTargets('anthropic', [
        { provider: 'anthropic', target: 'migrated', slotAccountId: 'slot-migrated', lineageFp: 'fp-migrated', recordedAt: 1, recordedBy: 'pi-migrate' },
        { provider: 'anthropic', target: 'inventory', slotAccountId: 'slot-inventory', lineageFp: 'fp-inventory', recordedAt: 2 },
      ]);
      assert.deepEqual(store.listPiExportTargets('anthropic').map((row) => ({ ...row })), [
        { provider: 'anthropic', target: 'inventory', slotAccountId: 'slot-inventory', lineageFp: 'fp-inventory', recordedAt: 2, recordedBy: 'pool-inventory' },
        { provider: 'anthropic', target: 'migrated', slotAccountId: 'slot-migrated', lineageFp: 'fp-migrated', recordedAt: 1, recordedBy: 'pi-migrate' },
      ]);
      assert.equal(store.deletePiExportTargets('anthropic', 'pi-migrate'), 1);
      assert.deepEqual(store.listPiExportTargets('anthropic').map((row) => ({ ...row })), [
        { provider: 'anthropic', target: 'inventory', slotAccountId: 'slot-inventory', lineageFp: 'fp-inventory', recordedAt: 2, recordedBy: 'pool-inventory' },
      ]);
      assert.deepEqual(store.recordPiExportTargetsIfEmpty('xai', [{
        provider: 'xai', target: 'default', slotAccountId: 'slot-xai', lineageFp: 'fp-xai', recordedAt: 3,
      }], () => ({ ok: true })), { ok: true });
      assert.deepEqual(store.listPiExportTargets('xai').map((row) => ({ ...row })), [{
        provider: 'xai', target: 'default', slotAccountId: 'slot-xai', lineageFp: 'fp-xai', recordedAt: 3, recordedBy: 'pool-inventory',
      }]);
    } finally {
      store.close();
    }
  });

  it('an existing user_version=5 qlb.db without recorded_by is backed up and gains the column on open, its rows read as pool-inventory, and a second open takes no further backup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-pi-export-target-provenance-'));
    const path = join(dir, 'qlb.db');
    const initial = openStore(path);
    initial.replacePiExportTargets('anthropic', [{
      provider: 'anthropic', target: 'pool-a', slotAccountId: 'slot-a', lineageFp: 'fp-a', recordedAt: 1,
    }]);
    initial.close();

    const beforeDrop = new DatabaseSync(path);
    beforeDrop.exec('ALTER TABLE pi_export_targets DROP COLUMN recorded_by');
    assert.equal((beforeDrop.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
    assert.equal((beforeDrop.prepare('PRAGMA table_info(pi_export_targets)').all() as Array<{ name: string }>).length, 5);
    beforeDrop.close();

    const backupsDir = join(dir, 'backups');
    const backupsBefore = readdirSync(backupsDir).filter((file) => file.endsWith('.sqlite'));
    const corrected = openStore(path);
    try {
      const backups = readdirSync(backupsDir).filter((file) => file.endsWith('.sqlite'));
      assert.equal(backups.length, backupsBefore.length + 1);
      const correctionBackup = backups.find((file) => !backupsBefore.includes(file));
      assert.ok(correctionBackup);
      const backup = new DatabaseSync(join(backupsDir, correctionBackup), { readOnly: true });
      try {
        assert.equal((backup.prepare('PRAGMA table_info(pi_export_targets)').all() as Array<{ name: string }>).some(({ name }) => name === 'recorded_by'), false);
      } finally {
        backup.close();
      }
      const live = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal((live.prepare('PRAGMA table_info(pi_export_targets)').all() as Array<{ name: string }>).some(({ name }) => name === 'recorded_by'), true);
      } finally {
        live.close();
      }
      assert.deepEqual(corrected.listPiExportTargets('anthropic').map((row) => ({ ...row })), [{
        provider: 'anthropic', target: 'pool-a', slotAccountId: 'slot-a', lineageFp: 'fp-a', recordedAt: 1, recordedBy: 'pool-inventory',
      }]);
      corrected.close();
      const reopened = openStore(path);
      reopened.close();
      assert.equal(readdirSync(backupsDir).filter((file) => file.endsWith('.sqlite')).length, backups.length);
    } finally {
      // The store may already be closed after the second-open assertion.
      try { corrected.close(); } catch { /* already closed */ }
    }
  });
});

describe('Codex slot lineage chains', () => {
  it('listCodexSlotLineageChains follows lineage_log edges in both directions and omits archived and dead slots', () => {
    const store = openStore(':memory:');
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare(`INSERT INTO codex_slots (
        account_id, chatgpt_user_id, chatgpt_account_id, fingerprint, prev_fingerprint, dead, source, archived_at, added_at
      ) VALUES
        ('slot-a', 'user-a', 'account-a', 'F1', 'F0', 0, 'import-active', NULL, 1),
        ('slot-b', 'user-b', 'account-b', 'B1', 'B0', 0, 'import-active', 2, 1),
        ('slot-c', 'user-c', 'account-c', 'C1', 'C0', 1, 'import-active', NULL, 1)`).run();
      db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by) VALUES
        (1, 'openai-codex', 'slot-a', 'F0', 'F1', 'fixture', 'test'),
        (2, 'openai-codex', 'slot-a', 'F1', 'F2', 'fixture', 'test')`).run();

      assert.deepEqual(store.listCodexSlotLineageChains().map(({ lineages, ...slot }) => ({
        ...slot, lineages: new Set(lineages),
      })), [{ accountId: 'slot-a', source: 'import-active', lineages: new Set(['F1', 'F0', 'F2']) }]);
    } finally {
      store.close();
    }
  });
});
