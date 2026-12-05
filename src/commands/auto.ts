import { chmodSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';

import { anthropicModelScope, AutoAdmissionRefused, operatorAnthropicModelScope, readOnlyStore, runAuto, type AutoDependencies, type AutoRunResult, type RunAutoOptions } from '../auto';
import { projectDrillFailover, type DrillFailover, type DrillFailoverForecast } from '../auto/anthropic';

import {
  agentClock, agentObserver, autoAgentPlistPath, autoLockPath, bootoutAutoAgent, bootstrapAndObserve, describeAgent,
  drillLockPath, launchctlExec, observeAgentOnce, probeAutoService, readStartRecord, tryAcquireDrillLock, waitForAgentReady,
  type AcquireFlock, type AgentClock, type AgentControlDeps, type AgentState, type LaunchctlExec,
} from '../auto-agent-control';
import { ClaudeCodeLockTimeout, ClaudeSwitchLockLost, withClaudeSwitchLock } from '../cc-locks';
import { readClaudeSlots, type ClaudeSlots } from '../cc-slots';
import { productionTryAcquireLock, type CswapLockRelease } from '../cswap-agent';
import { atomicWriteText } from '../fsutil';
import { parseInjectFlag } from '../fault-injection';
import { abortDrill, assertAdmittedInConnection, cutoverWindow, drillActive, markDrillBegan, phase, type LifecycleRow } from '../lifecycle';
import { dataProperty, isInstanceOf, redactError } from '../redact';
import type { CommandContext, CommandDefinition } from '../registry';
import { openReadOnlyStore, openStore, type Store } from '../store';

type AutoCommandOptions = RunAutoOptions & { json: boolean };

export interface AutoCommandDeps extends AgentControlDeps {
  runAuto: (options: RunAutoOptions, dependencies: AutoDependencies) => Promise<AutoRunResult>;
  /** Test seam for synchronous resume transaction assertions. */
  openStore?: typeof openStore;
  acquireFlock: AcquireFlock;
  withSwitchLock?: typeof withClaudeSwitchLock;
}

const AUTO_LOCK_WAIT_MS = 60_000;
const AUTO_LOCK_SETTLE_MS = 75_000;

const defaultDeps: AutoCommandDeps = { runAuto, acquireFlock: productionTryAcquireLock };

function parse(args: string[]): AutoCommandOptions | null {
  const known = new Set(['--once', '--dry-run', '--json']);
  if (args.some((arg) => !known.has(arg)) || new Set(args).size !== args.length) return null;
  return {
    once: args.includes('--once'), dryRun: args.includes('--dry-run'), json: args.includes('--json'),
  };
}

function parseResume(args: string[]): { provider: string; json: boolean } | null {
  const [provider, ...flags] = args;
  if (!provider || flags.some((flag) => flag !== '--json') || new Set(flags).size !== flags.length) return null;
  return { provider, json: flags.includes('--json') };
}

function parseScope(args: string[]): { provider: string; model?: string; json: boolean } | null {
  const flags = args.filter((arg) => arg.startsWith('--'));
  const positionals = args.filter((arg) => !arg.startsWith('--'));
  if (flags.some((flag) => flag !== '--json') || new Set(flags).size !== flags.length || positionals.length < 1 || positionals.length > 2) return null;
  return { provider: positionals[0]!, ...(positionals[1] === undefined ? {} : { model: positionals[1] }), json: flags.includes('--json') };
}

function scopeName(models: readonly string[]): string {
  return models.includes('all') ? 'all' : models.join(',');
}

/**
 * Inspect or change the automatic Anthropic model scope without touching
 * credentials. A changed scope invalidates only the parked decision derived
 * from the old candidate set; the next admitted tick still owns all switching.
 */
function anthropicScope(ctx: CommandContext, args: string[], deps: AutoCommandDeps): number {
  const options = parseScope(args);
  if (!options) {
    ctx.stderr('usage: qlb auto scope anthropic [all|<model>] [--json]');
    return 2;
  }
  if (options.provider !== 'anthropic') {
    ctx.stderr('qlb auto scope: provider-not-enabled');
    return 2;
  }

  const store = (deps.openStore ?? openStore)(ctx.config.dbPath);
  try {
    const result = store.runImmediate(() => {
      const before = scopeName(anthropicModelScope(store));
      if (options.model === undefined) return { scope: before, changed: false, parkedCleared: false };
      const requested = operatorAnthropicModelScope(options.model);
      if (requested === null) return null;
      const scope = scopeName(requested);
      if (scope === before) return { scope, changed: false, parkedCleared: false };
      // An auto park has no independent operator intent. It was calculated
      // from the old scoped candidate set, so clear it but retain breaker and
      // admission state. This never invokes a tick or a switch.
      const parked = store.getConfig('auto.anthropic.parkedUntil');
      store.setConfig('auto.anthropic.models', scope === 'all' ? '' : scope);
      if (parked !== null && parked !== '') store.setConfig('auto.anthropic.parkedUntil', '');
      return { scope, changed: true, parkedCleared: parked !== null && parked !== '' };
    });
    if (result === null) {
      ctx.stderr('qlb auto scope: invalid-model-name');
      return 2;
    }
    if (options.json) ctx.stdout(JSON.stringify({ provider: 'anthropic', ...result }));
    else ctx.stdout(`anthropic automatic model scope: ${result.scope}${result.changed ? ' (updated)' : ' (unchanged)'}${result.parkedCleared ? '; cleared scoped parked state' : ''}`);
    return 0;
  } finally {
    store.close();
  }
}

function resumeAnthropic(ctx: CommandContext, args: string[], deps: AutoCommandDeps): number {
  const options = parseResume(args);
  if (!options) {
    ctx.stderr('usage: qlb auto resume anthropic [--json]');
    return 2;
  }
  if (options.provider !== 'anthropic') {
    ctx.stderr('qlb auto resume: provider-not-enabled');
    return 2;
  }

  const store = (deps.openStore ?? openStore)(ctx.config.dbPath);
  try {
    const resumed = store.runImmediate(() => {
      const admission = assertAdmittedInConnection(
        (store as unknown as { db: Parameters<typeof assertAdmittedInConnection>[0] }).db,
        'auto:resume',
      );
      if (!admission.ok) return { admission, cleared: false, invalidMarker: false, suspendedUntilIso: null } as const;
      const marker = store.getConfig('auto.anthropic.suspendedUntil');
      const parsedUntil = marker === null || marker === '' ? null : Number(marker);
      const suspendedUntil = parsedUntil === null ? null : new Date(parsedUntil);
      const suspendedUntilIso = suspendedUntil !== null && !Number.isNaN(suspendedUntil.getTime())
        ? suspendedUntil.toISOString()
        : null;
      const invalidMarker = marker !== null && marker !== '' && suspendedUntilIso === null;
      store.setConfig('auto.anthropic.lastResumeAt', String(Date.now()));
      if (marker !== null && marker !== '') store.setConfig('auto.anthropic.suspendedUntil', '');
      return { admission, cleared: marker !== null && marker !== '', invalidMarker, suspendedUntilIso } as const;
    });
    if (!resumed.admission.ok) {
      ctx.stderr(`qlb auto resume: refused: ${resumed.admission.code}`);
      return 3;
    }
    if (resumed.invalidMarker) {
      if (options.json) ctx.stdout(JSON.stringify({ provider: 'anthropic', resumed: 'cleared-invalid', suspendedUntil: null }));
      else ctx.stdout('cleared-invalid');
    } else if (resumed.cleared) {
      const suspendedUntil = resumed.suspendedUntilIso!;
      if (options.json) ctx.stdout(JSON.stringify({ provider: 'anthropic', resumed: true, suspendedUntil }));
      else ctx.stdout(`resumed anthropic (suspended until ${suspendedUntil} cleared)`);
    } else if (options.json) {
      ctx.stdout(JSON.stringify({ provider: 'anthropic', resumed: false, suspendedUntil: null }));
    } else {
      ctx.stdout('nothing to resume');
    }
    return 0;
  } finally {
    store.close();
  }
}

function xmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]!);
}

/** Render the per-user LaunchAgent plist without inheriting the caller's environment. */
export function renderAutoLaunchAgent(nodePath: string, home: string, cliPath: string): string {
  const logPath = join(home, '.qlb', 'auto.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.modus.qlb-auto</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlText(nodePath)}</string>
    <string>${xmlText(cliPath)}</string>
    <string>auto</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>${xmlText(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlText(logPath)}</string>
</dict>
</plist>
`;
}

function installAutoLaunchAgent(ctx: CommandContext): string {
  const target = autoAgentPlistPath(ctx.env, ctx.home);
  const home = ctx.env.QLB_TEST_MODE === '1' ? ctx.env.QLB_HOME! : ctx.home;
  const qlbDir = join(home, '.qlb');
  const cliPath = ctx.env.QLB_TEST_MODE === '1'
    ? join(home, 'app', 'current', 'dist', 'cli.js')
    : join(qlbDir, 'app', 'current', 'dist', 'cli.js');
  const logPath = join(qlbDir, 'auto.log');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  mkdirSync(qlbDir, { recursive: true, mode: 0o700 });
  chmodSync(qlbDir, 0o700);
  try {
    let descriptor: number;
    try {
      const logStats = lstatSync(logPath);
      if (!logStats.isFile()) throw new Error('auto.log must be a regular file');
      descriptor = openSync(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        fchmodSync(descriptor, 0o600);
      } finally {
        closeSync(descriptor);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      descriptor = openSync(
        logPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(descriptor);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`unable to secure auto.log: ${detail}`);
  }
  atomicWriteText(target, renderAutoLaunchAgent(process.execPath, home, cliPath), { mode: 0o600 });
  return target;
}

function receipt(result: AutoRunResult, json: boolean): string {
  return json
    ? JSON.stringify(result)
    : `ticks=${result.ticks} decisions=${JSON.stringify(result.decisions)} executed=${JSON.stringify(result.executed)}`;
}

async function waitForAutoLock(lockPath: string, deadline: number, acquireFlock: AcquireFlock, clock: AgentClock): Promise<CswapLockRelease | null> {
  for (;;) {
    try {
      const lease = await acquireFlock(lockPath);
      if (lease !== null) return lease;
    } catch {
      // A failed probe is indeterminate, so fail closed as if the lock were held.
    }
    const remaining = deadline - clock.monotonicNow();
    if (remaining <= 0) return null;
    await clock.sleep(Math.min(1_000, remaining));
  }
}

async function agentReady(ctx: CommandContext, args: string[], deps: AutoCommandDeps): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    ctx.stderr('usage: qlb auto ready [--json]');
    return 2;
  }
  const exec = launchctlExec(ctx.env, deps.exec);
  if (!exec) {
    ctx.stderr('qlb auto ready: refused: exec-seam-required');
    return 3;
  }
  const observer = agentObserver(exec, ctx.config.dbPath, agentClock(deps));
  const start = readStartRecord(observer.readTick);
  if (start.kind === 'unknown') ctx.stderr(`qlb auto ready: ${start.reason}: ${start.detail}`);
  const agent = await waitForAgentReady(start, observer);
  ctx.stdout(args[0] === '--json' ? JSON.stringify(agent) : describeAgent(agent));
  return agent.state === 'ready' ? 0 : 1;
}

/** A drill-begin refusal; a failover forecast refusal names the drill step and decision reason that failed. */
type DrillRefusal = { code: string; step?: 'a' | 'b' | 'c'; reason?: string };

function refusalText({ code, step, reason }: DrillRefusal): string {
  return step === undefined ? code : `${code} (step ${step}: ${reason})`;
}

function refuse(ctx: CommandContext, name: string, json: boolean, refusal: string | DrillRefusal): number {
  const detail = typeof refusal === 'string' ? { code: refusal } : refusal;
  if (json) ctx.stdout(JSON.stringify({ ok: false, ...detail }));
  else ctx.stderr(`qlb auto ${name}: refused: ${refusalText(detail)}`);
  return 3;
}

function storeConnection(store: Store): DatabaseSync {
  return (store as unknown as { db: DatabaseSync }).db;
}

async function forecastDrillFailover(db: DatabaseSync, store: Store, now: number): Promise<DrillFailoverForecast> {
  const slots = { listSlots: () => readClaudeSlots(db) } as ClaudeSlots;
  return projectDrillFailover({ store, slots, now: () => now, models: anthropicModelScope(store) });
}

function forecastRefusal(forecast: Extract<DrillFailoverForecast, { ready: false }>): DrillRefusal {
  return { code: 'drill-failover-not-ready', step: forecast.step, reason: forecast.reason };
}

/** drill-begin's read-only precheck. `--check` forecasts past a done drill, because a remeasure clears it. */
async function drillPrecheck(
  db: DatabaseSync, store: Store, now: number, check: boolean,
): Promise<{ refusal: DrillRefusal } | { failover: DrillFailover; drillAlreadyDone: boolean }> {
  const admission = assertAdmittedInConnection(db, 'auto:drill-begin');
  if (!admission.ok) return { refusal: { code: admission.code ?? 'not-admitted' } };
  const window = cutoverWindow(db, admission.row!);
  if (!window.ok) return { refusal: { code: window.code } };
  if (drillActive(admission.row!)) return { refusal: { code: 'drill-already-begun' } };
  const drillAlreadyDone = admission.row!.drillDoneAt != null;
  if (drillAlreadyDone && !check) return { refusal: { code: 'drill-already-done' } };
  const forecast = await forecastDrillFailover(db, store, now);
  if (!forecast.ready) return { refusal: forecastRefusal(forecast) };
  return { failover: forecast.failover, drillAlreadyDone };
}

/** A forecast changes nothing: no store is created, migrated, chmodded or switched to WAL. */
async function drillBeginCheck(ctx: CommandContext, json: boolean, deps: AutoCommandDeps): Promise<number> {
  const opened = openReadOnlyStore(ctx.config.dbPath);
  if (!('db' in opened)) return refuse(ctx, 'drill-begin', json, opened.reason);
  try {
    const store = readOnlyStore(opened.db, ctx.config.dbPath);
    const precheck = await drillPrecheck(opened.db, store, agentClock(deps).now(), true);
    if ('refusal' in precheck) return refuse(ctx, 'drill-begin', json, precheck.refusal);
    const { failover, drillAlreadyDone } = precheck;
    if (json) ctx.stdout(JSON.stringify({ ok: true, ...(drillAlreadyDone ? { drillAlreadyDone } : {}), failover }));
    else ctx.stdout(`drill failover ready: ${failover.from} -> ${failover.to}; inject up to ${failover.injectionsMax}${drillAlreadyDone ? '; this window\'s drill is already done' : ''}`);
    return 0;
  } finally {
    opened.db.close();
  }
}

/** A lease release that throws is recorded, not thrown: it must not skip the step after it. */
async function release(lease: CswapLockRelease, cleanupErrors: unknown[]): Promise<void> {
  try { await lease(); } catch (error) { cleanupErrors.push(error); }
}

type Marked = { ok: true; row: LifecycleRow; failover: DrillFailover } | { ok: false; refusal: DrillRefusal };

async function stopAgentAndMark(
  ctx: CommandContext, store: Store, exec: LaunchctlExec, deps: AutoCommandDeps, clock: AgentClock, cleanupErrors: unknown[],
): Promise<Marked> {
  const bootout = bootoutAutoAgent(exec);
  if (!bootout.ok) return { ok: false, refusal: { code: bootout.code } };
  const lockPath = autoLockPath(ctx.home);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const lease = await waitForAutoLock(lockPath, clock.monotonicNow() + AUTO_LOCK_WAIT_MS, deps.acquireFlock, clock);
  if (lease === null) return { ok: false, refusal: { code: 'auto-lock-still-held' } };
  try {
    if (probeAutoService(exec, process.getuid?.()).state !== 'unloaded') return { ok: false, refusal: { code: 'agent-still-loaded' } };
    return await forecastAndMarkUnderSwitchLock(ctx, store, deps, clock);
  } finally {
    await release(lease, cleanupErrors);
  }
}

async function forecastAndMarkUnderSwitchLock(ctx: CommandContext, store: Store, deps: AutoCommandDeps, clock: AgentClock): Promise<Marked> {
  try {
    return await (deps.withSwitchLock ?? withClaudeSwitchLock)(async (held): Promise<Marked> => {
      // The agent may have switched before it stopped, so forecast again on the state it left.
      const forecast = await forecastDrillFailover(storeConnection(store), store, clock.now());
      if (!forecast.ready) return { ok: false, refusal: forecastRefusal(forecast) };
      held.assertHeld();
      const marked = markDrillBegan(store, clock.now());
      if (!marked.ok) return { ok: false, refusal: { code: marked.code ?? 'not-admitted' } };
      return { ok: true, row: marked.row!, failover: forecast.failover };
    }, { home: ctx.home, env: ctx.env });
  } catch (error) {
    if (error instanceof ClaudeCodeLockTimeout) return { ok: false, refusal: { code: 'switch-lock-held' } };
    if (error instanceof ClaudeSwitchLockLost) return { ok: false, refusal: { code: 'switch-lock-lost' } };
    throw error;
  }
}

async function drillBegin(ctx: CommandContext, args: string[], deps: AutoCommandDeps): Promise<number> {
  if (args.some((arg) => arg !== '--json' && arg !== '--check') || new Set(args).size !== args.length) {
    ctx.stderr('usage: qlb auto drill-begin [--check] [--json]');
    return 2;
  }
  const json = args.includes('--json');
  if (args.includes('--check')) return drillBeginCheck(ctx, json, deps);
  const exec = launchctlExec(ctx.env, deps.exec);
  if (!exec) return refuse(ctx, 'drill-begin', json, 'exec-seam-required');
  const lockPath = drillLockPath(ctx.home);
  const lockExisted = existsSync(lockPath);
  const drillLock = await tryAcquireDrillLock(ctx.home, deps.acquireFlock);
  if (drillLock === null) return refuse(ctx, 'drill-begin', json, 'drill-busy');
  let began = false;
  try {
    const store = openStore(ctx.config.dbPath);
    try {
      const clock = agentClock(deps);
      const precheck = await drillPrecheck(storeConnection(store), store, clock.now(), false);
      if ('refusal' in precheck) return refuse(ctx, 'drill-begin', json, precheck.refusal);

      const bootoutAt = clock.monotonicNow();
      const cleanupErrors: unknown[] = [];
      let marked: Marked | { thrown: unknown };
      try {
        marked = await stopAgentAndMark(ctx, store, exec, deps, clock, cleanupErrors);
      } catch (error) {
        marked = { thrown: error };
      }
      if ('ok' in marked && marked.ok) {
        began = true;
        ctx.stdout(json ? JSON.stringify({ ...marked.row, failover: marked.failover }) : 'auto drill began');
        for (const error of cleanupErrors) ctx.stderr(`qlb auto drill-begin: warning: ${redactError(error, ctx.knownSecrets())}`);
        return 0;
      }
      const failure: DrillBeginFailure = 'thrown' in marked ? { error: marked.thrown } : marked.refusal;
      try {
        const settled = await waitForAutoLock(autoLockPath(ctx.home), bootoutAt + AUTO_LOCK_SETTLE_MS, deps.acquireFlock, clock);
        if (settled !== null) await release(settled, cleanupErrors);
      } catch (error) {
        cleanupErrors.push(error);
      }
      const recovered = await bootstrapUnlessDrillActive(ctx, store, exec, clock);
      return reportDrillBeginRecovery(ctx, json, failure, recovered, cleanupErrors);
    } finally {
      store.close();
    }
  } finally {
    if (!began && !lockExisted) await removeHeldLockFile(drillLock, lockPath);
    await drillLock();
  }
}

/**
 * Removes a lock file only while the helper confirms it still holds that very file: a lost or unconfirmed lease may
 * mean another command holds it now. A racer that opened the file before the removal sees its path gone and answers busy.
 */
async function removeHeldLockFile(lease: CswapLockRelease, path: string): Promise<void> {
  try {
    const heldInode = await lease.confirmHeld?.();
    if (heldInode !== undefined && heldInode === lstatSync(path).ino) rmSync(path);
  } catch { /* a leftover lock file only costs a file */ }
}

type DrillBeginFailure = DrillRefusal | { error: unknown };

/**
 * Recovery runs only when this begin did not mark the drill, so an active drill belongs to another drill command that
 * took drill.lock after this one lost it. The re-read and the bootstrap run with no await between them.
 */
async function bootstrapUnlessDrillActive(
  ctx: CommandContext, store: Store, exec: LaunchctlExec, clock: AgentClock,
): Promise<{ agent: AgentState; skipped: 'drill-changed' | 'drill-state-unknown' | null }> {
  let skipped: 'drill-changed' | 'drill-state-unknown' | null;
  try {
    skipped = drillActive(phase(store)) ? 'drill-changed' : null;
  } catch {
    skipped = 'drill-state-unknown';
  }
  if (skipped !== null) return { agent: observeAgentOnce(exec, ctx.config.dbPath, clock), skipped };
  return { agent: await bootstrapAndObserve(exec, autoAgentPlistPath(ctx.env, ctx.home), ctx.config.dbPath, clock), skipped };
}

function reportDrillBeginRecovery(
  ctx: CommandContext, json: boolean, failure: DrillBeginFailure,
  recovered: { agent: AgentState; skipped: string | null }, cleanup: unknown[],
): number {
  const { agent, skipped } = recovered;
  const cause: { refusal: string } | { error: string } = 'code' in failure
    ? { refusal: failure.code }
    : { error: redactError(failure.error, ctx.knownSecrets()) };
  const forecast = 'code' in failure && failure.step !== undefined ? { step: failure.step, reason: failure.reason } : {};
  const cleanupErrors = cleanup.map((error) => redactError(error, ctx.knownSecrets()));
  let code: string;
  if (skipped !== null) code = skipped;
  else if (agent.state !== 'ready') code = 'agent-not-ready';
  else code = 'refusal' in cause ? cause.refusal : 'drill-begin-failed';
  const cleanRefusal = 'refusal' in cause && code === cause.refusal;
  if (json) {
    ctx.stdout(JSON.stringify({ ok: false, code, ...(cleanRefusal ? {} : cause), ...forecast, agent, ...(cleanupErrors.length === 0 ? {} : { cleanupErrors }) }));
  } else {
    const what = 'error' in cause ? `${skipped === null ? code : 'error'}: ${cause.error}` : `refused: ${refusalText(failure as DrillRefusal)}`;
    const skip = skipped === null ? '' : `${skipped}; not bootstrapping; `;
    const failed = cleanupErrors.length === 0 ? '' : `; cleanup failed: ${cleanupErrors.join('; ')}`;
    ctx.stderr(`qlb auto drill-begin: ${skip}${what}; ${describeAgent(agent)}${failed}`);
  }
  return cleanRefusal && cleanupErrors.length === 0 ? 3 : 1;
}

const DRILL_ABORT_USAGE = 'usage: qlb auto drill-abort --note "<why>" [--json]';

function parseDrillAbort(args: string[]): { note: string; json: boolean } | null {
  const rest = args.filter((arg) => arg !== '--json');
  const jsonFlags = args.length - rest.length;
  if (jsonFlags > 1 || rest.length !== 2 || rest[0] !== '--note' || rest[1] === '') return null;
  return { note: rest[1]!, json: jsonFlags === 1 };
}

async function drillAbort(ctx: CommandContext, args: string[], deps: AutoCommandDeps): Promise<number> {
  const options = parseDrillAbort(args);
  if (!options) {
    ctx.stderr(DRILL_ABORT_USAGE);
    return 2;
  }
  const { json } = options;
  const exec = launchctlExec(ctx.env, deps.exec);
  if (!exec) return refuse(ctx, 'drill-abort', json, 'exec-seam-required');
  const drillLock = await tryAcquireDrillLock(ctx.home, deps.acquireFlock);
  if (drillLock === null) return refuse(ctx, 'drill-abort', json, 'drill-busy');
  try {
    const clock = agentClock(deps);
    const outcome = abortInStore(ctx.config.dbPath, options.note, clock.now());
    if ('refusal' in outcome) return refuse(ctx, 'drill-abort', json, outcome.refusal);
    const agent = 'error' in outcome && !outcome.storeOpened
      ? observeAgentOnce(exec, ctx.config.dbPath, clock)
      : await bootstrapAndObserve(exec, autoAgentPlistPath(ctx.env, ctx.home), ctx.config.dbPath, clock);
    return reportDrillAbort(ctx, json, outcome, agent);
  } finally {
    await drillLock();
  }
}

type AbortOutcome = { refusal: string } | { aborted: boolean } | { error: unknown; storeOpened: boolean };

function abortInStore(dbPath: string, note: string, now: number): AbortOutcome {
  let store: Store;
  try {
    store = openStore(dbPath);
  } catch (error) {
    return { error, storeOpened: false };
  }
  try {
    const result = abortDrill(store, note, now);
    return result.ok ? { aborted: result.aborted } : { refusal: result.code ?? 'not-admitted' };
  } catch (error) {
    return { error, storeOpened: true };
  } finally {
    store.close();
  }
}

function reportDrillAbort(ctx: CommandContext, json: boolean, outcome: Exclude<AbortOutcome, { refusal: string }>, agent: AgentState): number {
  const ready = agent.state === 'ready';
  if ('error' in outcome) {
    const error = redactError(outcome.error, ctx.knownSecrets());
    const code = outcome.storeOpened && !ready ? 'agent-not-ready' : 'drill-abort-failed';
    if (json) ctx.stdout(JSON.stringify({ ok: false, code, aborted: false, error, agent }));
    else ctx.stderr(`qlb auto drill-abort: ${code}: ${error}; ${describeAgent(agent)}`);
    return 1;
  }
  const done = outcome.aborted ? 'drill aborted' : 'no active drill';
  if (ready) {
    ctx.stdout(json ? JSON.stringify({ ok: true, aborted: outcome.aborted, agent }) : `${done}; ${describeAgent(agent)}`);
    return 0;
  }
  if (json) ctx.stdout(JSON.stringify({ ok: false, code: 'agent-not-ready', aborted: outcome.aborted, agent }));
  else ctx.stderr(`qlb auto drill-abort: agent-not-ready: ${done}; ${describeAgent(agent)}`);
  return 1;
}

export async function runAutoCommand(
  args: string[],
  ctx: CommandContext,
  deps: AutoCommandDeps = defaultDeps,
): Promise<number> {
  // Parse before subcommand dispatch, admission, or lock acquisition: a
  // fault flag is never silently accepted by a different auto operation.
  const parsedInjection = parseInjectFlag(args, ctx.env, ['usage-5xx', 'breaker-rows']);
  if ('usage' in parsedInjection) {
    ctx.stderr(parsedInjection.usage);
    return 2;
  }
  const inject = parsedInjection.inject;
  args = parsedInjection.rest;
  if (args[0] === 'resume') {
    if (inject !== null) { ctx.stderr('usage: qlb auto --once [--json] --inject <usage-5xx|breaker-rows> anthropic'); return 2; }
    return resumeAnthropic(ctx, args.slice(1), deps);
  }
  if (args[0] === 'scope') {
    if (inject !== null) { ctx.stderr('usage: qlb auto scope anthropic [all|<model>] [--json]'); return 2; }
    return anthropicScope(ctx, args.slice(1), deps);
  }
  if (args[0] === 'drill-begin') {
    if (inject !== null) { ctx.stderr('usage: qlb auto --once [--json] --inject <usage-5xx|breaker-rows> anthropic'); return 2; }
    return drillBegin(ctx, args.slice(1), deps);
  }
  if (args[0] === 'drill-abort') {
    if (inject !== null) { ctx.stderr(DRILL_ABORT_USAGE); return 2; }
    return drillAbort(ctx, args.slice(1), deps);
  }
  if (args[0] === 'ready') {
    if (inject !== null) { ctx.stderr('usage: qlb auto ready [--json]'); return 2; }
    return agentReady(ctx, args.slice(1), deps);
  }

  if (args[0] === 'install-agent') {
    if (inject !== null || args.length !== 1) {
      ctx.stderr('usage: qlb auto install-agent');
      return 2;
    }
    if (ctx.env.QLB_TEST_MODE === '1' && !ctx.env.QLB_HOME) {
      ctx.stderr('qlb auto install-agent: QLB_HOME is required when QLB_TEST_MODE=1');
      return 2;
    }
    try {
      const target = installAutoLaunchAgent(ctx);
      ctx.stdout(`installed ${target}`);
      return 0;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.stderr(`qlb auto install-agent: ${detail}`);
      return 1;
    }
  }

  const options = parse(args);
  if (!options || (inject !== null && ((inject.kind !== 'usage-5xx' && inject.kind !== 'breaker-rows') || !options.once || options.dryRun))) {
    ctx.stderr('usage: qlb auto [--once] [--dry-run] [--json] | qlb auto --once [--json] --inject <usage-5xx|breaker-rows> anthropic | qlb auto install-agent | qlb auto resume anthropic [--json] | qlb auto scope anthropic [all|<model>] [--json] | qlb auto drill-begin [--check] [--json] | qlb auto drill-abort --note "<why>" [--json] | qlb auto ready [--json]');
    return 2;
  }

  if (!(options.once || options.dryRun)) {
    const store = openStore(ctx.config.dbPath);
    try {
      if (drillActive(phase(store))) {
        ctx.stderr('qlb auto: refused: drill-active; finish with qlb lifecycle drill-done');
        return 3;
      }
    } finally {
      store.close();
    }
  }

  const lockPath = autoLockPath(ctx.home);
  if (!options.dryRun) mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const lease = options.dryRun ? null : await deps.acquireFlock(lockPath);
  if (!options.dryRun && lease === null) {
    ctx.stderr('qlb auto: auto-already-running');
    return 3;
  }

  try {
    const result = await deps.runAuto({ ...options, ...(inject === null ? {} : { inject }) }, {
      env: ctx.env, home: ctx.home, config: ctx.config, log: ctx.stderr,
      stopWhen: lease?.lost, stopIf: lease?.isLost,
    });
    ctx.stdout(receipt(result, options.json));
    return 0;
  } catch (error) {
    // Bounded reads: a thrown proxy or accessor must not hang or crash the command (TC-14).
    if (isInstanceOf(error, AutoAdmissionRefused)) {
      const code = dataProperty(error, 'code');
      ctx.stderr(code === 'drill-active'
        ? 'qlb auto: refused: drill-active; finish with qlb lifecycle drill-done'
        : `qlb auto: refused: ${typeof code === 'string' ? code : '[unreadable]'}`);
      return 3;
    }
    throw error;
  } finally {
    await lease?.();
  }
}

const command: CommandDefinition = { name: 'auto', execute: runAutoCommand };
export default command;
