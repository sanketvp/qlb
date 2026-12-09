import { observePiCodex, piCodexStatusReport, type PiCodexStatusReport } from '../pi-codex-observe';
import { isPiCodexReadingStale, slotIdPrefix, type ParsedPiCodexObservation, type PiCodexLastOk } from '../pi-codex-observation';
import type { CommandContext, CommandDefinition } from '../registry';
import type { UsageFetch } from '../usage/openai-codex-access';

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

function backoffLines(observation: ParsedPiCodexObservation | null, codexBackoffUntilMs: number | null): string[] {
  const nextEligibleAtMs = observation !== null && 'v' in observation ? observation.nextEligibleAtMs : null;
  const waits = [nextEligibleAtMs, codexBackoffUntilMs].filter((ms): ms is number => ms !== null);
  return [
    ...(codexBackoffUntilMs === null ? [] : [`codex cli backoff until: ${iso(codexBackoffUntilMs)}`]),
    ...(waits.length === 0 ? [] : [`eligible at: ${iso(Math.max(...waits))}`]),
  ];
}

const PROBE_FAILURE = {
  unsent: 'qlb codex pi-status --probe: the attempt could not be recorded; nothing was sent',
  sent: 'qlb codex pi-status --probe: the request was sent but its result could not be recorded',
};

async function probe(ctx: CommandContext, now: () => number, fetchFn: UsageFetch): Promise<number> {
  try {
    const run = await observePiCodex(ctx.config, { now, fetchFn });
    if (run.kind === 'missing') ctx.stderr('qlb codex pi-status --probe: no QLB database; run any normal qlb command first');
    else if (run.kind === 'refused') ctx.stderr(`qlb codex pi-status --probe: ${run.reason}`);
    else if (run.kind === 'unwritten') ctx.stderr(run.sent ? PROBE_FAILURE.sent : PROBE_FAILURE.unsent);
    return run.kind === 'observed' ? 0 : 1;
  } catch {
    // Database errors can carry file bytes; print none of them.
    ctx.stderr('qlb codex pi-status --probe: input unavailable');
    return 1;
  }
}

export async function runCodexPiStatusCommand(args: string[], ctx: CommandContext, deps: { now?: () => number; fetchFn?: UsageFetch } = {}): Promise<number> {
  const probing = args.length === 1 && args[0] === '--probe';
  if (args.length > 0 && !probing) {
    ctx.stderr('usage: qlb codex pi-status [--probe]');
    return 2;
  }
  const now = deps.now ?? Date.now;
  if (probing) {
    const fetchFn = deps.fetchFn ?? fetch;
    const code = await probe(ctx, now, fetchFn);
    if (code !== 0) return code;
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
  const nowMs = now();
  for (const line of [...observationLines(report.observation, nowMs), ...backoffLines(report.observation, report.codexBackoffUntilMs)]) ctx.stdout(line);
  return 0;
}

const command: CommandDefinition = { name: 'codex pi-status', execute: runCodexPiStatusCommand };
export default command;
