import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  confirmInstalledPiDeployment, confirmPiDeployRecord, readPiDeployRecord, scanPiStaleSessions, scanPiStaleSessionsByBoot,
} from './checks/pi-stale-sessions';
import { CSWAP_ANTHROPIC_STORE, CONSUME_STATE } from './cswap-consume';
import { atomicWriteText } from './fsutil';
import { qlbHomeDir } from './home';
import { GREENFIELD_NOTE } from './lifecycle-read';
import { readInstalledPiDeployment } from './pi-deployment';
import { identitySource, type IdentitySource } from './process-sighting';
import { raiseRowFloorInConnection } from './row-floor';
import type { Store } from './store';
import type { CodexProcess } from './codex-sessions';

export type LifecycleState = 'pre-cutover' | 'cutting-over' | 'cutover' | 'undoing' | 'rolled-back' | 'retired' | 'aborted';
export type LifecycleOperation =
  | 'gate' | 'switch:manual' | 'switch:auto' | 'auto' | 'auto:dry-run' | 'auto:resume' | 'auto:drill-begin' | 'auto:drill-abort'
  | 'import-cswap' | 'import-cswap:reconcile' | 'import-cswap:reconcile-preview'
  | 'undo-cswap' | 'undo-cswap:resume' | 'undo-cswap:dry-run-record' | 'retire-cswap' | 'retire-cswap:resume'
  | 'pi-migrate' | 'pi-inventory-record' | 'pi-rollback' | 'pi-repair' | 'codex-import-active' | 'codex-add' | 'codex-repair' | 'claude-add' | 'claude-threshold'
  | 'cutover-begin' | 'cutover-commit' | 'cutover-abort' | 'cutover-remeasure' | 'keychain-authorize-cswap'
  | 'keychain-check-launchd-live' | 'verify-l13' | 'report-cutover' | 'doctor' | 'status'
  | 'lifecycle-close' | 'lifecycle-drill-done' | 'lifecycle-sentinels-record' | 'claude-journal-resolve'
  | 'codex-stage-start' | 'codex-stage-close' | 'codex-latch-clear'
  | `${string}:dry-run`;

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 7 * DAY_MS;
const EXTENDED_WINDOW_MS = 14 * DAY_MS;
const OPEN_STATES = ['cutting-over', 'cutover', 'undoing', 'rolled-back', 'retired', 'aborted'];
export const PI_PROVIDERS = ['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter'] as const;
export const CUTOVER_BEGIN_IN_PROGRESS = 'cutover-begin-in-progress';
const CUTOVER_BEGIN_OWNER_KEY = 'cutover.beginOwner';
/** The terminal hand-back state is durable, but C-swap has not been restored yet. */
export const CSWAP_RESTORE_PENDING = 'cswap-restore-pending';
/** Operator guidance when lifecycle close meets the C-swap restore fence. */
export const FINISH_CSWAP_RESTORE_FIRST = 'finish the C-swap restore first: run qlb undo cswap --resume';
/** Set only after retire-cswap has durably recorded its journal. */
export const RETIREMENT_IN_PROGRESS = 'retirement-in-progress';
/** Operator guidance when lifecycle close meets the retirement fence (user decision X4a-r). */
export const FINISH_RETIREMENT_FIRST = 'finish the retirement first: run qlb retire cswap again';
export const GREENFIELD_NO_CSWAP = 'greenfield-no-cswap';
export const GREENFIELD_NO_TRANSITION = 'greenfield-no-transition';
/** Only `init-greenfield` writes the greenfield note, so `transition()` refuses a caller that passes it. */
export const GREENFIELD_NOTE_RESERVED = 'greenfield-note-reserved';
export const NOT_GREENFIELD = `(note IS NULL OR note <> '${GREENFIELD_NOTE}')`;

export interface LifecycleRow {
  id: number;
  state: LifecycleState;
  beganAt: number;
  cutoverAt: number | null;
  windowEnd: number | null;
  extendedAt: number | null;
  undoBeganAt: number | null;
  rollbackAt: number | null;
  retiredAt: number | null;
  closedAt: number | null;
  releaseSha: string | null;
  drillBeganAt: number | null;
  drillDoneAt: number | null;
  note: string | null;
  preFenceState: LifecycleState | null;
  greenfield?: true;
}

export interface LifecycleResult {
  ok: boolean;
  code?: string;
  missing?: string[];
  row?: LifecycleRow;
}

/** A drill is in progress until its completion is durably recorded. */
export function drillActive(row: Pick<LifecycleRow, 'state' | 'drillBeganAt' | 'drillDoneAt'>): boolean {
  return row.state === 'cutover' && row.drillBeganAt != null && row.drillDoneAt == null;
}

function rules(...operations: LifecycleOperation[]): Set<LifecycleOperation> {
  return new Set(operations);
}

/** §4.15's admission table; this is deliberately the sole policy authority. */
export const PHASE_RULES: Record<LifecycleState, Set<LifecycleOperation>> = {
  'pre-cutover': rules('doctor', 'status', 'lifecycle-sentinels-record', 'cutover-begin'),
  'cutting-over': rules(
    'doctor', 'status', 'import-cswap', 'import-cswap:reconcile', 'import-cswap:reconcile-preview',
    'codex-import-active', 'codex-add', 'codex-repair', 'claude-add', 'claude-threshold', 'claude-journal-resolve',
    'pi-migrate', 'pi-inventory-record', 'pi-rollback', 'pi-repair', 'switch:manual', 'gate', 'auto:dry-run', 'cutover-commit',
    'cutover-abort', 'keychain-authorize-cswap', 'keychain-check-launchd-live', 'lifecycle-sentinels-record', 'codex-latch-clear',
  ),
  cutover: rules(
    'doctor', 'status', 'switch:manual', 'switch:auto', 'auto', 'auto:dry-run', 'auto:resume', 'auto:drill-begin', 'gate',
    'import-cswap:reconcile', 'import-cswap:reconcile-preview',
    'codex-import-active', 'codex-add', 'codex-repair', 'claude-add', 'claude-threshold', 'claude-journal-resolve', 'pi-migrate', 'pi-inventory-record', 'pi-rollback', 'pi-repair',
    'verify-l13', 'report-cutover', 'undo-cswap', 'undo-cswap:dry-run-record', 'retire-cswap', 'retire-cswap:resume', 'lifecycle-drill-done', 'lifecycle-sentinels-record',
    'auto:drill-abort', 'cutover-remeasure',
    'codex-stage-start', 'codex-stage-close', 'codex-latch-clear',
  ),
  undoing: rules('doctor', 'status', 'lifecycle-sentinels-record', 'undo-cswap:resume', 'pi-rollback'),
  'rolled-back': rules('doctor', 'status', 'lifecycle-sentinels-record', 'report-cutover', 'undo-cswap:resume', 'pi-rollback', 'lifecycle-close'),
  retired: rules(
    'doctor', 'status', 'gate', 'pi-repair', 'switch:manual', 'switch:auto', 'auto', 'auto:dry-run', 'auto:resume',
    'claude-add', 'claude-threshold', 'codex-add', 'codex-repair', 'claude-journal-resolve', 'report-cutover', 'retire-cswap:resume', 'pi-inventory-record', 'lifecycle-close', 'lifecycle-sentinels-record',
    'codex-latch-clear',
  ),
  aborted: rules('doctor', 'status', 'lifecycle-sentinels-record', 'report-cutover', 'undo-cswap:resume', 'pi-rollback', 'lifecycle-close'),
};

function withDb<T>(store: Pick<Store, 'dbPath'>, fn: (db: DatabaseSync) => T): T {
  // A separate connection cannot see another connection's `:memory:` database.
  // Store intentionally owns its connection; use it only for this test-friendly
  // special case, while file-backed stores keep the normal short-lived handle.
  if (store.dbPath === ':memory:') {
    return fn((store as unknown as { db: DatabaseSync }).db);
  }
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

function rowFromSql(row: Record<string, unknown>): LifecycleRow {
  return {
    id: Number(row.id), state: row.state as LifecycleState, beganAt: Number(row.began_at),
    cutoverAt: numberOrNull(row.cutover_at), windowEnd: numberOrNull(row.window_end),
    extendedAt: numberOrNull(row.extended_at), undoBeganAt: numberOrNull(row.undo_began_at),
    rollbackAt: numberOrNull(row.rollback_at), retiredAt: numberOrNull(row.retired_at),
    closedAt: numberOrNull(row.closed_at), releaseSha: stringOrNull(row.release_sha),
    drillBeganAt: numberOrNull(row.drill_began_at), drillDoneAt: numberOrNull(row.drill_done_at), note: stringOrNull(row.note),
    preFenceState: stringOrNull(row.pre_fence_state) as LifecycleState | null,
    ...(row.note === GREENFIELD_NOTE ? { greenfield: true as const } : {}),
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function phaseForConnection(db: DatabaseSync): LifecycleRow {
  const row = db.prepare(`SELECT * FROM lifecycle WHERE state IN (${OPEN_STATES.map(() => '?').join(', ')})
    ORDER BY id DESC LIMIT 1`).get(...OPEN_STATES) as Record<string, unknown> | undefined;
  return row ? rowFromSql(row) : {
    id: 0, state: 'pre-cutover', beganAt: 0, cutoverAt: null, windowEnd: null, extendedAt: null,
    undoBeganAt: null, rollbackAt: null, retiredAt: null, closedAt: null, releaseSha: null,
    drillBeganAt: null, drillDoneAt: null, note: null, preFenceState: null,
  };
}

export function phase(store: Pick<Store, 'dbPath'>): LifecycleRow {
  return withDb(store, phaseForConnection);
}

const GREENFIELD_FENCED_FAMILIES: readonly LifecycleOperation[] = [
  'import-cswap', 'undo-cswap', 'retire-cswap', 'report-cutover',
  'cutover-begin', 'cutover-commit', 'cutover-abort', 'cutover-remeasure',
  'auto:drill-begin', 'auto:drill-abort', 'lifecycle-drill-done',
  'keychain-authorize-cswap', 'keychain-check-launchd-live',
];

export function greenfieldFenced(operation: LifecycleOperation): boolean {
  return GREENFIELD_FENCED_FAMILIES.some((family) => operation === family || operation.startsWith(`${family}:`));
}

export type AdmissionInput = Pick<LifecycleRow, 'state' | 'note'>;

/** Full lifecycle admission precedes locks and journal reconciliation (S43/S59).
 * pi rollback keeps its historical phase availability, so it checks only the
 * retirement fence before and again inside its retirement lock. */
export function admissionRefusal(current: AdmissionInput, operation: LifecycleOperation): string | null {
  if (current.note === GREENFIELD_NOTE && greenfieldFenced(operation)) return GREENFIELD_NO_CSWAP;
  if (current.state !== 'undoing' && operation.endsWith(':dry-run')) return null;
  // cutoverBegin's compensation uses its durable primitives directly. Every
  // separately admitted mutation must wait until the marker is cleared. `qlb cutover
  // begin` and `abort` clear it for a begin whose process died.
  if (current.note === CUTOVER_BEGIN_IN_PROGRESS && operation !== 'doctor' && operation !== 'status') return CUTOVER_BEGIN_IN_PROGRESS;
  // The terminal hand-back row is not closeable until C-swap is restored.
  if (current.note === CSWAP_RESTORE_PENDING && operation === 'lifecycle-close') return CSWAP_RESTORE_PENDING;
  // Retirement fences only actions which could reverse or restart a partial
  // retirement; normal service and its reporting remain available.
  if (current.note === RETIREMENT_IN_PROGRESS && (
    operation === 'undo-cswap' || operation === 'undo-cswap:resume' || operation === 'pi-rollback' || operation === 'retire-cswap'
    || operation === 'pi-inventory-record' || operation === 'lifecycle-close'
    || operation === 'auto:drill-begin' || operation === 'auto:drill-abort' || operation === 'lifecycle-drill-done'
    || operation === 'cutover-remeasure'
  )) {
    return RETIREMENT_IN_PROGRESS;
  }
  if (PHASE_RULES[current.state].has(operation)) return null;
  return current.state === 'undoing' ? 'undo-in-progress' : `phase=${current.state}`;
}

function assertAdmittedForPhase(current: LifecycleRow, operation: LifecycleOperation): LifecycleResult {
  const code = admissionRefusal(current, operation);
  return code === null ? { ok: true, row: current } : { ok: false, code, row: current };
}

/** Checks lifecycle admission with the caller's transaction-owning connection. */
export function assertAdmittedInConnection(db: DatabaseSync, operation: LifecycleOperation): LifecycleResult {
  return assertAdmittedForPhase(phaseForConnection(db), operation);
}

export function assertAdmitted(store: Store, operation: LifecycleOperation): LifecycleResult {
  return assertAdmittedForPhase(phase(store), operation);
}

const TRANSITIONS: Partial<Record<LifecycleState, LifecycleState[]>> = {
  'cutting-over': ['cutover', 'undoing', 'aborted'],
  cutover: ['undoing', 'retired'],
  undoing: ['rolled-back', 'aborted'],
};

/** Durable state transition primitive for K12/X4a; each edge is §4.15-only. */
export function transition(store: Store, to: LifecycleState, now: number = Date.now(), note?: string | null): LifecycleResult {
  const current = phase(store);
  if (current.greenfield) return { ok: false, code: GREENFIELD_NO_TRANSITION, row: current };
  if (note === GREENFIELD_NOTE) return { ok: false, code: GREENFIELD_NOTE_RESERVED, row: current };
  if (!TRANSITIONS[current.state]?.includes(to)) {
    return { ok: false, code: `transition=${current.state}->${to}`, row: current };
  }
  if (
    current.state === 'undoing'
    && ((to === 'aborted' && current.preFenceState !== 'cutting-over')
      || (to === 'rolled-back' && current.preFenceState !== 'cutover'))
  ) {
    return { ok: false, code: `transition=${current.state}->${to}`, row: current };
  }
  const fields: string[] = ['state = ?'];
  const values: Array<string | number | null> = [to];
  if (to === 'undoing') { fields.push('undo_began_at = ?', 'pre_fence_state = ?'); values.push(now, current.state); }
  if (to === 'rolled-back' || to === 'aborted') {
    fields.push('rollback_at = ?');
    values.push(now);
  }
  if (note !== undefined) {
    fields.push('note = ?');
    values.push(note);
  }
  if (to === 'retired') {
    fields.push('retired_at = ?');
    values.push(now);
  }
  values.push(current.id, current.state);
  const changed = withDb(store, (db) => db.prepare(
    `UPDATE lifecycle SET ${fields.join(', ')} WHERE id = ? AND state = ? AND ${NOT_GREENFIELD}`,
  ).run(...values).changes);
  if (changed !== 1) return { ok: false, code: `transition=${current.state}->${to}`, row: phase(store) };
  return { ok: true, row: phase(store) };
}

function insertCuttingOver(db: DatabaseSync, now: number, note: string | null): LifecycleRow {
  try {
    const result = db.prepare('INSERT INTO lifecycle (state, began_at, note) VALUES (?, ?, ?)').run('cutting-over', now, note);
    const row = db.prepare('SELECT * FROM lifecycle WHERE id = ?').get(Number(result.lastInsertRowid)) as Record<string, unknown>;
    return rowFromSql(row);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('lifecycle_one_open')) throw err;
    const constraint = new Error(`SQLITE_CONSTRAINT: ${message}`);
    (constraint as Error & { code?: string }).code = 'SQLITE_CONSTRAINT';
    throw constraint;
  }
}

/** The greenfield row: an open cutover with no window or drill. Only `initGreenfield` calls this, inside its transaction. */
export function insertGreenfieldRow(db: DatabaseSync, now: number): LifecycleRow {
  const result = db.prepare('INSERT INTO lifecycle (state, began_at, note) VALUES (?, ?, ?)').run('cutover', now, GREENFIELD_NOTE);
  return rowFromSql(db.prepare('SELECT * FROM lifecycle WHERE id = ?').get(Number(result.lastInsertRowid)) as Record<string, unknown>);
}

export function beginCutover(store: Store, now: number = Date.now()): LifecycleRow {
  return withDb(store, (db) => insertCuttingOver(db, now, null));
}

/** Install the retirement fence only after retire-cswap has durably recorded its journal. */
export function beginRetirementFence(store: Store): LifecycleResult {
  const current = phase(store);
  if (current.note === RETIREMENT_IN_PROGRESS) return { ok: true, row: current };
  if (current.state !== 'cutover' || current.note != null) {
    return { ok: false, code: 'retirement-fence-state-lost', row: current };
  }
  const changed = withDb(store, (db) => db.prepare(
    `UPDATE lifecycle SET note = ? WHERE id = ? AND state = 'cutover' AND note IS NULL AND ${NOT_GREENFIELD}`,
  ).run(RETIREMENT_IN_PROGRESS, current.id).changes);
  return changed === 1
    ? { ok: true, row: phase(store) }
    : { ok: false, code: 'retirement-fence-state-lost', row: phase(store) };
}

/** The retirement journal is durable before this terminal fence is cleared. */
export function clearRetirementFence(store: Store): LifecycleResult {
  const current = phase(store);
  if (current.state !== 'retired' || current.note !== RETIREMENT_IN_PROGRESS) {
    return { ok: false, code: 'retirement-fence-state-lost', row: current };
  }
  const changed = withDb(store, (db) => db.prepare(
    `UPDATE lifecycle SET note = NULL WHERE id = ? AND state = 'retired' AND note = ? AND ${NOT_GREENFIELD}`,
  ).run(current.id, RETIREMENT_IN_PROGRESS).changes);
  return changed === 1
    ? { ok: true, row: phase(store) }
    : { ok: false, code: 'retirement-fence-state-lost', row: phase(store) };
}

export function retirementJournalPath(stateDir: string): string {
  return join(stateDir, 'journal', 'retire-cswap.json');
}

export function retirementLockPath(stateDir: string): string {
  return `${retirementJournalPath(stateDir)}.lock`;
}

/** Pi rollback is phase-independent but must wait for either active mutation marker. */
export function assertPiRollbackFencesClear(store: Store): LifecycleResult {
  const current = phase(store);
  return current.note === RETIREMENT_IN_PROGRESS || current.note === CUTOVER_BEGIN_IN_PROGRESS
    ? { ok: false, code: current.note, row: current }
    : { ok: true, row: current };
}

function retirementLocked(lockPath: string): Error & { code: 'retirement-locked' } {
  return Object.assign(new Error(`retirement lock is held or indeterminate: ${lockPath}`), { code: 'retirement-locked' as const });
}

type RetirementLockOwner = { pid: number; token: string };

export interface RetirementLockDependencies {
  fs?: {
    exists(path: string): boolean;
    mkdir(path: string, options: { recursive?: boolean; mode?: number }): void;
    readFile(path: string): string;
    remove(path: string): void;
    writeOwner(path: string, owner: RetirementLockOwner): void;
  };
  probe?(pid: number): void;
  token?(): string;
  /** Deterministic interleaving seam: invoked only after reclaim mutex acquisition. */
  onReclaimMutexAcquired?(): void;
  onReclaimStep?(step: 'probed' | 'mutex-acquired' | 'owner-reread' | 'lock-removed' | 'mutex-released'): void;
}

function ownerPath(lockPath: string): string {
  return join(lockPath, 'qlb-lock-owner.json');
}

function parseRetirementLockOwner(lockPath: string, fs: NonNullable<RetirementLockDependencies['fs']>): RetirementLockOwner | null {
  try {
    const value: unknown = JSON.parse(fs.readFile(ownerPath(lockPath)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { pid, token } = value as { pid?: unknown; token?: unknown };
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && typeof token === 'string' && token.length > 0
      ? { pid, token }
      : null;
  } catch {
    return null;
  }
}

function sameLockOwner(left: RetirementLockOwner | null, right: RetirementLockOwner): boolean {
  return left?.pid === right.pid && left.token === right.token;
}

/**
 * Serialize mutations that must not straddle retirement's durable fence.
 * An indeterminate existing lock is never reclaimed: only a proven-dead owner
 * (an ESRCH probe) permits cleanup. A reclaim mutex serializes stale cleanup.
 */
export async function withRetirementMutationLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  dependencies: RetirementLockDependencies = {},
): Promise<T> {
  const fs = dependencies.fs ?? {
    exists: existsSync,
    mkdir: (path: string, options: { recursive?: boolean; mode?: number }) => { mkdirSync(path, options); },
    readFile: (path: string) => readFileSync(path, 'utf8'),
    remove: (path: string) => { rmSync(path, { recursive: true, force: true }); },
    writeOwner: (path: string, owner: RetirementLockOwner) => atomicWriteText(path, `${JSON.stringify(owner)}\n`, { mode: 0o600 }),
  };
  const probe = dependencies.probe ?? ((pid: number) => { process.kill(pid, 0); });
  const token = dependencies.token?.() ?? randomUUID();
  const ours: RetirementLockOwner = { pid: process.pid, token };
  const reclaimPath = `${lockPath}.reclaim`;
  fs.mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  if (fs.exists(reclaimPath)) throw retirementLocked(reclaimPath);

  let acquired = false;
  try {
    fs.mkdir(lockPath, { mode: 0o700 });
    acquired = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const staleOwner = parseRetirementLockOwner(lockPath, fs);
    if (!staleOwner) throw retirementLocked(lockPath);
    try {
      probe(staleOwner.pid);
      throw retirementLocked(lockPath);
    } catch (probeError) {
      if ((probeError as NodeJS.ErrnoException).code !== 'ESRCH') throw retirementLocked(lockPath);
    }
    dependencies.onReclaimStep?.('probed');
    try {
      fs.mkdir(reclaimPath, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw retirementLocked(reclaimPath);
      throw error;
    }
    try {
      dependencies.onReclaimMutexAcquired?.();
      dependencies.onReclaimStep?.('mutex-acquired');
      if (!sameLockOwner(parseRetirementLockOwner(lockPath, fs), staleOwner)) throw retirementLocked(lockPath);
      dependencies.onReclaimStep?.('owner-reread');
      fs.remove(lockPath);
      dependencies.onReclaimStep?.('lock-removed');
    } finally {
      fs.remove(reclaimPath);
      dependencies.onReclaimStep?.('mutex-released');
    }
    try {
      fs.mkdir(lockPath, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw retirementLocked(lockPath);
      throw error;
    }
  }

  try {
    fs.writeOwner(ownerPath(lockPath), ours);
  } catch (error) {
    // mkdir succeeded exclusively, so an unpublished owner file cannot belong
    // to another holder. Preserve the write error even if cleanup also fails.
    try { fs.remove(lockPath); } catch { /* best-effort cleanup */ }
    throw error;
  }
  try {
    return await fn();
  } finally {
    if (acquired && sameLockOwner(parseRetirementLockOwner(lockPath, fs), ours)) fs.remove(lockPath);
  }
}

interface CutoverBeginSighting { seenInBoot: string }
export type CutoverBeginOwner = Pick<CodexProcess, 'pid' | 'lstart'> & Partial<CutoverBeginSighting>;
type CutoverBeginRecord = CutoverBeginOwner | CutoverBeginSighting;

export function isBootSession(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(value);
}

function recordValue(lifecycleId: number, record: CutoverBeginRecord): string {
  return JSON.stringify('pid' in record
    ? { lifecycleId, pid: record.pid, lstart: record.lstart, seenInBoot: record.seenInBoot }
    : { lifecycleId, seenInBoot: record.seenInBoot });
}

function writeRecord(db: DatabaseSync, value: string): void {
  db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(CUTOVER_BEGIN_OWNER_KEY, value);
}

export function startCutoverBegin(store: Store, owner: CutoverBeginOwner, now: number = Date.now()): LifecycleRow {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const row = insertCuttingOver(db, now, CUTOVER_BEGIN_IN_PROGRESS);
    writeRecord(db, recordValue(row.id, owner));
    return row;
  });
}

function parseRecord(raw: string | null, id: number): CutoverBeginRecord | null {
  let value: Partial<CutoverBeginOwner & CutoverBeginSighting & { lifecycleId: number }> | null;
  try { value = JSON.parse(raw ?? 'null'); } catch { return null; }
  if (value?.lifecycleId !== id) return null;
  const seen = isBootSession(value.seenInBoot) ? { seenInBoot: value.seenInBoot } : null;
  if (Number.isSafeInteger(value.pid) && value.pid! > 0 && typeof value.lstart === 'string') return { pid: value.pid!, lstart: value.lstart, ...seen };
  return seen;
}

export function readCutoverBeginRecord(store: Store, id: number): { raw: string | null; record: CutoverBeginRecord | null } {
  const raw = withDb(store, (db) => configValue(db, CUTOVER_BEGIN_OWNER_KEY));
  return { raw, record: parseRecord(raw, id) };
}

export function replaceCutoverBeginRecord(store: Store, id: number, previousRaw: string | null, record: CutoverBeginRecord): boolean {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const current = phaseForConnection(db);
    if (current.id !== id || current.state !== 'cutting-over' || current.note !== CUTOVER_BEGIN_IN_PROGRESS) return false;
    if (configValue(db, CUTOVER_BEGIN_OWNER_KEY) !== previousRaw) return false;
    writeRecord(db, recordValue(id, record));
    return true;
  });
}

function endCutoverBegin(store: Store, id: number, owner: CutoverBeginOwner, update: (db: DatabaseSync) => number | bigint): boolean {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const record = parseRecord(configValue(db, CUTOVER_BEGIN_OWNER_KEY), id);
    // A refused command may have added seenInBoot to the record of this owner.
    if (record === null || !('pid' in record) || record.pid !== owner.pid || record.lstart !== owner.lstart) return false;
    if (update(db) !== 1) return false;
    db.prepare('DELETE FROM config WHERE key = ?').run(CUTOVER_BEGIN_OWNER_KEY);
    return true;
  });
}

export function completeCutoverBegin(store: Store, id: number, owner: CutoverBeginOwner): LifecycleResult {
  const completed = endCutoverBegin(store, id, owner, (db) => db.prepare(
    `UPDATE lifecycle SET note = NULL WHERE id = ? AND state = 'cutting-over' AND note = ? AND ${NOT_GREENFIELD}`,
  ).run(id, CUTOVER_BEGIN_IN_PROGRESS).changes);
  if (!completed) return { ok: false, code: 'cutover-begin-state-lost', row: phase(store) };
  return { ok: true, row: phase(store) };
}

export function abortCutoverBegin(store: Store, id: number, owner: CutoverBeginOwner, failureCode: string, now: number = Date.now()): LifecycleResult {
  const aborted = endCutoverBegin(store, id, owner, (db) => db.prepare(
    `UPDATE lifecycle SET state = 'aborted', rollback_at = ?, pre_fence_state = 'cutting-over', note = ? WHERE id = ? AND state = 'cutting-over' AND note = ? AND ${NOT_GREENFIELD}`,
  ).run(now, `cutover begin failed: ${failureCode}`, id, CUTOVER_BEGIN_IN_PROGRESS).changes);
  if (!aborted) return { ok: false, code: 'transition=cutting-over->aborted', row: phase(store) };
  return { ok: true, row: phase(store) };
}

function hasImportedClaudeSlot(db: DatabaseSync): boolean {
  return Boolean(db.prepare('SELECT 1 FROM claude_slots WHERE archived_at IS NULL LIMIT 1').get());
}

function manualRoundTripDone(db: DatabaseSync): boolean {
  const rows = db.prepare(`SELECT from_account, to_account FROM switch_log
    WHERE provider = 'anthropic' AND trigger = 'manual' AND outcome = 'ok' AND injected = 0
      AND from_account IS NOT NULL AND from_account <> to_account ORDER BY id`).all() as Array<{ from_account: string; to_account: string }>;
  return rows.length >= 2 && rows.some((first, index) => rows.slice(index + 1).some((second) =>
    first.from_account === second.to_account && first.to_account === second.from_account));
}

export function configValue(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value?: string } | undefined;
  return row?.value ?? null;
}

function hasSharedAnthropicTarget(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM pi_export_targets WHERE provider = 'anthropic' LIMIT 1").get());
}

/**
 * Commit gates from S50, S61, and S63. Pi starts are read as `pi:stale-sessions` reads them: by boot ticks from
 * `piProcRoot` where processes are identified from `/proc` (Linux), else as wall time from `ps`.
 */
export function commitCutover(
  store: Store,
  opts: {
    now?: number; releaseSha?: string; piDeferred?: boolean; piProcessList?: () => string; piHome?: string;
    piSource?: IdentitySource; piProcRoot?: string;
  } = {},
): LifecycleResult {
  const admission = assertAdmitted(store, 'cutover-commit');
  if (!admission.ok) return admission;
  const piHome = opts.piHome ?? qlbHomeDir();
  const scannedDeployRecord = withDb(store, readPiDeployRecord);
  const installed = readInstalledPiDeployment(piHome);
  const scan = (opts.piSource ?? identitySource()) === 'proc'
    ? scanPiStaleSessionsByBoot(scannedDeployRecord, opts.piProcRoot ?? '/proc')
    : scanPiStaleSessions(scannedDeployRecord, opts.piProcessList);
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const current = db.prepare('SELECT note FROM lifecycle WHERE id = ? AND state = ?').get(admission.row!.id, 'cutting-over') as { note?: string | null } | undefined;
    if (current?.note === CUTOVER_BEGIN_IN_PROGRESS) return { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS };
    if (!hasImportedClaudeSlot(db)) return { ok: false, code: 'import-not-complete' };
    if (!manualRoundTripDone(db)) return { ok: false, code: 'manual-round-trip-required' };
    if (configValue(db, 'keychain.liveItemsAuthorizedAt') == null) return { ok: false, code: 'keychain-live-items-not-authorized' };
    if (opts.piDeferred) {
      const migration = db.prepare('SELECT state FROM migrations WHERE store = ?').get(CSWAP_ANTHROPIC_STORE) as { state?: string } | undefined;
      if (migration?.state !== CONSUME_STATE) return { ok: false, code: 'pi-deferred-needs-consume' };
    } else {
      for (const provider of PI_PROVIDERS) {
        const state = configValue(db, `pi.${provider}.state`);
        if (state !== 'migrated' && state !== 'not-applicable') return { ok: false, code: `pi-state-missing:${provider}` };
      }
    }
    if (hasSharedAnthropicTarget(db)) {
      const sessions = confirmInstalledPiDeployment(confirmPiDeployRecord(scan, scannedDeployRecord, readPiDeployRecord(db)),
        scannedDeployRecord, [installed, readInstalledPiDeployment(piHome)]);
      if (sessions.level !== 'PASS') {
        return { ok: false, code: sessions.detail === undefined ? 'pi-stale-sessions-unknown' : 'pi-stale-sessions-shared' };
      }
    }
    const now = opts.now ?? Date.now();
    const changed = db.prepare(`UPDATE lifecycle SET state = 'cutover', cutover_at = ?, window_end = ?, release_sha = ?
      WHERE id = ? AND state = 'cutting-over' AND ${NOT_GREENFIELD}`)
      .run(now, now + WINDOW_MS, opts.releaseSha ?? null, admission.row!.id).changes;
    if (changed !== 1) return { ok: false, code: 'transition=cutting-over->cutover' };
    if (opts.piDeferred) {
      db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run('cutover.piDeferredAt', String(now));
    }
    return { ok: true, row: phaseForConnection(db) };
  });
}

export function extendWindowInConnection(db: DatabaseSync, measured: LifecycleRow, now: number): LifecycleResult {
  if (measured.state !== 'cutover') return { ok: false, code: `phase=${measured.state}`, row: measured };
  if (measured.extendedAt != null) return { ok: false, code: 'window-already-extended', row: measured };
  const window = cutoverWindow(db, measured);
  if (!window.ok) return { ok: false, code: window.code, row: measured };
  const changed = db.prepare(`UPDATE lifecycle SET window_end = ?, extended_at = ?
    WHERE id = ? AND state = 'cutover' AND extended_at IS NULL AND window_end = ? AND ${NOT_GREENFIELD}`)
    .run(window.start + EXTENDED_WINDOW_MS, now, measured.id, measured.windowEnd).changes;
  if (changed !== 1) return { ok: false, code: 'window-changed', row: phaseForConnection(db) };
  return { ok: true, row: phaseForConnection(db) };
}

const REMEASURES_KEY = 'cutover.remeasures';
const MAX_REPLACEMENTS = 1;
const WINDOW_WIDTHS = [WINDOW_MS, EXTENDED_WINDOW_MS];

export interface ReplacedWindow { generation: number; start: number; end: number; replacedAt: number; windowFailing: string[] }
/** The highest id in each table the window readers count. */
export interface RowIds { switchLog: number; healthLog: number; reloginEvents: number }
/** `rowsAfter`: a reader counts a row only when its id is above these, so a row committed before this generation began never counts, whatever its ts. */
export type CutoverWindow =
  | { ok: true; generation: number; start: number; end: number; extendedAt: number | null; replaced: ReplacedWindow[]; rowsAfter: RowIds }
  | { ok: false; code: 'window-state-invalid' };
export type MeasuredWindow = Extract<CutoverWindow, { ok: true }>;

const INVALID_WINDOW: CutoverWindow = { ok: false, code: 'window-state-invalid' };
const NO_ROWS: RowIds = { switchLog: 0, healthLog: 0, reloginEvents: 0 };

function pastWindowEnd(at: number, end: number): boolean {
  return at > end;
}

type HistoryEntry = ReplacedWindow & { lifecycleId: number; lastRowIds: RowIds };

function isRowIds(value: unknown): value is RowIds {
  if (typeof value !== 'object' || value === null) return false;
  const { switchLog, healthLog, reloginEvents } = value as Record<string, unknown>;
  return [switchLog, healthLog, reloginEvents].every((id) => Number.isSafeInteger(id) && (id as number) >= 0);
}

function lastRowIdsInConnection(db: DatabaseSync): RowIds {
  const last = (table: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
  return { switchLog: last('switch_log'), healthLog: last('health_log'), reloginEvents: last('relogin_events') };
}

/** Every lifecycle's entries, each kept whole so an append writes them back unchanged; null when any entry is invalid. */
function readRemeasureHistory(raw: string | null): HistoryEntry[] | null {
  if (raw === null) return [];
  let history: unknown;
  try { history = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(history)) return null;
  for (const entry of history) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { lifecycleId, generation, start, end, replacedAt, windowFailing, lastRowIds } = entry as Record<string, unknown>;
    if (![lifecycleId, generation, start, end, replacedAt].every((value) => Number.isSafeInteger(value))) return null;
    if (!Array.isArray(windowFailing) || !windowFailing.every((name) => typeof name === 'string')) return null;
    if (!isRowIds(lastRowIds)) return null;
    const replacement = entry as HistoryEntry;
    if (!WINDOW_WIDTHS.includes(replacement.end - replacement.start) || !pastWindowEnd(replacement.replacedAt, replacement.end)) return null;
  }
  return history as HistoryEntry[];
}

export function cutoverWindow(db: DatabaseSync, row: LifecycleRow): CutoverWindow {
  const history = readRemeasureHistory(configValue(db, REMEASURES_KEY));
  return history === null ? INVALID_WINDOW : measureWindow(row, history);
}

function measureWindow(row: LifecycleRow, history: HistoryEntry[]): CutoverWindow {
  if (row.cutoverAt == null || row.windowEnd == null) return INVALID_WINDOW;
  const own = history.filter((entry) => entry.lifecycleId === row.id);
  const replaced = own.map(({ generation, start, end, replacedAt, windowFailing }): ReplacedWindow => ({ generation, start, end, replacedAt, windowFailing }));
  if (replaced.length > MAX_REPLACEMENTS) return INVALID_WINDOW;
  let start = row.cutoverAt;
  for (const [index, replacement] of replaced.entries()) {
    if (replacement.generation !== index || replacement.start !== start) return INVALID_WINDOW;
    start = replacement.replacedAt;
  }
  if (row.windowEnd - start !== (row.extendedAt == null ? WINDOW_MS : EXTENDED_WINDOW_MS)) return INVALID_WINDOW;
  return { ok: true, generation: replaced.length, start, end: row.windowEnd, extendedAt: row.extendedAt, replaced, rowsAfter: own.at(-1)?.lastRowIds ?? NO_ROWS };
}

const LAST_OUTCOME_KEY = 'report.lastOutcome';
const RECEIPT_KEYS = ['report.receiptAt', 'report.receiptHealthLogId', 'report.receiptDeferred'] as const;

export interface ReplacementRecord {
  lifecycleId: number;
  generation: number;
  start: number;
  end: number;
  extendedAt: number | null;
  drillBeganAt: number | null;
  drillDoneAt: number | null;
  outcome: 'FAIL';
  windowFailing: string[];
  replacedAt: number;
  note: string;
  lastRowIds: RowIds;
}

export interface RemeasureInput {
  note: string;
  nowUnderWriteLock: () => number;
  retirementJournalPath: string;
  agentStillReady: (db: DatabaseSync) => boolean;
}

export type RemeasureResult =
  | { ok: true; replaced: ReplacementRecord; window: MeasuredWindow }
  | { ok: false; code: string; state?: 'tick-changed' };

type RemeasureCheck =
  | { ok: true; row: LifecycleRow; window: MeasuredWindow; history: HistoryEntry[]; windowFailing: string[] }
  | { ok: false; code: string };

function journalAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function boundOutcome(raw: string | null, row: LifecycleRow, window: MeasuredWindow): { outcome: string; windowFailing: string[] } | null {
  let value: unknown;
  try { value = JSON.parse(raw ?? 'null'); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { lifecycleId, generation, end, outcome, windowFailing } = value as Record<string, unknown>;
  if (lifecycleId !== row.id || generation !== window.generation || end !== window.end || typeof outcome !== 'string') return null;
  if (!Array.isArray(windowFailing) || !windowFailing.every((name) => typeof name === 'string')) return null;
  return { outcome, windowFailing };
}

function checkRemeasure(db: DatabaseSync, now: number, journalPath: string): RemeasureCheck {
  const refuse = (code: string): RemeasureCheck => ({ ok: false, code });
  const admission = assertAdmittedInConnection(db, 'cutover-remeasure');
  if (!admission.ok) return refuse(admission.code ?? 'not-admitted');
  const row = admission.row!;
  const history = readRemeasureHistory(configValue(db, REMEASURES_KEY));
  if (history === null) return refuse('window-state-invalid');
  const window = measureWindow(row, history);
  if (!window.ok) return refuse(window.code);
  if (drillActive(row)) return refuse('drill-active');
  if (!journalAbsent(journalPath)) return refuse('retirement-journal-present');
  if (!pastWindowEnd(now, window.end)) return refuse('window-not-ended');
  if (window.generation >= MAX_REPLACEMENTS) return refuse('replacement-used');
  const bound = boundOutcome(configValue(db, LAST_OUTCOME_KEY), row, window);
  if (bound === null) return refuse('last-outcome-missing');
  if (bound.outcome !== 'FAIL') return refuse('last-outcome-not-fail');
  if (bound.windowFailing.length === 0) return refuse('last-outcome-receipt-only');
  return { ok: true, row, window, history, windowFailing: bound.windowFailing };
}

export function remeasureRefusal(store: Store, now: number, journalPath: string): string | null {
  const check = checkRemeasure((store as unknown as { db: DatabaseSync }).db, now, journalPath);
  return check.ok ? null : check.code;
}

export function remeasureWindow(store: Store, input: RemeasureInput): RemeasureResult {
  return store.runImmediate((): RemeasureResult => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const now = input.nowUnderWriteLock();
    const check = checkRemeasure(db, now, input.retirementJournalPath);
    if (!check.ok) return { ok: false, code: check.code };
    if (!input.agentStillReady(db)) return { ok: false, code: 'agent-not-ready', state: 'tick-changed' };
    const { row, window, history, windowFailing } = check;
    const replaced: ReplacementRecord = {
      lifecycleId: row.id, generation: window.generation, start: window.start, end: window.end, extendedAt: window.extendedAt,
      drillBeganAt: row.drillBeganAt, drillDoneAt: row.drillDoneAt, outcome: 'FAIL', windowFailing, replacedAt: now, note: input.note,
      lastRowIds: lastRowIdsInConnection(db),
    };
    setConfigValue(db, REMEASURES_KEY, JSON.stringify([...history, replaced]));
    db.prepare(`UPDATE lifecycle SET window_end = ?, extended_at = NULL, drill_began_at = NULL, drill_done_at = NULL WHERE id = ? AND ${NOT_GREENFIELD}`)
      .run(now + WINDOW_MS, row.id);
    for (const key of RECEIPT_KEYS) setConfigValue(db, key, '');
    raiseRowFloorInConnection(db, now);
    const next = cutoverWindow(db, phaseForConnection(db));
    if (!next.ok) throw new Error(`remeasure would write a window its readers refuse: ${next.code}`);
    return { ok: true, replaced, window: next };
  });
}

const DRILL_FACTS = ['usage-5xx', 'fail-step-8', 'breaker-rows', 'undo-dry-run'] as const;
const DRILL_ATTEMPT_KEY = 'drill.attempt';
const DRILL_UNDO_MARKER_KEY = 'drill.undoDryRunAt';
const SUSPENDED_UNTIL = { live: 'auto.anthropic.suspendedUntil', atBegin: 'drill.preSuspendedUntil' } as const;
const LAST_RESUME_AT = { live: 'auto.anthropic.lastResumeAt', atBegin: 'drill.preLastResumeAt' } as const;
const DRILL_BREAKER_KEYS = [SUSPENDED_UNTIL, LAST_RESUME_AT] as const;
const DRILL_ATTEMPTS_KEY = 'drill.attempts';
const DRILL_ATTEMPTS_UNREADABLE_KEY = 'drill.attempts.unreadable';
const DRILL_INJECTED_SUSPENSION_KEY = 'drill.injectedSuspendedUntil';

export interface DrillAttempt {
  lifecycleId: number;
  generation: number | null;
  beganAt: number | null;
  endedAt: number;
  outcome: 'aborted' | 'done';
  note: string | null;
  factsPresent: string[];
}

function setConfigValue(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function deleteConfigValue(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM config WHERE key = ?').run(key);
}

function captureBreakerState(db: DatabaseSync): void {
  for (const { live, atBegin } of DRILL_BREAKER_KEYS) setConfigValue(db, atBegin, JSON.stringify(configValue(db, live)));
}

type BreakerCapture = { kind: 'not-captured' } | { kind: 'unreadable' } | { kind: 'captured'; value: string | null };

function readCapture(raw: string | null): BreakerCapture {
  if (raw === null) return { kind: 'not-captured' };
  try {
    const value: unknown = JSON.parse(raw);
    return value === null || typeof value === 'string' ? { kind: 'captured', value } : { kind: 'unreadable' };
  } catch { return { kind: 'unreadable' }; }
}

function restoreLastResumeAt(db: DatabaseSync): void {
  const { live, atBegin } = LAST_RESUME_AT;
  const capture = readCapture(configValue(db, atBegin));
  deleteConfigValue(db, atBegin);
  if (capture.kind !== 'captured') return;
  if (capture.value === null) deleteConfigValue(db, live);
  else setConfigValue(db, live, capture.value);
}

/** A non-numeric value holds forever, as `qlb switch` reads it (`breaker-open`). */
function suspendedUntilMs(value: string | null): number {
  if (value === null || value === '') return Number.NEGATIVE_INFINITY;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Removes the suspension the drill's injection wrote, keeps a genuine one, and puts back a pre-drill suspension only
 * while it is still in force: writing an expired one back would make the next tick move `lastSuspensionEnd` past
 * failovers the breaker should count.
 */
function restoreSuspension(db: DatabaseSync, now: number): void {
  const capture = readCapture(configValue(db, SUSPENDED_UNTIL.atBegin));
  const own = configValue(db, DRILL_INJECTED_SUSPENSION_KEY);
  const live = configValue(db, SUSPENDED_UNTIL.live);
  deleteConfigValue(db, SUSPENDED_UNTIL.atBegin);
  deleteConfigValue(db, DRILL_INJECTED_SUSPENSION_KEY);
  const kept = [capture.kind === 'captured' ? capture.value : null, live === own ? null : live]
    .filter((value): value is string => suspendedUntilMs(value) > now)
    .sort((a, b) => suspendedUntilMs(b) - suspendedUntilMs(a))[0];
  if (kept !== undefined) setConfigValue(db, SUSPENDED_UNTIL.live, kept);
  else if (live !== null && live === own) deleteConfigValue(db, SUSPENDED_UNTIL.live);
}

function restoreBreakerState(db: DatabaseSync, now: number): void {
  restoreSuspension(db, now);
  restoreLastResumeAt(db);
}

/** A drill attempt is its lifecycle row's id and `drill_began_at` while it is active; null when no drill is active. */
export function drillAttemptId(row: LifecycleRow | undefined): string | null {
  return row !== undefined && drillActive(row) ? `${row.id}:${row.drillBeganAt}` : null;
}

/**
 * Run inside the breaker-rows injection's write transaction: true when the drill attempt it was admitted under is
 * unchanged. Inside a drill it records the suspension as the drill's own when the write changes it, so the drill's end
 * can remove it; a suspension already in force that the injection only repeats stays someone else's.
 */
export function admitBreakerRowsWrite(store: Store, admittedUnder: string | null, suspendedUntil: number): boolean {
  const db = (store as unknown as { db: DatabaseSync }).db;
  if (drillAttemptId(phaseForConnection(db)) !== admittedUnder) return false;
  const written = String(suspendedUntil);
  if (admittedUnder !== null && configValue(db, SUSPENDED_UNTIL.live) !== written) {
    setConfigValue(db, DRILL_INJECTED_SUSPENSION_KEY, written);
  }
  return true;
}

function readDrillAttempts(raw: string | null): unknown[] | undefined {
  if (raw === null) return [];
  try {
    const history: unknown = JSON.parse(raw);
    return Array.isArray(history) ? history : undefined;
  } catch { return undefined; }
}

function appendDrillAttempt(db: DatabaseSync, attempt: DrillAttempt): void {
  const raw = configValue(db, DRILL_ATTEMPTS_KEY);
  const history = readDrillAttempts(raw);
  if (history === undefined) setConfigValue(db, DRILL_ATTEMPTS_UNREADABLE_KEY, raw!);
  setConfigValue(db, DRILL_ATTEMPTS_KEY, JSON.stringify([...(history ?? []), attempt]));
}

function endDrillAttempt(
  db: DatabaseSync, current: LifecycleRow, generation: number | null, outcome: DrillAttempt['outcome'], note: string | null, missing: string[], now: number,
): void {
  appendDrillAttempt(db, {
    lifecycleId: current.id, generation, beganAt: current.drillBeganAt, endedAt: now, outcome, note,
    factsPresent: DRILL_FACTS.filter((fact) => !missing.includes(fact)),
  });
  restoreBreakerState(db, now);
}

export function markDrillBegan(store: Store, now: number = Date.now()): LifecycleResult {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const admission = assertAdmittedInConnection(db, 'auto:drill-begin');
    if (!admission.ok) return admission;
    const current = admission.row!;
    const window = cutoverWindow(db, current);
    if (!window.ok) return { ok: false, code: window.code, row: current };
    if (drillActive(current)) return { ok: false, code: 'drill-already-begun', row: current };
    if (current.drillDoneAt != null) return { ok: false, code: 'drill-already-done', row: current };
    const changed = db.prepare(`UPDATE lifecycle SET drill_began_at = ? WHERE id = ? AND state = ? AND ${NOT_GREENFIELD}`)
      .run(now, current.id, current.state).changes;
    if (changed !== 1) return { ok: false, code: 'drill-state-lost', row: phaseForConnection(db) };
    captureBreakerState(db);
    const { afterSwitchId } = db.prepare('SELECT COALESCE(MAX(id), 0) AS afterSwitchId FROM switch_log').get() as { afterSwitchId: number };
    setConfigValue(db, DRILL_ATTEMPT_KEY, JSON.stringify({ token: randomUUID(), afterSwitchId } satisfies AttemptBinding));
    return { ok: true, row: phaseForConnection(db) };
  });
}

interface AttemptBinding { token: string; afterSwitchId: number }

function readAttemptBinding(db: DatabaseSync): AttemptBinding | null {
  let value: unknown;
  try { value = JSON.parse(configValue(db, DRILL_ATTEMPT_KEY) ?? 'null'); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { token, afterSwitchId } = value as Record<string, unknown>;
  return typeof token === 'string' && token !== '' && typeof afterSwitchId === 'number' && Number.isSafeInteger(afterSwitchId) && afterSwitchId >= 0
    ? { token, afterSwitchId } : null;
}

export interface DrillAttemptRef { lifecycleId: number; generation: number; token: string }

function markerPrefix(attempt: DrillAttemptRef): string {
  return `${attempt.lifecycleId}:${attempt.generation}:${attempt.token}:`;
}

function boundMarkerAt(attempt: DrillAttemptRef, marker: string | null): number | null {
  const prefix = markerPrefix(attempt);
  if (marker === null || !marker.startsWith(prefix)) return null;
  const at = marker.slice(prefix.length);
  return /^\d+$/.test(at) ? Number(at) : null;
}

const CREDENTIAL_WRITE_STEP = 7;

function restoredCleanly(stepsJson: string | null): boolean {
  let steps: unknown;
  try { steps = JSON.parse(stepsJson ?? 'null'); } catch { return false; }
  if (typeof steps !== 'object' || steps === null) return false;
  const { reversed, restoreFailures } = steps as Record<string, unknown>;
  return Array.isArray(restoreFailures) && restoreFailures.length === 0 && Array.isArray(reversed) && reversed.includes(CREDENTIAL_WRITE_STEP);
}

function drillRowsPresent(db: DatabaseSync, row: LifecycleRow, window: MeasuredWindow, until: number): { ok: boolean; missing: string[] } {
  const binding = readAttemptBinding(db);
  const last = Math.min(until, window.end);
  const facts = binding === null ? [] : db.prepare(`SELECT trigger, outcome, injected, detail, error, steps_json FROM switch_log
    WHERE id > ? AND ts >= ? AND ts <= ?`).all(Math.max(binding.afterSwitchId, window.rowsAfter.switchLog), window.start, last) as Array<{
      trigger: string; outcome: string; injected: number; detail: string | null; error: string | null; steps_json: string | null;
    }>;
  const has = (predicate: (fact: typeof facts[number]) => boolean) => facts.some(predicate);
  const markerAt = binding === null ? null
    : boundMarkerAt({ lifecycleId: row.id, generation: window.generation, token: binding.token }, configValue(db, DRILL_UNDO_MARKER_KEY));
  const missing = [
    has((fact) => fact.trigger === 'failover' && fact.outcome === 'ok' && fact.injected === 1 && fact.detail === 'fault-injection:usage-5xx') ? null : 'usage-5xx',
    has((fact) => fact.outcome === 'rolled-back' && fact.injected === 1 && fact.detail === 'fault-injection:fail-step-8' && restoredCleanly(fact.steps_json)) ? null : 'fail-step-8',
    has((fact) => fact.trigger === 'failover' && fact.outcome === 'refused' && fact.injected === 1 && fact.detail === 'fault-injection:breaker-rows' && fact.error === 'breaker') ? null : 'breaker-rows',
    markerAt !== null && markerAt >= window.start && markerAt <= last ? null : 'undo-dry-run',
  ].filter((fact): fact is string => fact !== null);
  return { ok: missing.length === 0, missing };
}

export type RecordedDrillFacts =
  | { ok: true }
  | { ok: false; code: 'window-state-invalid' | 'drill-not-recorded' | 'drill-rows-missing'; missing: string[] };

export function recordedDrillFacts(db: DatabaseSync, row: LifecycleRow): RecordedDrillFacts {
  const window = cutoverWindow(db, row);
  if (!window.ok) return { ok: false, code: window.code, missing: [...DRILL_FACTS] };
  const doneAt = row.drillDoneAt;
  if (doneAt == null || doneAt < window.start || doneAt > window.end) return { ok: false, code: 'drill-not-recorded', missing: [...DRILL_FACTS] };
  const facts = drillRowsPresent(db, row, window, doneAt);
  return facts.ok ? { ok: true } : { ok: false, code: 'drill-rows-missing', missing: facts.missing };
}

function activeAttemptInConnection(db: DatabaseSync): DrillAttemptRef | null {
  const row = phaseForConnection(db);
  const window = cutoverWindow(db, row);
  const binding = readAttemptBinding(db);
  return drillActive(row) && window.ok && binding !== null ? { lifecycleId: row.id, generation: window.generation, token: binding.token } : null;
}

export function activeDrillAttempt(store: Pick<Store, 'dbPath'>): DrillAttemptRef | null {
  return withDb(store, activeAttemptInConnection);
}

export function recordUndoDryRun(store: Store, captured: DrillAttemptRef, now: number): LifecycleResult {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const admission = assertAdmittedInConnection(db, 'undo-cswap:dry-run-record');
    if (!admission.ok) return admission;
    const current = activeAttemptInConnection(db);
    if (current === null || markerPrefix(current) !== markerPrefix(captured)) return { ok: false, code: 'drill-attempt-changed', row: admission.row };
    setConfigValue(db, DRILL_UNDO_MARKER_KEY, `${markerPrefix(current)}${now}`);
    return { ok: true, row: admission.row };
  });
}

export function markDrillDone(store: Store, now: number = Date.now()): LifecycleResult {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const admission = assertAdmittedInConnection(db, 'lifecycle-drill-done');
    if (!admission.ok) return admission;
    const current = admission.row!;
    if (!drillActive(current)) return { ok: false, code: 'drill-not-active', row: current };
    const window = cutoverWindow(db, current);
    if (!window.ok) return { ok: false, code: window.code, row: current };
    if (now > window.end) return { ok: false, code: 'window-ended', row: current };
    const drill = drillRowsPresent(db, current, window, now);
    if (!drill.ok) return { ok: false, code: 'drill-rows-missing', missing: drill.missing, row: current };
    const changed = db.prepare(`UPDATE lifecycle SET drill_done_at = ? WHERE id = ? AND state = ? AND ${NOT_GREENFIELD}`).run(now, current.id, current.state).changes;
    if (changed !== 1) return { ok: false, code: 'drill-state-lost', row: phaseForConnection(db) };
    endDrillAttempt(db, current, window.generation, 'done', null, drill.missing, now);
    return { ok: true, row: phaseForConnection(db) };
  });
}

export function abortDrill(store: Store, note: string, now: number = Date.now()): LifecycleResult & { aborted: boolean } {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const admission = assertAdmittedInConnection(db, 'auto:drill-abort');
    if (!admission.ok) return { ...admission, aborted: false };
    const current = admission.row!;
    if (!drillActive(current)) return { ok: true, aborted: false, row: current };
    db.prepare(`UPDATE lifecycle SET drill_began_at = NULL WHERE id = ? AND ${NOT_GREENFIELD}`).run(current.id);
    const window = cutoverWindow(db, current);
    const { missing } = window.ok ? drillRowsPresent(db, current, window, now) : { missing: [...DRILL_FACTS] };
    endDrillAttempt(db, current, window.ok ? window.generation : null, 'aborted', note, missing, now);
    return { ok: true, aborted: true, row: phaseForConnection(db) };
  });
}

export function closeLifecycle(store: Store, id: number, note: string, now: number = Date.now()): LifecycleResult {
  const current = phase(store);
  if (!['rolled-back', 'aborted', 'retired'].includes(current.state) || current.id !== id) {
    return { ok: false, code: `phase=${current.state}`, row: current };
  }
  // Closing would overwrite an incomplete recovery fence.
  if (current.note === RETIREMENT_IN_PROGRESS || current.note === CSWAP_RESTORE_PENDING) {
    return { ok: false, code: current.note, row: current };
  }
  const changed = withDb(store, (db) => db.prepare(
    `UPDATE lifecycle SET state = 'closed', closed_at = ?, note = ? WHERE id = ? AND state IN ('rolled-back', 'aborted', 'retired') AND (note IS NULL OR note NOT IN (?, ?)) AND ${NOT_GREENFIELD}`,
  ).run(now, note, id, RETIREMENT_IN_PROGRESS, CSWAP_RESTORE_PENDING).changes);
  if (changed === 1) return { ok: true, row: phase(store) };
  const after = phase(store);
  return { ok: false, code: after.note === RETIREMENT_IN_PROGRESS || after.note === CSWAP_RESTORE_PENDING
    ? after.note : `phase=${after.state}`, row: after };
}

export function lifecycleCheck(store: Pick<Store, 'dbPath'>, kind: 'window' | 'drill', now: number = Date.now()): { level: 'PASS' | 'WARN' | 'N/A'; message: string } {
  return withDb(store, (db) => {
    const current = phaseForConnection(db);
    if (current.greenfield) return { level: 'N/A', message: 'not applicable on a greenfield host: no claude-swap trial window' };
    if (current.state !== 'cutover') return { level: 'PASS', message: `not applicable in ${current.state}` };
    const window = cutoverWindow(db, current);
    if (!window.ok) return { level: 'WARN', message: `cutover window is unknown: ${window.code}` };
    if (kind === 'window') {
      return now > window.end
        ? { level: 'WARN', message: 'cutover window has ended; run report cutover' }
        : { level: 'PASS', message: 'cutover window is active' };
    }
    const drill = recordedDrillFacts(db, current);
    if (drill.ok) return { level: 'PASS', message: 'cutover fire drill is recorded' };
    return drill.code === 'drill-rows-missing'
      ? { level: 'WARN', message: `cutover fire drill is missing facts: ${drill.missing.join(', ')}` }
      : { level: 'WARN', message: 'cutover fire drill is not recorded' };
  });
}
