import { piCodexStatusReport, type PiCodexStatusReport } from '../pi-codex-observe';
import { isPiCodexReadingStale, slotIdPrefix, type ParsedPiCodexObservation, type PiCodexLastOk } from '../pi-codex-observation';
import type { CommandContext, CommandDefinition } from '../registry';

const iso = (ms: number): string => new Date(ms).toISOString();

function accountLine(report: PiCodexStatusReport): string {
  const { identity } = report;
  if (identity.slotId === null) return `pi account: none (${identity.status})`;
  if (report.database !== 'ok') return `pi account: ${slotIdPrefix(identity.slotId)}`;
  return `pi account: ${slotIdPrefix(identity.slotId)} (${report.managedSlot ? 'managed' : 'unmanaged'})`;
}

function readingLine(lastOk: PiCodexLastOk | null, nowMs: number): string {
  if (lastOk === null) return 'last reading: none for this account';
  const freshness = isPiCodexReadingStale(lastOk.fetchedAtMs, nowMs) ? 'stale' : 'fresh';
  const windows = lastOk.readings.map((reading) => `${reading.usedPct}%`
    + (reading.windowMin === undefined ? '' : ` of ${reading.windowMin}m window`)
    + (reading.resetAtMs === undefined ? '' : `, resets ${iso(reading.resetAtMs)}`));
  const age = Math.floor((nowMs - lastOk.fetchedAtMs) / 1_000);
  return `last reading: ${iso(lastOk.fetchedAtMs)}, ${age}s old (${freshness}): ${windows.join('; ') || 'no windows'}`;
}

function observationLines(observation: ParsedPiCodexObservation | null, nowMs: number): string[] {
  if (observation === null || !('v' in observation)) return [`last observation: ${observation?.status ?? 'none'}`, readingLine(null, nowMs)];
  const account = observation.slotId === null ? 'no account' : slotIdPrefix(observation.slotId);
  const eligible = observation.nextEligibleAtMs === null ? [] : [`next eligible: ${iso(observation.nextEligibleAtMs)}`];
  return [`last observation: ${observation.status} at ${iso(observation.observedAtMs)} for ${account}`, ...eligible, readingLine(observation.lastOk, nowMs)];
}

/** `qlb codex pi-status`: Pi's Codex account and the last stored reading. No network, no writes. */
export function runCodexPiStatusCommand(args: string[], ctx: CommandContext, deps: { now?: () => number } = {}): number {
  if (args.length > 0) {
    ctx.stderr('usage: qlb codex pi-status');
    return 2;
  }
  let report: PiCodexStatusReport;
  try {
    report = piCodexStatusReport(ctx.config);
  } catch {
    // Database errors can carry file bytes; print none of them.
    ctx.stderr('qlb codex pi-status: input unavailable');
    return 1;
  }
  ctx.stdout(accountLine(report));
  if (report.database === 'missing') {
    ctx.stdout('no QLB database');
    return 0;
  }
  if (report.database === 'refused') {
    ctx.stderr(`qlb codex pi-status: ${report.reason}`);
    return 1;
  }
  ctx.stdout(`expected account: ${report.expected === null ? 'unset' : slotIdPrefix(report.expected)}`);
  ctx.stdout(`configuredMatch: ${report.configuredMatch}`);
  for (const line of observationLines(report.observation, (deps.now ?? Date.now)())) ctx.stdout(line);
  return 0;
}

const command: CommandDefinition = { name: 'codex pi-status', execute: runCodexPiStatusCommand };
export default command;
