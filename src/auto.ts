import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { AgentPaths } from './agent-paths';
import { buildUsageRequest, type HttpRequestDescription } from './anthropic-oauth';
import { AGENT_TICK_KEY, agentTickValue, type AgentBuild } from './auto-agent-control';
import {
  anthropicBreakerRowsDrill, anthropicTick, pollAnthropic,
  type AnthropicPollDeps, type AnthropicTickDeps, type AnthropicTickResult, type BreakerRowsDrillResult,
} from './auto/anthropic';
import { productionCodexTickBinding, type CodexTickBinding, type CodexTickReport } from './auto/openai-codex';
import { injectionDetail, type BreakerRowsInjection, type UsageInjection } from './fault-injection';
import { claudePaths } from './cc-paths';
import { claudeReloginStep } from './claude-login-expiry';
import { claudeSwitchJournalPath } from './cc-switch-journal';
import { ClaudeSlots, readClaudeSlots, SqliteClaudeSlotRepository } from './cc-slots';
import { ProbeVerdictMemo, resolveCswapCheck, type RefreshHttpResponse } from './cc-resync';
import { CODEX_SWITCH_COMMAND_ENABLED } from './codex-flag';
import { ownStartTime, provenLiveness } from './process-sighting';
import { readBuildStamp } from './codex-stop';
import { makeProductionSwitchDeps, sendClaudeRequest } from './commands/switch-anthropic';
import { resolveConfig, type QlbConfig } from './config';
import type { CswapProcess } from './cswap-processes';
import { qlbHomeDir } from './home';
import { reconcileClaudeSwitch } from './journal';
import { platformKeychain } from './keychain';
import { assertAdmitted, assertAdmittedInConnection, drillActive, drillAttemptId, type LifecycleResult } from './lifecycle';
import { linuxPortRefusal, type LinuxPortSite } from './linux-stage';
import { isInstanceOf, redactError, redactSecrets } from './redact';
import {
  listAnthropicAutoswitchBreakerRows, openStore, openStoreConnection, readActiveLogin, readAllSnapshots, readAutoswitchSettings,
  readConfig, readLatestCommittedAnthropicAutoswitchAt, readUsagePolls, Store,
} from './store';

const INTERVAL_MS = 60_000;
/** launchd's `ExitTimeOut` for the agent: SIGTERM, then SIGKILL this many seconds later. */
export const AUTO_EXIT_TIMEOUT_S = 60;
/** After SIGTERM, a Codex refresh still in flight is cut here, leaving 15 s to release its locks before the SIGKILL. */
export const CODEX_EXIT_CUT_MS = AUTO_EXIT_TIMEOUT_S * 1_000 - 15_000;
/** This process's agent ticks, so a reader can tell a new tick from one it already read. */
let agentTicksWritten = 0;
export const AUTO_BINDINGS = ['anthropic', 'openai-codex'] as const;

export interface RunAutoOptions {
  once?: boolean;
  dryRun?: boolean;
  /** A fault-only seam accepted by `auto --once`; never a production transport. */
  inject?: UsageInjection | BreakerRowsInjection;
}

export class AutoAdmissionRefused extends Error {
  constructor(public readonly code: string) {
    super(`auto refused: ${code}`);
    this.name = 'AutoAdmissionRefused';
  }
}

export interface AutoRunResult {
  ticks: number;
  decisions: AnthropicTickResult['decision'][];
  /** Kept for the command receipt shape; G11 executes only Anthropic. */
  executed: string[];
}

export type LiveBinding = {
  store: Pick<Store, 'setConfig'>;
  close(): void;
  reconcile(): Promise<void>;
  poll(inject?: UsageInjection): Promise<Awaited<ReturnType<typeof pollAnthropic>>>;
  tick(accounts: Awaited<ReturnType<typeof pollAnthropic>>, inject?: UsageInjection): Promise<AnthropicTickResult>;
  /** Credential-free, no-poll breaker drill, admitted under the drill attempt `drillAdmittedUnder` (null outside a drill). */
  breakerRowsDrill?(drillAdmittedUnder: string | null): Promise<BreakerRowsDrillResult>;
};

export type DryBinding = {
  close(): void;
  tick(): Promise<AnthropicTickResult>;
  admit?(): LifecycleResult;
};

/** Injectable seams keep the loop testable without a process table, network, or Keychain. */
export interface AutoDependencies {
  env?: NodeJS.ProcessEnv;
  home?: string;
  config?: QlbConfig;
  now?: () => number;
  pid?: number;
  log?: (line: string) => void;
  assertAdmitted?: typeof assertAdmitted;
  listCswapProcesses?: () => CswapProcess[];
  makeLiveBinding?: () => Promise<LiveBinding> | LiveBinding;
  makeDryBinding?: () => Promise<DryBinding> | DryBinding;
  setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  signals?: { on(signal: 'SIGTERM', listener: () => void): unknown; removeListener(signal: 'SIGTERM', listener: () => void): unknown };
  /** Resolves when an owned external resource is lost, including during a running tick. */
  stopWhen?: Promise<Error>;
  /** Synchronously observes a loss so no new or switching tick can start after it. */
  stopIf?: () => Error | undefined;
  /** The compiled modules this agent runs; defaults to this module's directory. */
  buildDir?: string;
  /** Defaults to `CODEX_SWITCH_COMMAND_ENABLED`; a test-only override, as `createCodexStageCommand` takes. */
  codexFlagEnabled?: boolean;
  /** Built at the first Codex tick, and only while the Codex flag is on. */
  makeCodexBinding?: () => Promise<CodexTickBinding> | CodexTickBinding;
  /** Test-only; defaults to `CODEX_EXIT_CUT_MS`. */
  codexExitAfterMs?: number;
  /** The Linux port site the auto command runs at; a Linux build before `m2` runs no Codex tick. In-process callers pass none. */
  linuxSite?: LinuxPortSite;
  /** The paths this agent checked against its unit's `--expect-*` flags; each loop tick records them. */
  agentPaths?: AgentPaths;
}

/** Read once at start, so a later `release install` swapping `current` cannot change what this agent reports. */
function loadedBuild(buildDir: string): AgentBuild {
  let dist = buildDir;
  try { dist = realpathSync(buildDir); } catch { /* keep the path the modules were loaded from */ }
  let sha: string | null = null;
  try {
    const stamp = JSON.parse(readBuildStamp(dist) ?? 'null') as { sha?: unknown } | null;
    if (typeof stamp?.sha === 'string') sha = stamp.sha;
  } catch { /* an unreadable stamp leaves sha null; doctor matches on dist */ }
  return { sha, dist };
}

function redactedLog(log: (line: string) => void, line: string): void {
  log(redactSecrets(line, []));
}

function decisionText(result: AnthropicTickResult): string {
  const expired = result.loginExpired?.length
    ? `; login expired: ${result.loginExpired.map((item) => `${item.accountId} (${item.expiresAt})`).join(', ')}; ${claudeReloginStep('<id>')}`
    : '';
  return `${tickDecisionText(result)}${expired}`;
}

function codexReportText(report: CodexTickReport): string {
  switch (report.scope) {
    case 'full': return report.poll.refresh ? `codex(full,refresh=${report.poll.refresh.status})` : 'codex(full)';
    case 'maintenance': return `codex(maintenance,${report.reason})`;
    case 'stopped': return `codex(stopped,${report.reason})`;
  }
}

function tickDecisionText({ decision, switchResult }: AnthropicTickResult): string {
  switch (decision.kind) {
    case 'switch':
      return switchResult && switchResult.outcome !== 'ok'
        ? `switch(${decision.targetId},${decision.reason},${switchResult.outcome},${switchResult.reason ?? 'unknown'})`
        : `switch(${decision.targetId},${decision.reason})`;
    case 'stay': return `stay(${decision.reason})`;
    case 'parked': return `parked(${decision.accountId})`;
  }
}

export function retryAfterSeconds(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

const ANTHROPIC_MODEL_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/** Fail closed to every model-scoped window when persisted scope is absent or malformed. */
export function anthropicModelScope(store: Pick<Store, 'getConfig'>): readonly string[] {
  const raw = store.getConfig('auto.anthropic.models');
  if (typeof raw !== 'string' || raw.trim() === '') return ['all'];
  const models = raw.split(',').map((model) => model.trim().toLowerCase());
  return models.length > 0 && models.every((model) => ANTHROPIC_MODEL_NAME.test(model))
    ? [...new Set(models)]
    : ['all'];
}

/** Validate the one model name accepted by the operator-facing scope command. */
export function operatorAnthropicModelScope(value: string): readonly string[] | null {
  const model = value.trim().toLowerCase();
  return ANTHROPIC_MODEL_NAME.test(model) ? [model] : null;
}

export async function productionRequest(description: HttpRequestDescription): Promise<RefreshHttpResponse & { retryAfterS?: number }> {
  const response = await sendClaudeRequest(fetch, description);
  const retryAfterS = retryAfterSeconds(response.headers.get('Retry-After'));
  return { status: response.status, body: await response.text(), ...(retryAfterS === undefined ? {} : { retryAfterS }) };
}

export function autoReconcileOwnerLiveness(
  ownLstart: string,
  realOwnerLiveness: NonNullable<import('./cc-switch').ClaudeSwitchDeps['ownerLiveness']>,
): NonNullable<import('./cc-switch').ClaudeSwitchDeps['ownerLiveness']> {
  return async (owner) => owner.pid === process.pid && owner.lstart.replace(/\s+/g, ' ') === ownLstart
    ? 'dead'
    : realOwnerLiveness(owner);
}

function productionLiveBinding(deps: Required<Pick<AutoDependencies, 'env' | 'home' | 'config' | 'now' | 'log'>>): LiveBinding {
  const store = openStore(deps.config.dbPath);
  const repository = SqliteClaudeSlotRepository.open(deps.config.dbPath);
  const paths = claudePaths({ home: deps.home, env: deps.env });
  const slots = new ClaudeSlots({
    backend: platformKeychain, repository, stashDir: join(qlbHomeDir(deps.env), '.qlb', 'unclaimed'),
    onDeadStrike: (accountId, reason) => redactedLog(deps.log, `auto: slot-dead(${accountId},${reason})`),
  });
  const warn = (message: string): void => redactedLog(deps.log, `auto: warning: ${message}`);
  const live = { backend: platformKeychain, paths, env: deps.env };
  const verdicts = new ProbeVerdictMemo();
  const pollDeps = (): AnthropicPollDeps => ({
    models: anthropicModelScope(store),
    store,
    slots,
    now: () => Math.floor(deps.now() / 1000),
    fetchActiveDeps: {
      live, env: deps.env, now: deps.now, verdicts, by: 'qlb-auto',
      postRefresh: productionRequest,
      warn,
    },
    resyncDeps: { live, env: deps.env, now: deps.now, getProfile: productionRequest, by: 'qlb-auto', warn },
    consumeDeps: { postRefresh: productionRequest, warn },
    getUsage: async (accessToken) => productionRequest(buildUsageRequest(accessToken)),
  });
  const tickDeps = (accounts: Awaited<ReturnType<typeof pollAnthropic>>): AnthropicTickDeps => ({
    store, slots, now: deps.now, accounts, models: anthropicModelScope(store),
    makeSwitchDeps: async (by) => makeProductionSwitchDeps({}, {
      stdout: () => {}, stderr: warn, env: deps.env, config: deps.config, loadConfig: () => deps.config,
      home: deps.home, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    }, store, warn, by),
  });
  return {
    store,
    close: () => { repository.close(); store.close(); },
    reconcile: async () => {
      const resources = await makeProductionSwitchDeps({}, {
        stdout: () => {}, stderr: warn, env: deps.env, config: deps.config, loadConfig: () => deps.config,
        home: deps.home, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      }, store, warn, 'qlb-auto');
      const realOwnerLiveness = resources.deps.ownerLiveness ?? provenLiveness;
      resources.deps.ownerLiveness = autoReconcileOwnerLiveness(await ownStartTime(), realOwnerLiveness);
      try { await reconcileClaudeSwitch(resources.deps); } finally { resources.close?.(); }
    },
    poll: (inject) => {
      const injected = inject !== undefined;
      return pollAnthropic({ ...pollDeps(), injectUsage5xx: injected });
    },
    tick: (accounts, inject) => {
      const injected = inject !== undefined;
      return anthropicTick({
        ...tickDeps(accounts),
        activeUsageUnknown: injected,
        injected,
        injectionDetail: inject === undefined ? undefined : injectionDetail(inject),
      });
    },
    breakerRowsDrill: async (drillAdmittedUnder) => anthropicBreakerRowsDrill({
      store, slots, now: deps.now, models: anthropicModelScope(store), drillAdmittedUnder,
    }),
  };
}

/* A deliberately small read-only Store facade. anthropicTick's dry path and the drill
 * forecast call only these readers, so this connection cannot persist state. */
export function readOnlyStore(db: DatabaseSync, dbPath: string): Store {
  const store: Pick<Store, 'dbPath' | 'getConfig' | 'hasConfig' | 'getAutoswitchSettings' | 'getActiveLogin' | 'getAllSnapshots'
    | 'listUsagePolls' | 'latestCommittedAnthropicAutoswitchAt' | 'listAnthropicAutoswitchBreakerRows'> = {
    dbPath,
    getConfig: (key) => readConfig(db, key),
    hasConfig: (key) => db.prepare('SELECT 1 FROM config WHERE key = ?').get(key) !== undefined,
    getAutoswitchSettings: () => readAutoswitchSettings(db),
    getActiveLogin: (provider) => readActiveLogin(db, provider),
    getAllSnapshots: (accountId) => readAllSnapshots(db, accountId),
    listUsagePolls: (provider) => readUsagePolls(db, provider),
    latestCommittedAnthropicAutoswitchAt: () => readLatestCommittedAnthropicAutoswitchAt(db),
    listAnthropicAutoswitchBreakerRows: () => listAnthropicAutoswitchBreakerRows(db),
  };
  return store as Store;
}

/** A dry run is read-only: a missing store is refused rather than created or reported as an open failure. */
function assertStoreExists(dbPath: string): void {
  try {
    lstatSync(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AutoAdmissionRefused('no-store');
    throw error;
  }
}

function productionDryBinding(config: QlbConfig, now: () => number): DryBinding {
  assertStoreExists(config.dbPath);
  const db = openStoreConnection(config.dbPath, true);
  const store = readOnlyStore(db, config.dbPath);
  const slots: Pick<ClaudeSlots, 'listSlots'> = { listSlots: () => readClaudeSlots(db) };
  let models: readonly string[];
  try {
    models = anthropicModelScope(store);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    close: () => db.close(),
    admit: () => assertAdmittedInConnection(db, 'auto:dry-run'),
    tick: () => anthropicTick({ store, slots: slots as ClaudeSlots, now, models, dryRun: true, recordedLoginExpiry: true }),
  };
}

/**
 * Runs the Anthropic binding and, while the Codex flag is on, starts the Codex tick after it. The Codex tick runs on its own:
 * the Anthropic passes keep their interval whatever it does, and a pass that finds one still running starts none. Per-tick
 * failures are logged and retried; a Codex failure never reaches the Anthropic tick.
 */
export async function runAuto(options: RunAutoOptions = {}, dependencies: AutoDependencies = {}): Promise<AutoRunResult> {
  if (options.inject !== undefined && (!options.once || options.dryRun)) {
    throw new AutoAdmissionRefused('fault-injection-requires-live-once');
  }
  const env = dependencies.env ?? process.env;
  const home = dependencies.home ?? qlbHomeDir(env);
  const config = dependencies.config ?? resolveConfig({ env, home });
  const now = dependencies.now ?? Date.now;
  const pid = dependencies.pid ?? process.pid;
  const log = dependencies.log ?? ((line: string) => console.error(line));
  const result: AutoRunResult = { ticks: 0, decisions: [], executed: [] };
  const codexFlagEnabled = dependencies.codexFlagEnabled ?? CODEX_SWITCH_COMMAND_ENABLED;

  if (options.dryRun) {
    const binding = await (dependencies.makeDryBinding?.() ?? productionDryBinding(config, now));
    try {
      const admissionStore = { dbPath: config.dbPath } as Store;
      const admission = dependencies.assertAdmitted
        ? dependencies.assertAdmitted(admissionStore, 'auto:dry-run')
        : binding.admit?.() ?? assertAdmitted(admissionStore, 'auto:dry-run');
      if (!admission.ok) throw new AutoAdmissionRefused(admission.code ?? 'not-admitted');
      const tick = await binding.tick();
      result.ticks = 1;
      result.decisions.push(tick.decision);
      redactedLog(log, `auto: ${decisionText(tick)}`);
      if (codexFlagEnabled) redactedLog(log, 'auto: codex skipped (dry-run)');
      return result;
    } finally { binding.close(); }
  }

  const build = loadedBuild(dependencies.buildDir ?? __dirname);
  const binding = await (dependencies.makeLiveBinding?.() ?? productionLiveBinding({ env, home, config, now, log }));
  const codexStageRefusal = dependencies.linuxSite === undefined ? null : linuxPortRefusal(dependencies.linuxSite, 'm2');
  if (codexFlagEnabled && codexStageRefusal !== null) redactedLog(log, `auto: codex refused: ${codexStageRefusal}`);
  // A fault-injection run is an Anthropic drill: it does no Codex work.
  const codexTickEnabled = codexFlagEnabled && options.inject === undefined && codexStageRefusal === null;
  const codexStop = new AbortController();
  const codexExit = new AbortController();
  let codexExitTimer: ReturnType<typeof setTimeout> | undefined;
  let codexExitAt: number | undefined;
  // By the clock as well: a synchronous step keeps the cut's timer from running, and a check after it must still see the cut.
  const codexExitDue = (): boolean => codexExit.signal.aborted || (codexExitAt !== undefined && performance.now() >= codexExitAt);
  let stopping = false;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeSleep: (() => void) | undefined;
  const clearSleep = dependencies.clearTimeout ?? globalThis.clearTimeout;
  const onTerm = (): void => {
    stopping = true;
    if (codexTickEnabled && codexExitTimer === undefined) {
      codexStop.abort('stopping');
      // Real time, whatever the loop's sleep uses: the cut must come before launchd's SIGKILL. The timer keeps the
      // process alive while a tick still runs; `finally` clears it once the tick has ended.
      const cutMs = dependencies.codexExitAfterMs ?? CODEX_EXIT_CUT_MS;
      codexExitAt = performance.now() + cutMs;
      codexExitTimer = globalThis.setTimeout(() => codexExit.abort('exit'), cutMs);
    }
    if (sleepTimer !== undefined) {
      clearSleep(sleepTimer);
      sleepTimer = undefined;
      wakeSleep?.();
      wakeSleep = undefined;
    }
  };
  let stopError: Error | undefined;
  // SIGTERM or a lost lease stops the loop, and no further step starts after either.
  const stopRequested = (): boolean => {
    const error = dependencies.stopIf?.();
    if (error !== undefined) {
      stopError ??= error;
      onTerm();
    }
    return stopping;
  };
  dependencies.stopWhen?.then((error) => {
    stopError ??= error;
    onTerm();
  });
  const recordTick = (): void => {
    const at = now();
    binding.store.setConfig('auto.heartbeatAt', String(at));
    if (options.once) return;
    agentTicksWritten += 1;
    binding.store.setConfig(AGENT_TICK_KEY, agentTickValue(pid, agentTicksWritten, at, build, dependencies.agentPaths));
  };
  let codex: CodexTickBinding | undefined;
  let codexInFlight: Promise<void> | undefined;
  const runCodexTick = async (cswapAlive: boolean): Promise<void> => {
    try {
      codex ??= await (dependencies.makeCodexBinding?.()
        ?? productionCodexTickBinding({ env, config }, { now, flagEnabled: codexFlagEnabled }));
      const report = await codex.tick({ cswapAlive, cancel: { stop: codexStop.signal, exit: codexExit.signal, exitDue: codexExitDue } });
      redactedLog(log, `auto: ${codexReportText(report)}`);
    } catch (error) {
      redactedLog(log, `auto: codex tick error: ${redactError(error, [])}`);
    }
  };
  const startCodexTick = (cswapAlive: boolean): void => {
    if (codexInFlight !== undefined) {
      redactedLog(log, 'auto: codex skipped (previous tick still running)');
      return;
    }
    codexInFlight = runCodexTick(cswapAlive).finally(() => { codexInFlight = undefined; });
  };
  const signals = dependencies.signals ?? process;
  signals.on('SIGTERM', onTerm);
  try {
    // Let an already-resolved stop promise run before the first loop iteration.
    await Promise.resolve();
    do {
      if (stopRequested()) break;
      // Until the check below runs, a C-swap process counts as alive.
      let cswapAlive = true;
      try {
        const admission = (dependencies.assertAdmitted ?? assertAdmitted)(binding.store as Store, 'switch:auto');
        if (!admission.ok) throw new AutoAdmissionRefused(admission.code ?? 'not-admitted');
        if (!options.once && admission.row !== undefined && drillActive(admission.row)) {
          throw new AutoAdmissionRefused('drill-active');
        }
        const breakerRowsDrill = options.inject?.kind === 'breaker-rows';
        if (breakerRowsDrill && existsSync(claudeSwitchJournalPath({ home, env }))) {
          throw new AutoAdmissionRefused('claude-switch-journal-present');
        }
        try { cswapAlive = resolveCswapCheck(dependencies.listCswapProcesses, env)().length > 0; } catch { cswapAlive = true; }
        if (breakerRowsDrill) {
          // This branch is deliberately before C-swap reconciliation, polling,
          // and heartbeat writes. A journal means reconciliation might mutate.
          if (cswapAlive) throw new AutoAdmissionRefused('cswap-alive');
          if (!binding.breakerRowsDrill) throw new Error('breaker drill binding unavailable');
          const tick = await binding.breakerRowsDrill(drillAttemptId(admission.row));
          if (tick.drillChanged) throw new AutoAdmissionRefused('drill-changed');
          if (tick.decision.kind !== 'stay' || tick.decision.reason !== 'breaker') {
            throw new AutoAdmissionRefused('drill-breaker-not-reached');
          }
          result.ticks = 1;
          result.decisions = [tick.decision];
          redactedLog(log, `auto: ${decisionText(tick)}`);
        } else {
          const usageInjection = options.inject?.kind === 'usage-5xx' ? options.inject : undefined;
          if (cswapAlive) {
            recordTick();
            result.ticks += 1;
            redactedLog(log, 'auto: stay(cswap-alive)');
          } else {
            await binding.reconcile();
            if (stopRequested()) break;
            const accounts = await binding.poll(usageInjection);
            // This is the final point before a tick that can switch credentials.
            if (stopRequested()) break;
            const tick = await binding.tick(accounts, usageInjection);
            recordTick();
            result.ticks += 1;
            result.decisions = [tick.decision];
            if (tick.switchResult?.outcome === 'ok') result.executed.push(tick.switchResult.to);
            redactedLog(log, `auto: ${decisionText(tick)}`);
          }
        }
      } catch (error) {
        // Bounded check: a thrown proxy must not hang or crash the tick (TC-14).
        if (isInstanceOf(error, AutoAdmissionRefused)) throw error;
        redactedLog(log, `auto: tick error: ${redactError(error, [])}`);
      }
      const startCodex = codexTickEnabled && !stopRequested();
      if (options.once) {
        // A single pass has no next pass to keep on time.
        if (startCodex) {
          startCodexTick(cswapAlive);
          await codexInFlight;
        }
        break;
      }
      if (stopping) break;
      await new Promise<void>((resolve) => {
        wakeSleep = resolve;
        sleepTimer = (dependencies.setTimeout ?? globalThis.setTimeout)(() => {
          sleepTimer = undefined;
          wakeSleep = undefined;
          resolve();
        }, INTERVAL_MS) as ReturnType<typeof setTimeout>;
        // The next pass is armed first: nothing the Codex tick does, its store open included, runs before it.
        if (startCodex) startCodexTick(cswapAlive);
      });
    } while (!stopping);
    if (stopError !== undefined) throw stopError;
    return result;
  } finally {
    // Leaving for any reason stops the Codex tick at its next check; its store closes only once it has ended. SIGTERM
    // stays handled until then, so a second one still arms the exit cut rather than killing a tick that holds locks.
    codexStop.abort('stopping');
    await codexInFlight;
    signals.removeListener('SIGTERM', onTerm);
    globalThis.clearTimeout(codexExitTimer);
    try {
      codex?.close();
    } catch (error) {
      redactedLog(log, `auto: codex close error: ${redactError(error, [])}`);
    } finally {
      binding.close();
    }
  }
}
