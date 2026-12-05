import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runUndoCswapCommand } from '../src/commands/undo-cswap';
import { defaultConfig } from '../src/config';
import { MockKeychain } from '../src/keychain';
import { abortDrill, markDrillBegan, markDrillDone, phase } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;
const START = 1_700_000_000_000;
const END = START + 7 * DAY;
const T = START + DAY;
const FAIL_STEP_8_STEPS = { failedStep: 8, started: [4, 5, 6, 7, 8], reversed: ['config', 7], notLanded: [], restoreFailures: [], cleanup: [] };
const EMPTY_PLAN = { slots: [], deleteEnc: [], skippedDead: [], activeAccountNumber: null };
const ALL_FACTS = ['usage-5xx', 'fail-step-8', 'breaker-rows', 'undo-dry-run'];

interface Fixture {
  dbPath: string;
  output: string[];
  ctx: CommandContext;
  close(): void;
}

function fixture(): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'qlb-drill-binding-'));
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  try {
    (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
      .prepare("INSERT INTO lifecycle (state, began_at, cutover_at, window_end) VALUES ('cutover', ?, ?, ?)").run(START, START, END);
  } finally { store.close(); }
  const output: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => output.push(line), stderr: (line) => output.push(`ERR:${line}`),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, QLB_FAULT_INJECTION: '1' }, config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return { dbPath: config.dbPath, output, ctx, close: () => rmSync(home, { recursive: true, force: true }) };
}

function withStore<R>(f: Fixture, fn: (store: Store) => R): R {
  const store = openStore(f.dbPath);
  try { return fn(store); } finally { store.close(); }
}

function marker(f: Fixture): string | null {
  return withStore(f, (store) => store.getConfig('drill.undoDryRunAt'));
}

/** The three switch_log facts as the injections write them. */
function recordSwitchFacts(store: Store, ts: number, steps: object = FAIL_STEP_8_STEPS): void {
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'b', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: JSON.stringify(steps) });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'b', trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
}

/** `qlb undo cswap --dry-run --record-drill` at `now`; `planning` holds the plan open until it settles. */
function recordDrill(f: Fixture, now: () => number, options: { planning?: Promise<void>; planned?: () => void } = {}): Promise<number> {
  return runUndoCswapCommand(['--dry-run', '--record-drill'], f.ctx, {
    keychain: new MockKeychain(), backupDir: join(f.ctx.home, 'cswap'), now,
    validateActiveSequence: async () => {},
    plan: async () => {
      options.planned?.();
      await options.planning;
      return EMPTY_PLAN;
    },
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

describe('T3: drill facts count only for the attempt they ran in, inside the current window', () => {
  it('test 1: an aborted attempt\'s four facts do not count for the next attempt begun in the same millisecond', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => assert.equal(markDrillBegan(store, T).ok, true));
      withStore(f, (store) => recordSwitchFacts(store, T));
      assert.equal(await recordDrill(f, () => T), 0, f.output.join('\n'));
      withStore(f, (store) => {
        assert.equal(abortDrill(store, 'A', T).aborted, true);
        assert.equal(markDrillBegan(store, T).ok, true);
        const done = markDrillDone(store, T);
        assert.equal(done.code, 'drill-rows-missing');
        assert.deepEqual(done.missing, ALL_FACTS);
      });
    } finally { f.close(); }
  });

  it('test 2: facts written after window_end are not facts of the attempt', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, END + 1);
      });
      assert.equal(await recordDrill(f, () => END + 1), 0, f.output.join('\n'));
      withStore(f, (store) => {
        assert.equal(abortDrill(store, 'late', END + 2).aborted, true);
        assert.deepEqual(JSON.parse(store.getConfig('drill.attempts')!)[0].factsPresent, []);
      });
    } finally { f.close(); }
  });

  it('test 2b: facts committed after drill-begin but dated before cutover_at are not facts of the attempt', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, START - 1);
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => assert.deepEqual(markDrillDone(store, T + 2).missing, ['usage-5xx', 'fail-step-8', 'breaker-rows']));
    } finally { f.close(); }
  });

  it('test 3: a rolled-back fail-step-8 row whose config restore failed does not count', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1, { ...FAIL_STEP_8_STEPS, reversed: [7], restoreFailures: ['config'] });
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => assert.deepEqual(markDrillDone(store, T + 2).missing, ['fail-step-8']));
    } finally { f.close(); }
  });

  it('test 3b: a rolled-back fail-step-8 row that did not reverse the credential write (step 7) does not count', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1, { ...FAIL_STEP_8_STEPS, reversed: ['config'] });
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => assert.deepEqual(markDrillDone(store, T + 2).missing, ['fail-step-8']));
    } finally { f.close(); }
  });

  it('test 4: an undo marker recorded by another attempt does not count', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => assert.equal(markDrillBegan(store, T).ok, true));
      assert.equal(await recordDrill(f, () => T), 0, f.output.join('\n'));
      withStore(f, (store) => {
        assert.equal(abortDrill(store, 'A', T).aborted, true);
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T);
        assert.deepEqual(markDrillDone(store, T).missing, ['undo-dry-run']);
      });
    } finally { f.close(); }
  });

  it('test 5: a bare-digit marker does not count', () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1);
        store.setConfig('drill.undoDryRunAt', String(T + 1));
        assert.deepEqual(markDrillDone(store, T + 2).missing, ['undo-dry-run']);
      });
    } finally { f.close(); }
  });

  it('test 7: drill-done after window_end refuses window-ended and records nothing', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1);
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => {
        assert.equal(markDrillDone(store, END + 1).code, 'window-ended');
        assert.equal(phase(store).drillDoneAt, null);
        assert.equal(store.getConfig('drill.attempts'), null);
        assert.equal(markDrillDone(store, END).ok, true);
      });
    } finally { f.close(); }
  });

  it('test 8: --record-drill with no active drill exits 3 drill-not-active before planning and writes no marker', async () => {
    const f = fixture();
    try {
      let planned = false;
      assert.equal(await recordDrill(f, () => T, { planned: () => { planned = true; } }), 3);
      assert.deepEqual(f.output, ['ERR:qlb undo cswap: refused: drill-not-active']);
      assert.equal(planned, false);
      assert.equal(marker(f), null);
    } finally { f.close(); }
  });

  it('test 9: a dry run that captured attempt A publishes no marker once A is aborted and B begun', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => assert.equal(markDrillBegan(store, T).ok, true));
      const planning = deferred();
      const started = deferred();
      let clock = T + 1;
      const run = recordDrill(f, () => clock, { planning: planning.promise, planned: started.resolve });
      await started.promise;
      withStore(f, (store) => {
        assert.equal(abortDrill(store, 'A', T + 2).aborted, true);
        assert.equal(markDrillBegan(store, T + 3).ok, true);
      });
      clock = T + 4;
      planning.resolve();
      assert.equal(await run, 3);
      assert.deepEqual(f.output, ['ERR:qlb undo cswap: refused: drill-attempt-changed']);
      assert.equal(marker(f), null);
      withStore(f, (store) => {
        recordSwitchFacts(store, T + 5);
        assert.deepEqual(markDrillDone(store, T + 6).missing, ['undo-dry-run']);
      });
    } finally { f.close(); }
  });

  it('test 11: drill-done with no begun drill, and after a recorded done, refuses drill-not-active', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillDone(store, T).code, 'drill-not-active');
        assert.equal(phase(store).drillDoneAt, null);
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1);
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => {
        assert.equal(markDrillDone(store, T + 2).ok, true);
        assert.equal(markDrillDone(store, T + 3).code, 'drill-not-active');
        assert.equal(phase(store).drillDoneAt, T + 2);
      });
    } finally { f.close(); }
  });

  it('test 14: with the clock held at T, a dry run that captured A publishes no marker after A is aborted and B begun at T', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => assert.equal(markDrillBegan(store, T).ok, true));
      const planning = deferred();
      const started = deferred();
      const run = recordDrill(f, () => T, { planning: planning.promise, planned: started.resolve });
      await started.promise;
      withStore(f, (store) => {
        assert.equal(abortDrill(store, 'A', T).aborted, true);
        assert.equal(markDrillBegan(store, T).ok, true);
      });
      planning.resolve();
      assert.equal(await run, 3);
      assert.deepEqual(f.output, ['ERR:qlb undo cswap: refused: drill-attempt-changed']);
      assert.equal(marker(f), null);
    } finally { f.close(); }
  });

  it('a cutover row whose window_end is before cutover_at refuses drill-begin and drill-done with window-state-invalid', () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
        db.prepare('UPDATE lifecycle SET window_end = ?').run(START - 1);
        assert.equal(markDrillBegan(store, T).code, 'window-state-invalid');
        assert.equal(phase(store).drillBeganAt, null);
        db.prepare('UPDATE lifecycle SET window_end = ?').run(END);
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1);
        db.prepare('UPDATE lifecycle SET window_end = ?').run(START - 1);
        assert.equal(markDrillDone(store, T + 2).code, 'window-state-invalid');
        assert.equal(phase(store).drillDoneAt, null);
      });
    } finally { f.close(); }
  });

  it('after drill-done, --record-drill refuses drill-not-active', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        assert.equal(markDrillBegan(store, T).ok, true);
        recordSwitchFacts(store, T + 1);
      });
      assert.equal(await recordDrill(f, () => T + 1), 0, f.output.join('\n'));
      withStore(f, (store) => assert.equal(markDrillDone(store, T + 2).ok, true));
      assert.equal(await recordDrill(f, () => T + 3), 3);
      assert.deepEqual(f.output.at(-1), 'ERR:qlb undo cswap: refused: drill-not-active');
    } finally { f.close(); }
  });
});
