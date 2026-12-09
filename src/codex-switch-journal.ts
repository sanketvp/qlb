import type { CodexIdentity } from './codex-auth';
import type { CodexProcess } from './codex-sessions';
import { fsyncDirIfSupported } from './fsutil';
import {
  isSwitchAttemptId, isSwitchDecisionTrigger, switchJournalStore,
  type HeldSwitchJournalOwner, type SwitchDecisionTrigger, type SwitchJournalOptions, type SwitchJournalRead,
} from './switch-journal';

export const CODEX_SWITCH_JOURNAL_STALENESS_MS = 5 * 60_000;
export const CODEX_SWITCH_JOURNAL_TIMEOUT_MS = 10_000;

/** Credential-free durable record for an unfinished Codex publication. */
export interface CodexSwitchJournal {
  v: 2;
  attemptId: string;
  from: string;
  to: string;
  target: { identity: CodexIdentity; fingerprint: string };
  adoptingTarget: string[];
  trigger: string;
  decision: { leftHeadroom: number | null; leftRecoveryAtMs: number | null; leftTrigger: SwitchDecisionTrigger | null } | null;
  openSessions: CodexProcess[];
  outgoing: { sha256: string; inode: number };
  publishedAt: number;
  owner: { pid: number; lstart: string; state: 'active' | 'released' };
  unresolved?: { reason: string; involvedAccounts: string[] | '*'; since: number };
  /** The auth.json this publication writes (`codexAuthFileIdentity`); absent on journals written before it existed. */
  watchedAuth?: string;
}

export type CodexSwitchJournalRead = SwitchJournalRead<CodexSwitchJournal>;

export interface CodexSwitchJournalOptions extends SwitchJournalOptions {
  now?: () => number;
}

export type HeldCodexSwitchJournalOwner = HeldSwitchJournalOwner<'openai-codex'>;

/** Attempts currently being executed by this Node process, keyed by attempt id. */
export const executingCodexAttempts = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonEmptyString(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function finiteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
export function isCodexProcess(value: unknown): value is CodexProcess {
  return isRecord(value) && Number.isSafeInteger(value.pid) && (value.pid as number) > 0
    && nonEmptyString(value.lstart) && nonEmptyString(value.host);
}

/** Parse only the v2 credential-free shape; old or partial records fail closed. */
function parseCodexSwitchJournal(value: unknown): CodexSwitchJournal | null {
  if (!isRecord(value) || value.v !== 2 || !isSwitchAttemptId(value.attemptId)
    || !nonEmptyString(value.from) || !nonEmptyString(value.to) || !nonEmptyString(value.trigger)
    || !isRecord(value.target) || !isRecord(value.target.identity)
    || !nonEmptyString(value.target.identity.chatgpt_user_id) || !nonEmptyString(value.target.identity.account_id)
    || !nonEmptyString(value.target.fingerprint) || !Array.isArray(value.adoptingTarget)
    || !value.adoptingTarget.every(nonEmptyString) || !Array.isArray(value.openSessions)
    || !value.openSessions.every(isCodexProcess) || !isRecord(value.outgoing)
    || !nonEmptyString(value.outgoing.sha256) || !Number.isSafeInteger(value.outgoing.inode)
    || !finiteNumber(value.publishedAt) || !isRecord(value.owner)
    || !Number.isSafeInteger(value.owner.pid) || (value.owner.pid as number) <= 0
    || !nonEmptyString(value.owner.lstart)
    || (value.owner.state !== 'active' && value.owner.state !== 'released')) return null;
  let decision: CodexSwitchJournal['decision'];
  if (value.decision === null) decision = null;
  else if (isRecord(value.decision)
    && (value.decision.leftHeadroom === null || finiteNumber(value.decision.leftHeadroom))
    && (value.decision.leftRecoveryAtMs === null || finiteNumber(value.decision.leftRecoveryAtMs))
    && (value.decision.leftTrigger === null || isSwitchDecisionTrigger(value.decision.leftTrigger))) {
    decision = { leftHeadroom: value.decision.leftHeadroom as number | null,
      leftRecoveryAtMs: value.decision.leftRecoveryAtMs as number | null,
      leftTrigger: value.decision.leftTrigger };
  } else return null;
  let unresolved: CodexSwitchJournal['unresolved'];
  if (value.unresolved !== undefined) {
    if (!isRecord(value.unresolved) || !nonEmptyString(value.unresolved.reason) || !finiteNumber(value.unresolved.since)
      || (value.unresolved.involvedAccounts !== '*' && (!Array.isArray(value.unresolved.involvedAccounts)
        || !value.unresolved.involvedAccounts.every(nonEmptyString)))) return null;
    unresolved = { reason: value.unresolved.reason,
      involvedAccounts: value.unresolved.involvedAccounts === '*' ? '*' : [...value.unresolved.involvedAccounts],
      since: value.unresolved.since };
  }
  return { v: 2, attemptId: value.attemptId, from: value.from, to: value.to,
    target: { identity: { chatgpt_user_id: value.target.identity.chatgpt_user_id, account_id: value.target.identity.account_id }, fingerprint: value.target.fingerprint },
    adoptingTarget: [...value.adoptingTarget], trigger: value.trigger, decision,
    openSessions: value.openSessions.map(({ pid, lstart, host }) => ({ pid, lstart, host })),
    outgoing: { sha256: value.outgoing.sha256, inode: value.outgoing.inode as number }, publishedAt: value.publishedAt,
    owner: { pid: value.owner.pid as number, lstart: value.owner.lstart, state: value.owner.state },
    ...(unresolved === undefined ? {} : { unresolved }),
    // A missing or malformed identity binds the watch to no file, which fails closed.
    ...(nonEmptyString(value.watchedAuth) ? { watchedAuth: value.watchedAuth } : {}) };
}

const store = switchJournalStore<'openai-codex', CodexSwitchJournal, CodexSwitchJournalOptions>({
  provider: 'openai-codex', file: 'switch-openai-codex.json', label: 'Codex switch journal', parse: parseCodexSwitchJournal,
  ownerLock: { timeoutMs: CODEX_SWITCH_JOURNAL_TIMEOUT_MS, stalenessMs: CODEX_SWITCH_JOURNAL_STALENESS_MS },
});

export const codexSwitchJournalDir = store.dir;
export const codexSwitchJournalPath = store.path;
export const codexSwitchJournalOwnerLockPath = store.ownerLockPath;

export function readCodexSwitchJournal(options: CodexSwitchJournalOptions = {}): CodexSwitchJournalRead {
  return store.read(options);
}

/** The attempt's own write: atomic mode-0600 bytes plus a dir fsync, and registers the attempt as executing. */
export function writeCodexSwitchJournal(journal: CodexSwitchJournal, options: CodexSwitchJournalOptions = {}): void {
  store.persist(journal, options);
  executingCodexAttempts.add(journal.attemptId);
}

/** Call in an attempt's finally block after its conditional release attempt. */
export function finishCodexSwitchAttempt(attemptId: string): void { executingCodexAttempts.delete(attemptId); }

export async function withCodexSwitchJournalOwner<T>(options: CodexSwitchJournalOptions, fn: (held: HeldCodexSwitchJournalOwner) => Promise<T> | T): Promise<T> {
  return store.withOwner(options, fn);
}

function unionAccounts(oldAccounts: string[] | '*', accounts: string[] | '*'): string[] | '*' {
  return oldAccounts === '*' || accounts === '*' ? '*' : [...new Set([...oldAccounts, ...accounts])].sort();
}

function ownedJournal(held: HeldCodexSwitchJournalOwner, attemptId: string, options: CodexSwitchJournalOptions, journalDir = held.journalDir) {
  const resolved = { ...options, journalDir };
  store.assertOwner(held, resolved);
  const current = store.read(resolved);
  return current.state === 'ok' && current.journal.attemptId === attemptId ? { journal: current.journal, resolved } : null;
}

/** Conditional append-only unresolved fence update; deleted/replaced journals are untouched. */
export function markCodexSwitchJournalUnresolved(held: HeldCodexSwitchJournalOwner, attemptId: string, reason: string, involvedAccounts: string[] | '*', options: CodexSwitchJournalOptions = {}): boolean {
  const owned = ownedJournal(held, attemptId, options);
  if (!owned) return false;
  const previous = owned.journal.unresolved;
  store.persist({ ...owned.journal, unresolved: { reason: previous?.reason === 'target-changed' ? 'target-changed' : reason,
    involvedAccounts: unionAccounts(previous?.involvedAccounts ?? [], involvedAccounts),
    since: previous?.since ?? (options.now ?? Date.now)() } }, owned.resolved);
  return true;
}

/** Conditional append-only target-adoption attribution; never recreates a removed journal. */
export function markCodexSwitchJournalAdoptingTarget(held: HeldCodexSwitchJournalOwner, attemptId: string, fingerprint: string, options: CodexSwitchJournalOptions = {}): boolean {
  const owned = ownedJournal(held, attemptId, options);
  if (!owned) return false;
  store.persist({ ...owned.journal, adoptingTarget: [...owned.journal.adoptingTarget, fingerprint] }, owned.resolved);
  return true;
}

/** Conditional deletion prevents recovery of one attempt deleting a successor's journal. */
export function deleteCodexSwitchJournalIf(journalDir: string, attemptId: string, held: HeldCodexSwitchJournalOwner, options: CodexSwitchJournalOptions = {}): boolean {
  const owned = ownedJournal(held, attemptId, options, journalDir);
  if (!owned || !store.unlink(owned.resolved)) return false;
  store.fsync(owned.resolved, fsyncDirIfSupported);
  return true;
}

/** Conditional release under a held owner lock: change only a matching journal's owner.state. */
export function releaseCodexSwitchJournalHeld(held: HeldCodexSwitchJournalOwner, attemptId: string, options: CodexSwitchJournalOptions = {}): boolean {
  const owned = ownedJournal(held, attemptId, options);
  if (!owned) return false;
  store.persist({ ...owned.journal, owner: { ...owned.journal.owner, state: 'released' } }, owned.resolved);
  return true;
}

/** When the owner lock was lost: re-acquire a ten-second owner lease, then release conditionally. */
export async function releaseCodexSwitchJournal(attemptId: string, options: CodexSwitchJournalOptions = {}): Promise<boolean> {
  return withCodexSwitchJournalOwner({ ...options, ownerLockTimeoutMs: CODEX_SWITCH_JOURNAL_TIMEOUT_MS },
    (held) => releaseCodexSwitchJournalHeld(held, attemptId, options));
}
