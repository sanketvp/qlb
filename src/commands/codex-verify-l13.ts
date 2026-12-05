/**
 * `qlb codex verify-l13`: the owner's attended C9 rehearsal (plan v2 §3.3, slice CX7). `--status` reads; `--begin`
 * and `--mark-message` write the attempt under the Codex switch lock. Every decision is `l13Step` from
 * `src/codex-l13.ts`; this file gathers its inputs and reports its answer. It sends no refresh and switches nothing.
 */

import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';

import { ClaudeCodeLockTimeout, type CodexAuthLockOptions } from '../cc-locks';
import {
  accessExpiry, accessIssuedAt, codexFingerprint, codexIdentity, codexNextRefreshAt, lastRefreshAt, readCodexAuthStable,
  type CodexAuthDocument,
} from '../codex-auth';
import {
  beginRefusal, L13_BEGIN_WINDOW_MS, l13Step, type L13BeginSnapshot, type L13Evidence, type L13Outcome, type L13PiGrant,
  type L13SessionCandidate, type L13StepResult,
} from '../codex-l13';
import {
  L13StateUnreadable, readL13StatusFacts, withL13Transaction, type L13PaneSession, type L13StatusStoreFacts, type L13Stored,
  type L13Transaction,
} from '../codex-l13-store';
import { codexSessionEvidence, installedCodexVersion, type CodexSessionEvidence } from '../codex-session-refusal';
import {
  holderSets, inspectCodexProcess, installedCodexBinary, list, processLstart, readCodexSessionBinding, readCodexSwitchHistory,
  renewers, startTime, type CodexProcess, type CodexProcessFacts, type CodexSessionExpectation,
} from '../codex-sessions';
import { CODEX_SWITCH_COMMAND_ENABLED, withCodexSwitchLocks } from '../codex-switch';
import { codexSwitchJournalDir } from '../codex-switch-journal';
import { resolveCodexAuthPath } from '../config';
import { assertAdmitted } from '../lifecycle';
import type { CommandContext, CommandDefinition } from '../registry';
import { openReadOnlyStore, openStore, openStoreConnection } from '../store';
import { fingerprintPiCredential, piSharesAttemptGrant, readPiCredentialStable } from './codex-pi-sharing';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MIN_LIFETIME_MS = 20 * MINUTE_MS;
const PANE_DEADLINE_MS = 8 * DAY_MS;

export interface VerifyL13Deps {
  now: () => number;
  flagEnabled: boolean;
  newAttemptId: () => string;
  journalDir: string;
  listProcesses: () => Promise<CodexProcess[]>;
  processLstart: (pid: number) => Promise<string | null>;
  inspectProcess: (pid: number) => Promise<CodexProcessFacts>;
  /** The installed Codex executable, resolved to a real path. */
  codexBinary: string | null;
  /** Holds the Codex switch and auth locks; `assertHeld` throws if either was lost. */
  withLock: <T>(dbPath: string, fn: (assertHeld: () => void) => Promise<T>) => Promise<T>;
}

type Parsed =
  | { action: 'status'; json: boolean }
  | { action: 'begin'; restart: boolean }
  | { action: 'mark-message' }
  | { action: 'watch' }
  | { action: 'complete'; preSwitch: boolean };

function parse(args: string[]): Parsed | null {
  const [action, ...rest] = args;
  const only = (...allowed: string[]): boolean => rest.length <= allowed.length && rest.every((arg, index) => arg === allowed[index]);
  switch (action) {
    case '--status':
      return only('--json') ? { action: 'status', json: rest.length === 1 } : null;
    case '--begin':
      return only('--restart') ? { action: 'begin', restart: rest.length === 1 } : null;
    case '--mark-message':
      return rest.length === 0 ? { action: 'mark-message' } : null;
    case '--watch':
      return rest.length === 0 ? { action: 'watch' } : null;
    case '--complete':
      return only('--pre-switch') ? { action: 'complete', preSwitch: rest.length === 1 } : null;
    default:
      return null;
  }
}

const USAGE = 'usage: qlb codex verify-l13 --status [--json] | --begin [--restart] | --mark-message | --watch | --complete [--pre-switch]';

const iso = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown');

/** D28: which procedure the live token allows, read from its lifetime, `last_refresh` and A's spend hold. */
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
  /** A, when its current grant is spend-held. */
  spendHeldA: string | null;
  freshASession: boolean;
}

/** D28 rev 5.1: adopt a stashed successor with 0 POSTs, else log A in again; QLB never resends the held token. */
const spendHeldRecovery = (a: string): string[] => [`qlb codex refresh ${a} --force`, `qlb codex add --replace ${a}`];

export function l13Procedure(input: L13ProcedureInput): L13Procedure {
  const { now, exp, iat, lastRefresh } = input;
  if (input.spendHeldA !== null) return { name: 'spend-held', recovery: spendHeldRecovery(input.spendHeldA) };
  if (iat !== null && exp - iat < MIN_LIFETIME_MS) return { name: 'unreachable' };
  if (lastRefresh === null || lastRefresh > now || now > exp - L13_BEGIN_WINDOW_MS.min) return { name: 'next-cycle' };
  const paneDeadline = lastRefresh + PANE_DEADLINE_MS;
  if (paneDeadline > exp - L13_BEGIN_WINDOW_MS.max) return { name: 'short' };
  if (now <= paneDeadline) return { name: 'long', paneDeadline };
  return input.freshASession ? { name: 'blackout', paneDeadline } : { name: 'next-cycle' };
}

const PROCEDURE_STEPS: Record<L13Procedure['name'], string> = {
  short: 'make A live, start one fresh codex --no-daemon session on A in pane 1, then run --begin in the window',
  long: 'start pane 1 (codex --no-daemon) on A before the pane deadline, use Codex only on B until the window, then --begin',
  blackout: 'send nothing in pane 1 and do not start a Codex session on A until the window; then --begin',
  'next-cycle': 'this token cannot be used: let A refresh once, run qlb codex import-active, then check --status again',
  unreachable: 'the access-token lifetime is under 20 minutes; stop and record it',
  'spend-held': 'run the recovery commands in order until one admits A, then check --status again',
};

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

function realOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

interface BeginOsFacts {
  live: CodexAuthDocument | null;
  pi: PiRead;
  processes: CodexProcess[];
  /** The identities each listed process may hold, from QLB's switch history. */
  holders: Map<number, string[]>;
  facts: Map<number, CodexProcessFacts>;
}

async function readBeginOsFacts(ctx: CommandContext, deps: VerifyL13Deps, dbPath: string): Promise<BeginOsFacts> {
  const authPath = resolveCodexAuthPath(ctx.env, ctx.config);
  const read = await readCodexAuthStable(authPath);
  const live = read.status === 'ok' ? read.doc : null;
  const liveIdentity = live === null ? null : codexIdentity(live);
  const processes = await deps.listProcesses();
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
  return { live, pi: readPi(ctx.config.piAuthJsonPath), processes, holders, facts };
}

function beginSnapshot(os: BeginOsFacts, tx: L13Transaction, deps: VerifyL13Deps, expected: CodexSessionExpectation, now: number): L13BeginSnapshot {
  const store = tx.beginFacts();
  const chainA = store.chains.find((chain) => chain.accountId === store.activeLogin)?.lineages ?? [];
  const sessions: L13SessionCandidate[] = os.processes.map((process) => {
    const facts = os.facts.get(process.pid);
    return {
      pid: process.pid,
      holders: os.holders.get(process.pid) ?? [],
      startedAt: startTime(process.lstart),
      binding: facts === undefined ? 'unknown' : readCodexSessionBinding(facts, expected),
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

/** The open attempt's evidence, or an empty record when there is none to restart. */
function restartEvidence(tx: L13Transaction, now: number): L13Evidence {
  return tx.evidence(tx.stored.state.attempt?.beginAt ?? now);
}

async function underLock(
  ctx: CommandContext,
  deps: VerifyL13Deps,
  verb: string,
  run: (dbPath: string, assertHeld: () => void) => Promise<number>,
): Promise<number> {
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
    // Nothing was written: the lock was never held, or the attempt keys could not be read.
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

/** Writes a step that changed state; `stale` and `id-reused` write nothing. */
function commitStep(tx: L13Transaction, step: L13StepResult, aSession: L13PaneSession | null, verb: string, ctx: CommandContext): number | null {
  if (step.state === tx.stored.state) return null;
  const applied = tx.apply(step.state, aSession);
  if (applied === 'applied') return null;
  ctx.stderr(`codex verify-l13 ${verb} refused: ${applied === 'id-reused' ? 'attempt-id-reused' : 'attempt-changed'}`);
  return 3;
}

function expectation(ctx: CommandContext, deps: VerifyL13Deps): CodexSessionExpectation {
  return { codexBinary: deps.codexBinary, codexHome: realOrSelf(dirname(resolveCodexAuthPath(ctx.env, ctx.config))) };
}

async function begin(restart: boolean, ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const verb = '--begin';
  return underLock(ctx, deps, verb, async (dbPath, assertHeld) => {
    const os = await readBeginOsFacts(ctx, deps, dbPath);
    const now = deps.now();
    return withL13Transaction(dbPath, deps.journalDir, assertHeld, (tx) => {
      const snapshot = beginSnapshot(os, tx, deps, expectation(ctx, deps), now);
      const attemptId = deps.newAttemptId();
      const step = l13Step(tx.stored.state, { kind: 'begin', attemptId, restart, snapshot, evidence: restartEvidence(tx, now) });
      // An admitted begin leaves exactly one listed process that may hold A: pane 1.
      const a = step.state.attempt?.id === attemptId ? step.state.attempt.aSlot : null;
      const pane = a === null ? undefined : os.processes.find((process) => os.holders.get(process.pid)?.includes(a));
      const facts = pane === undefined ? undefined : os.facts.get(pane.pid);
      const aSession = pane === undefined ? null : { pid: pane.pid, lstart: pane.lstart, exe: facts?.exe ?? null, codexHome: facts?.codexHome ?? null };
      const refusal = commitStep(tx, step, aSession, verb, ctx);
      if (refusal !== null) return refusal;
      const { outcome } = step;
      if (outcome.class === 'refused' && outcome.code === 'a-sessions-many') {
        const answer = beginRefusal(snapshot);
        ctx.stderr(`codex verify-l13 ${verb} refused: a-sessions-many (pids ${answer !== null && 'pids' in answer ? answer.pids.join(', ') : 'unknown'})`);
        return 3;
      }
      if (outcome.class === 'refused' && outcome.code === 'a-spend-held' && snapshot.activeLogin !== null) {
        ctx.stderr(`codex verify-l13 ${verb} refused: a-spend-held; recover with: ${spendHeldRecovery(snapshot.activeLogin).join(', then ')}`);
        return 3;
      }
      if (aSession !== null) ctx.stdout(`C9 attempt ${attemptId} begun: A ${a}, pane 1 pid ${aSession.pid}`);
      return exitFor(outcome, verb, { out: ctx.stdout, err: ctx.stderr });
    });
  });
}

async function markMessage(ctx: CommandContext, deps: VerifyL13Deps): Promise<number> {
  const verb = '--mark-message';
  return underLock(ctx, deps, verb, async (dbPath, assertHeld) => {
    const db = openStoreConnection(dbPath, true);
    let seen: L13Stored;
    try {
      seen = readL13StatusFacts(db).stored;
    } finally {
      db.close();
    }
    const attempt = seen.state.attempt;
    if (attempt === null) return exitFor({ class: 'inert' }, verb, { out: ctx.stdout, err: ctx.stderr });
    const lstart = seen.aSession === null ? null : await deps.processLstart(seen.aSession.pid);
    const sessionGone = seen.aSession === null || lstart !== seen.aSession.lstart;
    const now = deps.now();
    return withL13Transaction(dbPath, deps.journalDir, assertHeld, (tx) => {
      const step = l13Step(tx.stored.state, { kind: 'mark', attemptId: attempt.id, now, sessionGone, evidence: tx.evidence(attempt.beginAt) });
      const refusal = commitStep(tx, step, null, verb, ctx);
      if (refusal !== null) return refusal;
      if (step.outcome.class === 'ok') ctx.stdout(`C9 attempt ${attempt.id}: message marked after A's expiry at ${iso(now)}`);
      return exitFor(step.outcome, verb, { out: ctx.stdout, err: ctx.stderr });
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
  session: { observation: 'unobserved'; evidence: CodexSessionEvidence };
  next: string;
}

function nextStep(stored: L13Stored, procedure: L13Procedure | null): string {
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
      return procedure === null ? 'the live Codex login could not be read; check auth.json' : PROCEDURE_STEPS[procedure.name];
  }
}

async function freshSessionFor(a: string | null, grantAt: number, deps: VerifyL13Deps, dbPath: string): Promise<boolean> {
  if (a === null) return false;
  const history = readCodexSwitchHistory(dbPath, { journalDir: deps.journalDir });
  return renewers(a, await deps.listProcesses(), history.rows, history.observations)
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
  const procedure = live === null || exp === null ? null : l13Procedure({
    now, exp, iat, lastRefresh,
    spendHeldA: facts.aSpendHeld ? facts.a : null,
    freshASession: await freshSessionFor(facts.a, facts.aGrantAt, deps, dbPath),
  });
  const attempt = stored.state.attempt;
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
    procedure: procedure === null ? null : { ...procedure, steps: PROCEDURE_STEPS[procedure.name] },
    session: { observation: 'unobserved', evidence: codexSessionEvidence(installedCodexVersion(deps.codexBinary)) },
    next: nextStep(stored, procedure),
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
      : `live login: ${report.live.identity ?? 'unknown'}${report.live.adopted ? '' : ' (a-not-adopted: run qlb codex import-active)'}; access token expires ${report.live.exp}, issued ${report.live.iat}, lifetime ${report.live.lifetimeMinutes ?? 'unknown'} min; last_refresh ${report.live.lastRefresh}; Codex refreshes it on use from ${report.live.nextRefreshAt}`,
    ...(report.live === null ? [] : [`--begin window: ${report.live.window.opens} to ${report.live.window.closes}`]),
    report.procedure === null ? 'procedure: unavailable' : `procedure: ${report.procedure.name}${'paneDeadline' in report.procedure ? ` (pane deadline ${iso(report.procedure.paneDeadline)})` : ''}`,
    ...(report.procedure?.name === 'spend-held' ? report.procedure.recovery.map((command, index) => `  ${index + 1}. ${command}`) : []),
    `session observation: unobserved; Codex session evidence ${report.session.evidence.status} (${report.session.evidence.gaps.join(', ')})`,
    `next: ${report.next}`,
  ];
  for (const line of lines) ctx.stdout(line);
  return 0;
}

export function createCodexVerifyL13Command(overrides: Partial<VerifyL13Deps> = {}): CommandDefinition {
  return {
    name: 'codex verify-l13',
    async execute(args: string[], ctx: CommandContext): Promise<number> {
      const parsed = parse(args);
      if (parsed === null) {
        ctx.stderr(USAGE);
        return 2;
      }
      const deps: VerifyL13Deps = {
        now: Date.now,
        flagEnabled: CODEX_SWITCH_COMMAND_ENABLED,
        newAttemptId: () => randomBytes(16).toString('hex'),
        journalDir: codexSwitchJournalDir({ env: ctx.env }),
        listProcesses: () => list(),
        processLstart: (pid) => processLstart(pid),
        inspectProcess: (pid) => inspectCodexProcess(pid),
        codexBinary: installedCodexBinary(ctx.env.PATH),
        withLock: (dbPath, fn) => withCodexSwitchLocks({ dbPath, authLockOptions: { env: ctx.env } satisfies CodexAuthLockOptions }, fn),
        ...overrides,
      };
      switch (parsed.action) {
        case 'status':
          return status(parsed.json, ctx, deps);
        case 'begin':
          // As for the switch command, a dark build refuses before opening the store.
          if (!deps.flagEnabled) {
            ctx.stderr('codex verify-l13 --begin refused: flag-off');
            return 3;
          }
          return begin(parsed.restart, ctx, deps);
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
