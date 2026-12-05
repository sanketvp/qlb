import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  agentClock, agentObserver, launchctlExec, probeAutoService, readStartRecord, stillConfirmedAgent, tryAcquireDrillLock, waitForAgentTick,
  type AcquireFlock, type AgentControlDeps, type AgentState, type LaunchctlExec,
} from '../auto-agent-control';
import { processLstart, provenLiveness, startTime } from '../codex-sessions';
import {
  CSWAP_AGENT_ROOT, productionLaunchctlCswapAgent, productionTryAcquireLock, unavailableCswapAgent, type CswapAgent, type CswapAgentResult,
} from '../cswap-agent';
import { runUndoCswapCommand, type UndoCswapCommandDependencies } from './undo-cswap';
import {
  abortCutoverBegin,
  assertAdmitted,
  completeCutoverBegin,
  commitCutover,
  CUTOVER_BEGIN_IN_PROGRESS,
  isBootSession,
  phase,
  phaseForConnection,
  readCutoverBeginRecord,
  remeasureRefusal,
  remeasureWindow,
  replaceCutoverBeginRecord,
  retirementJournalPath,
  retirementLockPath,
  startCutoverBegin,
  withRetirementMutationLock,
  type CutoverBeginOwner,
  type LifecycleRow,
  type RemeasureResult,
} from '../lifecycle';
import { qlbHomeDir } from '../home';
import { redactSecrets } from '../redact';
import { currentReleaseSha, readReleaseManifest } from '../release';
import { openStore, openStoreConnection, readOnlySchemaRefusal, type Store } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

function json(ctx: CommandContext, value: unknown): void {
  ctx.stdout(JSON.stringify(value));
}

function parseBeginArgs(args: string[]): { json: boolean; dryRun: boolean } | null {
  const allowed = new Set(['--json', '--dry-run']);
  if (args.some((arg) => !allowed.has(arg)) || new Set(args).size !== args.length) return null;
  return { json: args.includes('--json'), dryRun: args.includes('--dry-run') };
}

function parseJson(args: string[]): boolean {
  return args.length === 1 && args[0] === '--json';
}

function parseCommitArgs(args: string[]): { json: boolean; piDeferred: boolean } | null {
  const allowed = new Set(['--json', '--pi-deferred']);
  if (args.some((arg) => !allowed.has(arg)) || new Set(args).size !== args.length) return null;
  return { json: args.includes('--json'), piDeferred: args.includes('--pi-deferred') };
}

function currentReleaseManifestSha(ctx: CommandContext): string | undefined {
  const appDir = ctx.env.QLB_TEST_MODE === '1' && ctx.env.QLB_HOME
    ? join(ctx.env.QLB_HOME, 'app')
    : join(ctx.home, '.qlb', 'app');
  const current = currentReleaseSha(appDir);
  return current == null ? undefined : readReleaseManifest(join(appDir, current))?.sha;
}

interface CutoverBeginResult {
  ok: boolean;
  code?: string;
  state: string;
  warning?: string;
  nextStep?: string;
}

const OWNER_UNREADABLE = {
  ok: false, code: 'cutover-begin-owner-unreadable',
  nextStep: 'QLB cannot read its own start time with ps. Fix that, then run the same command again.',
};

async function ownProcess(boot: string | null): Promise<CutoverBeginOwner | null> {
  const lstart = await processLstart(process.pid).catch(() => null);
  if (lstart === null || startTime(lstart) === null) return null;
  return { pid: process.pid, lstart, seenInBoot: isBootSession(boot) ? boot : undefined };
}

/**
 * Puts C-swap back, then ends the begin as `aborted`. Restoring covers every
 * step a begin can have reached, including a move that threw after its rename.
 * The marker remains if restoration fails, so commit cannot claim a possibly
 * restored external state.
 */
async function compensateBegin(
  store: Store, id: number, owner: CutoverBeginOwner, agent: CswapAgent, failureCode: string,
): Promise<CutoverBeginResult> {
  let restored: CswapAgentResult;
  try { restored = await agent.restorePlist(); } catch { restored = { ok: false }; }
  // With no plist on disk there is nothing to put back, and waiting cannot change that.
  const nothingToRestore = restored.code === 'cswap-plist-missing';
  if (!restored.ok && !nothingToRestore) return { ok: false, code: 'cswap-restore-failed', state: phase(store).state };
  const aborted = abortCutoverBegin(store, id, owner, failureCode);
  if (!aborted.ok) return { ok: false, code: aborted.code, state: aborted.row!.state };
  return {
    ok: false, code: failureCode, state: 'aborted',
    ...(nothingToRestore ? { warning: 'cswap-plist-missing; reinstall C-swap by hand if you still use it' } : {}),
  };
}

async function stopCswap(agent: CswapAgent, row: LifecycleRow): Promise<CutoverBeginResult | null> {
  let stopped: CswapAgentResult;
  try { stopped = await agent.bootout(); } catch (err) { stopped = { ok: false, code: err instanceof Error ? err.message : String(err) }; }
  if (stopped.ok) return null;
  return {
    ok: false, code: stopped.code ?? 'cswap-agent-failed', state: row.state,
    nextStep: stopped.code === CSWAP_AGENT_ROOT
      ? 'C-swap runs in your own login session. Run without sudo: qlb cutover abort'
      : 'C-swap may still be stopping. Run: qlb cutover abort',
  };
}

/** macOS adjusts kern.boottime when the clock is set. The boot session id never changes within a boot. */
function readBootSession(): string | null {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

async function recoverInterruptedBegin(
  store: Store, row: LifecycleRow, agent: CswapAgent, bootSession: () => string | null,
): Promise<CutoverBeginResult> {
  const refused: CutoverBeginResult = { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS, state: row.state };
  const { raw, record } = readCutoverBeginRecord(store, row.id);
  const boot = bootSession();
  const bootEnded = isBootSession(boot) && record?.seenInBoot !== undefined && record.seenInBoot !== boot;
  if (record !== null && 'pid' in record) {
    const owner = await provenLiveness(record);
    if (owner === 'alive') return refused;
    if (owner === 'unknown' && !bootEnded) {
      if (record.seenInBoot === undefined && isBootSession(boot)
        && !replaceCutoverBeginRecord(store, row.id, raw, { ...record, seenInBoot: boot })) return refused;
      return { ...refused, nextStep: `QLB cannot tell whether process ${record.pid} is still running. Make sure it has stopped, or restart the Mac, then run the same command again.` };
    }
  } else if (!bootEnded) {
    if (!isBootSession(boot)) return { ...refused, nextStep: 'QLB cannot read kern.bootsessionuuid with sysctl. Fix that, then run the same command again.' };
    if (record === null && !replaceCutoverBeginRecord(store, row.id, raw, { seenInBoot: boot })) return refused;
    return { ...refused, nextStep: 'This marker does not name its process. Restart the Mac, then run the same command again.' };
  }
  const self = await ownProcess(boot);
  if (self === null) return { ...OWNER_UNREADABLE, state: row.state };
  if (!replaceCutoverBeginRecord(store, row.id, raw, self)) return refused;
  const unresolved = await stopCswap(agent, row);
  if (unresolved) return unresolved;
  const result = await compensateBegin(store, row.id, self, agent, 'cutover-begin-interrupted');
  return result.state === 'aborted' ? { ...result, nextStep: `qlb lifecycle close ${row.id} --note <why>` } : result;
}

/** Exported for AC49's injected C-swap-agent fake. */
export async function cutoverBegin(
  storePath: string, agent: CswapAgent = unavailableCswapAgent, bootSession: () => string | null = readBootSession,
): Promise<CutoverBeginResult> {
  const store = openStore(storePath);
  try {
    const admission = assertAdmitted(store, 'cutover-begin');
    if (admission.code === CUTOVER_BEGIN_IN_PROGRESS) return await recoverInterruptedBegin(store, admission.row!, agent, bootSession);
    if (!admission.ok) return { ok: false, code: admission.code, state: admission.row!.state };

    const owner = await ownProcess(bootSession());
    if (owner === null) return { ...OWNER_UNREADABLE, state: admission.row!.state };
    let row;
    try {
      row = startCutoverBegin(store, owner);
    } catch (err) {
      // The partial unique index is the cross-process backstop after admission.
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes('SQLITE_CONSTRAINT')) throw err;
      const current = phase(store);
      return { ok: false, code: `phase=${current.state}`, state: current.state };
    }

    const unresolved = await stopCswap(agent, row);
    if (unresolved) return unresolved;

    let failureCode: string | undefined;
    try {
      for (const operation of [agent.disable, agent.movePlist]) {
        const result = await operation.call(agent);
        if (result.ok) continue;
        failureCode = result.code ?? 'cswap-agent-failed';
        break;
      }
      if (failureCode == null) {
        const result = await agent.drain();
        if (!result.ok) failureCode = result.code ?? 'cswap-agent-failed';
      }
    } catch (err) {
      failureCode = err instanceof Error ? err.message : String(err);
    }
    if (failureCode == null) {
      const completed = completeCutoverBegin(store, row.id, owner);
      return completed.ok
        ? { ok: true, state: completed.row!.state }
        : { ok: false, code: completed.code, state: completed.row!.state };
    }

    return await compensateBegin(store, row.id, owner, agent, failureCode);
  } finally { store.close(); }
}

export interface CutoverCommandDeps extends AgentControlDeps {
  /** Tests replace the S57 C-swap agent before the command begins its transaction. */
  makeAgent?: (ctx: CommandContext) => CswapAgent;
  piProcessList?: () => string;
  /** G18's hand-back seams; tests inject every process and plist effect. */
  undoCswap?: UndoCswapCommandDependencies;
  bootSession?: () => string | null;
  acquireFlock?: AcquireFlock;
  /** Replaces the retirement mutation lock, so a test can reach the guards that the transaction re-reads. */
  withRetirementLock?: <T>(lockPath: string, fn: () => Promise<T>) => Promise<T>;
  /** Runs after the pre-commit probe, just before the committing transaction. */
  beforeCommit?: () => Promise<void> | void;
}

function defaultMakeAgent(ctx: CommandContext): CswapAgent {
  // Tests must never construct the adapter that can invoke launchctl.
  if (process.env.QLB_TEST_MODE === '1' || ctx.env.QLB_TEST_MODE === '1') return unavailableCswapAgent;
  return productionLaunchctlCswapAgent(ctx.home, qlbHomeDir(ctx.env), ctx.config.cswapSequencePath);
}

function printFollowUp(ctx: CommandContext, { warning, nextStep }: CutoverBeginResult): void {
  if (warning) ctx.stderr(`warning: ${warning}`);
  if (nextStep) ctx.stderr(`next: ${nextStep}`);
}

function reportRecoveryAbort(ctx: CommandContext, result: CutoverBeginResult, asJson: boolean): number {
  const { code, state, warning, nextStep } = result;
  const aborted = state === 'aborted';
  if (asJson) json(ctx, aborted ? { ok: true, state, warning, nextStep } : { ok: false, code, nextStep });
  else {
    ctx.stderr(aborted ? `cutover aborted: ${code}` : `cutover abort refused: ${code}`);
    printFollowUp(ctx, result);
  }
  return aborted ? 0 : 3;
}

const REMEASURE_USAGE = 'usage: qlb cutover remeasure --note "<why>" [--json]';

function parseRemeasureArgs(args: string[]): { note: string; json: boolean } | null {
  const rest = args.filter((arg) => arg !== '--json');
  const jsonFlags = args.length - rest.length;
  if (jsonFlags > 1 || rest.length !== 2 || rest[0] !== '--note' || rest[1] === '') return null;
  return { note: rest[1]!, json: jsonFlags === 1 };
}

type RemeasureOutcome =
  | { refusal: { code: string; state?: string } }
  | { remeasured: Extract<RemeasureResult, { ok: true }>; agent: AgentState };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * `qlb cutover remeasure` (§4.2, S67). The retirement lock, then drill.lock, are held from before the guards to the
 * commit, so no drill-begin can boot the agent out between the readiness this observes and the transaction.
 */
async function remeasure(ctx: CommandContext, args: string[], deps: CutoverCommandDeps): Promise<number> {
  const options = parseRemeasureArgs(args);
  if (!options) {
    ctx.stderr(REMEASURE_USAGE);
    return 2;
  }
  const exec = launchctlExec(ctx.env, deps.exec);
  if (!exec) return reportRemeasure(ctx, options.json, { refusal: { code: 'exec-seam-required' } });
  const stateDir = join(qlbHomeDir(ctx.env), '.qlb');
  let outcome: RemeasureOutcome;
  try {
    outcome = await (deps.withRetirementLock ?? withRetirementMutationLock)(retirementLockPath(stateDir), async (): Promise<RemeasureOutcome> => {
      const drillLock = await tryAcquireDrillLock(ctx.home, deps.acquireFlock ?? productionTryAcquireLock);
      if (drillLock === null) return { refusal: { code: 'drill-busy' } };
      try {
        return await remeasureUnderLocks(ctx, exec, retirementJournalPath(stateDir), options.note, deps);
      } finally {
        await drillLock();
      }
    });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'retirement-locked') throw error;
    outcome = { refusal: { code: 'retirement-locked' } };
  }
  return reportRemeasure(ctx, options.json, outcome);
}

async function remeasureUnderLocks(
  ctx: CommandContext, exec: LaunchctlExec, journalPath: string, note: string, deps: CutoverCommandDeps,
): Promise<RemeasureOutcome> {
  const clock = agentClock(deps);
  const store = openStore(ctx.config.dbPath);
  try {
    const refusal = remeasureRefusal(store, clock.now(), journalPath);
    if (refusal !== null) return { refusal: { code: refusal } };
    // Readiness waits for the agent's next tick, so it runs outside any transaction; the agent needs the write lock to tick.
    const observer = agentObserver(exec, ctx.config.dbPath, clock);
    const { agent, tick } = await waitForAgentTick(readStartRecord(observer.readTick), observer);
    if (agent.state !== 'ready' || tick === null) return { refusal: { code: 'agent-not-ready', state: agent.state } };
    // A booted-out agent's last tick stays in the store, so only launchd can show it has gone.
    const service = probeAutoService(exec, process.getuid?.());
    if (service.state !== 'loaded') return { refusal: { code: 'agent-not-ready', state: service.state } };
    if (service.pid !== agent.pid) return { refusal: { code: 'agent-not-ready', state: 'pid-changed' } };
    await deps.beforeCommit?.();
    const result = remeasureWindow(store, {
      note: redactSecrets(note, ctx.knownSecrets()), now: clock.now, retirementJournalPath: journalPath,
      agentStillReady: (db) => stillConfirmedAgent(db, tick),
    });
    return result.ok ? { remeasured: result, agent } : { refusal: { code: result.code, state: result.state } };
  } finally {
    store.close();
  }
}

function reportRemeasure(ctx: CommandContext, asJson: boolean, outcome: RemeasureOutcome): number {
  if ('refusal' in outcome) {
    const { code, state } = outcome.refusal;
    if (asJson) json(ctx, { ok: false, code, ...(state === undefined ? {} : { state }) });
    else ctx.stderr(`cutover remeasure refused: ${code}${state === undefined ? '' : ` (${state})`}`);
    return 3;
  }
  const { remeasured: { replaced, window: { generation, start, end, extendedAt } }, agent } = outcome;
  if (asJson) json(ctx, { ok: true, generation, window: { generation, start, end, extendedAt }, replaced, agent });
  else ctx.stdout(`cutover remeasured: generation ${generation} from ${iso(start)} to ${iso(end)}; window ${replaced.generation} replaced`);
  return 0;
}

async function execute(args: string[], ctx: CommandContext, deps: CutoverCommandDeps): Promise<number> {
  const makeAgent = deps.makeAgent ?? defaultMakeAgent;
  const [subcommand, ...rest] = args;
  const beginArgs = subcommand === 'begin' ? parseBeginArgs(rest) : null;
  if (subcommand === 'begin' && beginArgs) {
    if (beginArgs.dryRun) {
      // A missing store is the default lifecycle state, but dry-run must not
      // create it. Existing stores are opened only for the shared schema gate
      // and lifecycle reader used by CLI admission.
      const current = existsSync(ctx.config.dbPath)
        ? (() => {
            const db = openStoreConnection(ctx.config.dbPath, true);
            try {
              const schemaRefusal = readOnlySchemaRefusal(db);
              if (schemaRefusal) return null;
              return phaseForConnection(db);
            } finally { db.close(); }
          })()
        : { state: 'pre-cutover' as const };
      if (current === null) {
        ctx.stderr('cutover begin refused: schema-migration-required');
        return 3;
      }
      const result = { ok: current.state === 'pre-cutover', phase: current.state, wouldBegin: current.state === 'pre-cutover' };
      if (beginArgs.json) json(ctx, result);
      else ctx.stderr(result.ok ? 'cutover begin dry-run: preconditions pending later slices' : `cutover begin refused: phase=${current.state}`);
      return result.ok ? 0 : 3;
    }
    const result = await cutoverBegin(ctx.config.dbPath, makeAgent(ctx), deps.bootSession);
    if (beginArgs.json) json(ctx, result);
    else {
      ctx.stderr(result.ok ? 'cutover begin admitted' : `cutover begin refused: ${result.code}`);
      printFollowUp(ctx, result);
    }
    return result.ok ? 0 : 3;
  }
  const commitArgs = subcommand === 'commit' ? parseCommitArgs(rest) : null;
  if (subcommand === 'commit' && commitArgs) {
    const store = openStore(ctx.config.dbPath);
    try {
      const result = commitCutover(store, {
        piDeferred: commitArgs.piDeferred,
        releaseSha: currentReleaseManifestSha(ctx),
        piProcessList: deps.piProcessList,
      });
      if (commitArgs.json) json(ctx, { ...result, state: phase(store).state });
      else ctx.stderr(result.ok ? 'cutover committed' : `cutover commit refused: ${result.code}`);
      return result.ok ? 0 : 3;
    } finally { store.close(); }
  }
  if (subcommand === 'abort' && (rest.length === 0 || parseJson(rest))) {
    // The CLI admission normally owns this guard; retain the complete policy
    // (including cutover-begin's in-progress fence) for direct callers.
    const store = openStore(ctx.config.dbPath);
    try {
      const admission = assertAdmitted(store, 'cutover-abort');
      if (admission.code === CUTOVER_BEGIN_IN_PROGRESS) {
        const result = await recoverInterruptedBegin(store, admission.row!, makeAgent(ctx), deps.bootSession ?? readBootSession);
        return reportRecoveryAbort(ctx, result, rest[0] === '--json');
      }
      if (!admission.ok) {
        const code = admission.code ?? `phase=${phase(store).state}`;
        if (rest[0] === '--json') json(ctx, { ok: false, code });
        else ctx.stderr(`cutover abort refused: ${code}`);
        return 3;
      }
    } finally { store.close(); }
    return runUndoCswapCommand(rest, ctx, {
      ...deps.undoCswap,
      cswapAgent: deps.undoCswap?.cswapAgent ?? makeAgent(ctx),
    });
  }
  if (subcommand === 'remeasure') return remeasure(ctx, rest, deps);
  ctx.stderr('usage: qlb cutover begin|commit [--pi-deferred] [--json]|abort [--json]|remeasure --note "<why>" [--json]');
  return 2;
}

/** `qlb cutover begin|commit|abort [--json]` (AC49) and `qlb cutover remeasure --note "<why>" [--json]` (S67). */
export function createCutoverCommand(deps: CutoverCommandDeps = {}): CommandDefinition {
  return { name: 'cutover', execute: (args, ctx) => execute(args, ctx, deps) };
}

const command = createCutoverCommand();
export default command;
