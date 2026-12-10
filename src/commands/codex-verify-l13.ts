import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { ClaudeCodeLockTimeout } from '../cc-locks';
import {
  accessExpiry, accessIssuedAt, codexFingerprint, codexIdentity, codexNextRefreshAt, lastRefreshAt, readCodexAuthStable,
  type CodexAuthDocument,
} from '../codex-auth';
import {
  beginRefusal, L13_BEGIN_WINDOW_MS, l13Step, launchRefusal, type L13BeginSnapshot, type L13Evidence, type L13LaunchAnswer, type L13Outcome,
  type L13PiGrant, type L13SessionCandidate, type L13StepResult,
} from '../codex-l13';
import {
  closeL13Launch, L13StateUnreadable, readL13Launch, readL13StatusFacts, recordL13Launch, withL13Transaction, type L13BeginStoreFacts,
  type L13PaneSession, type L13StatusStoreFacts, type L13Stored, type L13Transaction,
} from '../codex-l13-store';
import { codexSessionEvidence, installedCodexVersion, type CodexSessionEvidence } from '../codex-session-refusal';
import {
  CodexProcessesUnread, codexHomeIdentity, codexProcessesUnread, codexPaneEnv, holderSets, inspectCodexProcess, installedCodexBinary, launchedHome, launchLiveness, list,
  readCodexSessionBinding, readCodexSwitchHistory, recordedLiveness, renewers, sightProcess, startTime, trustedCodexBinary, type CodexPaneLaunch, type CodexProcess,
  type CodexProcessFacts, type CodexSessionExpectation, type LaunchSighting, type Liveness, type ProcessSighting,
} from '../codex-sessions';
import { codexSwitchBinding } from '../codex-switch-binding';
import { parseVerifyL13Args } from '../codex-verify-l13-args';
import { resolveCodexAuthPath } from '../config';
import { assertAdmitted } from '../lifecycle';
import { readPiCredentialStable } from '../pi-codex-auth';
import type { CommandContext, CommandDefinition } from '../registry';
import { openReadOnlyStore, openStore, openStoreConnection } from '../store';
import { fingerprintPiCredential, piSharesAttemptGrant } from './codex-pi-sharing';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MIN_LIFETIME_MS = 20 * MINUTE_MS;
const PANE_DEADLINE_MS = 8 * DAY_MS;
const PANE_STOP_WAIT_MS = 5_000;

export interface VerifyL13Deps {
  now: () => number;
  flagEnabled: boolean;
  newAttemptId: () => string;
  journalDir: string;
  listProcesses: () => Promise<CodexProcess[]>;
  /** Why this host reads no Codex process (Linux before stage `m2`), or null when `listProcesses` reads them. */
  processesUnread: () => CodexProcessesUnread | null;
  sightProcess: (pid: number) => Promise<ProcessSighting>;
  liveness: (recorded: Pick<CodexProcess, 'pid' | 'lstart'>) => Promise<Liveness>;
  inspectProcess: (pid: number) => Promise<CodexProcessFacts>;
  codexBinary: string | null;
  withLock: <T>(dbPath: string, fn: (assertHeld: () => void) => Promise<T>) => Promise<T>;
  /** Starts pane 1's Codex in this terminal. */
  spawnPane: (binary: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** How long `--launch` waits for a SIGKILLed pane 1 to exit before it stops waiting and leaves the locks. */
  paneStopWaitMs: number;
}

const USAGE = 'usage: qlb codex verify-l13 --status [--json] | --launch | --begin [--restart] | --mark-message | --watch | --complete [--pre-switch]';

const iso = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown');

export type L13Procedure =
  | { name: 'spend-held'; recovery: string[] }
  | { name: 'unreachable' }
  | { name: 'next-cycle' }
  | { name: 'short' }
  | { name: 'long' | 'blackout'; paneDeadline: number };

export interface L13ProcedureInput {
  now: number;
  exp: number;
  iat: number | null;
  lastRefresh: number | null;
  spendHeldA: string | null;
  freshASession: boolean;
}

const spendHeldRecovery = (a: string): string[] => [`qlb codex refresh ${a} --force`, `qlb codex add --replace ${a}`];

export function l13Procedure(input: L13ProcedureInput): L13Procedure {
  const { now, exp, iat, lastRefresh } = input;
  if (input.spendHeldA !== null) return { name: 'spend-held', recovery: spendHeldRecovery(input.spendHeldA) };
  if (iat !== null && exp - iat < MIN_LIFETIME_MS) return { name: 'unreachable' };
  if (lastRefresh === null || lastRefresh > now || now > exp - L13_BEGIN_WINDOW_MS.min) return { name: 'next-cycle' };
  const paneDeadline = lastRefresh + PANE_DEADLINE_MS;
  if (paneDeadline > exp - L13_BEGIN_WINDOW_MS.max) return { name: 'short' };
  if (now < paneDeadline) return { name: 'long', paneDeadline };
  return input.freshASession ? { name: 'blackout', paneDeadline } : { name: 'next-cycle' };
}

/** Whether pane 1 is the live child an open launch row names, on the Codex home QLB watches; unknown while `ps` cannot tell. */
export type L13PaneBinding = 'launch-required' | 'bound' | 'gone' | 'unknown';

const BINDING_UNKNOWN = 'ps could not read pane 1 or the qlb that launched it; run --status again';

const NEXT_CYCLE = 'let A refresh once, run qlb codex import-active, then check --status again';
const IDLE_UNTIL_WINDOW = 'send nothing in it; until the window use Codex only on B, switch back to A at least 16 minutes before the window closes, '
  + 'then run --begin';

const PROCEDURE_STEPS: Record<L13Procedure['name'], string | Record<'bound' | 'unbound', string>> = {
  short: {
    bound: 'pane 1 is bound: run --begin in the window',
    unbound: 'with A live and no other Codex session on A, start pane 1 with qlb codex verify-l13 --launch, then run --begin in the window',
  },
  long: {
    bound: `pane 1 is bound: ${IDLE_UNTIL_WINDOW}`,
    unbound: `start pane 1 with qlb codex verify-l13 --launch before the pane deadline and ${IDLE_UNTIL_WINDOW}`,
  },
  blackout: {
    bound: `pane 1 is bound: ${IDLE_UNTIL_WINDOW}`,
    unbound: `pane 1 is not bound and the pane deadline has passed, so a new Codex session would refresh A and this token's window cannot be used: ${NEXT_CYCLE}`,
  },
  'next-cycle': `this token cannot be used: ${NEXT_CYCLE}`,
  unreachable: 'the access-token lifetime is under 20 minutes; stop and record it',
  'spend-held': 'run the recovery commands in order until one admits A, then check --status again',
};

/**
 * The steps for `procedure`. `sessionUnread` is set only for a `next-cycle` that a read session list could have made
 * `blackout` (Linux before stage `m2`), so those steps name the stage instead.
 */
function stepsFor(procedure: L13Procedure, binding: L13PaneBinding, unread: CodexProcessesUnread | null, sessionUnread: CodexProcessesUnread | null): string {
  if (sessionUnread !== null) {
    return `whether a Codex session on A started after its grant is not read on Linux before stage m2 (${sessionUnread.refusal}); run --status again once the stage opens`;
  }
  const steps = PROCEDURE_STEPS[procedure.name];
  if (typeof steps === 'string') return steps;
  if (binding !== 'unknown') return steps[binding === 'bound' ? 'bound' : 'unbound'];
  return unread === null ? BINDING_UNKNOWN : `pane 1 is not read on Linux before stage m2 (${unread.refusal}); run --status again once the stage opens`;
}

interface Reporter {
  out(line: string): void;
  err(line: string): void;
}

function exitFor(outcome: L13Outcome, verb: string, report: Reporter): number {
  switch (outcome.class) {
    case 'ok':
      return 0;
    case 'finding':
      report.out(`FINDING ${outcome.code}`);
      return 1;
    case 'proof-gap':
      report.out(`PROOF-GAP ${outcome.code}`);
      return 1;
    case 'refused':
      report.err(`codex verify-l13 ${verb} refused: ${outcome.code}`);
      return 3;
    case 'not-ready':
      report.err(`codex verify-l13 ${verb} not ready: ${outcome.code}`);
      return 3;
    default:
      report.err(`codex verify-l13 ${verb} refused: no-attempt`);
      return 3;
  }
}

type PiRead = { kind: 'none' } | { kind: 'grant'; fp: string } | { kind: 'unreadable' };

function readPi(path: string): PiRead {
  try {
    const credential = readPiCredentialStable(path);
    return credential === null ? { kind: 'none' } : { kind: 'grant', fp: fingerprintPiCredential(credential) };
  } catch {
    return { kind: 'unreadable' };
  }
}

function piGrantAtBegin(pi: PiRead, chainA: readonly string[]): L13PiGrant {
  if (pi.kind === 'unreadable') return 'unknown';
  return pi.kind === 'grant' && piSharesAttemptGrant(pi.fp, chainA, []) ? 'shares' : 'separate';
}

/**
 * The `auth.json` QLB watches, resolved once: the real path of its directory, which Codex reads as `$CODEX_HOME/auth.json`,
 * that directory's identity, and the file read through that real path.
 */
interface WatchedHome {
  home: string;
  homeId: string;
  authPath: string;
}

function resolveWatchedHome(ctx: CommandContext): WatchedHome | null {
  const configured = resolveCodexAuthPath(ctx.env, ctx.config);
  if (basename(configured) !== 'auth.json') return null;
  let home: string;
  try {
    home = realpathSync.native(dirname(configured));
  } catch {
    return null;
  }
  const homeId = codexHomeIdentity(home);
  return homeId === null ? null : { home, homeId, authPath: join(home, 'auth.json') };
}

function watchedCodexHome(ctx: CommandContext): string | null {
  return resolveWatchedHome(ctx)?.home ?? null;
}

function readLaunchAt(dbPath: string): CodexPaneLaunch | null {
  const db = openStoreConnection(dbPath, true);
  try {
    return readL13Launch(db);
  } finally {
    db.close();
  }
}

/** Pane 1 and the `qlb` that launched it, each read now against its launch-row start; null unless a launch row is open. */
async function sightLaunch(launch: CodexPaneLaunch | null, deps: VerifyL13Deps): Promise<LaunchSighting | null> {
  if (launch === null || launch.endedAt !== null) return null;
  const pane = await deps.liveness(launch);
  const supervisor = await deps.liveness({ pid: launch.parentPid, lstart: launch.parentLstart });
  return { pane, supervisor };
}

/** The retryable refusal for a launch whose processes could not be read, which therefore neither binds nor closes; null when it can tell. */
function unreadLaunch(seen: LaunchSighting | null): string | null {
  if (seen === null || launchLiveness(seen) !== 'unknown') return null;
  return seen.supervisor === 'unknown' ? 'supervisor-unreadable' : 'pane-unreadable';
}

interface BeginOsFacts {
  live: CodexAuthDocument | null;
  pi: PiRead;
  processes: CodexProcess[];
  holders: Map<number, string[]>;
  facts: Map<number, CodexProcessFacts>;
  seen: LaunchSighting | null;
}

async function readBeginOsFacts(ctx: CommandContext, deps: VerifyL13Deps, dbPath: string, authPath: string): Promise<BeginOsFacts> {
  const processes = await deps.listProcesses();
  const read = await readCodexAuthStable(authPath);
  const live = read.status === 'ok' ? read.doc : null;
  const liveIdentity = live === null ? null : codexIdentity(live);
  const history = readCodexSwitchHistory(dbPath, { journalDir: deps.journalDir });
  const identities = [...new Set([
    ...holderSets(history.rows, history.observations).flatMap((set) => set.identities),
    ...(liveIdentity === null ? [] : [liveIdentity]),
  ])];
  const holders = new Map(processes.map((process) => [process.pid,
    identities.filter((identity) => renewers(identity, [process], history.rows, history.observations).length > 0)]));
  const facts = new Map<number, CodexProcessFacts>();
  for (const process of processes) {
    if (liveIdentity !== null && holders.get(process.pid)?.includes(liveIdentity)) facts.set(process.pid, await deps.inspectProcess(process.pid));
  }
  return { live, pi: readPi(ctx.config.piAuthJsonPath), processes, holders, facts, seen: await sightLaunch(readLaunchAt(dbPath), deps) };
}

function beginSnapshot(os: BeginOsFacts, store: L13BeginStoreFacts, deps: VerifyL13Deps, expected: CodexSessionExpectation, now: number): L13BeginSnapshot {
  const chainA = store.chains.find((chain) => chain.accountId === store.activeLogin)?.lineages ?? [];
  const sessions: L13SessionCandidate[] = os.processes.map((process) => {
    const facts = os.facts.get(process.pid);
    return {
      pid: process.pid,
      holders: os.holders.get(process.pid) ?? [],
      startedAt: startTime(process.lstart),
      binding: facts === undefined ? 'unknown'
        : readCodexSessionBinding({ ...facts, codexHome: launchedHome(store.launch, process, expected.codexHome, os.seen) }, expected),
    };
  });
  return {
    now,
    flagEnabled: deps.flagEnabled,
    stopLatched: store.stopLatched,
    liveIdentity: os.live === null ? null : codexIdentity(os.live),
    activeLogin: store.activeLogin,
    liveFp: os.live === null ? null : codexFingerprint(os.live),
    aSlotFp: store.aSlotFp,
    watchOpen: store.watchOpen,
    fenceSet: store.fenceSet,
    aJwtExp: os.live === null ? Number.NaN : accessExpiry(os.live) ?? Number.NaN,
    aGrantAt: store.aGrantAt,
    aSpendHeld: store.aSpendHeld,
    sessions,
    pi: piGrantAtBegin(os.pi, chainA),
  };
}

function restartEvidence(tx: L13Transaction, now: number): L13Evidence {
  return tx.evidence(tx.stored.state.attempt?.beginAt ?? now);
}

async function underLock<T>(
  ctx: CommandContext,
  deps: VerifyL13Deps,
  verb: string,
  run: (dbPath: string, assertHeld: () => void) => Promise<T | number>,
): Promise<T | number> {
  const store = openStore(ctx.config.dbPath);
  try {
    return await deps.withLock(store.dbPath, async (assertHeld) => {
      const admission = assertAdmitted(store, 'verify-l13');
      if (!admission.ok) {
        ctx.stderr(`codex verify-l13 ${verb} refused: ${admission.code ?? 'not-admitted'}`);
        return 3;
      }
      return run(store.dbPath, assertHeld);
    });
  } catch (error) {
    if (error instanceof ClaudeCodeLockTimeout) {
      ctx.stderr(`codex verify-l13 ${verb} refused: codex-lock-busy`);
      return 3;
    }
    if (error instanceof L13StateUnreadable) {
      ctx.stderr(`codex verify-l13 ${verb} refused: attempt-unreadable`);
      return 3;
    }
    throw error;
  } finally {
    store.close();
  }
}

function commitStep(tx: L13Transaction, step: L13StepResult, aSession: L13PaneSession | null, verb: string, report: Reporter): number | null {
  if (step.state === tx.stored.state) return null;
  const applied = tx.apply(step.state, aSession);
  if (applied === 'applied') return null;
  report.err(`codex verify-l13 ${verb} refused: ${applied === 'id-reused' ? 'attempt-id-reused' : 'attempt-changed'}`);
  return 3;
}

function inAttemptTransaction(
  ctx: CommandContext,
  deps: VerifyL13Deps,
  dbPath: string,
  assertHeld: () => void,
  fn: (tx: L13Transaction, report: Reporter) => number,
): number {
  const lines: Array<{ stderr: boolean; line: string }> = [];
  const report: Reporter = { out: (line) => lines.push({ stderr: false, line }), err: (line) => lines.push({ stderr: true, line }) };
  const exit = withL13Transaction(dbPath, deps.journalDir, assertHeld, (tx) => fn(tx, report));
  for (const { stderr, line } of lines) (stderr ? ctx.stderr : ctx.stdout)(line);
  return exit;
}

function expectation(deps: VerifyL13Deps, watched: WatchedHome | null): CodexSessionExpectation {
  return { codexBinary: deps.codexBinary, codexHome: watched?.home ?? null };
}

function refusalText(answer: L13LaunchAnswer, a: string | null): string {
  if (answer.code === 'a-sessions-many') return `a-sessions-many (pids ${answer.pids.join(', ')})`;
  if (answer.code === 'a-spend-held' && a !== null) return `a-spend-held; recover with: ${spendHeldRecovery(a).join(', then ')}`;
  return answer.code;
}

interface LaunchedPane {
  dbPath: string;
  launch: CodexPaneLaunch;
  exited: Promise<void>;
}

/** SIGKILLs pane 1 and waits at most `waitMs` for its exit; false when it has still not exited, and QLB then stops waiting on it. */
async function stopPane(child: ChildProcess, exited: Promise<void>, waitMs: number): Promise<boolean> {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  let timer: NodeJS.Timeout | undefined;
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (!stopped) child.unref();
  return stopped;
}

const stuckPane = (pid: number, waitMs: number): string => `launch-failed (pid ${pid} did not exit within ${waitMs} ms of SIGKILL)`;

function refuseLaunch(ctx: CommandContext, code: string): number {
  ctx.stderr(`codex verify-l13 --launch refused: ${code}`);
  return 3;
}

/**
 * Starts pane 1's Codex under the switch lock once A's grant passes `--begin`'s checks, and records it by the identity
 * its parent saw. Codex then runs in this terminal; when it exits, its launch row closes.
 */
async function launch(ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const binary = trustedCodexBinary(deps.codexBinary);
  if (binary === null) return refuseLaunch(ctx, 'codex-untrusted');
  // Codex owns Ctrl-C in pane 1. Ignoring it from before the spawn also keeps an interrupt from stopping QLB while it holds the locks.
  const ignoreInterrupt = (): void => {};
  process.on('SIGINT', ignoreInterrupt);
  try {
    return await launchUnderLock(ctx, deps, binary);
  } finally {
    process.off('SIGINT', ignoreInterrupt);
  }
}

async function launchUnderLock(ctx: CommandContext, deps: VerifyL13Deps, binary: string): Promise<number> {
  const started = await underLock<LaunchedPane>(ctx, deps, '--launch', async (dbPath, assertHeld) => {
    // Resolved once, under the locks: A's grant is read from this home, the child gets exactly this path, and the
    // directory's identity is checked again just before the spawn.
    const watched = resolveWatchedHome(ctx);
    if (watched === null) return refuseLaunch(ctx, 'codex-home-unresolved');
    const os = await readBeginOsFacts(ctx, deps, dbPath, watched.authPath);
    const now = deps.now();
    const answer = withL13Transaction(dbPath, deps.journalDir, assertHeld, (tx) => {
      const store = tx.beginFacts();
      const refusal = launchRefusal(tx.stored.state, beginSnapshot(os, store, deps, expectation(deps, watched), now));
      return refusal === null ? null : refusalText(refusal, store.activeLogin);
    });
    if (answer !== null) return refuseLaunch(ctx, answer);
    const self = await deps.sightProcess(process.pid);
    if (self.state !== 'running') return refuseLaunch(ctx, 'launch-unverified');
    ctx.stdout(`launching pane 1: codex --no-daemon on the Codex home QLB watches. This terminal is pane 1 until Codex exits; run --begin from another terminal`);
    if (codexHomeIdentity(watched.home) !== watched.homeId) return refuseLaunch(ctx, 'codex-home-changed');
    let child: ChildProcess;
    let exited: Promise<void>;
    try {
      child = deps.spawnPane(binary, ['--no-daemon'], codexPaneEnv(ctx.env, watched.home));
      exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch {
      return refuseLaunch(ctx, 'launch-failed');
    }
    const pid = child.pid!;
    const sighted = await deps.sightProcess(pid);
    // A pid is reused only after its parent reaps it, and Node sets exitCode or signalCode as it reaps.
    if (child.exitCode !== null || child.signalCode !== null) return refuseLaunch(ctx, 'launch-exited');
    if (sighted.state !== 'running') {
      const stopped = await stopPane(child, exited, deps.paneStopWaitMs);
      return refuseLaunch(ctx, stopped ? 'launch-unverified' : stuckPane(pid, deps.paneStopWaitMs));
    }
    const record: CodexPaneLaunch = {
      pid, lstart: sighted.lstart, exe: binary, codexHome: watched.home, homeId: watched.homeId, parentPid: process.pid, parentLstart: self.lstart,
      launchedAt: deps.now(), endedAt: null,
    };
    try {
      recordL13Launch(dbPath, assertHeld, record);
    } catch (error) {
      if (!await stopPane(child, exited, deps.paneStopWaitMs)) refuseLaunch(ctx, stuckPane(pid, deps.paneStopWaitMs));
      throw error;
    }
    return { dbPath, launch: record, exited };
  });
  if (typeof started === 'number') return started;
  await started.exited;
  const closed = closeL13Launch(started.dbPath, started.launch, deps.now());
  ctx.stdout(`pane 1 (pid ${started.launch.pid}) exited; ${closed ? 'its launch binding is closed' : 'a later --launch replaced its launch binding'}`);
  return 0;
}

async function begin(restart: boolean, ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const verb = '--begin';
  return underLock(ctx, deps, verb, async (dbPath, assertHeld) => {
    const watched = resolveWatchedHome(ctx);
    const os = await readBeginOsFacts(ctx, deps, dbPath, watched?.authPath ?? resolveCodexAuthPath(ctx.env, ctx.config));
    const unread = unreadLaunch(os.seen);
    if (unread !== null) {
      ctx.stderr(`codex verify-l13 ${verb} refused: ${unread}`);
      return 3;
    }
    const now = deps.now();
    return inAttemptTransaction(ctx, deps, dbPath, assertHeld, (tx, report) => {
      const store = tx.beginFacts();
      const expected = expectation(deps, watched);
      const snapshot = beginSnapshot(os, store, deps, expected, now);
      const attemptId = deps.newAttemptId();
      const step = l13Step(tx.stored.state, { kind: 'begin', attemptId, restart, snapshot, evidence: restartEvidence(tx, now) });
      const a = step.state.attempt?.id === attemptId ? step.state.attempt.aSlot : null;
      const pane = a === null ? undefined : os.processes.find((process) => os.holders.get(process.pid)?.includes(a));
      const aSession = pane === undefined ? null : {
        pid: pane.pid, lstart: pane.lstart, exe: os.facts.get(pane.pid)?.exe ?? null,
        codexHome: launchedHome(store.launch, pane, expected.codexHome, os.seen),
      };
      const refusal = commitStep(tx, step, aSession, verb, report);
      if (refusal !== null) return refusal;
      const { outcome } = step;
      if (outcome.class === 'refused' && outcome.code === 'a-sessions-many') {
        const answer = beginRefusal(snapshot);
        report.err(`codex verify-l13 ${verb} refused: a-sessions-many (pids ${answer !== null && 'pids' in answer ? answer.pids.join(', ') : 'unknown'})`);
        return 3;
      }
      if (outcome.class === 'refused' && outcome.code === 'a-spend-held' && snapshot.activeLogin !== null) {
        report.err(`codex verify-l13 ${verb} refused: a-spend-held; recover with: ${spendHeldRecovery(snapshot.activeLogin).join(', then ')}`);
        return 3;
      }
      if (aSession !== null) report.out(`C9 attempt ${attemptId} begun: A ${a}, pane 1 pid ${aSession.pid}`);
      return exitFor(outcome, verb, report);
    });
  });
}

async function markMessage(ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const verb = '--mark-message';
  return underLock(ctx, deps, verb, async (dbPath, assertHeld) => {
    const db = openStoreConnection(dbPath, true);
    let seen: L13StatusStoreFacts;
    try {
      seen = readL13StatusFacts(db);
    } finally {
      db.close();
    }
    const { aSession } = seen.stored;
    const attempt = seen.stored.state.attempt;
    if (attempt === null) return exitFor({ class: 'inert' }, verb, { out: ctx.stdout, err: ctx.stderr });
    const sighted = await sightLaunch(seen.launch, deps);
    const unread = unreadLaunch(sighted);
    if (unread !== null) {
      ctx.stderr(`codex verify-l13 ${verb} refused: ${unread}`);
      return 3;
    }
    const sessionGone = aSession === null || launchedHome(seen.launch, aSession, watchedCodexHome(ctx), sighted) === null;
    const now = deps.now();
    return inAttemptTransaction(ctx, deps, dbPath, assertHeld, (tx, report) => {
      const step = l13Step(tx.stored.state, { kind: 'mark', attemptId: attempt.id, now, sessionGone, evidence: tx.evidence(attempt.beginAt) });
      const refusal = commitStep(tx, step, null, verb, report);
      if (refusal !== null) return refusal;
      if (step.outcome.class === 'ok') report.out(`C9 attempt ${attempt.id}: message marked after A's expiry at ${iso(now)}`);
      return exitFor(step.outcome, verb, report);
    });
  });
}

interface StatusReport {
  attempt: null | {
    id: string; phase: string; beginAt: string; a: string; aJwtExp: string; sessionBinding: string; panePid: number | null;
  };
  lastClose: string | null;
  finding: string | null;
  receipt: string | null;
  live: null | {
    identity: string | null; adopted: boolean; exp: string; iat: string; lifetimeMinutes: number | null; lastRefresh: string;
    nextRefreshAt: string; window: { opens: string; closes: string };
  };
  procedure: (L13Procedure & { steps: string }) | null;
  binding: L13PaneBinding;
  launch: null | { pid: number; launchedAt: string; endedAt: string | null };
  session: { observation: 'unobserved'; evidence: CodexSessionEvidence };
  next: string;
  /** Present only when the Codex process list was not read (Linux before stage m2). */
  processList?: 'unreadable';
}

function nextStep(stored: L13Stored, steps: string | null): string {
  const { state } = stored;
  if (state.verifiedAt !== null) return 'the C9 receipt is recorded; nothing to do';
  if (state.finding !== null) return 'a finding is recorded; go back to dark (runbook "Back to dark")';
  switch (state.attempt?.phase) {
    case 'begun':
      return 'switch to B, wait until A expires, send one message in pane 1, then run --mark-message';
    case 'message-marked':
      return 'wait 60 s after the mark, then run --complete --pre-switch';
    case 'sent':
    case 'refreshed':
      return 'switch back to A, wait for its watch, then run --complete';
    default:
      return steps ?? 'the live Codex login could not be read; check auth.json';
  }
}

async function paneBinding(launch: CodexPaneLaunch | null, ctx: CommandContext, deps: VerifyL13Deps): Promise<L13PaneBinding> {
  if (launch === null) return 'launch-required';
  const seen = await sightLaunch(launch, deps);
  if (unreadLaunch(seen) !== null) return 'unknown';
  return launchedHome(launch, launch, watchedCodexHome(ctx), seen) !== null ? 'bound' : 'gone';
}

function bindingLine(binding: L13PaneBinding, launch: StatusReport['launch'], unread: CodexProcessesUnread | null): string {
  if (launch === null) return 'pane binding: launch-required; start pane 1 with qlb codex verify-l13 --launch';
  if (binding === 'unknown' && unread !== null) return `pane binding: unknown (pane 1 pid ${launch.pid} is not read: ${unread.message})`;
  if (binding === 'unknown') return `pane binding: unknown (ps could not read pane 1 pid ${launch.pid} or the qlb that launched it); run --status again`;
  return binding === 'bound'
    ? `pane binding: bound (pane 1 pid ${launch.pid}, launched ${launch.launchedAt})`
    : `pane binding: gone (pane 1 pid ${launch.pid} exited, the qlb that launched it stopped, or its Codex home is no longer the one QLB watches); `
      + 'start a new pane 1 with --launch';
}

/** Whether a Codex session of `identity` started after its grant. */
async function freshSessionFor(identity: string | null, grantAt: number, deps: VerifyL13Deps, dbPath: string): Promise<boolean> {
  if (identity === null) return false;
  const history = readCodexSwitchHistory(dbPath, { journalDir: deps.journalDir });
  const processes = await deps.listProcesses();
  return renewers(identity, processes, history.rows, history.observations)
    .some((process) => { const started = startTime(process.lstart); return started !== null && started > grantAt; });
}

async function status(json: boolean, ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const dbPath = ctx.config.dbPath;
  const refuse = (reason: string): number => {
    if (json) ctx.stdout(JSON.stringify({ ok: false, reason }));
    else ctx.stderr(`codex verify-l13 --status refused: ${reason}`);
    return 3;
  };
  const opened = openReadOnlyStore(dbPath);
  if (!('db' in opened)) return refuse(opened.reason);
  const read = await readCodexAuthStable(resolveCodexAuthPath(ctx.env, ctx.config));
  const live = read.status === 'ok' ? read.doc : null;
  let facts: L13StatusStoreFacts;
  try {
    facts = readL13StatusFacts(opened.db, live === null ? null : codexIdentity(live));
  } catch (error) {
    if (error instanceof L13StateUnreadable) return refuse('attempt-unreadable');
    throw error;
  } finally {
    opened.db.close();
  }
  const now = deps.now();
  const { stored } = facts;
  const exp = live === null ? null : accessExpiry(live);
  const iat = live === null ? null : accessIssuedAt(live);
  const lastRefresh = live === null ? null : lastRefreshAt(live);
  // Decided with or without a live login, so every report names an unread list; only a list that was read shows a fresh session.
  const unread = deps.processesUnread();
  const fresh = unread !== null || live === null || exp === null ? false : await freshSessionFor(facts.liveIdentity, facts.liveGrantAt, deps, dbPath);
  const input = live === null || exp === null ? null : { now, exp, iat, lastRefresh, spendHeldA: facts.aSpendHeld ? facts.a : null, freshASession: fresh };
  const procedure = input === null ? null : l13Procedure(input);
  // An unread list counts as no fresh session; a next-cycle that one would have made blackout rests on that list.
  const sessionUnread = unread !== null && input !== null && procedure?.name === 'next-cycle'
    && l13Procedure({ ...input, freshASession: true }).name === 'blackout' ? unread : null;
  const attempt = stored.state.attempt;
  const binding = await paneBinding(facts.launch, ctx, deps);
  const described = procedure === null ? null : { ...procedure, steps: stepsFor(procedure, binding, unread, sessionUnread) };
  const report: StatusReport = {
    attempt: attempt === null ? null : {
      id: attempt.id, phase: attempt.phase, beginAt: iso(attempt.beginAt), a: attempt.aSlot, aJwtExp: iso(attempt.aJwtExp),
      sessionBinding: attempt.aSessionBinding, panePid: stored.aSession?.pid ?? null,
    },
    lastClose: stored.state.closes.at(-1) === undefined ? null : `${stored.state.closes.at(-1)!.class} ${stored.state.closes.at(-1)!.code}`,
    finding: stored.state.finding?.code ?? null,
    receipt: stored.state.verifiedAt === null ? null : iso(stored.state.verifiedAt),
    live: live === null ? null : {
      identity: codexIdentity(live),
      adopted: codexFingerprint(live) === facts.slotFps.get(codexIdentity(live) ?? ''),
      exp: iso(exp ?? Number.NaN),
      iat: iso(iat ?? Number.NaN),
      lifetimeMinutes: exp === null || iat === null ? null : Math.floor((exp - iat) / MINUTE_MS),
      lastRefresh: iso(lastRefresh ?? Number.NaN),
      nextRefreshAt: iso(codexNextRefreshAt(live, now)),
      window: { opens: iso((exp ?? Number.NaN) - L13_BEGIN_WINDOW_MS.max), closes: iso((exp ?? Number.NaN) - L13_BEGIN_WINDOW_MS.min) },
    },
    procedure: described,
    binding,
    launch: facts.launch === null ? null : {
      pid: facts.launch.pid, launchedAt: iso(facts.launch.launchedAt), endedAt: facts.launch.endedAt === null ? null : iso(facts.launch.endedAt),
    },
    session: { observation: 'unobserved', evidence: codexSessionEvidence(installedCodexVersion(deps.codexBinary)) },
    next: nextStep(stored, described?.steps ?? null),
    ...(unread === null ? {} : { processList: 'unreadable' as const }),
  };
  if (json) {
    ctx.stdout(JSON.stringify(report));
    return 0;
  }
  const lines = [
    `attempt: ${report.attempt === null ? 'none' : `${report.attempt.id} ${report.attempt.phase} (A ${report.attempt.a}, began ${report.attempt.beginAt}, A expires ${report.attempt.aJwtExp}, pane 1 pid ${report.attempt.panePid ?? 'unknown'}, session ${report.attempt.sessionBinding})`}`,
    `last close: ${report.lastClose ?? 'none'}`,
    `finding: ${report.finding ?? 'none'}`,
    `receipt: ${report.receipt ?? 'none'}`,
    report.live === null
      ? `live login: unreadable (${read.status})`
      : `live login: ${report.live.identity ?? 'unknown'}${report.live.adopted ? '' : ' (a-not-adopted: run qlb codex import-active)'}; access token expires ${report.live.exp}, issued ${report.live.iat}, lifetime ${report.live.lifetimeMinutes ?? 'unknown'} min; last_refresh ${report.live.lastRefresh}; Codex may refresh it on use from ${report.live.nextRefreshAt}`,
    ...(report.live === null ? [] : [`--begin window: ${report.live.window.opens} to ${report.live.window.closes}`]),
    bindingLine(report.binding, report.launch, unread),
    ...(unread === null ? [] : [`process list: unreadable (${unread.message})`]),
    report.procedure === null ? 'procedure: unavailable' : `procedure: ${report.procedure.name}${'paneDeadline' in report.procedure ? ` (pane deadline ${iso(report.procedure.paneDeadline)})` : ''}`,
    ...(report.procedure?.name === 'spend-held' ? report.procedure.recovery.map((command, index) => `  ${index + 1}. ${command}`) : []),
    `session observation: unobserved; Codex session evidence ${report.session.evidence.status} (${report.session.evidence.gaps.join(', ')})`,
    `next: ${report.next}`,
  ];
  for (const line of lines) ctx.stdout(line);
  return 0;
}

/** The production deps; the clock, the flag, the journal directory and the locks come from the Codex switch binding. */
export function productionVerifyL13Deps(ctx: CommandContext): VerifyL13Deps {
  const binding = codexSwitchBinding(ctx);
  return {
    now: binding.now,
    flagEnabled: binding.flagEnabled,
    newAttemptId: () => randomBytes(16).toString('hex'),
    journalDir: binding.journalDir,
    listProcesses: () => list(),
    processesUnread: () => codexProcessesUnread(),
    sightProcess: (pid) => sightProcess(pid),
    liveness: (recorded) => recordedLiveness(recorded),
    inspectProcess: (pid) => inspectCodexProcess(pid),
    codexBinary: installedCodexBinary(ctx.env.PATH),
    withLock: binding.withLocks,
    spawnPane: (binary, args, env) => spawn(binary, [...args], { stdio: 'inherit', env }),
    paneStopWaitMs: PANE_STOP_WAIT_MS,
  };
}

export function createCodexVerifyL13Command(overrides: Partial<VerifyL13Deps> = {}): CommandDefinition {
  return {
    name: 'codex verify-l13',
    async execute(args: string[], ctx: CommandContext): Promise<number> {
      const parsed = parseVerifyL13Args(args);
      if (parsed === null) {
        ctx.stderr(USAGE);
        return 2;
      }
      const deps: VerifyL13Deps = { ...productionVerifyL13Deps(ctx), ...overrides };
      switch (parsed.action) {
        case 'status':
          return status(parsed.json, ctx, deps);
        case 'launch':
        case 'begin':
          if (!deps.flagEnabled) {
            ctx.stderr(`codex verify-l13 --${parsed.action} refused: flag-off`);
            return 3;
          }
          return parsed.action === 'launch' ? launch(ctx, deps) : begin(parsed.restart, ctx, deps);
        case 'mark-message':
          return markMessage(ctx, deps);
        default:
          ctx.stderr(`codex verify-l13 --${parsed.action} refused: not-implemented`);
          return 3;
      }
    },
  };
}

const command = createCodexVerifyL13Command();
export default command;
