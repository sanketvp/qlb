import type { DatabaseSync } from 'node:sqlite';

import { activeDrillAttempt, recordUndoDryRun } from '../src/lifecycle';
import type { Store } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;

export const FAIL_STEP_8_STEPS = { failedStep: 8, started: [4, 5, 6, 7, 8], reversed: ['config', 7], notLanded: [], restoreFailures: [], cleanup: [] };

export function openCutoverWindow(store: Store, at: number): void {
  (store as unknown as { db: DatabaseSync }).db
    .prepare("UPDATE lifecycle SET cutover_at = ?, window_end = ? WHERE state = 'cutover'").run(at, at + 7 * DAY);
}

export function recordSwitchFacts(store: Store, ts: number, steps: object = FAIL_STEP_8_STEPS): void {
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: JSON.stringify(steps) });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
}

export function recordDrillFacts(store: Store, ts: number): void {
  recordSwitchFacts(store, ts);
  recordUndoMarker(store, ts);
}

export function recordUndoMarker(store: Store, ts: number): void {
  const attempt = activeDrillAttempt(store);
  if (attempt === null) throw new Error('recordUndoMarker needs an active drill attempt');
  const recorded = recordUndoDryRun(store, attempt, ts);
  if (!recorded.ok) throw new Error(`undo marker refused: ${recorded.code}`);
}
