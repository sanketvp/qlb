import { DatabaseSync } from 'node:sqlite';

import { codexL13ReceiptAt } from '../codex-l13-receipt';
import { doctorQlb, type DoctorReport } from '../diagnostics';
import {
  assertAdmittedInConnection, configValue, cutoverWindow, extendWindowInConnection, phase, PI_PROVIDERS, recordedDrillFacts, type LifecycleRow,
  type MeasuredWindow, type RecordedDrillFacts,
} from '../lifecycle';
import { redactJson } from '../redact';
import { hasRecentPiService, receiptHealthHistory } from '../receipt-gates';
import { countsAsRelogin, reloginsInWindow } from '../relogin';
import { raiseRowFloorInConnection } from '../row-floor';
import { openStore, type Store } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

export type CutoverReportStatus = 'PASS' | 'FAIL' | 'EXTEND' | 'DEFERRED' | 'INFO';
export interface CutoverReportRow {
  group: 'correctness' | 'coverage' | 'history';
  name: string;
  status: CutoverReportStatus;
  code?: string;
  message: string;
}
export interface CutoverReport {
  ok: boolean;
  lifecycle: { id: number; state: string; cutoverAt: number; generation: number; start: number; windowEnd: number; extendedAt: number | null };
  rows: CutoverReportRow[];
}

export interface ReportCutoverCommandDeps {
  now?: () => number;
  doctor?: (config: CommandContext['config'], options: Parameters<typeof doctorQlb>[1]) => Promise<DoctorReport>;
}

function row(group: CutoverReportRow['group'], name: string, status: CutoverReportStatus, message: string, code?: string): CutoverReportRow {
  return { group, name, status, ...(code ? { code } : {}), message };
}

function reportPasses(rows: CutoverReportRow[]): boolean {
  return rows.every((value) => value.status === 'PASS' || value.status === 'DEFERRED' || value.status === 'INFO');
}

const DRILL_FAILURE: Record<Exclude<RecordedDrillFacts, { ok: true }>['code'], (missing: string[]) => string> = {
  'window-state-invalid': () => 'the cutover window is not valid',
  'drill-not-recorded': () => 'no fire drill is recorded as done inside the cutover window',
  'drill-rows-missing': (missing) => `missing fire-drill facts: ${missing.join(', ')}`,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function reportRows(db: DatabaseSync, lifecycle: LifecycleRow, window: MeasuredWindow, now: number): CutoverReportRow[] {
  const { start, end, rowsAfter } = window;
  const switchesInWindow = [start, end, rowsAfter.switchLog];
  const rows: CutoverReportRow[] = [];

  const badSwitches = db.prepare(`SELECT id, outcome FROM switch_log WHERE provider = 'anthropic' AND injected = 0
    AND outcome IN ('rolled-back', 'failed') AND (detail IS NULL OR detail NOT LIKE 'republish%')
    AND ts >= ? AND ts <= ? AND id > ? ORDER BY ts, id`).all(...switchesInWindow) as Array<{ id: number; outcome: string }>;
  rows.push(badSwitches.length === 0
    ? row('correctness', 'AC19:anthropic-switches', 'PASS', 'no non-injected failed or rolled-back Anthropic switches')
    : row('correctness', 'AC19:anthropic-switches', 'FAIL', `non-injected failed or rolled-back Anthropic switches: ${badSwitches.map((value) => `${value.outcome}#${value.id}`).join(', ')}`, 'anthropic-switch-failed'));

  const health = db.prepare('SELECT id, ts, overall, dead_slots_json FROM health_log WHERE ts >= ? AND ts <= ? AND id > ? ORDER BY ts, id')
    .all(start, end, rowsAfter.healthLog) as Array<{ id: number; ts: number; overall: string; dead_slots_json: string }>;
  if (health.length === 0) rows.push(row('correctness', 'AC21:health-log', 'FAIL', 'no health log row in cutover window', 'no-health-log'));
  else rows.push(row('correctness', 'AC21:health-log', 'PASS', `${health.length} health log row(s) in cutover window`));
  const dead = health.flatMap((value) => {
    try {
      const slots = JSON.parse(value.dead_slots_json);
      return Array.isArray(slots) && slots.length > 0 ? slots.map((slot) => ({ slot: String(slot), ts: value.ts, id: value.id })) : [];
    } catch { return [{ slot: 'unreadable', ts: value.ts, id: value.id }]; }
  });
  rows.push(dead.length === 0
    ? row('correctness', 'AC21:dead-slots', 'PASS', 'no health log row records a dead slot')
    : row('correctness', 'AC21:dead-slots', 'FAIL', `dead slot in window: ${dead.map((value) => `${value.slot}@${value.ts}`).join(', ')}`, 'dead-slot-in-window'));

  const reloginEvents = reloginsInWindow(db, { start, end, afterId: rowsAfter.reloginEvents })
    .filter((value) => value.provider === 'anthropic' || value.provider === 'openai-codex');
  const relogins = reloginEvents.filter(countsAsRelogin);
  const excusedRelogins = reloginEvents.filter((value) => !countsAsRelogin(value));
  rows.push(relogins.length === 0
    ? row('correctness', 'AC18:relogins', 'PASS', `no counted Anthropic or Codex relogin events${excusedRelogins.length === 0 ? '' : `; excused by user denial: ${excusedRelogins.map((value) => `#${value.id}@${value.ts}`).join(', ')}`}`)
    : row('correctness', 'AC18:relogins', 'FAIL', `relogin events: ${relogins.map((value) => `#${value.id}@${value.ts} ${value.provider}:${value.kind}${value.detail ? `:${value.detail}` : ''}${value.evidence ? ` [${value.evidence}]` : ''}`).join(', ')}`, 'relogin-in-window'));

  const automatic = db.prepare(`SELECT count(*) AS count FROM switch_log WHERE provider = 'anthropic' AND outcome = 'ok'
    AND injected = 0 AND trigger <> 'manual' AND (detail IS NULL OR detail NOT LIKE 'republish%')
    AND ts >= ? AND ts <= ? AND id > ?`).get(...switchesInWindow) as { count: number };
  const correctnessPass = rows.every((value) => value.group !== 'correctness' || value.status === 'PASS');
  if (automatic.count >= 10) rows.push(row('coverage', 'anthropic:automatic-switches', 'PASS', `${automatic.count} non-injected automatic Anthropic switches`));
  else if (lifecycle.extendedAt == null && correctnessPass) rows.push(row('coverage', 'anthropic:automatic-switches', 'EXTEND', `${automatic.count}/10 non-injected automatic Anthropic switches; cutover window extended once`, 'insufficient-anthropic-coverage'));
  else if (lifecycle.extendedAt == null) rows.push(row('coverage', 'anthropic:automatic-switches', 'FAIL', `${automatic.count}/10 non-injected automatic Anthropic switches; correctness checks must pass before extending the cutover window`, 'insufficient-anthropic-coverage'));
  else rows.push(row('coverage', 'anthropic:automatic-switches', 'FAIL', `${automatic.count}/10 non-injected automatic Anthropic switches after the one extension`, 'extended-once'));

  const piDeferred = configValue(db, 'cutover.piDeferredAt') === String(lifecycle.cutoverAt);
  const codexVerified = codexL13ReceiptAt(configValue(db, 'codex.l13VerifiedAt')) != null;
  const codexSwitches = db.prepare(`SELECT count(*) AS count FROM switch_log WHERE provider = 'openai-codex' AND outcome = 'ok'
    AND injected = 0 AND from_account IS NOT NULL AND from_account <> to_account AND ts >= ? AND ts <= ? AND id > ?`)
    .get(start, piDeferred ? now : end, rowsAfter.switchLog) as { count: number };
  const codexPass = codexVerified && codexSwitches.count >= 1;
  rows.push(codexPass
    ? row('coverage', 'codex:L13-switch', 'PASS', 'L13 verification and a non-injected Codex switch are recorded')
    : piDeferred
      ? row('coverage', 'codex:L13-switch', 'DEFERRED', 'Codex L13 verification or non-injected switch coverage deliberately deferred', 'codex-deferred')
      : row('coverage', 'codex:L13-switch', 'FAIL', 'missing Codex L13 verification or non-injected switch coverage', 'codex-coverage-missing'));

  const drill = recordedDrillFacts(db, lifecycle);
  rows.push(drill.ok
    ? row('coverage', 'drill:four-facts', 'PASS', 'all four fire-drill facts of the done attempt are in the cutover window')
    : row('coverage', 'drill:four-facts', 'FAIL', DRILL_FAILURE[drill.code](drill.missing), drill.code));

  const injected = db.prepare(`SELECT id, outcome, detail FROM switch_log
    WHERE injected = 1 AND ts >= ? AND ts <= ? AND id > ? ORDER BY ts, id`).all(start, now, rowsAfter.switchLog) as Array<{ id: number; outcome: string; detail: string | null }>;
  rows.push(row('coverage', 'injected:switches', 'PASS', injected.length === 0
    ? 'no injected switch rows'
    : `injected switch rows: ${injected.map((value) => `${value.outcome}#${value.id}${value.detail ? `:${value.detail}` : ''}`).join(', ')}`));

  for (const provider of PI_PROVIDERS) {
    const state = configValue(db, `pi.${provider}.state`);
    const migrated = state === 'migrated' || state === 'not-applicable';
    rows.push(migrated
      ? row('coverage', `pi:${provider}`, 'PASS', `Pi ${provider} state is ${state}`)
      : piDeferred
        ? row('coverage', `pi:${provider}`, 'DEFERRED', `Pi ${provider} migration deliberately deferred`, 'pi-deferred')
        : row('coverage', `pi:${provider}`, 'FAIL', `Pi ${provider} migration is missing`, 'pi-deferred'));
  }

  for (const replaced of window.replaced) {
    rows.push(row('history', `history:window-${replaced.generation}`, 'INFO',
      `window ${replaced.generation} ${iso(replaced.start)} to ${iso(replaced.end)}, replaced at ${iso(replaced.replacedAt)}; failing: ${replaced.windowFailing.join(', ') || 'none'}`));
  }
  return rows;
}

export function buildCutoverReport(db: DatabaseSync, lifecycle: LifecycleRow, window: MeasuredWindow, now: number, receiptRows: CutoverReportRow[]): CutoverReport {
  const rows = [...reportRows(db, lifecycle, window, now), ...receiptRows];
  return {
    ok: reportPasses(rows),
    lifecycle: {
      id: lifecycle.id, state: lifecycle.state, cutoverAt: lifecycle.cutoverAt!, generation: window.generation, start: window.start,
      windowEnd: window.end, extendedAt: window.extendedAt,
    },
    rows,
  };
}

function appendReceiptRows(rows: CutoverReportRow[], db: DatabaseSync, now: number, doctor: DoctorReport, historyPasses: boolean, piLastServedAt: Map<string, string | null>): void {
  rows.push(historyPasses
    ? row('coverage', 'health:final-24h', 'PASS', 'no health-log FAIL follows the last PASS in the final 24 hours')
    : row('coverage', 'health:final-24h', 'FAIL', 'a health-log FAIL follows the last PASS in the final 24 hours', 'health-history-failed'));
  rows.push(doctor.s64.overall === 'PASS'
    ? row('coverage', 'doctor:S64', 'PASS', 'doctor S64 verdict passed')
    : row('coverage', 'doctor:S64', 'FAIL', 'doctor S64 verdict failed', 'doctor-s64-failed'));
  rows.push(doctor.s64.autoAgent === 'PASS'
    ? row('coverage', 'doctor:auto-agent', 'PASS', 'doctor automatic-agent verdict passed')
    : row('coverage', 'doctor:auto-agent', 'FAIL', 'doctor automatic-agent verdict failed', 'doctor-auto-agent-failed'));
  if (doctor.healthLogId == null) rows.push(row('coverage', 'doctor:health-log', 'FAIL', doctor.healthLogError ?? 'doctor health log was not appended', 'doctor-health-log-missing'));
  for (const provider of PI_PROVIDERS) {
    if (configValue(db, `pi.${provider}.state`) !== 'migrated') continue;
    const recent = hasRecentPiService(piLastServedAt.get(provider) ?? null, now);
    rows.push(recent
      ? row('coverage', `pi:${provider}:recent-service`, 'PASS', `Pi ${provider} served within the final 24 hours`)
      : row('coverage', `pi:${provider}:recent-service`, 'FAIL', `Pi ${provider} has no service record in the final 24 hours`, 'no-recent-pi-service'));
  }
}

function receiptIsDeferred(report: CutoverReport): boolean {
  return report.rows.some((value) => value.status === 'DEFERRED');
}

function writeOrClearReceipt(store: Store, now: number, healthLogId: number | undefined, ok: boolean, deferred: boolean): void {
  store.setConfig('report.receiptAt', ok ? String(now) : '');
  store.setConfig('report.receiptHealthLogId', ok ? String(healthLogId) : '');
  store.setConfig('report.receiptDeferred', ok && deferred ? '1' : '');
}

function sameRow(measured: LifecycleRow, current: LifecycleRow): boolean {
  return current.id === measured.id && current.cutoverAt === measured.cutoverAt
    && current.windowEnd === measured.windowEnd && current.extendedAt === measured.extendedAt;
}

function failingNames(rows: CutoverReportRow[]): string[] {
  return rows.filter((value) => value.status === 'FAIL').map((value) => value.name);
}

type Finalized = { ok: true; report: CutoverReport } | { ok: false; code: string };

function finalize(
  store: Store, measured: LifecycleRow, measuredWindow: MeasuredWindow, now: number, receiptRows: CutoverReportRow[], healthLogId: number | undefined,
): Finalized {
  return store.runImmediate(() => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const admission = assertAdmittedInConnection(db, 'report-cutover');
    if (!admission.ok) return { ok: false, code: admission.code ?? 'lifecycle-refused' };
    const current = admission.row!;
    if (current.rollbackAt != null) return { ok: false, code: 'rollback-recorded' };
    if (!sameRow(measured, current)) return { ok: false, code: 'window-changed' };
    const window = cutoverWindow(db, current);
    if (!window.ok) return { ok: false, code: window.code };
    if (window.generation !== measuredWindow.generation || window.start !== measuredWindow.start) return { ok: false, code: 'window-changed' };
    const report = buildCutoverReport(db, current, window, now, receiptRows);
    const extend = report.rows.some((value) => value.status === 'EXTEND');
    if (extend) {
      const extended = extendWindowInConnection(db, current, now);
      if (!extended.ok) return { ok: false, code: extended.code! };
      report.lifecycle.windowEnd = extended.row!.windowEnd!;
      report.lifecycle.extendedAt = extended.row!.extendedAt;
    }
    writeOrClearReceipt(store, now, healthLogId, report.ok, receiptIsDeferred(report));
    store.setConfig('report.lastOutcome', JSON.stringify({
      lifecycleId: current.id, generation: window.generation, start: window.start, end: window.end,
      outcome: report.ok ? 'PASS' : extend ? 'EXTEND' : 'FAIL',
      windowFailing: failingNames(report.rows.filter((value) => !receiptRows.includes(value))),
      receiptFailing: failingNames(receiptRows),
      at: now,
    }));
    raiseRowFloorInConnection(db, Math.max(now, window.end + 1));
    return { ok: true, report };
  });
}

function parse(args: string[]): boolean | null {
  return args.length === 0 ? false : args.length === 1 && args[0] === '--json' ? true : null;
}

function formatText(report: CutoverReport): string[] {
  return [
    `lifecycle cutoverAt=${iso(report.lifecycle.cutoverAt)} generation=${report.lifecycle.generation} start=${iso(report.lifecycle.start)} windowEnd=${iso(report.lifecycle.windowEnd)} extendedAt=${report.lifecycle.extendedAt === null ? 'none' : iso(report.lifecycle.extendedAt)}`,
    ...report.rows.map((value) => `${value.status} ${value.group} ${value.name}${value.code ? ` [${value.code}]` : ''}: ${value.message}`),
  ];
}

async function execute(args: string[], ctx: CommandContext, deps: ReportCutoverCommandDeps): Promise<number> {
  const json = parse(args);
  if (json == null) { ctx.stderr('usage: qlb report cutover [--json]'); return 2; }
  const store = openStore(ctx.config.dbPath);
  try {
    const lifecycle = phase(store);
    if (lifecycle.rollbackAt != null) { ctx.stderr('report cutover refused: rollback-recorded'); return 3; }
    if (lifecycle.cutoverAt == null || lifecycle.windowEnd == null) {
      ctx.stderr('report cutover refused: no-open-lifecycle'); return 3;
    }
    const db = (store as unknown as { db: DatabaseSync }).db;
    const window = cutoverWindow(db, lifecycle);
    if (!window.ok) { ctx.stderr(`report cutover refused: ${window.code}`); return 3; }
    const now = (deps.now ?? Date.now)();
    if (now < window.end) { ctx.stderr(`report cutover refused: window-not-ended; windowEnd=${iso(window.end)}`); return 3; }
    const historyPasses = receiptHealthHistory(db, now, window.rowsAfter.healthLog).passes;
    const piLastServedAt = new Map(PI_PROVIDERS.map((provider) => [provider, configValue(db, `pi.${provider}.lastServedAt`)]));
    const doctor = await (deps.doctor ?? doctorQlb)(ctx.config, { appendHealthLog: true, now: () => now });
    const receiptRows: CutoverReportRow[] = [];
    appendReceiptRows(receiptRows, db, now, doctor, historyPasses, piLastServedAt);
    const finalized = finalize(store, lifecycle, window, now, receiptRows, doctor.healthLogId);
    if (!finalized.ok) { ctx.stderr(`report cutover refused: ${finalized.code}`); return 3; }
    const redacted = JSON.parse(redactJson(finalized.report, ctx.knownSecrets())) as CutoverReport;
    if (json) ctx.stdout(JSON.stringify(redacted));
    else for (const line of formatText(redacted)) ctx.stdout(line);
    if (!redacted.ok) {
      const failure = redacted.rows.find((value) => value.status === 'FAIL' || value.status === 'EXTEND')!;
      ctx.stderr(`no receipt (${failure.name})`);
    }
    return redacted.ok ? 0 : 1;
  } finally { store.close(); }
}

export function createReportCutoverCommand(deps: ReportCutoverCommandDeps = {}): CommandDefinition {
  return { name: 'report cutover', execute: (args, ctx) => execute(args, ctx, deps) };
}

export default createReportCutoverCommand();
