import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  activeDrillAttempt,
  CSWAP_RESTORE_PENDING,
  CUTOVER_BEGIN_IN_PROGRESS,
  PHASE_RULES,
  RETIREMENT_IN_PROGRESS,
  assertAdmitted,
  beginCutover,
  beginRetirementFence,
  clearRetirementFence,
  drillActive,
  commitCutover,
  extendWindowInConnection,
  lifecycleCheck,
  abortDrill,
  admitBreakerRowsWrite,
  drillAttemptId,
  markDrillBegan,
  markDrillDone,
  phase,
  phaseForConnection,
  retirementLockPath,
  transition,
  withRetirementMutationLock,
  closeLifecycle,
} from '../src/lifecycle';
import { cutoverBegin } from '../src/commands/cutover';
import { CSWAP_ANTHROPIC_STORE, CONSUME_STATE } from '../src/cswap-consume';
import { evaluateRetirementGates, type CswapRetireDependencies } from '../src/cswap-retire';
import lifecycleCommand from '../src/commands/lifecycle';
import { resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { gateLifecycleAdmissionCode, runExecutingCommand } from '../src/app';
import type { CswapAgent } from '../src/cswap-agent';
import { SCHEMA_VERSION } from '../src/schema-version';
import { FAIL_STEP_8_STEPS, openCutoverWindow, recordDrillFacts, recordSwitchFacts, recordUndoMarker } from '../test-support/drill-facts';

function fixtureStore() {
  return openStore(join(mkdtempSync(join(tmpdir(), 'qlb-lifecycle-')), 'qlb.db'));
}

function resolveUndoCswap(
  args: string[],
  execute: (args: string[], context: CommandContext) => Promise<number> | number,
) {
  const match = resolveCommand(['undo', 'cswap', ...args], [{ name: 'undo cswap', execute }]);
  assert.ok(match);
  return match;
}

const testRetirementLockFs = {
  exists: existsSync,
  mkdir: (path: string, options: { recursive?: boolean; mode?: number }) => { mkdirSync(path, options); },
  readFile: (path: string) => readFileSync(path, 'utf8'),
  remove: (path: string) => { rmSync(path, { recursive: true, force: true }); },
  writeOwner: (path: string, owner: { pid: number; token: string }) => { writeFileSync(path, `${JSON.stringify(owner)}\n`); },
};

// @ts-expect-error S57 requires every CswapAgent to implement drain.
const agentMissingDrain: CswapAgent = {
  bootout: () => ({ ok: true }),
  disable: () => ({ ok: true }),
  movePlist: () => ({ ok: true }),
  restorePlist: () => ({ ok: true }),
};
void agentMissingDrain;

function prepareCommit(store: ReturnType<typeof openStore>): void {
  insertClaudeImport(store);
  store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-a', toAccount: 'claude-b', trigger: 'manual', outcome: 'ok' });
  store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-b', toAccount: 'claude-a', trigger: 'manual', outcome: 'ok' });
  store.setConfig('keychain.liveItemsAuthorizedAt', '1');
  for (const provider of ['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter']) {
    store.setConfig(`pi.${provider}.state`, 'migrated');
  }
}

function insertClaudeImport(store: ReturnType<typeof openStore>): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.prepare(`INSERT INTO claude_slots (account_id, slot_num, config_json, added_at)
      VALUES (?, ?, ?, ?)`).run('claude-a', 1, '{}', Date.now());
  } finally { db.close(); }
}

function prepareDeferredCommit(store: ReturnType<typeof openStore>): void {
  beginCutover(store, 10);
  insertClaudeImport(store);
  store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-a', toAccount: 'claude-b', trigger: 'manual', outcome: 'ok' });
  store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-b', toAccount: 'claude-a', trigger: 'manual', outcome: 'ok' });
  store.setConfig('keychain.liveItemsAuthorizedAt', '19');
}

function retirementGateDeps(now: number): CswapRetireDependencies {
  return {
    now: () => now,
    stateDir: '/fixture', backupsDir: '/fixture/backups', journalDir: '/fixture/journal',
    doctor: () => ({ overall: 'PASS', autoAgent: 'PASS' }),
    reportReceiptPasses: () => true,
    drillRowsPresent: () => true,
    hasUnadoptedStash: () => false,
    claudeSlotsPass: () => true,
    slots: () => [],
    cswapItems: () => [],
    readSlotFingerprint: () => 'fixture',
    effects: {
      drainCswap: () => ({ ok: true }),
      archiveCswap: () => {}, deleteCswapItems: () => {}, uninstallCswap: () => {},
      removeCswapLaunchArtifacts: () => {}, deletePiBaselines: () => {}, archiveExpiredStash: () => {},
    },
  };
}

describe('lifecycle (AC49)', () => {
  it('starts one durable cutover and SQLite itself rejects a second open row', () => {
    const store = fixtureStore();
    try {
      const started = beginCutover(store, 1_000);
      assert.equal(started.state, 'cutting-over');
      assert.equal(phase(store).state, 'cutting-over');
      assert.throws(() => beginCutover(store, 2_000), /SQLITE_CONSTRAINT/);
    } finally { store.close(); }
  });

  it('drillActive is true only in cutover after beginning and before completion', () => {
    assert.equal(drillActive({ state: 'cutover', drillBeganAt: null, drillDoneAt: null }), false);
    assert.equal(drillActive({ state: 'cutover', drillBeganAt: 1, drillDoneAt: null }), true);
    assert.equal(drillActive({ state: 'cutover', drillBeganAt: 1, drillDoneAt: 2 }), false);
    assert.equal(drillActive({ state: 'retired', drillBeganAt: 1, drillDoneAt: null }), false);
  });

  it('phase() exposes drillBeganAt', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 1);
      assert.equal(transition(store, 'cutover', 2).ok, true);
      openCutoverWindow(store, 2);
      assert.equal(markDrillBegan(store, 3).ok, true);
      assert.equal(phase(store).drillBeganAt, 3);
    } finally { store.close(); }
  });

  it('commit --pi-deferred succeeds with consume on', () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);

      assert.equal(commitCutover(store, { now: 20, piDeferred: true, releaseSha: 'fixture-release' }).ok, true);
      assert.equal(phase(store).releaseSha, 'fixture-release');
      assert.equal(store.getConfig('cutover.piDeferredAt'), '20');
    } finally { store.close(); }
  });

  it('rolls back the deferred transition when its marker cannot be written', () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);
      const db = new DatabaseSync(store.dbPath);
      try {
        db.exec(`CREATE TRIGGER reject_pi_deferred_marker BEFORE INSERT ON config
          WHEN NEW.key = 'cutover.piDeferredAt'
          BEGIN SELECT RAISE(ABORT, 'deferred marker failure'); END`);
      } finally { db.close(); }

      assert.throws(() => commitCutover(store, { now: 20, piDeferred: true }), /deferred marker failure/);
      assert.equal(phase(store).state, 'cutting-over');
      assert.equal(store.getConfig('cutover.piDeferredAt'), null);
    } finally { store.close(); }
  });

  it('refuses when consume changes inside the deferred commit transaction', () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);
      const runImmediate = store.runImmediate.bind(store);
      let changedInsideTransaction = false;
      store.runImmediate = function <T>(fn: () => T): T {
        return runImmediate(() => {
          changedInsideTransaction = true;
          store.upsertMigration(CSWAP_ANTHROPIC_STORE, 'NATIVE', '{}', 21);
          return fn();
        });
      };

      assert.equal(commitCutover(store, { now: 20, piDeferred: true }).code, 'pi-deferred-needs-consume');
      assert.equal(changedInsideTransaction, true);
      assert.equal(phase(store).state, 'cutting-over');
      assert.equal(store.getConfig('cutover.piDeferredAt'), null);
    } finally { store.close(); }
  });

  it('refuses with consume off', () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, 'MIRRORED', '{}', 20);

      assert.equal(commitCutover(store, { now: 20, piDeferred: true }).code, 'pi-deferred-needs-consume');
      assert.equal(phase(store).state, 'cutting-over');
      assert.equal(store.getConfig('cutover.piDeferredAt'), null);
    } finally { store.close(); }
  });

  it('plain commit still refuses pi-state-missing', () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);

      assert.equal(commitCutover(store, { now: 20 }).code, 'pi-state-missing:anthropic');
      assert.equal(phase(store).state, 'cutting-over');
    } finally { store.close(); }
  });

  it('retire still refuses pi-state-invalid after a deferred commit', async () => {
    const store = fixtureStore();
    try {
      prepareDeferredCommit(store);
      store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);
      assert.equal(commitCutover(store, { now: 20, piDeferred: true }).ok, true);
      store.setConfig('report.receiptAt', '20');

      assert.deepEqual(await evaluateRetirementGates(store, retirementGateDeps(20)), {
        ok: false,
        code: 'pi-state-invalid:anthropic',
      });
    } finally { store.close(); }
  });

  it('uses the injected C-swap agent seam and fails closed when the K13 stub is unavailable', async () => {
    const store = fixtureStore();
    try {
      const calls: string[] = [];
      const success = await cutoverBegin(store.dbPath, {
        bootout: () => { calls.push('bootout'); return { ok: true }; },
        disable: () => { calls.push('disable'); return { ok: true }; },
        movePlist: () => { calls.push('move'); return { ok: true }; },
        restorePlist: () => { calls.push('restore'); return { ok: true }; },
        drain: () => { calls.push('drain'); return { ok: true }; },
      });
      assert.deepEqual(calls, ['bootout', 'disable', 'move', 'drain']);
      assert.deepEqual(success, { ok: true, state: 'cutting-over' });
    } finally { store.close(); }

    const failedStore = fixtureStore();
    try {
      const failed = await cutoverBegin(failedStore.dbPath);
      assert.equal(failed.ok, false);
      assert.equal(failed.state, 'cutting-over');
      assert.equal(failed.code, 'cswap-agent-not-yet-available');
    } finally { failedStore.close(); }
  });

  it('evaluates legacy gate admission against --db without creating the default database', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-gate-admission-'));
    const defaultDb = join(root, 'default.db');
    const targetDb = join(root, 'target.db');
    const target = openStore(targetDb);
    try { beginCutover(target); } finally { target.close(); }

    assert.equal(gateLifecycleAdmissionCode(targetDb, defaultDb), null);
    assert.equal(existsSync(defaultDb), false);

    const defaultStore = openStore(defaultDb);
    try { beginCutover(defaultStore); } finally { defaultStore.close(); }
    const preCutoverDb = join(root, 'pre-cutover.db');
    assert.equal(gateLifecycleAdmissionCode(preCutoverDb, defaultDb), 'phase=pre-cutover');
    assert.equal(existsSync(preCutoverDb), true);
  });

  it('uses the §4.15 table for admission, including normal operation after retirement', () => {
    const store = fixtureStore();
    try {
      assert.equal(assertAdmitted(store, 'gate').code, 'phase=pre-cutover');
      assert.equal(assertAdmitted(store, 'cutover-begin').ok, true);
      beginCutover(store);
      assert.equal(assertAdmitted(store, 'switch:manual').ok, true);
      assert.equal(assertAdmitted(store, 'auto').code, 'phase=cutting-over');
      assert.equal(assertAdmitted(store, 'auto:dry-run').ok, true);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'retired'").run(); } finally { db.close(); }
      assert.equal(assertAdmitted(store, 'gate').ok, true);
      assert.equal(assertAdmitted(store, 'switch:manual').ok, true);
      assert.equal(assertAdmitted(store, 'auto').ok, true);
      assert.equal(assertAdmitted(store, 'pi-migrate').code, 'phase=retired');
      assert.equal(assertAdmitted(store, 'pi-inventory-record').ok, true);
      assert.ok(PHASE_RULES.retired.has('gate'));
    } finally { store.close(); }
  });

  it('sentinels record stores the version through the seam and refuses without one in test mode', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-sentinel-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    const output: string[] = [];
    let calls = 0;
    try {
      for (const rules of Object.values(PHASE_RULES)) {
        assert.equal(rules.has('lifecycle-sentinels-record'), true);
      }
      const code = await runExecutingCommand({ command: lifecycleCommand, args: ['sentinels', 'record', '--json'] }, {
        config, env: { QLB_TEST_MODE: '1' }, home, stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
        claudeVersionRunner: () => { calls += 1; return 'Claude Code 1.2.3\n'; },
      });
      assert.equal(code, 0);
      assert.equal(calls, 1);
      assert.equal(store.getConfig('sentinel.claudeCodeVersion'), 'Claude Code 1.2.3');
      assert.match(store.getConfig('sentinel.recordedAt') ?? '', /^\d+$/);
      assert.equal(JSON.parse(output[0]!).claudeCodeVersion, 'Claude Code 1.2.3');

      const emptyErrors: string[] = [];
      const empty = await runExecutingCommand({ command: lifecycleCommand, args: ['sentinels', 'record'] }, {
        config, env: { QLB_TEST_MODE: '1' }, home, stdout: () => {}, stderr: (line: string) => emptyErrors.push(line),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
        claudeVersionRunner: () => '  \n',
      });
      assert.equal(empty, 3);
      assert.deepEqual(emptyErrors, ['lifecycle sentinel record refused: claude-version-empty']);
      assert.equal(store.getConfig('sentinel.claudeCodeVersion'), 'Claude Code 1.2.3');

      const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
      const unavailableJson: string[] = [];
      const unavailable = await runExecutingCommand({ command: lifecycleCommand, args: ['sentinels', 'record', '--json'] }, {
        config, env: { QLB_TEST_MODE: '1' }, home, stdout: (line: string) => unavailableJson.push(line), stderr: () => {},
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [secret],
        claudeVersionRunner: () => { throw new Error(`spawnSync claude ENOENT ${secret}`); },
      });
      assert.equal(unavailable, 3);
      assert.deepEqual(JSON.parse(unavailableJson[0]!), {
        ok: false, code: 'claude-version-unavailable', detail: 'spawnSync claude ENOENT [redacted]',
      });

      const unavailableErrors: string[] = [];
      const unavailableText = await runExecutingCommand({ command: lifecycleCommand, args: ['sentinels', 'record'] }, {
        config, env: { QLB_TEST_MODE: '1' }, home, stdout: () => {}, stderr: (line: string) => unavailableErrors.push(line),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [secret],
        claudeVersionRunner: () => { throw new Error(`spawnSync claude ENOENT ${secret}`); },
      });
      assert.equal(unavailableText, 3);
      assert.deepEqual(unavailableErrors, ['lifecycle sentinel record refused: claude-version-unavailable; detail: spawnSync claude ENOENT [redacted]']);

      const errors: string[] = [];
      const refusal = await runExecutingCommand({ command: lifecycleCommand, args: ['sentinels', 'record'] }, {
        config, env: { QLB_TEST_MODE: '1' }, home, stdout: () => {}, stderr: (line: string) => errors.push(line),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      });
      assert.equal(refusal, 3);
      assert.deepEqual(errors, ['lifecycle sentinel record refused: exec-seam-required']);
    } finally { store.close(); }
  });

  it('retirement fence refuses actions that could change a partial retirement', () => {
    const store = fixtureStore();
    try {
      beginCutover(store);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover', note = ?").run(RETIREMENT_IN_PROGRESS); } finally { db.close(); }
      for (const operation of ['gate', 'switch:manual', 'switch:auto', 'auto', 'report-cutover', 'claude-add', 'doctor', 'status', 'retire-cswap:resume'] as const) {
        assert.equal(assertAdmitted(store, operation).ok, true, operation);
      }
      for (const operation of [
        'undo-cswap', 'undo-cswap:resume', 'pi-rollback', 'retire-cswap', 'pi-inventory-record', 'lifecycle-close',
        'auto:drill-begin', 'auto:drill-abort', 'lifecycle-drill-done',
      ] as const) {
        assert.equal(assertAdmitted(store, operation).code, RETIREMENT_IN_PROGRESS, operation);
      }
    } finally { store.close(); }
  });

  it('lifecycle close is refused until C-swap restore clears its terminal fence', async () => {
    const store = fixtureStore();
    try {
      beginCutover(store);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(transition(store, 'undoing', 20).ok, true);
      assert.equal(transition(store, 'rolled-back', 30, CSWAP_RESTORE_PENDING).ok, true);
      const pending = phase(store);
      assert.equal(assertAdmitted(store, 'lifecycle-close').code, CSWAP_RESTORE_PENDING);
      assert.equal(closeLifecycle(store, pending.id, 'fixture', 40).code, CSWAP_RESTORE_PENDING);

      const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-close-'));
      const config = { ...defaultConfig(home), dbPath: store.dbPath };
      const output: string[] = [];
      const code = await runExecutingCommand({ command: lifecycleCommand, args: ['close', String(pending.id), '--note', 'fixture'] }, {
        config, env: {}, home, stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      } as unknown as CommandContext);
      assert.equal(code, 3);
      assert.match(output.join('\n'), /qlb undo cswap --resume/);
      assert.equal(phase(store).state, 'rolled-back');
      assert.equal(phase(store).note, CSWAP_RESTORE_PENDING);
    } finally { store.close(); }
  });

  it('lifecycle close is refused while a retirement is half-finished', async () => {
    const store = fixtureStore();
    try {
      beginCutover(store);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'retired', note = ?").run(RETIREMENT_IN_PROGRESS); } finally { db.close(); }
      const before = phase(store);
      assert.equal(assertAdmitted(store, 'lifecycle-close').code, RETIREMENT_IN_PROGRESS);
      assert.equal(closeLifecycle(store, before.id, 'fixture', 40).code, RETIREMENT_IN_PROGRESS);
      // Through the real dispatch path, whose admission gate runs before the command.
      const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-close-'));
      const config = { ...defaultConfig(home), dbPath: store.dbPath };
      for (const args of [['close', String(before.id), '--note', 'fixture'], ['close', String(before.id), '--note', 'fixture', '--json']]) {
        const output: string[] = [];
        const code = await runExecutingCommand({ command: lifecycleCommand, args }, {
          config, env: {}, home, stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line),
          loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
        } as unknown as CommandContext);
        assert.equal(code, 3, args.join(' '));
        assert.match(output.join('\n'), /run qlb retire cswap again/, args.join(' '));
      }
      assert.deepEqual(phase(store), before);
    } finally { store.close(); }
  });

  it('retire-cswap:resume is admitted in cutover and retired without a fence', () => {
    const store = fixtureStore();
    try {
      beginCutover(store);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(assertAdmitted(store, 'retire-cswap:resume').ok, true);
      const retired = new DatabaseSync(store.dbPath);
      try { retired.prepare("UPDATE lifecycle SET state = 'retired'").run(); } finally { retired.close(); }
      assert.equal(assertAdmitted(store, 'retire-cswap:resume').ok, true);
    } finally { store.close(); }
  });

  it('clearRetirementFence refuses outside retired-with-fence', () => {
    const store = fixtureStore();
    try {
      beginCutover(store);
      assert.equal(beginRetirementFence(store).ok, false);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(beginRetirementFence(store).ok, true);
      assert.equal(beginRetirementFence(store).ok, true, 'idempotent');
      assert.equal(clearRetirementFence(store).code, 'retirement-fence-state-lost');
      const retired = new DatabaseSync(store.dbPath);
      try { retired.prepare("UPDATE lifecycle SET state = 'retired'").run(); } finally { retired.close(); }
      assert.equal(clearRetirementFence(store).ok, true);
      assert.equal(phase(store).note, null);
      assert.equal(clearRetirementFence(store).code, 'retirement-fence-state-lost');
    } finally { store.close(); }
  });

  it('withRetirementMutationLock refuses with retirement-locked when the lock dir has no owner file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-retirement-lock-'));
    const lockPath = retirementLockPath(join(root, '.qlb'));
    mkdirSync(lockPath, { recursive: true });
    let called = false;
    await assert.rejects(
      withRetirementMutationLock(lockPath, async () => { called = true; }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'retirement-locked');
        assert.match(error instanceof Error ? error.message : String(error), new RegExp(lockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
    assert.equal(called, false);
  });

  it('serializes stale-lock reclamation at every interleaving point and refuses a leftover reclaim mutex', async () => {
    for (const step of ['probed', 'mutex-acquired', 'owner-reread', 'lock-removed', 'mutex-released'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'qlb-retirement-lock-'));
      const lockPath = retirementLockPath(join(root, '.qlb'));
      const ownerPath = join(lockPath, 'qlb-lock-owner.json');
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(ownerPath, JSON.stringify({ pid: 42, token: 'dead-owner' }));
      const probe = (pid: number) => {
        if (pid === 42) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      };
      let ran = 0;
      let releaseSecond: (() => void) | undefined;
      let second: Promise<void> | undefined;
      const first = withRetirementMutationLock(lockPath, () => { ran++; }, {
        fs: testRetirementLockFs,
        probe,
        token: () => 'first-holder',
        onReclaimStep: (at) => {
          if (at !== step) return;
          second = withRetirementMutationLock(lockPath, () => {
            ran++;
            return new Promise<void>((resolve) => { releaseSecond = resolve; });
          }, { fs: testRetirementLockFs, probe, token: () => 'second-holder' });
        },
      });
      const firstResult = first.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await firstResult;
      assert.ok(second, step);
      const secondResult = second!.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      assert.equal(ran, 1, step);
      releaseSecond?.();
      const results = await Promise.all([firstResult, secondResult]);
      assert.equal(results.filter((result) => result.ok).length, 1, step);
      const rejected = results.find((result) => !result.ok);
      assert.equal((rejected as { error: { code?: unknown } }).error.code, 'retirement-locked', step);
    }

    const root = mkdtempSync(join(tmpdir(), 'qlb-retirement-lock-'));
    const lockPath = retirementLockPath(join(root, '.qlb'));
    mkdirSync(`${lockPath}.reclaim`, { recursive: true });
    const reclaimPath = `${lockPath}.reclaim`;
    await assert.rejects(
      withRetirementMutationLock(lockPath, () => assert.fail('must not run')),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'retirement-locked');
        assert.match(error instanceof Error ? error.message : String(error), new RegExp(reclaimPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
  });

  it('removes its fresh lock when publishing the owner fails, then permits a later acquire', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-retirement-lock-'));
    const lockPath = retirementLockPath(join(root, '.qlb'));
    const ownerWriteError = Object.assign(new Error('injected owner write failure'), { code: 'EIO' });
    await assert.rejects(
      withRetirementMutationLock(lockPath, () => assert.fail('must not run'), {
        fs: { ...testRetirementLockFs, writeOwner: () => { throw ownerWriteError; } },
        token: () => 'failed-holder',
      }),
      (error: unknown) => error === ownerWriteError,
    );
    assert.equal(existsSync(lockPath), false, 'the failed owner write must not strand its fresh lock');
    let acquired = false;
    await withRetirementMutationLock(lockPath, () => { acquired = true; }, {
      fs: testRetirementLockFs,
      token: () => 'next-holder',
    });
    assert.equal(acquired, true);
    assert.equal(existsSync(lockPath), false);
  });

  it('leaves a lock whose owner token was replaced while it held it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-retirement-lock-'));
    const lockPath = retirementLockPath(join(root, '.qlb'));
    const ownerPath = join(lockPath, 'qlb-lock-owner.json');
    await withRetirementMutationLock(lockPath, () => {
      writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token: 'replacement-holder' }));
    }, { token: () => 'original-holder' });
    assert.equal(existsSync(lockPath), true);
    assert.deepEqual(JSON.parse(readFileSync(ownerPath, 'utf8')), { pid: process.pid, token: 'replacement-holder' });
  });

  it('refuses a disallowed operation through the executing CLI dispatch path', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-cli-'));
    const config = defaultConfig(home);
    const stderr: string[] = [];
    let executed = false;
    const code = await runExecutingCommand({ command: { name: 'gate', execute: async () => { executed = true; return 0; } }, args: ['anthropic'] }, {
      config, env: {}, home, stdout: () => {}, stderr: (message) => stderr.push(message),
      loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => ['phase=pre-cutover'],
    });
    assert.equal(code, 3);
    assert.equal(executed, false);
    assert.match(stderr[0]!, /\[redacted\]/);
    assert.doesNotMatch(stderr[0]!, /phase=pre-cutover/);
  });

  it('refuses a second begin with an open row as a lifecycle refusal', async () => {
    const store = fixtureStore();
    try {
      const agent = {
        bootout: () => ({ ok: true }), disable: () => ({ ok: true }), movePlist: () => ({ ok: true }),
        restorePlist: () => ({ ok: true }),
        drain: () => ({ ok: true }),
      };
      assert.equal((await cutoverBegin(store.dbPath, agent)).ok, true);
      const second = await cutoverBegin(store.dbPath, agent);
      assert.deepEqual(second, { ok: false, code: 'phase=cutting-over', state: 'cutting-over' });
    } finally { store.close(); }
  });

  it('refuses commit until import, a manual ok round-trip, live authorization, and every Pi state are present', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 10);
      assert.equal(commitCutover(store, { now: 20 }).code, 'import-not-complete');
      insertClaudeImport(store);
      assert.equal(commitCutover(store, { now: 20 }).code, 'manual-round-trip-required');
      store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-a', toAccount: 'claude-b', trigger: 'manual', outcome: 'ok' });
      store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-b', toAccount: 'claude-a', trigger: 'manual', outcome: 'ok' });
      assert.equal(commitCutover(store, { now: 20 }).code, 'keychain-live-items-not-authorized');
      store.setConfig('keychain.liveItemsAuthorizedAt', '19');
      assert.equal(commitCutover(store, { now: 20 }).code, 'pi-state-missing:anthropic');
      for (const provider of ['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter']) {
        store.setConfig(`pi.${provider}.state`, 'migrated');
      }
      assert.equal(commitCutover(store, { now: 20, releaseSha: 'fixture' }).ok, true);
      const row = phase(store);
      assert.equal(row.state, 'cutover');
      assert.equal(row.windowEnd, 20 + 7 * 24 * 60 * 60 * 1000);
    } finally { store.close(); }
  });

  it('emits lifecycle window and drill WARNs through qlb doctor', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-doctor-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    try {
      beginCutover(store, 1);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover', cutover_at = ?, window_end = ?").run(1, 1 + 7 * 24 * 60 * 60 * 1000); } finally { db.close(); }
    } finally { store.close(); }
    const report = await doctorQlb(config, { command: () => '', hostCommand: () => '' });
    assert.deepEqual(report.checks.find((check) => check.name === 'lifecycle:window'),
      { name: 'lifecycle:window', level: 'WARN', message: 'cutover window has ended; run report cutover' });
    assert.deepEqual(report.checks.find((check) => check.name === 'lifecycle:drill'),
      { name: 'lifecycle:drill', level: 'WARN', message: 'cutover fire drill is not recorded' });
  });

  it('abort path: cutting-over to undoing to aborted', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 10);
      assert.equal(transition(store, 'undoing', 20).ok, true);
      assert.equal(phase(store).preFenceState, 'cutting-over');
      assert.equal(transition(store, 'aborted', 30).ok, true);
      assert.equal(phase(store).state, 'aborted');
      assert.equal(phase(store).rollbackAt, 30);
    } finally { store.close(); }
  });

  it('undo path: cutover to undoing to rolled-back', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 10);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(transition(store, 'undoing', 20).ok, true);
      assert.equal(phase(store).preFenceState, 'cutover');
      assert.equal(transition(store, 'rolled-back', 30).ok, true);
      assert.equal(phase(store).state, 'rolled-back');
      assert.equal(phase(store).rollbackAt, 30);
    } finally { store.close(); }
  });

  it('undoing cannot finish in the wrong state for its pre_fence_state', () => {
    const abortStore = fixtureStore();
    try {
      beginCutover(abortStore, 10);
      assert.equal(transition(abortStore, 'undoing', 20).ok, true);
      assert.equal(transition(abortStore, 'rolled-back', 30).code, 'transition=undoing->rolled-back');
      assert.equal(phase(abortStore).state, 'undoing');
    } finally { abortStore.close(); }

    const rollbackStore = fixtureStore();
    try {
      beginCutover(rollbackStore, 10);
      const db = new DatabaseSync(rollbackStore.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(transition(rollbackStore, 'undoing', 20).ok, true);
      assert.equal(transition(rollbackStore, 'aborted', 30).code, 'transition=undoing->aborted');
      assert.equal(phase(rollbackStore).state, 'undoing');
    } finally { rollbackStore.close(); }
  });

  it('plain undo while undoing refuses and names --resume', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-undo-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    try {
      beginCutover(store, 10);
      assert.equal(transition(store, 'undoing', 20).ok, true);
      const stderr: string[] = [];
      let executed = false;
      const code = await runExecutingCommand(resolveUndoCswap([], async () => { executed = true; return 0; }), {
        config, env: {}, home, stdout: () => {}, stderr: (message) => stderr.push(message),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      } as CommandContext);
      assert.equal(code, 3);
      assert.equal(executed, false);
      assert.match(stderr.join('\n'), /undo-in-progress/);
      assert.match(stderr.join('\n'), /qlb undo cswap --resume/);
    } finally { store.close(); }
  });

  it('a repeated cutover abort refuses and names --resume', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-abort-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    try {
      beginCutover(store, 10);
      assert.equal(transition(store, 'undoing', 20).ok, true);
      const stderr: string[] = [];
      let executed = false;
      const code = await runExecutingCommand({
        command: { name: 'cutover', execute: async () => { executed = true; return 0; } },
        args: ['abort'],
      }, {
        config, env: {}, home, stdout: () => {}, stderr: (message) => stderr.push(message),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      } as CommandContext);
      assert.equal(code, 3);
      assert.equal(executed, false);
      assert.match(stderr.join('\n'), /undo-in-progress/);
      assert.match(stderr.join('\n'), /qlb undo cswap --resume/);
    } finally { store.close(); }
  });

  it('undo --resume is admitted in undoing, rolled-back and aborted', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-undo-resume-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    let executions = 0;
    const executeResume = async () => runExecutingCommand(resolveUndoCswap(['--resume'], async () => {
      executions++;
      return 0;
    }), {
      config, env: {}, home, stdout: () => {}, stderr: () => {},
      loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    } as CommandContext);
    try {
      beginCutover(store, 10);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      assert.equal(transition(store, 'undoing', 20).ok, true);
      assert.equal(await executeResume(), 0);
      assert.equal(transition(store, 'rolled-back', 30).ok, true);
      assert.equal(await executeResume(), 0);

      const abortedStore = fixtureStore();
      try {
        beginCutover(abortedStore, 10);
        assert.equal(transition(abortedStore, 'undoing', 20).ok, true);
        assert.equal(transition(abortedStore, 'aborted', 30).ok, true);
        config.dbPath = abortedStore.dbPath;
        assert.equal(await executeResume(), 0);
      } finally { abortedStore.close(); }
      assert.equal(executions, 3);
    } finally { store.close(); }
  });

  it('undo --resume is refused in cutting-over and retired', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-undo-resume-refused-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    const stderr: string[] = [];
    let executions = 0;
    const executeResume = async () => runExecutingCommand(resolveUndoCswap(['--resume'], async () => {
      executions++;
      return 0;
    }), {
      config, env: {}, home, stdout: () => {}, stderr: (message) => stderr.push(message),
      loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    } as CommandContext);
    try {
      beginCutover(store, 10);
      assert.equal(assertAdmitted(store, 'undo-cswap:resume').code, 'phase=cutting-over');
      assert.equal(await executeResume(), 3);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'retired'").run(); } finally { db.close(); }
      assert.equal(assertAdmitted(store, 'undo-cswap:resume').code, 'phase=retired');
      assert.equal(await executeResume(), 3);
      assert.equal(executions, 0);
      assert.match(stderr.join('\n'), /phase=cutting-over/);
      assert.match(stderr.join('\n'), /phase=retired/);
    } finally { store.close(); }
  });

  it('plain undo is refused in cutting-over when the admission table disallows it', async () => {
    const store = fixtureStore();
    const home = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-undo-cutting-over-'));
    const config = { ...defaultConfig(home), dbPath: store.dbPath };
    const stderr: string[] = [];
    let executed = false;
    try {
      beginCutover(store, 10);
      assert.equal(assertAdmitted(store, 'undo-cswap').code, 'phase=cutting-over');
      const code = await runExecutingCommand(resolveUndoCswap([], async () => { executed = true; return 0; }), {
        config, env: {}, home, stdout: () => {}, stderr: (message) => stderr.push(message),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      } as CommandContext);
      assert.equal(code, 3);
      assert.equal(executed, false);
      assert.match(stderr.join('\n'), /phase=cutting-over/);
    } finally { store.close(); }
  });

  it('persists the undo and retirement transition timestamps and only reopens after lifecycle close', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 10);
      assert.equal(transition(store, 'aborted', 20).ok, true);
      const aborted = phase(store);
      assert.equal(aborted.rollbackAt, 20);
      assert.throws(() => beginCutover(store, 30), /SQLITE_CONSTRAINT/);
      assert.equal(closeLifecycle(store, aborted.id, 'fixture', 40).ok, true);
      assert.equal(phase(store).state, 'pre-cutover');
      assert.equal(beginCutover(store, 50).state, 'cutting-over');
    } finally { store.close(); }
  });

  it('refuses commit while begin is paused and aborts a failed begin after restoring the plist', async () => {
    const store = fixtureStore();
    try {
      prepareCommit(store);
      let releaseBootout!: () => void;
      const bootoutReleased = new Promise<void>((resolve) => { releaseBootout = resolve; });
      let startedBootout!: () => void;
      const bootoutStarted = new Promise<void>((resolve) => { startedBootout = resolve; });
      const begin = cutoverBegin(store.dbPath, {
        bootout: async () => { startedBootout(); await bootoutReleased; return { ok: true }; },
        disable: () => ({ ok: true }), movePlist: () => ({ ok: true }), restorePlist: () => ({ ok: true }),
        drain: () => ({ ok: true }),
      });
      await bootoutStarted;
      for (const operation of ['import-cswap', 'pi-migrate', 'pi-inventory-record', 'pi-rollback', 'switch:manual', 'gate', 'cutover-commit', 'cutover-abort'] as const) {
        assert.equal(assertAdmitted(store, operation).code, 'cutover-begin-in-progress', operation);
      }
      assert.equal(gateLifecycleAdmissionCode(store.dbPath, store.dbPath), 'cutover-begin-in-progress');
      assert.equal(commitCutover(store).code, 'cutover-begin-in-progress');
      assert.equal(assertAdmitted(store, 'status').ok, true);
      assert.equal(assertAdmitted(store, 'doctor').ok, true);
      releaseBootout();
      assert.deepEqual(await begin, { ok: true, state: 'cutting-over' });
      for (const operation of ['import-cswap', 'pi-migrate', 'pi-inventory-record', 'pi-rollback', 'switch:manual', 'gate'] as const) {
        assert.equal(assertAdmitted(store, operation).ok, true, operation);
      }
    } finally { store.close(); }

    const failedStore = fixtureStore();
    try {
      let restored = false;
      const result = await cutoverBegin(failedStore.dbPath, {
        bootout: () => ({ ok: true }),
        disable: () => ({ ok: false, code: 'disable-failed' }), movePlist: () => ({ ok: true }),
        restorePlist: () => { restored = true; return { ok: true }; },
        drain: () => ({ ok: true }),
      });
      assert.equal(restored, true);
      assert.deepEqual(result, { ok: false, code: 'disable-failed', state: 'aborted' });
      assert.equal(phase(failedStore).state, 'aborted');
      assert.notEqual(phase(failedStore).note, CUTOVER_BEGIN_IN_PROGRESS);
    } finally { failedStore.close(); }
  });

  it('uses compare-and-set transitions so a competing transition is refused', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 10);
      const db = new DatabaseSync(store.dbPath);
      try { db.prepare("UPDATE lifecycle SET state = 'cutover'").run(); } finally { db.close(); }
      // The first contender wins; the second cannot overwrite its result.
      assert.equal(transition(store, 'retired', 20).ok, true);
      assert.equal(transition(store, 'undoing', 21).ok, false);
      assert.equal(phase(store).state, 'retired');
    } finally { store.close(); }
  });

  it('enforces the one permitted +14-day extension and records the fire drill', () => {
    const store = fixtureStore();
    try {
      beginCutover(store, 0);
      insertClaudeImport(store);
      store.recordSwitch({ provider: 'anthropic', fromAccount: 'a', toAccount: 'b', trigger: 'manual', outcome: 'ok' });
      store.recordSwitch({ provider: 'anthropic', fromAccount: 'b', toAccount: 'a', trigger: 'manual', outcome: 'ok' });
      store.setConfig('keychain.liveItemsAuthorizedAt', '1');
      for (const provider of ['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter']) store.setConfig(`pi.${provider}.state`, 'migrated');
      assert.equal(commitCutover(store, { now: 1 }).ok, true);
      const initial = phase(store).windowEnd!;
      const db = (store as unknown as { db: DatabaseSync }).db;
      assert.equal(extendWindowInConnection(db, phase(store), initial).ok, true);
      assert.equal(phase(store).windowEnd, 1 + 14 * 24 * 60 * 60 * 1000);
      assert.equal(extendWindowInConnection(db, phase(store), initial).code, 'window-already-extended');
      assert.equal(markDrillBegan(store, initial - 1).ok, true);
      recordDrillFacts(store, initial);
      assert.equal(markDrillDone(store, initial).ok, true);
      assert.equal(lifecycleCheck(store, 'drill').level, 'PASS');
    } finally { store.close(); }
  });

  it('T4a-5: two connections extending one window from the same read leave exactly one extension', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-lifecycle-extend-'));
    const dbPath = join(dir, 'qlb.db');
    openStore(dbPath).close();
    const first = new DatabaseSync(dbPath);
    const second = new DatabaseSync(dbPath);
    try {
      first.prepare("INSERT INTO lifecycle (state, began_at, cutover_at, window_end) VALUES ('cutover', 0, 1, ?)").run(1 + 7 * 24 * 60 * 60 * 1000);
      for (const db of [first, second]) db.exec('PRAGMA busy_timeout = 5000');
      const firstRead = phaseForConnection(first);
      const secondRead = phaseForConnection(second);
      first.exec('BEGIN IMMEDIATE');
      assert.equal(extendWindowInConnection(first, firstRead, 100).ok, true);
      first.exec('COMMIT');
      second.exec('BEGIN IMMEDIATE');
      assert.equal(extendWindowInConnection(second, secondRead, 200).code, 'window-changed');
      second.exec('COMMIT');
      const row = phaseForConnection(second);
      assert.equal(row.windowEnd, 1 + 14 * 24 * 60 * 60 * 1000);
      assert.equal(row.extendedAt, 100);
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drill-done refuses and names the missing facts', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 25).ok, true);
      const before = phase(store);
      assert.deepEqual(markDrillDone(store, 30), {
        ok: false, code: 'drill-rows-missing', missing: ['usage-5xx', 'fail-step-8', 'breaker-rows', 'undo-dry-run'], row: before,
      });
      assert.equal(phase(store).drillDoneAt, null);
    } finally { store.close(); }
  });

  it('drill-done succeeds with the three rows and the undo dry-run marker inside the drill window', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      recordDrillFacts(store, 50);
      assert.equal(markDrillDone(store, 60).ok, true);
    } finally { store.close(); }
  });

  it('drill-done ignores rows committed before drill-begin, even dated at its begin', () => {
    const store = drillStore();
    try {
      store.recordSwitch({ ts: 40, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
      assert.equal(markDrillBegan(store, 40).ok, true);
      assert.ok(markDrillDone(store, 60).missing!.includes('usage-5xx'));
    } finally { store.close(); }
  });

  it('seed rows satisfy neither the usage-5xx nor the breaker fact', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      store.recordSwitch({ ts: 50, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:breaker-rows:seed' });
      const { missing } = markDrillDone(store, 60);
      assert.ok(missing!.includes('usage-5xx'));
      assert.ok(missing!.includes('breaker-rows'));
    } finally { store.close(); }
  });

  it('the predicate filters refused and rolled-back rows on ts', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      store.recordSwitch({ ts: 50, provider: 'anthropic', toAccount: 'b', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', committedAt: 1, stepsJson: JSON.stringify(FAIL_STEP_8_STEPS) });
      store.recordSwitch({ ts: 50, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker', committedAt: 1 });
      const { missing } = markDrillDone(store, 60);
      assert.ok(!missing!.includes('fail-step-8'));
      assert.ok(!missing!.includes('breaker-rows'));
    } finally { store.close(); }
  });

  it('auto:drill-abort is admitted only in cutover', () => {
    for (const [state, rules] of Object.entries(PHASE_RULES)) {
      assert.equal(rules.has('auto:drill-abort'), state === 'cutover', state);
    }
  });

  function drillStore() {
    const store = fixtureStore();
    beginCutover(store, 10);
    assert.equal(transition(store, 'cutover', 20).ok, true);
    openCutoverWindow(store, 20);
    return store;
  }

  /** What the breaker-rows injection does during a drill: admit the write under the active drill, then write. */
  function injectDrillSuspension(store: ReturnType<typeof openStore>, suspendedUntil: number): void {
    assert.equal(admitBreakerRowsWrite(store, drillAttemptId(phase(store)), suspendedUntil), true);
    store.setConfig('auto.anthropic.suspendedUntil', String(suspendedUntil));
  }

  function configRow(store: ReturnType<typeof openStore>, key: string): string | null {
    return (store as unknown as { db: DatabaseSync }).db.prepare('SELECT value FROM config WHERE key = ?').get(key) === undefined
      ? null : store.getConfig(key);
  }

  it('D26: markDrillBegan refuses drill-already-done and keeps the done drill', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      recordDrillFacts(store, 50);
      assert.equal(markDrillDone(store, 60).ok, true);
      const result = markDrillBegan(store, 70);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'drill-already-done');
      assert.equal(phase(store).drillBeganAt, 40);
      assert.equal(phase(store).drillDoneAt, 60);
    } finally { store.close(); }
  });

  it('D8: markDrillBegan records the breaker suspension and last resume as they were, absent included', () => {
    const store = drillStore();
    try {
      store.setConfig('auto.anthropic.suspendedUntil', '');
      assert.equal(markDrillBegan(store, 40).ok, true);
      assert.equal(store.getConfig('drill.preSuspendedUntil'), '""');
      assert.equal(store.getConfig('drill.preLastResumeAt'), 'null');
    } finally { store.close(); }
  });

  it('D8: abortDrill ends the attempt, restores both breaker keys and appends one aborted attempt', () => {
    const store = drillStore();
    try {
      store.setConfig('auto.anthropic.suspendedUntil', '123');
      store.setConfig('auto.anthropic.lastResumeAt', '456');
      assert.equal(markDrillBegan(store, 40).ok, true);
      injectDrillSuspension(store, 999);
      store.setConfig('auto.anthropic.lastResumeAt', '998');
      store.recordSwitch({ ts: 50, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
      const result = abortDrill(store, 'why', 60);
      assert.equal(result.ok, true);
      assert.equal(result.aborted, true);
      assert.equal(phase(store).drillBeganAt, null);
      assert.equal(store.getConfig('auto.anthropic.suspendedUntil'), '123');
      assert.equal(store.getConfig('auto.anthropic.lastResumeAt'), '456');
      assert.equal(configRow(store, 'drill.preSuspendedUntil'), null);
      assert.equal(configRow(store, 'drill.preLastResumeAt'), null);
      assert.deepEqual(JSON.parse(store.getConfig('drill.attempts')!), [{
        lifecycleId: phase(store).id, generation: 0, beganAt: 40, endedAt: 60, outcome: 'aborted', note: 'why', factsPresent: ['usage-5xx'],
      }]);
      const again = abortDrill(store, 'again', 70);
      assert.equal(again.ok, true);
      assert.equal(again.aborted, false);
      assert.equal(JSON.parse(store.getConfig('drill.attempts')!).length, 1);
    } finally { store.close(); }
  });

  it('D8: a pre-drill key that was absent is deleted on restore; an uncaptured one is left alone', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      injectDrillSuspension(store, 999);
      store.setConfig('auto.anthropic.lastResumeAt', '998');
      assert.equal(abortDrill(store, 'why', 60).ok, true);
      assert.equal(configRow(store, 'auto.anthropic.suspendedUntil'), null);
      assert.equal(configRow(store, 'auto.anthropic.lastResumeAt'), null);

      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE lifecycle SET drill_began_at = 80').run();
      store.setConfig('auto.anthropic.suspendedUntil', '777');
      store.setConfig('drill.preLastResumeAt', '{not json');
      store.setConfig('auto.anthropic.lastResumeAt', '776');
      assert.equal(abortDrill(store, 'old binary', 90).aborted, true);
      assert.equal(store.getConfig('auto.anthropic.suspendedUntil'), '777');
      assert.equal(store.getConfig('auto.anthropic.lastResumeAt'), '776');
    } finally { store.close(); }
  });

  it('D8: markDrillDone appends a done attempt and restores both breaker keys in its transaction', () => {
    const store = drillStore();
    try {
      store.setConfig('auto.anthropic.lastResumeAt', '456');
      assert.equal(markDrillBegan(store, 40).ok, true);
      injectDrillSuspension(store, 999);
      store.setConfig('auto.anthropic.lastResumeAt', '998');
      recordDrillFacts(store, 50);
      assert.equal(markDrillDone(store, 60).ok, true);
      assert.equal(configRow(store, 'auto.anthropic.suspendedUntil'), null);
      assert.equal(store.getConfig('auto.anthropic.lastResumeAt'), '456');
      assert.deepEqual(JSON.parse(store.getConfig('drill.attempts')!).map((attempt: { outcome: string; endedAt: number; note: unknown }) => [attempt.outcome, attempt.endedAt, attempt.note]), [['done', 60, null]]);
    } finally { store.close(); }
  });

  it('markDrillDone with no active drill refuses drill-not-active and writes nothing', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      recordDrillFacts(store, 50);
      assert.equal(markDrillDone(store, 60).ok, true);
      store.setConfig('auto.anthropic.suspendedUntil', '999');
      assert.equal(markDrillDone(store, 70).code, 'drill-not-active');
      assert.equal(phase(store).drillDoneAt, 60);
      assert.equal(JSON.parse(store.getConfig('drill.attempts')!).length, 1);
      assert.equal(store.getConfig('auto.anthropic.suspendedUntil'), '999');
    } finally { store.close(); }
  });

  it('an unreadable drill.attempts is kept aside and the drill still ends', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      store.setConfig('drill.attempts', '{"not":"a list"}');
      const result = abortDrill(store, 'why', 60);
      assert.equal(result.aborted, true);
      assert.equal(phase(store).drillBeganAt, null);
      assert.equal(store.getConfig('drill.attempts.unreadable'), '{"not":"a list"}');
      assert.deepEqual(JSON.parse(store.getConfig('drill.attempts')!).map((attempt: { outcome: string }) => attempt.outcome), ['aborted']);
    } finally { store.close(); }
  });

  it('abortDrill outside cutover refuses and writes nothing', () => {
    const store = drillStore();
    try {
      assert.equal(markDrillBegan(store, 40).ok, true);
      assert.equal(transition(store, 'undoing', 50).ok, true);
      const result = abortDrill(store, 'why', 60);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'undo-in-progress');
      assert.equal(phase(store).drillBeganAt, 40);
      assert.equal(configRow(store, 'drill.attempts'), null);
    } finally { store.close(); }
  });
});

describe('T4b: every reader measures the current window generation', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const CUTOVER_AT = 20;
  const GEN0_END = CUTOVER_AT + 7 * DAY;
  const GEN1_START = CUTOVER_AT + 8 * DAY;
  const GEN1_END = GEN1_START + 7 * DAY;
  const REPLACED_GEN0 = {
    lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: GEN0_END, extendedAt: null, drillBeganAt: null, drillDoneAt: null,
    outcome: 'FAIL', windowFailing: ['AC18:relogins'], replacedAt: GEN1_START, note: 'a relogin nobody typed',
    lastRowIds: { switchLog: 0, healthLog: 0, reloginEvents: 0 },
  };

  function cutoverStore() {
    const store = fixtureStore();
    beginCutover(store, 10);
    assert.equal(transition(store, 'cutover', CUTOVER_AT).ok, true);
    openCutoverWindow(store, CUTOVER_AT);
    return store;
  }

  function remeasure(store: ReturnType<typeof openStore>, history: unknown = [REPLACED_GEN0], windowEnd = GEN1_END): void {
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.prepare("INSERT INTO config (key, value) VALUES ('cutover.remeasures', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(typeof history === 'string' ? history : JSON.stringify(history));
    db.prepare('UPDATE lifecycle SET window_end = ?').run(windowEnd);
  }

  async function lifecycleStatus(dbPath: string): Promise<Record<string, unknown>> {
    const output: string[] = [];
    const config = { ...defaultConfig(join(dbPath, '..')), dbPath };
    const code = await runExecutingCommand({ command: lifecycleCommand, args: ['status', '--json'] }, {
      stdout: (line) => output.push(line), stderr: (line) => output.push(line), env: { QLB_TEST_MODE: '1' }, config, loadConfig: () => config,
      home: join(dbPath, '..'), registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    });
    assert.equal(code, 0, output.join('\n'));
    return JSON.parse(output[0]!) as Record<string, unknown>;
  }

  it('T4b-1: lifecycle status --json carries the validated window, null before cutover and "unknown" when invalid', async () => {
    const fresh = fixtureStore();
    const generationOne = cutoverStore();
    const invalid = cutoverStore();
    try {
      remeasure(generationOne);
      remeasure(invalid, [{ ...REPLACED_GEN0, generation: 1 }]);
    } finally { for (const store of [fresh, generationOne, invalid]) store.close(); }
    assert.equal((await lifecycleStatus(fresh.dbPath)).window, null);
    const status = await lifecycleStatus(generationOne.dbPath);
    assert.deepEqual([status.state, status.cutoverAt, status.windowEnd], ['cutover', CUTOVER_AT, GEN1_END]);
    assert.deepEqual(status.window, { generation: 1, start: GEN1_START, end: GEN1_END, extendedAt: null });
    assert.equal((await lifecycleStatus(invalid.dbPath)).window, 'unknown');
  });

  it('T4b-1: the one extension runs to the generation start plus 14 days, and an invalid history refuses it', () => {
    const store = cutoverStore();
    try {
      remeasure(store);
      const db = (store as unknown as { db: DatabaseSync }).db;
      assert.equal(extendWindowInConnection(db, phase(store), GEN1_END + 1).ok, true);
      assert.deepEqual([phase(store).windowEnd, phase(store).extendedAt], [GEN1_START + 14 * DAY, GEN1_END + 1]);
      assert.equal(extendWindowInConnection(db, phase(store), GEN1_END + 2).code, 'window-already-extended');
    } finally { store.close(); }
    const invalid = cutoverStore();
    try {
      remeasure(invalid, '[');
      const before = phase(invalid);
      assert.equal(extendWindowInConnection((invalid as unknown as { db: DatabaseSync }).db, before, GEN1_END + 1).code, 'window-state-invalid');
      assert.deepEqual(phase(invalid), before);
    } finally { invalid.close(); }
  });

  it('T4b-1/2: drill facts dated before the generation-1 start do not count, and the attempt and marker carry generation 1', () => {
    const store = cutoverStore();
    try {
      remeasure(store);
      assert.equal(markDrillBegan(store, GEN1_START + 10).ok, true);
      recordSwitchFacts(store, GEN1_START - 1);
      assert.deepEqual(activeDrillAttempt(store), { lifecycleId: 1, generation: 1, token: JSON.parse(store.getConfig('drill.attempt')!).token });
      recordUndoMarker(store, GEN1_START + 20);
      assert.match(store.getConfig('drill.undoDryRunAt')!, new RegExp(`^1:1:[^:]+:${GEN1_START + 20}$`));
      assert.deepEqual(markDrillDone(store, GEN1_START + 30).missing, ['usage-5xx', 'fail-step-8', 'breaker-rows']);
      recordSwitchFacts(store, GEN1_START + 25);
      assert.equal(markDrillDone(store, GEN1_START + 30).ok, true);
      const attempts = JSON.parse(store.getConfig('drill.attempts')!) as Array<{ generation: number; outcome: string }>;
      assert.deepEqual(attempts.map((attempt) => [attempt.generation, attempt.outcome]), [[1, 'done']]);
      assert.deepEqual(lifecycleCheck(store, 'drill'), { level: 'PASS', message: 'cutover fire drill is recorded' });
    } finally { store.close(); }
  });

  it('the doctor drill row passes only for the done attempt of the current window', () => {
    const store = cutoverStore();
    try {
      assert.equal(markDrillBegan(store, CUTOVER_AT + 10).ok, true);
      recordDrillFacts(store, CUTOVER_AT + 20);
      assert.equal(markDrillDone(store, CUTOVER_AT + 30).ok, true);
      assert.deepEqual(lifecycleCheck(store, 'drill', CUTOVER_AT + 40), { level: 'PASS', message: 'cutover fire drill is recorded' });
      remeasure(store);
      assert.deepEqual(lifecycleCheck(store, 'drill', GEN1_START + 40), { level: 'WARN', message: 'cutover fire drill is not recorded' });
    } finally { store.close(); }
    const bare = cutoverStore();
    try {
      (bare as unknown as { db: DatabaseSync }).db.prepare('UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ?').run(CUTOVER_AT + 10, CUTOVER_AT + 30);
      assert.deepEqual(lifecycleCheck(bare, 'drill', CUTOVER_AT + 40), {
        level: 'WARN', message: 'cutover fire drill is missing facts: usage-5xx, fail-step-8, breaker-rows, undo-dry-run',
      });
    } finally { bare.close(); }
  });

  it('Sol P1-1: a malformed entry of another lifecycle makes the history unreadable, so a done drill no longer passes the doctor', () => {
    const unknown = { level: 'WARN', message: 'cutover window is unknown: window-state-invalid' };
    const cases: Array<[string, Record<string, unknown>, { level: string; message: string }]> = [
      ['a well-formed entry', { ...REPLACED_GEN0, lifecycleId: 2 }, { level: 'PASS', message: 'cutover fire drill is recorded' }],
      ['an end before its start', { ...REPLACED_GEN0, lifecycleId: 2, end: CUTOVER_AT - 1 }, unknown],
      ['a replacement at its end', { ...REPLACED_GEN0, lifecycleId: 2, replacedAt: GEN0_END }, unknown],
      ['a zero-width window', { ...REPLACED_GEN0, lifecycleId: 2, end: CUTOVER_AT }, unknown],
    ];
    for (const [name, entry, expected] of cases) {
      const store = cutoverStore();
      try {
        assert.equal(markDrillBegan(store, CUTOVER_AT + 10).ok, true);
        recordDrillFacts(store, CUTOVER_AT + 20);
        assert.equal(markDrillDone(store, CUTOVER_AT + 30).ok, true);
        remeasure(store, [entry], GEN0_END);
        assert.deepEqual(lifecycleCheck(store, 'drill', CUTOVER_AT + 40), expected, name);
      } finally { store.close(); }
    }
  });

  it('T4b-6: an invalid history makes both doctor rows WARN, refuses drill-begin and drill-done, and still lets abort end the drill', () => {
    const unknown = { level: 'WARN', message: 'cutover window is unknown: window-state-invalid' };
    const store = cutoverStore();
    try {
      remeasure(store, [{ ...REPLACED_GEN0, start: CUTOVER_AT + 1 }]);
      assert.deepEqual(lifecycleCheck(store, 'window', GEN1_START), unknown);
      assert.deepEqual(lifecycleCheck(store, 'drill', GEN1_START), unknown);
      assert.equal(markDrillBegan(store, GEN1_START + 10).code, 'window-state-invalid');
      assert.equal(phase(store).drillBeganAt, null);
    } finally { store.close(); }
    const active = cutoverStore();
    try {
      assert.equal(markDrillBegan(active, CUTOVER_AT + 10).ok, true);
      remeasure(active, '{');
      assert.equal(markDrillDone(active, CUTOVER_AT + 30).code, 'window-state-invalid');
      assert.equal(phase(active).drillDoneAt, null);
      assert.equal(activeDrillAttempt(active), null);
      assert.equal(abortDrill(active, 'window unknown', CUTOVER_AT + 40).aborted, true);
      const attempts = JSON.parse(active.getConfig('drill.attempts')!) as Array<{ generation: number | null; outcome: string }>;
      assert.deepEqual(attempts.map((attempt) => [attempt.generation, attempt.outcome]), [[null, 'aborted']]);
    } finally { active.close(); }
  });

  it('T4b-8: the schema version and the lifecycle columns are unchanged', () => {
    assert.equal(SCHEMA_VERSION, 6);
    const store = fixtureStore();
    try {
      const columns = (store as unknown as { db: DatabaseSync }).db.prepare('PRAGMA table_info(lifecycle)').all() as Array<{ name: string }>;
      assert.deepEqual(columns.map((column) => column.name), [
        'id', 'state', 'began_at', 'cutover_at', 'window_end', 'extended_at', 'undo_began_at', 'rollback_at', 'retired_at',
        'closed_at', 'release_sha', 'drill_began_at', 'drill_done_at', 'note', 'pre_fence_state',
      ]);
    } finally { store.close(); }
  });
});
