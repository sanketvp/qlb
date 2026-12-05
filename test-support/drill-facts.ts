import type { DatabaseSync } from 'node:sqlite';

import { activeDrillAttempt, recordUndoDryRun } from '../src/lifecycle';
import type { Store } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;

/** What a fail-step-8 rollback that restored everything stores: the config and the credential write (step 7) reversed. */
export const FAIL_STEP_8_STEPS = JSON.stringify({ failedStep: 8, started: [4, 5, 6, 7, 8], reversed: ['config', 7], notLanded: [], restoreFailures: [], cleanup: [] });

/** Gives the open cutover row the window `commitCutover` writes, `[at, at + 7 d]`, for fixtures that reach cutover through `transition`. */
export function openCutoverWindow(store: Store, at: number): void {
  (store as unknown as { db: DatabaseSync }).db
    .prepare("UPDATE lifecycle SET cutover_at = ?, window_end = ? WHERE state = 'cutover'").run(at, at + 7 * DAY);
}

/** The four facts of the active drill attempt, written as the injections and `undo cswap --dry-run --record-drill` write them. */
export function recordDrillFacts(store: Store, ts: number): void {
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: FAIL_STEP_8_STEPS });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
  recordUndoMarker(store, ts);
}

/** `undo cswap --dry-run --record-drill`'s marker for the active drill attempt. */
export function recordUndoMarker(store: Store, ts: number): void {
  const attempt = activeDrillAttempt(store);
  if (attempt === null) throw new Error('recordUndoMarker needs an active drill attempt');
  const recorded = recordUndoDryRun(store, attempt, ts);
  if (!recorded.ok) throw new Error(`undo marker refused: ${recorded.code}`);
}
