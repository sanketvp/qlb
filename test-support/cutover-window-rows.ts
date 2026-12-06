import { DatabaseSync } from 'node:sqlite';

import { appendHealthLog } from '../src/health-log';
import { recordRelogin } from '../src/relogin';
import { openStore } from '../src/store';
import { FAIL_STEP_8_STEPS } from './drill-facts';

/** The row kinds of the Lean cutover-window model (`proofs/cutover-window/Model.lean`, `RowKind`). */
export type RowKind = 'usage-5xx' | 'fail-step-8' | 'breaker-rows' | 'auto' | 'bad' | 'relogin' | 'health';
export type ModelRow = { table: 'switch_log' | 'health_log' | 'relogin_events'; id: number; ts: number };

/** Inserts one row of a model kind through the shipped insert function, so the row floor applies. */
export function writeModelRow(dbPath: string, kind: RowKind, captured: number): void {
  if (kind === 'health') {
    appendHealthLog(dbPath, { ts: captured, phase: 'cutover', overall: 'PASS', failing: [], deadSlots: [] });
    return;
  }
  const store = openStore(dbPath);
  try {
    if (kind === 'relogin') {
      recordRelogin(store, { ts: captured, provider: 'anthropic', accountId: 'claude-a', kind: 'external-login' });
      return;
    }
    const base = { ts: captured, provider: 'anthropic', toAccount: 'next' };
    if (kind === 'auto') store.recordSwitch({ ...base, fromAccount: 'active', trigger: 'proactive', outcome: 'ok', injected: false });
    else if (kind === 'bad') store.recordSwitch({ ...base, fromAccount: 'active', trigger: 'manual', outcome: 'rolled-back', injected: false });
    else if (kind === 'usage-5xx') store.recordSwitch({ ...base, trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
    else if (kind === 'fail-step-8') {
      store.recordSwitch({ ...base, trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: JSON.stringify(FAIL_STEP_8_STEPS) });
    } else store.recordSwitch({ ...base, trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
  } finally { store.close(); }
}

export function storedRows(dbPath: string): ModelRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (['switch_log', 'health_log', 'relogin_events'] as const).flatMap((table) =>
      (db.prepare(`SELECT id, ts FROM ${table} ORDER BY id`).all() as Array<{ id: number; ts: number }>).map(({ id, ts }) => ({ table, id, ts })));
  } finally { db.close(); }
}

export function byTable(rows: ModelRow[]): ModelRow[] {
  const order = ['switch_log', 'health_log', 'relogin_events'];
  return [...rows].sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table) || a.id - b.id);
}
