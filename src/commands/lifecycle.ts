import type { DatabaseSync } from 'node:sqlite';

import {
  agentClock, autoAgentPlistPath, bootstrapAndObserve, describeAgent, launchctlExec, observeAgentOnce, tryAcquireDrillLock,
  type AcquireFlock, type AgentControlDeps,
} from '../auto-agent-control';
import { readClaudeVersion } from '../claude-version';
import { productionTryAcquireLock } from '../cswap-agent';
import { GREENFIELD_ATTESTATION, initGreenfield, type GreenfieldDeps } from '../greenfield';
import {
  CSWAP_RESTORE_PENDING, FINISH_CSWAP_RESTORE_FIRST, FINISH_RETIREMENT_FIRST, RETIREMENT_IN_PROGRESS, closeLifecycle, cutoverWindow, markDrillDone,
  phaseForConnection, type LifecycleResult, type LifecycleRow,
} from '../lifecycle';
import { redactError } from '../redact';
import { openStore, type Store } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

export interface LifecycleCommandDeps extends AgentControlDeps {
  acquireFlock?: AcquireFlock;
  greenfield?: GreenfieldDeps;
}

function emit(ctx: CommandContext, json: boolean, value: unknown, message: string): void {
  if (json) ctx.stdout(JSON.stringify(value));
  else ctx.stderr(message);
}

function parseJson(args: string[]): { json: boolean; args: string[] } {
  return { json: args.includes('--json'), args: args.filter((arg) => arg !== '--json') };
}

function versionFailure(error: unknown, ctx: CommandContext): { code: string; detail?: string } {
  const message = error instanceof Error ? error.message : '';
  if (message === 'exec-seam-required' || message === 'claude-version-empty') return { code: message };
  return { code: 'claude-version-unavailable', detail: redactError(error, ctx.knownSecrets()) };
}

function drillRefusal(result: LifecycleResult): string {
  return result.code === 'drill-rows-missing'
    ? `lifecycle drill refused: ${result.code}: ${result.missing?.join(',') ?? ''}`
    : `lifecycle drill refused: ${result.code}`;
}

function markDrillDoneInStore(dbPath: string, now: number): LifecycleResult {
  const store = openStore(dbPath);
  try { return markDrillDone(store, now); } finally { store.close(); }
}

type StatusWindow = { generation: number; start: number; end: number; extendedAt: number | null } | 'unknown' | null;

function lifecycleStatus(store: Store): LifecycleRow & { window: StatusWindow } {
  const db = (store as unknown as { db: DatabaseSync }).db;
  const row = phaseForConnection(db);
  if (row.cutoverAt == null || row.windowEnd == null) return { ...row, window: null };
  const window = cutoverWindow(db, row);
  return { ...row, window: window.ok ? { generation: window.generation, start: window.start, end: window.end, extendedAt: window.extendedAt } : 'unknown' };
}

async function drillDone(ctx: CommandContext, json: boolean, deps: LifecycleCommandDeps): Promise<number> {
  const exec = launchctlExec(ctx.env, deps.exec);
  if (!exec) {
    emit(ctx, json, { ok: false, code: 'exec-seam-required' }, 'lifecycle drill refused: exec-seam-required');
    return 3;
  }
  const drillLock = await tryAcquireDrillLock(ctx.home, deps.acquireFlock ?? productionTryAcquireLock);
  if (drillLock === null) {
    emit(ctx, json, { ok: false, code: 'drill-busy' }, 'lifecycle drill refused: drill-busy');
    return 3;
  }
  try {
    const clock = agentClock(deps);
    let result: LifecycleResult;
    try {
      result = markDrillDoneInStore(ctx.config.dbPath, clock.now());
    } catch (error) {
      const failure = { ok: false, code: 'drill-done-failed', error: redactError(error, ctx.knownSecrets()), agent: observeAgentOnce(exec, ctx.config.dbPath, clock) };
      emit(ctx, json, failure, `lifecycle drill-done-failed: ${failure.error}; ${describeAgent(failure.agent)}`);
      return 1;
    }
    if (!result.ok) {
      emit(ctx, json, result, drillRefusal(result));
      return 3;
    }
    const agent = await bootstrapAndObserve(exec, autoAgentPlistPath(ctx.env, ctx.home), ctx.config.dbPath, clock);
    if (agent.state === 'ready') {
      ctx.stdout(json ? JSON.stringify({ ok: true, row: result.row, agent }) : `lifecycle drill recorded; ${describeAgent(agent)}`);
      return 0;
    }
    emit(ctx, json, { ok: false, code: 'agent-not-ready', row: result.row, agent }, `lifecycle drill recorded; agent-not-ready: ${describeAgent(agent)}`);
    return 1;
  } finally {
    await drillLock();
  }
}

const INIT_GREENFIELD_USAGE = `usage: qlb lifecycle init-greenfield ${GREENFIELD_ATTESTATION} [--json]`;

function initGreenfieldCommand(args: string[], ctx: CommandContext, json: boolean, deps: GreenfieldDeps = {}): number {
  if (args.some((arg) => arg !== GREENFIELD_ATTESTATION)) {
    ctx.stderr(INIT_GREENFIELD_USAGE);
    return 2;
  }
  const outcome = initGreenfield({ attested: args.length > 0, dbPath: ctx.config.dbPath, home: ctx.home, env: ctx.env }, deps);
  if (outcome.kind === 'initialised') {
    ctx.stdout(json
      ? JSON.stringify({ ok: true, outcome: outcome.kind, row: outcome.row, pin: outcome.pin })
      : `lifecycle: cutover (greenfield); credentials pinned to ${outcome.pin.kind}`);
    return 0;
  }
  if (outcome.kind === 'already-initialised') {
    ctx.stdout(json ? JSON.stringify({ ok: true, outcome: outcome.kind }) : 'lifecycle init-greenfield: already-initialised');
    return 0;
  }
  if (outcome.code === 'greenfield-attestation-missing') {
    ctx.stderr(INIT_GREENFIELD_USAGE);
    return 2;
  }
  if (json) {
    ctx.stdout(JSON.stringify({ ok: false, code: outcome.code, findings: outcome.findings }));
  } else {
    ctx.stderr(`qlb lifecycle init-greenfield: refused: ${outcome.code}`);
    for (const finding of outcome.findings) {
      for (const line of finding.evidence) ctx.stderr(`  ${finding.surface}: ${line}`);
    }
  }
  return 3;
}

async function execute(args: string[], ctx: CommandContext, deps: LifecycleCommandDeps): Promise<number> {
  const parsed = parseJson(args);
  const [subcommand, ...rest] = parsed.args;
  if (subcommand === 'sentinels' && rest[0] === 'record' && rest.length === 1) {
    let version: string;
    try {
      version = readClaudeVersion(ctx.claudeVersionRunner, ctx.env);
    } catch (error) {
      const failure = versionFailure(error, ctx);
      const detail = failure.detail ? `; detail: ${failure.detail}` : '';
      emit(ctx, parsed.json, { ok: false, ...failure }, `lifecycle sentinel record refused: ${failure.code}${detail}`);
      return 3;
    }
    const recordedAt = Date.now();
    const store = openStore(ctx.config.dbPath);
    try {
      store.runImmediate(() => {
        store.setConfig('sentinel.claudeCodeVersion', version);
        store.setConfig('sentinel.recordedAt', String(recordedAt));
      });
    } finally { store.close(); }
    const result = { ok: true, claudeCodeVersion: version, recordedAt };
    emit(ctx, parsed.json, result, `lifecycle sentinel recorded: ${result.claudeCodeVersion}`);
    return 0;
  }
  if (subcommand === 'drill-done' && rest.length === 0) return drillDone(ctx, parsed.json, deps);
  // Before the store open below: init-greenfield opens no store until its own checks pass.
  if (subcommand === 'init-greenfield') return initGreenfieldCommand(rest, ctx, parsed.json, deps.greenfield);
  const store = openStore(ctx.config.dbPath);
  try {
    if (subcommand === 'close' && rest.length >= 3 && rest[1] === '--note') {
      const id = Number(rest[0]);
      const note = rest.slice(2).join(' ');
      if (!Number.isInteger(id) || id <= 0 || note.length === 0) {
        ctx.stderr('usage: qlb lifecycle close <id> --note <why> [--json]');
        return 2;
      }
      const result = closeLifecycle(store, id, note);
      const refusal = result.code === RETIREMENT_IN_PROGRESS
        ? `lifecycle close refused: ${result.code}; ${FINISH_RETIREMENT_FIRST}`
        : result.code === CSWAP_RESTORE_PENDING
          ? `lifecycle close refused: ${result.code}; ${FINISH_CSWAP_RESTORE_FIRST}`
          : `lifecycle close refused: ${result.code}`;
      emit(ctx, parsed.json, result, result.ok ? 'lifecycle closed' : refusal);
      return result.ok ? 0 : 3;
    }
    if (subcommand === 'status' && rest.length === 0) {
      const status = lifecycleStatus(store);
      emit(ctx, parsed.json, status, `lifecycle: ${status.state}${status.greenfield ? ' (greenfield)' : ''}`);
      return 0;
    }
  } finally { store.close(); }
  ctx.stderr('usage: qlb lifecycle status|drill-done|sentinels record|close <id> --note <why>|init-greenfield --confirm-no-cswap-history [--json]');
  return 2;
}

export function createLifecycleCommand(deps: LifecycleCommandDeps = {}): CommandDefinition {
  return { name: 'lifecycle', execute: (args, ctx) => execute(args, ctx, deps) };
}

export default createLifecycleCommand();
