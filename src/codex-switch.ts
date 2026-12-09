import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { accessExpiry, codexAuthFileSha256, codexAuthFileText, codexFingerprint, codexIdentity, isMalformedCodexSlot, writeCodexAuthAtomic, type CodexAuthDocument, type CodexAuthStableWithStatResult, type CodexIdentity } from './codex-auth';
import { codexL13ReceiptAt } from './codex-l13-receipt';
import { attributeLiveDocument, type AttributeLiveDocumentInput, type CodexAttributionResult, type CodexAttributionStore } from './codex-attribution';
import { ClaudeCodeLockTimeout, CodexAuthLockCompromised, ProperLockfileCompromised, withCodexAuthLock, type CodexAuthLockOptions } from './cc-locks';
import { codexSlotReadFailure, codexSpendHeld, consumeCodexSlot, hasCodexSlotIdentity, withCodexConsumeThenSwitchLocks, withCodexSwitchLock, type CodexConsumeOptions, type CodexConsumeResult, type CodexSlotReadFailure } from './codex-consume';
import { fsyncDirSync, publishTarget } from './fsutil';
import { CODEX_SWITCH_COMMAND_ENABLED } from './codex-flag';
import { admitCodexAction, deriveLatch, type AdmissionRefusal } from './codex-stage';
import { readBuildStamp, recordCodexStop, sweepCodexStops, toStageLog, type CodexStopContext } from './codex-stop';
import { codexFirstSwitchCheck } from './checks/codex-first-switch';
import { codexSlotsCheck } from './checks/codex-slots';
import { lifecyclePhase } from './lifecycle-read';
import {
  codexIdentityParts,
  holderSets,
  parseCodexRecoveryFence,
  readCodexSwitchHistory,
  renewers,
  startTime,
  type CodexProcess,
} from './codex-sessions';
import { ownStartTime, provenLiveness, type ProcessLiveness } from './process-sighting';
import { CODEX_SWITCH_JOURNAL_STALENESS_MS, type CodexSwitchJournal, type CodexSwitchJournalOptions, type HeldCodexSwitchJournalOwner, codexSwitchJournalOwnerLockPath, deleteCodexSwitchJournalIf, executingCodexAttempts, finishCodexSwitchAttempt, isCodexProcess, markCodexSwitchJournalAdoptingTarget, markCodexSwitchJournalUnresolved, readCodexSwitchJournal, releaseCodexSwitchJournal, releaseCodexSwitchJournalHeld, withCodexSwitchJournalOwner, writeCodexSwitchJournal } from './codex-switch-journal';
import { type SwitchDecisionTrigger } from './switch-journal';
import type { CswapProcess } from './cswap-processes';
import { CodexStashUnverifiable, type CodexSlots } from './codex-slots';
import { isCredentialNotFound } from './credential-backends';
import type { KeychainBackend } from './keychain';
import type { CodexStageEvent, CodexWatchVerdict, Store } from './store';

const PROVIDER = 'openai-codex';

/** Dark-launch gate, defined in `codex-flag.ts`; C8 flips it only alongside its background watch consumer. */
export { CODEX_SWITCH_COMMAND_ENABLED };

export type CodexSwitchPreflightResult =
  | { kind: 'go' }
  | { kind: 'refused'; reason: 'codex-logged-out' | 'codex-auth-unreadable'; write: false };

export type CodexSwitchPreconditionReason =
  | 'cswap-process-alive'
  | 'cswap-process-check-failed'
  | 'target-missing'
  | 'target-dead'
  | 'target-pending-adopt'
  | 'target-spend-held'
  | 'codex-l13-unverified';

export type CodexSwitchPreconditionsResult =
  | { kind: 'go' }
  | { kind: 'refused'; reason: CodexSwitchPreconditionReason };

/** All external effects are injected; the production caller binds readLive to auth.json. */
type CodexObservationSlots = Pick<CodexSlots, 'readSlot' | 'ensureUnclaimedStash'>;
type CodexObservationKeychain = Pick<KeychainBackend, 'getSync' | 'setSync' | 'deleteSync'>;

type TargetSlotValidation =
  | { state: 'available'; document: CodexAuthDocument; matchesHead: boolean; matchesIdentity: boolean }
  | { state: 'unavailable' };

/** Read B fresh and establish that its Keychain document still backs B's recorded identity and head. */
function readValidatedTargetSlot(slots: Pick<CodexSlots, 'readSlot'>, accountId: string, expectedFingerprint: string): TargetSlotValidation {
  try {
    const slot = slots.readSlot(accountId, { fresh: true });
    return { state: 'available', document: slot.document,
      matchesHead: slot.fingerprint === expectedFingerprint, matchesIdentity: codexIdentity(slot.document) === accountId };
  } catch (error) {
    if (isCredentialNotFound(error) || isMalformedCodexSlot(error)) return { state: 'unavailable' };
    throw error;
  }
}

/** Keys the attempt and journal directory `codexSwitchBinding` minted; a spread copies it with them. */
export const CODEX_RUN_SEAL: unique symbol = Symbol('codex-run-seal');

/** Refuses deps whose copy replaced the attempt or journal directory their binding minted. Fixture deps carry no seal. */
export function assertCodexRunSealed(deps: Pick<CodexSwitchDeps, 'attempt' | 'journalDir' | typeof CODEX_RUN_SEAL>): void {
  const seal = deps[CODEX_RUN_SEAL];
  if (seal !== undefined && (deps.attempt !== seal.attempt || deps.journalDir !== seal.journalDir)) {
    throw new Error('Codex engine deps replaced the attempt or journal directory codexSwitchBinding minted');
  }
}

export interface CodexSwitchDeps {
  store: Pick<Store, 'getCodexActiveLogin' | 'getCodexSlot' | 'getConfig' | 'hasConfig' | 'recordSwitch'
    | 'recordCodexObservation' | 'setActiveLogin' | 'commitCodexSwitch' | 'findCommittedSwitchByAttempt'
    | 'setRecoveryFence' | 'clearRecoveryFence' | 'commitFenceResolution'
    | 'codexWatchPublicationsAfter' | 'codexWatchSupersededByCommit' | 'codexWatchedAuthFile' | 'commitCodexWatchRevert' | 'commitCodexWatchStop'
    | 'listDueCodexWatches' | 'advanceCodexWatch' | 'endCodexWatch' | 'hasCodexWatch' | 'findCodexWatchCompletion'
    | 'readCodexWatchDurableResult'> & CodexStopContext['store'] & CodexAttributionStore;
  readLive: () => Promise<CodexAuthStableWithStatResult>;
  cswapProcesses: () => CswapProcess[];
  now: () => number;
  attempt: string;
  /** C6-12b seams; C6-18 supplies their production bindings. */
  dbPath?: string;
  slots?: CodexConsumeOptions['slots'] & Partial<CodexObservationSlots>;
  keychain?: CodexObservationKeychain;
  /** The native auth.json path, needed only by the pre-switch republish. */
  authPath?: string;
  authLockOptions?: CodexAuthLockOptions;
  /** Fixture-only interruption seams for the step-2 attribution transaction. */
  observationBeforeSave?: AttributeLiveDocumentInput['beforeSave'];
  observationBeforeSaveCommit?: AttributeLiveDocumentInput['beforeSaveCommit'];
  list?: () => Promise<CodexProcess[]>;
  liveness?: (recorded: Pick<CodexProcess, 'pid' | 'lstart'>) => Promise<ProcessLiveness>;
  transport?: CodexConsumeOptions['transport'];
  journalDir?: string;
  /**
   * Command-owned lifecycle admission, checked once, before the preflight (§3 step 2).
   * A watch tick passes its switch's trigger, so one binding serves manual and auto watches.
   */
  admitted?: (trigger?: string) => { ok: boolean; reason?: string; code?: string } | Promise<{ ok: boolean; reason?: string; code?: string }>;
  /**
   * Go-live stop rules (KTD6, KTD17). `flagEnabled` is `CODEX_SWITCH_COMMAND_ENABLED` as the caller sees it, and
   * defaults to it; while it is false every trigger is refused. The others stamp the latch-set rows the stop sweep records.
   */
  flagEnabled?: boolean;
  /** Defaults to `readBuildStamp()`. */
  buildStamp?: string | null;
  lifecycleId?: () => number | null;
  /** Defaults to appending to `auto.log` beside the store. */
  autoLog?: (line: string) => void;
  /** Test seams for ordered switch phases; production leaves them unset. */
  hooks?: {
    /** Test-only seam between the first latch check and the doctor gate. */
    beforeDoctorGate?: () => void | Promise<void>;
    afterPost?: () => void | Promise<void>;
    /** Test-only seam after CAS and journalling, immediately before QLB renames the target. */
    beforeRename?: () => void | Promise<void>;
    beforeJournal?: () => void | Promise<void>;
    afterRename?: () => void | Promise<void>;
    beforeVerify?: () => void | Promise<void>;
    beforeFreshenLock?: () => void | Promise<void>;
    /** Test-only seam after the watch's switch/auth locks are acquired. */
    afterWatchLock?: () => void | Promise<void>;
  };
  /** Foreground watch timer; injected so switch tests do not wait for wall-clock time. */
  sleep?: (ms: number) => Promise<void>;
  /** A fixed journal owner for fixtures. Unset, the journal records this process and `ownStartTime`, read when it is written. */
  journalOwner?: Pick<CodexProcess, 'pid' | 'lstart'>;
  /** This process's `ps` start time, or '' when `ps` cannot show it. Defaults to `ownStartTime`. */
  ownStartTime?: () => Promise<string>;
  readonly [CODEX_RUN_SEAL]?: Readonly<Pick<CodexSwitchDeps, 'attempt' | 'journalDir'>>;
  journalOptions?: CodexSwitchJournalOptions;
  /** Fixture-only crash checkpoints in reconciliation. */
  crashAt?: (checkpoint: string) => void;
}

/**
 * Q3's read-only gate. Missing or unreadable live state is deliberately not
 * recorded: no switch request has reached a write-eligible phase yet.
 */
export async function preflightCodexLive(deps: Pick<CodexSwitchDeps, 'readLive'>): Promise<CodexSwitchPreflightResult> {
  const live = await deps.readLive();
  if (live.status === 'missing') return { kind: 'refused', reason: 'codex-logged-out', write: false };
  if (live.status === 'unreadable') return { kind: 'refused', reason: 'codex-auth-unreadable', write: false };
  return { kind: 'go' };
}

/** Stored in place of a refused target that names no Codex slot, so typed text never reaches `switch_log`. */
export const UNKNOWN_SWITCH_TARGET = '<unknown-target>';

/** Write a refusal row, preserving its attempt provenance; an unknown target is stored as the placeholder and its length. */
export function recordCodexSwitchRefusal(
  deps: Pick<CodexSwitchDeps, 'store' | 'now' | 'attempt'>,
  input: { from: string | null; target: string; trigger: string; reason: string },
): number {
  const known = deps.store.getCodexSlot(input.target) !== null;
  return deps.store.recordSwitch({
    ts: deps.now(),
    provider: PROVIDER,
    fromAccount: input.from,
    toAccount: known ? input.target : UNKNOWN_SWITCH_TARGET,
    trigger: input.trigger,
    outcome: 'refused',
    detail: input.reason,
    stepsJson: JSON.stringify({ attempt: deps.attempt, via: 'switch', ...(known ? {} : { targetLength: input.target.length }) }),
    publishedAt: null,
  });
}

/**
 * Phase-U switch eligibility. Admission belongs to the caller, so this only
 * applies S24, target state, and the S15 receipt in their mandated order.
 */
export function checkCodexSwitchPreconditions(
  deps: CodexSwitchDeps,
  input: { target: string; trigger: string },
  // Before the freshen, which adopts a waiting successor of a held spend (SAN-309); the check under the lock never defers.
  { deferSpendHeld = false }: { deferSpendHeld?: boolean } = {},
): CodexSwitchPreconditionsResult {
  const refuse = (reason: CodexSwitchPreconditionReason): CodexSwitchPreconditionsResult => {
    recordCodexSwitchRefusal(deps, {
      from: deps.store.getCodexActiveLogin(), target: input.target, trigger: input.trigger, reason,
    });
    return { kind: 'refused', reason };
  };

  let cswapAlive: boolean;
  try {
    cswapAlive = deps.cswapProcesses().length > 0;
  } catch {
    // S24 treats CswapProcessCheckError and every other inspection failure alike.
    return refuse('cswap-process-check-failed');
  }
  if (cswapAlive) return refuse('cswap-process-alive');

  const target = deps.store.getCodexSlot(input.target);
  if (target === null) return refuse('target-missing');
  if (target.dead) return refuse('target-dead');
  if (target.pendingAdopt) return refuse('target-pending-adopt');
  if (!deferSpendHeld && target.fingerprint !== null && codexSpendHeld((key) => deps.store.getConfig(key), input.target, target.fingerprint)) {
    return refuse('target-spend-held');
  }
  if (input.trigger !== 'manual' && codexL13ReceiptAt(deps.store.getConfig('codex.l13VerifiedAt')) == null) {
    return refuse('codex-l13-unverified');
  }
  return { kind: 'go' };
}

/** The pre-switch republish found that Codex changed auth.json after step 1. */
export class CodexLiveChanged extends Error {
  constructor() {
    super('Codex changed auth.json during the pre-switch observation. Restart the observation.');
    this.name = 'CodexLiveChanged';
  }
}

/** The only pre-switch QLB publication failed before its rename. */
export class CodexRepublishFailed extends Error {
  constructor() {
    super('Codex pre-switch republish failed before rename.');
    this.name = 'CodexRepublishFailed';
  }
}

export type CodexLiveOutgoing = {
  document: CodexAuthDocument;
  sha256: string;
  inode: number;
};

export type ObserveLiveCodexOptions = {
  by?: 'qlb-switch' | 'qlb-active' | 'qlb-gate' | 'qlb-verify-l13';
  onRepublish?: 'throw' | 'settle';
};

type ObserveLiveCodexDriftDisposition = Exclude<CodexAttributionResult['disposition'], undefined>;

export type ObserveLiveCodexResult =
  | { outcome: 'settled'; action: 'noop' | 'adopt'; outgoing: CodexLiveOutgoing }
  | { outcome: 'settled'; action: 'republish-slot'; outgoing: CodexLiveOutgoing; postPublish: CodexAuthStableWithStatResult }
  | { outcome: 'settled'; action: 'drift'; disposition: ObserveLiveCodexDriftDisposition; accountId: string; outgoing: CodexLiveOutgoing; postPublish?: CodexAuthStableWithStatResult }
  | { outcome: 'refused'; reason: 'codex-writing' | 'codex-logged-out' | 'codex-auth-unreadable' | 'wiped' | 'republish-failed' | 'unknown-live-identity' | 'stash-unverifiable' | 'slot-split' };

function observationDeps(deps: CodexSwitchDeps): {
  slots: CodexObservationSlots;
  keychain: CodexObservationKeychain;
  list: () => Promise<CodexProcess[]>;
} {
  if (!deps.slots?.ensureUnclaimedStash || !deps.keychain || !deps.list) {
    throw new Error('Codex live observation dependencies are required');
  }
  return { slots: deps.slots as CodexObservationSlots, keychain: deps.keychain, list: deps.list };
}

function sameLiveObservation(
  left: CodexAuthStableWithStatResult,
  right: CodexAuthStableWithStatResult,
): boolean {
  return left.status === 'ok' && right.status === 'ok'
    && left.sha256 === right.sha256 && left.inode === right.inode;
}

/**
 * Holds the two locks required for every phase-L Codex write.  The caller gets
 * one assertion capability so an adoption or republish can never outlive
 * either lock's owner token.
 */
export async function withCodexSwitchLocks<T>(
  deps: Pick<CodexSwitchDeps, 'dbPath' | 'authLockOptions'>,
  fn: (assertHeld: () => void) => Promise<T> | T,
): Promise<T> {
  if (!deps.dbPath) throw new Error('Codex switch lock requires dbPath');
  return withCodexSwitchLock(deps.dbPath, (switchLock) => withCodexAuthLock(deps.authLockOptions, (authLock) =>
    fn(() => {
      switchLock.assertNotCompromised();
      authLock.assertNotCompromised();
    })));
}

/**
 * Executes §4.4.1 steps 1--2 while the caller owns switch → auth.  A changed
 * file during a pre-switch republish is deliberately thrown to the enclosing
 * retry loop; it must never be overwritten with stale slot bytes.
 */
export async function observeLiveCodex(
  deps: CodexSwitchDeps,
  assertHeld: () => void,
  options: ObserveLiveCodexOptions = {},
): Promise<ObserveLiveCodexResult> {
  const configured = observationDeps(deps);
  const by = options.by ?? 'qlb-switch';
  const onRepublish = options.onRepublish ?? 'throw';
  const p0 = await configured.list();
  const live = await deps.readLive();
  const p1 = await configured.list();

  if (live.status === 'unstable') return { outcome: 'refused', reason: 'codex-writing' };
  if (live.status === 'missing') return { outcome: 'refused', reason: 'codex-logged-out' };
  if (live.status === 'unreadable') return { outcome: 'refused', reason: 'codex-auth-unreadable' };
  if (live.status === 'wiped') {
    assertHeld();
    deps.store.recordCodexObservation({ identity: null, lineageFp: null, by, now: deps.now() });
    return { outcome: 'refused', reason: 'wiped' };
  }

  const liveIdentity = codexIdentity(live.doc);
  const activeSlotId = deps.store.getCodexActiveLogin();
  // An active id is normally established by the switch preconditions.  If an
  // earlier unknown-login refusal cleared it, a now-known live identity is the
  // only managed slot that can be adopted as active.
  const selectedSlotId = activeSlotId ?? (liveIdentity ? deps.store.getCodexSlot(liveIdentity)?.accountId ?? null : null);

  const history = deps.dbPath
    ? readCodexSwitchHistory(deps.dbPath, { journalDir: deps.journalDir })
    : { rows: [], observations: [] };
  const holderObservation = liveIdentity === null ? undefined : {
    aliveBefore: renewers(liveIdentity, p0, history.rows, history.observations).length > 0,
    aliveAfter: renewers(liveIdentity, p1, history.rows, history.observations).length > 0,
  };

  assertHeld();
  deps.store.recordCodexObservation({
    identity: liveIdentity,
    lineageFp: codexFingerprint(live.doc),
    by,
    now: deps.now(),
  });

  try {
    let republished: { document: CodexAuthDocument; result: Extract<CodexAuthPublishResult, { stage: 'published' }> } | undefined;
    // With no active slot and no managed slot for the live identity, there is
    // nothing S56 could attribute against: the live identity is unknown or
    // unparseable, which is step 2's unclaimed path.
    const attribution: CodexPhaseAttribution = selectedSlotId === null ? { action: 'unclaimed' } : await attributeForPhase({ assertHeld }, 'pre', {
      store: deps.store,
      keychain: configured.keychain,
      // The DB row, not the Keychain item, is the noop/CAS authority, so a
      // DB/Keychain split stays detectable (as codex import-active passes it).
      slot: {
        accountId: selectedSlotId,
        document: configured.slots.readSlot(selectedSlotId, { fresh: true }).document,
        fingerprint: deps.store.getCodexSlot(selectedSlotId)?.fingerprint ?? undefined,
      },
      activeSlotId: activeSlotId ?? undefined,
      activeSetBy: 'adopt',
      live: live.doc,
      holderObservation,
      l40Verified: deps.store.getConfig('codex.l40Verified') === '1',
      beforeSave: deps.observationBeforeSave,
      beforeSaveCommit: deps.observationBeforeSaveCommit,
      now: deps.now,
      republish: async (document) => {
        assertHeld();
        const reread = await deps.readLive();
        if (!sameLiveObservation(live, reread)) throw new CodexLiveChanged();
        if (!deps.authPath) throw new Error('Codex pre-switch republish requires authPath');
        // The re-read can wait over a second; a lock taken over meanwhile must
        // not be followed by a rename of slot bytes.
        assertHeld();
        const published = await publishCodexAuth(deps.authPath, document);
        if (published.stage === 'rename-threw') throw new CodexRepublishFailed();
        republished = { document, result: published };
      },
    });
    if (attribution.action === 'republish-slot'
      || (attribution.action === 'drift' && attribution.disposition === 'republish-slot')) {
      if (onRepublish === 'throw') throw new CodexLiveChanged();
      if (!republished) throw new Error('Codex republish did not produce a publication result');
      const postPublish = await deps.readLive();
      const outgoing = {
        document: republished.document,
        sha256: postPublish.status === 'ok' ? postPublish.sha256 : codexAuthFileSha256(codexAuthFileText(republished.document)),
        inode: postPublish.status === 'ok' ? postPublish.inode : republished.result.inode,
      };
      if (attribution.action === 'republish-slot') {
        return { outcome: 'settled', action: 'republish-slot', outgoing, postPublish };
      }
      if (!attribution.accountId || !attribution.disposition) throw new Error('Codex drift republish is missing its slot identity');
      return {
        outcome: 'settled', action: 'drift', disposition: attribution.disposition,
        accountId: attribution.accountId, outgoing, postPublish,
      };
    }
    if (attribution.action === 'unclaimed') {
      return { outcome: 'refused', reason: await stashUnclaimedAndClearActive(deps, assertHeld, live.doc) };
    }
    if (attribution.action === 'slot-split'
      || (attribution.action === 'drift' && attribution.disposition === 'slot-split')) {
      return { outcome: 'refused', reason: 'slot-split' };
    }
    const outgoing = { document: live.doc, sha256: live.sha256, inode: live.inode };
    if (attribution.action === 'noop' || attribution.action === 'adopt') {
      return { outcome: 'settled', action: attribution.action, outgoing };
    }
    if (attribution.action === 'drift') {
      if (!attribution.accountId || !attribution.disposition) throw new Error('Codex drift is missing its slot identity');
      return { outcome: 'settled', action: 'drift', disposition: attribution.disposition, accountId: attribution.accountId, outgoing };
    }
    throw new Error('Unexpected Codex live observation attribution');
  } catch (error) {
    if (error instanceof CodexRepublishFailed) return { outcome: 'refused', reason: 'republish-failed' };
    throw error;
  }
}

/** Result of a single atomic target publication, including post-rename durability. */
export type CodexAuthPublishResult =
  | { stage: 'rename-threw'; error: unknown }
  | { stage: 'published'; inode: number; dirFsyncError?: unknown };

/**
 * The post-rename verification classification. Non-OK stable-read results
 * remain intact so callers retain their read error details.
 */
export type CodexPostPublishClassification =
  | 'ok'
  | 'not-landed'
  | 'target-changed'
  | { status: 'external'; doc: CodexAuthDocument }
  | Exclude<CodexAuthStableWithStatResult, { status: 'ok' }>;

/**
 * Atomically replace the live auth file, then request durability of its parent
 * directory entry. A directory-sync failure happens after rename and therefore
 * remains distinguishable from a rename failure for verification.
 */
export async function publishCodexAuth(path: string, doc: CodexAuthDocument): Promise<CodexAuthPublishResult> {
  let inode: number;
  try {
    inode = await writeCodexAuthAtomic(path, doc);
  } catch (error: unknown) {
    return { stage: 'rename-threw', error };
  }
  try {
    // The atomic write follows a final-path symlink, so the rename lands beside
    // the resolved target; that is the directory entry to make durable.
    fsyncDirSync(dirname(publishTarget(path)));
    return { stage: 'published', inode };
  } catch (dirFsyncError: unknown) {
    return { stage: 'published', inode, dirFsyncError };
  }
}

/** Classify the stable post-publish read without performing any side effects. */
export function classifyPostPublish(input: {
  journal: CodexSwitchJournal;
  publish?: CodexAuthPublishResult;
  observed: CodexAuthStableWithStatResult;
  targetSlotFp: string;
}): CodexPostPublishClassification {
  const { journal, publish, observed, targetSlotFp } = input;
  if (publish?.stage === 'rename-threw') return 'not-landed';
  if (publish === undefined && observed.status === 'ok'
    && observed.inode === journal.outgoing.inode && observed.sha256 === journal.outgoing.sha256) return 'not-landed';
  if (targetSlotFp !== journal.target.fingerprint && !journal.adoptingTarget.includes(targetSlotFp)) return 'target-changed';
  if (observed.status !== 'ok') return observed;
  if (codexFingerprint(observed.doc) === journal.target.fingerprint) return 'ok';
  return { status: 'external', doc: observed.doc };
}

/**
 * Post-publish attribution is not allowed to restore auth.json.  The caller
 * turns this typed result into the appropriate §3.1 recovery verdict instead.
 */
export class CodexRepublishForbidden extends Error {
  constructor(readonly slotId: string | null) {
    super(`Codex republish is forbidden outside the pre-switch phase (${slotId ?? 'unknown'})`);
    this.name = 'CodexRepublishForbidden';
  }
}

export type CodexAttributionPhase = 'pre' | 'post' | 'recovery' | 'watch';
export type CodexRepublishForbiddenAttribution = { action: 'republish-forbidden'; slotId: string | null };
/** `stash-unverifiable` is supplied by the caller that caught CodexStashUnverifiable. */
export type CodexPhaseAttribution = CodexAttributionResult | CodexRepublishForbiddenAttribution | { action: 'stash-unverifiable' };

export interface AttributeForPhaseDeps {
  /** The switch/auth lock assertion owned by the invoking phase. */
  assertHeld: () => void;
}

/**
 * Apply S56 under a switch phase.  In particular, always pass the caller's
 * capability through to attribution: attribution writes Keychain/SQLite.
 *
 * A post/recovery/watch caller that may adopt live bytes onto the target must
 * append that fingerprint with markCodexSwitchJournalAdoptingTarget *before*
 * the adopt write, from attribution's `beforeSave` hook, so that an attribution
 * that adopts nothing onto the target records nothing.  This wrapper
 * intentionally has no journal-owner capability, so that ordering remains the
 * responsibility of those callers.
 */
export async function attributeForPhase(
  deps: AttributeForPhaseDeps,
  phase: CodexAttributionPhase,
  input: Omit<AttributeLiveDocumentInput, 'assertNotCompromised'>,
): Promise<CodexPhaseAttribution> {
  try {
    return await attributeLiveDocument({
      ...input,
      assertNotCompromised: deps.assertHeld,
      ...(phase === 'pre' ? {} : {
        // Report the slot attribution selected; the bytes it would republish
        // may carry missing or mismatched identity claims.
        republish: (_doc: CodexAuthDocument, slotId: string) => { throw new CodexRepublishForbidden(slotId); },
      }),
    });
  } catch (error) {
    if (error instanceof CodexRepublishForbidden) return { action: 'republish-forbidden', slotId: error.slotId };
    throw error;
  }
}

async function stashUnclaimed(
  deps: Pick<CodexSwitchDeps, 'slots' | 'now'>,
  assertHeld: () => void,
  live: CodexAuthDocument,
): Promise<'stashed' | 'stash-unverifiable'> {
  assertHeld();
  try {
    await deps.slots!.ensureUnclaimedStash!(live, deps.now());
    return 'stashed';
  } catch (error) {
    if (error instanceof CodexStashUnverifiable) return 'stash-unverifiable';
    throw error;
  }
}

export async function stashUnclaimedAndClearActive(
  deps: Pick<CodexSwitchDeps, 'slots' | 'now' | 'store'>,
  assertHeld: () => void,
  live: CodexAuthDocument,
): Promise<'stash-unverifiable' | 'unknown-live-identity'> {
  if (await stashUnclaimed(deps, assertHeld, live) === 'stash-unverifiable') return 'stash-unverifiable';
  assertHeld();
  deps.store.setActiveLogin(PROVIDER, null, 'adopt');
  return 'unknown-live-identity';
}

interface AttributeAndStashInput {
  phase: Exclude<CodexAttributionPhase, 'pre'>;
  target: { accountId: string; document: CodexAuthDocument; fingerprint: string | undefined };
  activeSlotId: string;
  live: CodexAuthDocument;
  recordedSessions: CodexProcess[] | { switchId: number };
  slotHeads: Map<string, string | null>;
  beforeSave?: AttributeLiveDocumentInput['beforeSave'];
}

async function attributeAndStash(
  deps: CodexSwitchDeps,
  assertHeld: () => void,
  input: AttributeAndStashInput,
): Promise<CodexPhaseAttribution> {
  const { keychain, list } = observationDeps(deps);
  const history = deps.dbPath ? readCodexSwitchHistory(deps.dbPath, { journalDir: deps.journalDir }) : { rows: [], observations: [] };
  const current = await list();
  const liveIdentity = codexIdentity(input.live);
  const { recordedSessions } = input;
  const recorded = 'switchId' in recordedSessions
    ? recordedOpenSessions(history.rows.find((row) => row.id === recordedSessions.switchId)?.open_sessions_json)
    : recordedSessions;
  const renewed = (sessions: CodexProcess[]) => liveIdentity !== null
    && renewers(liveIdentity, sessions, history.rows, history.observations).length > 0;
  const attribution = await attributeForPhase({ assertHeld }, input.phase, {
    store: deps.store, keychain, slot: input.target, activeSlotId: input.activeSlotId, activeSetBy: 'adopt', live: input.live,
    holderObservation: { aliveBefore: renewed(recorded), aliveAfter: renewed(current) },
    l40Verified: deps.store.getConfig('codex.l40Verified') === '1', now: deps.now,
    ...(input.beforeSave ? { beforeSave: input.beforeSave } : {}),
  });
  const result: CodexPhaseAttribution = attribution.action === 'unclaimed'
    && await stashUnclaimed(deps, assertHeld, input.live) === 'stash-unverifiable' ? { action: 'stash-unverifiable' } : attribution;
  input.slotHeads.set(input.target.accountId, deps.store.getCodexSlot(input.target.accountId)?.fingerprint ?? null);
  if (liveIdentity) input.slotHeads.set(liveIdentity, deps.store.getCodexSlot(liveIdentity)?.fingerprint ?? null);
  return result;
}

export type CodexRecoveryEffect =
  | { outcome: 'failed'; detail: 'not-published' | 'target-changed' | 'unknown-live-identity' | 'wiped'; activeAccountId?: null }
  | { outcome: 'ok'; adopted?: boolean }
  | { outcome: 'reverted-by-codex'; accountId: string }
  | { outcome: 'quiet'; adopted?: boolean }
  | { outcome: 'stopped'; reason: 'logged-out' | 'unknown-live-identity' | 'wiped'; activeAccountId?: null };

export type CodexRecoveryVerdict =
  | { class: 'resolvable'; effect: CodexRecoveryEffect }
  | { class: 'unresolved'; reason: 'target-changed' | 'target-ancestor' | 'slot-split' | 'stash-unverifiable' | 'logged-out'; involvedAccounts: string[] | '*' }
  | { class: 'pending'; status: 'unstable' | 'unreadable' };

export interface ResolveRecoveryVerdictContext {
  phase: Exclude<CodexAttributionPhase, 'pre'>;
  journal?: CodexSwitchJournal;
  watch?: Pick<CodexSwitchJournal, 'from' | 'to' | 'target' | 'adoptingTarget'>;
  /** The current fingerprint of slot B, read in the same locked observation. */
  targetSlotFingerprint: string;
  /**
   * Every managed slot id → its current head fingerprint, read in the same
   * locked observation.  A slot whose DB and Keychain disagree (split) has no
   * established head: it maps to `null`, so it still counts as a known slot
   * for the fenced set but never as a head live can have caught up with.
   */
  slotHeads: ReadonlyMap<string, string | null>;
  /**
   * The observed live document.  When absent it defaults to the classified
   * document for `{status:'external'}`; pass it for `target-changed`, whose
   * classification does not carry the document.
   */
  live?: CodexAuthDocument | null;
}

function recoveryContext(context: ResolveRecoveryVerdictContext): Pick<CodexSwitchJournal, 'from' | 'to' | 'target' | 'adoptingTarget'> {
  const source = context.journal ?? context.watch;
  if (!source) throw new Error('A journal or watch context is required for Codex recovery resolution');
  return source;
}

function liveDocument(
  classified: CodexPostPublishClassification,
  context: ResolveRecoveryVerdictContext,
): CodexAuthDocument | null | undefined {
  if (context.live !== undefined) return context.live;
  return typeof classified === 'object' && classified.status === 'external' ? classified.doc : undefined;
}

function unresolvedAccounts(
  context: ResolveRecoveryVerdictContext,
  live: CodexAuthDocument | null | undefined,
  attribution: CodexPhaseAttribution | undefined,
  reason: Extract<CodexRecoveryVerdict, { class: 'unresolved' }>['reason'],
): string[] | '*' {
  const state = recoveryContext(context);
  // §3.1 fails closed when the live identity, or the republished slot, cannot be established.
  if (reason === 'logged-out' || attribution?.action === 'stash-unverifiable' || live === undefined || live === null) return '*';
  if (attribution?.action === 'republish-forbidden' && attribution.slotId === null) return '*';
  const liveIdentity = codexIdentity(live);
  if (!liveIdentity) return '*';
  const accounts = new Set([state.from, state.to]);
  // The live identity's known slot is fenced whatever the attribution says.
  if (context.slotHeads.has(liveIdentity)) accounts.add(liveIdentity);
  if (attribution?.action === 'slot-split' && attribution.accountId) accounts.add(attribution.accountId);
  if (attribution?.action === 'republish-forbidden' && attribution.slotId) accounts.add(attribution.slotId);
  if (attribution?.action === 'drift' && attribution.disposition === 'slot-split' && attribution.accountId) {
    accounts.add(attribution.accountId);
  }
  // A managed live identity is reported by attribution's accountId.  An
  // unmanaged, but syntactically valid identity contributes no managed slot.
  if (attribution && 'accountId' in attribution && attribution.accountId) accounts.add(attribution.accountId);
  return [...accounts].sort();
}

/**
 * Translate the classifier plus phase-safe attribution into the closed §3.1
 * table.  `targetSlotFingerprint` is deliberately checked here as well as in
 * classifyPostPublish: a classified `ok` is not the table's ok row after QLB
 * has itself adopted B to a different fingerprint.
 */
export function resolveRecoveryVerdict(
  classified: CodexPostPublishClassification,
  attribution: CodexPhaseAttribution | undefined,
  context: ResolveRecoveryVerdictContext,
): CodexRecoveryVerdict {
  const state = recoveryContext(context);
  const isWatch = context.phase === 'watch';
  const live = liveDocument(classified, context);
  const resolved = (effect: CodexRecoveryEffect): CodexRecoveryVerdict => ({ class: 'resolvable', effect });
  const unresolved = (reason: Extract<CodexRecoveryVerdict, { class: 'unresolved' }>['reason']): CodexRecoveryVerdict =>
    ({ class: 'unresolved', reason, involvedAccounts: unresolvedAccounts(context, live, attribution, reason) });
  // Fail-closed attribution rows.  A forbidden republish onto the target, or
  // onto a slot that cannot be established, is target-ancestor: an unknown
  // slot may be the target, and that row is the unresolved one.
  const failClosed = (): CodexRecoveryVerdict | undefined => {
    if (attribution?.action === 'republish-forbidden'
      && (attribution.slotId === null || attribution.slotId === state.to)) return unresolved('target-ancestor');
    if (attribution?.action === 'slot-split'
      || (attribution?.action === 'drift' && attribution.disposition === 'slot-split')) return unresolved('slot-split');
    if (attribution?.action === 'stash-unverifiable') return unresolved('stash-unverifiable');
    return undefined;
  };

  if (classified === 'not-landed') return resolved({ outcome: 'failed', detail: 'not-published' });
  if (typeof classified === 'object' && classified.status === 'missing') {
    return isWatch ? resolved({ outcome: 'stopped', reason: 'logged-out' }) : unresolved('logged-out');
  }
  if (typeof classified === 'object' && (classified.status === 'unstable' || classified.status === 'unreadable')) {
    return { class: 'pending', status: classified.status };
  }
  // A wiped file holds no login, so the switch records none (user decision C6-Q1).
  if (typeof classified === 'object' && classified.status === 'wiped') return resolved(isWatch
    ? { outcome: 'stopped', reason: 'wiped' }
    : { outcome: 'failed', detail: 'wiped', activeAccountId: null });

  if (classified === 'target-changed') {
    // A changed B is never an ok row.  A fail-closed attribution wins; else it
    // is recoverable only once the live bytes equal a current slot head (any
    // managed slot, not only B), and remains target-changed.
    const blocked = failClosed();
    if (blocked) return blocked;
    if (live !== undefined && live !== null) {
      const liveFp = codexFingerprint(live);
      if ([...context.slotHeads.values()].some((head) => head !== null && head === liveFp)) {
        return resolved({ outcome: 'failed', detail: 'target-changed' });
      }
    }
    return unresolved('target-changed');
  }

  const targetWasMoved = context.targetSlotFingerprint !== state.target.fingerprint;
  const blocked = failClosed();
  if (blocked) return blocked;
  // failClosed() has already returned for a null slot or the target.
  if (attribution?.action === 'republish-forbidden' && attribution.slotId !== null) {
    return resolved({ outcome: 'reverted-by-codex', accountId: attribution.slotId });
  }
  if (attribution?.action === 'unclaimed') return resolved(isWatch
    ? { outcome: 'stopped', reason: 'unknown-live-identity', activeAccountId: null }
    : { outcome: 'failed', detail: 'unknown-live-identity', activeAccountId: null });

  if (classified === 'ok' && !targetWasMoved) return resolved(isWatch ? { outcome: 'quiet' } : { outcome: 'ok' });

  const disposition = attribution?.action === 'drift' ? attribution.disposition : attribution?.action;
  const accountId = attribution && 'accountId' in attribution ? attribution.accountId : undefined;
  if ((disposition === 'noop' || disposition === 'adopt') && accountId === state.to) {
    return resolved(isWatch ? { outcome: 'quiet', adopted: disposition === 'adopt' } : { outcome: 'ok', adopted: disposition === 'adopt' });
  }
  if ((disposition === 'noop' || disposition === 'adopt') && accountId) {
    return resolved({ outcome: 'reverted-by-codex', accountId });
  }

  // `ok` with B moved by a QLB-recorded adoption must be decided by its
  // attribution (normally republish-forbidden above), never treated as ok.
  if (classified === 'ok' && targetWasMoved) {
    throw new Error('§3.1 cannot resolve a classified ok with a moved target slot without attribution');
  }
  throw new Error('§3.1 cannot resolve this classified Codex observation without attribution');
}

export type CodexRecoveryFenceState = { state: 'none' } | {
  state: 'fenced';
  accounts: Set<string> | '*';
  reason: string;
  message: string;
};

export function codexRecoveryFenceMessage(reason: string): string {
  if (reason === 'slot-split') {
    return "Codex switch recovery needs you (slot-split): QLB's Keychain copy of a Codex slot in this switch disagrees with QLB's record. Run qlb codex repair --check to see which slot and what to do, then run qlb codex latch clear to re-check the recovery.";
  }
  return `Codex switch recovery needs you (${reason}): log in to Codex with the account you want (codex login), then run qlb codex import-active. QLB finishes the recovery at its next check.`;
}

/** §3.1's "needs you" text is only for unresolved fences; an attempt still in flight finishes without the operator. */
function codexInFlightMessage(reason: string): string {
  return `codex refresh refused: ${reason} (a Codex switch involving this account has not finished)`;
}

/** The switch row's recorded `open_sessions_json` (§3 aliveBefore snapshot); an unreadable record names no holder. */
function recordedOpenSessions(json: string | null | undefined): CodexProcess[] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter(isCodexProcess).map(({ pid, lstart, host }) => ({ pid, lstart, host })) : [];
  } catch { return []; }
}

function unionRecoveryAccounts(...accounts: Array<string[] | '*'>): Set<string> | '*' {
  if (accounts.includes('*')) return '*';
  return new Set(accounts.flat());
}

/**
 * Reads the two durable recovery artifacts as one fail-closed consumer fence.
 * Callers must invoke this while holding the shared switch lock.
 */
export function codexRecoveryFenceState(
  journalDir: string,
  store: Pick<Store, 'getConfig' | 'hasConfig'>,
): CodexRecoveryFenceState {
  const journal = readCodexSwitchJournal({ journalDir });
  const configFence = parseCodexRecoveryFence(store.getConfig('codex.recoveryFence'));
  // Clearing a fence deletes the row, so any present row that does not parse
  // (a NULL value included) fails closed, as in readCodexSwitchHistory.
  if (journal.state === 'malformed' || (store.hasConfig('codex.recoveryFence') && configFence === null)) {
    const reason = 'switch-recovery-malformed';
    return { state: 'fenced', accounts: '*', reason, message: codexRecoveryFenceMessage(reason) };
  }
  if (journal.state === 'ok') {
    const journalAccounts = journal.journal.unresolved?.involvedAccounts ?? [];
    const configAccounts = configFence?.involvedAccounts ?? [];
    const accounts = unionRecoveryAccounts(
      [journal.journal.from, journal.journal.to], journalAccounts,
      ...(configFence === null ? [] : [[configFence.from, configFence.to], configAccounts]),
    );
    const unresolved = journal.journal.unresolved;
    if (!unresolved) {
      // §3.1's "needs you" text is for unresolved fences; a journal still in
      // flight finishes or is recovered without the operator.
      const reason = 'switch-in-flight';
      return { state: 'fenced', accounts, reason, message: codexInFlightMessage(reason) };
    }
    return { state: 'fenced', accounts, reason: unresolved.reason, message: codexRecoveryFenceMessage(unresolved.reason) };
  }
  if (configFence !== null) {
    const accounts = unionRecoveryAccounts([configFence.from, configFence.to], configFence.involvedAccounts);
    return {
      state: 'fenced', accounts, reason: configFence.reason,
      message: codexRecoveryFenceMessage(configFence.reason),
    };
  }
  return { state: 'none' };
}

export type CodexTargetFreshenResult =
  | { kind: 'go' }
  | { kind: 'not-admitted'; refusal: AdmissionRefusal }
  | { kind: 'refused'; reason: string; pids?: number[] };

function freshenDeps(deps: CodexSwitchDeps): {
  dbPath: string;
  slots: CodexConsumeOptions['slots'];
  list: () => Promise<CodexProcess[]>;
  transport: CodexConsumeOptions['transport'];
  journalDir: string;
} {
  if (!deps.dbPath || !deps.slots || !deps.list || !deps.transport || !deps.journalDir) {
    throw new Error('Codex target freshen dependencies are required');
  }
  return {
    dbPath: deps.dbPath, slots: deps.slots, list: deps.list,
    transport: deps.transport, journalDir: deps.journalDir,
  };
}

function automaticSwitchStageRefusal(deps: CodexSwitchDeps, trigger: string): AdmissionRefusal | null {
  if (trigger === 'manual') return null;
  const admission = admitCodexAction({ log: toStageLog(deps.store.readCodexStageLog()),
    flagEnabled: deps.flagEnabled ?? CODEX_SWITCH_COMMAND_ENABLED, action: { kind: 'switch', trigger } });
  return admission.admitted ? null : admission.refusal;
}

/**
 * Freshens an inactive switch target only when its near expiry is not held by
 * a Codex session. A spend-held target always reaches the consume, which adopts
 * a stashed successor or refuses. The consume lock is acquired before the shared switch lock.
 */
export async function freshenCodexTarget(
  deps: CodexSwitchDeps,
  { target, now, trigger, lifecycleId }: { target: string; now: number; trigger: string; lifecycleId?: number | null },
): Promise<CodexTargetFreshenResult> {
  const configured = freshenDeps(deps);
  // Same adapter guard as codex refresh: an unreadable slot, or a document
  // that is not account `target`, is never spent.
  const readTarget = (): CodexAuthDocument | CodexSlotReadFailure => {
    let document: CodexAuthDocument;
    try { document = configured.slots.readSlot(target, { fresh: true }).document; } catch (error) { return codexSlotReadFailure(error); }
    return hasCodexSlotIdentity(document, target) ? document : 'slot-malformed';
  };
  const initial = readTarget();
  if (typeof initial === 'string') return { kind: 'refused', reason: `target-freshen-${initial}` };
  // A held spend may have a stashed successor. The consume below adopts it before it checks holders, so a held
  // target goes there however fresh the slot looks (SAN-309) and whoever holds it (SAN-362).
  const spendHeld = (): boolean => {
    const fingerprint = deps.store.getCodexSlot(target)?.fingerprint;
    return fingerprint != null && codexSpendHeld((key) => deps.store.getConfig(key), target, fingerprint);
  };

  const holders = async (document: CodexAuthDocument): Promise<CodexProcess[]> => {
    const identity = codexIdentity(document);
    if (!identity) throw new Error('Codex slot identity is invalid');
    const history = readCodexSwitchHistory(configured.dbPath, { journalDir: configured.journalDir });
    return renewers(identity, await configured.list(), history.rows, history.observations);
  };
  // The 5-minute holder rule is judged against the document it was checked on.
  const holderResult = (document: CodexAuthDocument, pids: readonly number[]): CodexTargetFreshenResult =>
    expiresAfter(document, now + 5 * 60_000)
      ? { kind: 'go' }
      : { kind: 'refused', reason: 'target-held-by-session', pids: [...pids] };

  if (!spendHeld()) {
    if (expiresAfter(initial, now + 10 * 60_000)) return { kind: 'go' };
    const initialHolders = await holders(initial);
    if (initialHolders.length > 0) return holderResult(initial, initialHolders.map(({ pid }) => pid));
  }

  let outcome: CodexConsumeResult | undefined;
  const fromConsume = (result: CodexConsumeResult, snapshot: CodexAuthDocument): CodexTargetFreshenResult => {
    if (result.status === 'refreshed' || result.status === 'fresh') return { kind: 'go' };
    // A held spend outlasts the sessions that hold the target: only a new fingerprint ends it.
    if (result.status === 'held') return spendHeld() ? { kind: 'refused', reason: 'target-freshen-spend-held' } : holderResult(snapshot, result.holders ?? []);
    if (result.status === 'stop-latched') return { kind: 'not-admitted', refusal: 'codex-stop-latched' };
    return { kind: 'refused', reason: `target-freshen-${result.status}` };
  };
  let lockedSnapshot: CodexAuthDocument | undefined;
  try {
    return await withCodexConsumeThenSwitchLocks(configured.dbPath, target, async (heldConsume, heldSwitch) => {
      const fence = codexRecoveryFenceState(configured.journalDir, deps.store);
      if (fence.state === 'fenced' && (fence.accounts === '*' || fence.accounts.has(target))) {
        return { kind: 'refused', reason: fence.reason };
      }
      if (deps.store.getCodexActiveLogin() === target) return { kind: 'go' };
      const snapshot = readTarget();
      if (typeof snapshot === 'string') return { kind: 'refused', reason: `target-freshen-${snapshot}` };
      // Another process may have refreshed it while this call waited for the locks.
      if (!spendHeld() && expiresAfter(snapshot, now + 10 * 60_000)) return { kind: 'go' };
      const stageRefusal = automaticSwitchStageRefusal(deps, trigger);
      if (stageRefusal) return { kind: 'not-admitted', refusal: stageRefusal };
      lockedSnapshot = snapshot;

      outcome = await consumeCodexSlot({
        accountId: target,
        trigger: 'proactive-expiry',
        snapshot,
        slots: configured.slots,
        store: { dbPath: configured.dbPath },
        transport: configured.transport,
        now: () => now,
        holders,
        inFlightSlots: fence.state === 'fenced' ? fence.accounts : undefined,
        assertHeld: () => { heldConsume.assertNotCompromised(); heldSwitch.assertNotCompromised(); },
        by: trigger === 'manual' ? 'qlb-cli' : 'qlb-auto',
        stopRules: { buildStamp: deps.buildStamp, flagEnabled: deps.flagEnabled, lifecycleId, autoLog: deps.autoLog },
      });
      return fromConsume(outcome, snapshot);
    });
  } catch (error) {
    if (error instanceof ClaudeCodeLockTimeout) return { kind: 'refused', reason: 'target-freshen-busy' };
    // The lock wrapper rethrows its compromise after the callback; an issued
    // successor's fate must still reach the caller (as in codex refresh).
    if ((outcome?.status === 'stashed-lock-lost' || outcome?.status === 'successor-unpersisted') && lockedSnapshot) {
      return fromConsume(outcome, lockedSnapshot);
    }
    throw error;
  }
}

function expiresAfter(document: CodexAuthDocument, instant: number): boolean {
  const expiry = accessExpiry(document);
  return expiry !== null && expiry > instant;
}

export type CodexSwitchJournalProbe<T = undefined> =
  | { state: 'absent' } | { state: 'malformed' }
  | { state: 'in-progress'; journal: CodexSwitchJournal }
  | { state: 'orphaned'; journal: CodexSwitchJournal; result: T | undefined }
  | { state: 'owner-lock-not-yet-stale'; journal: CodexSwitchJournal; retryAt: number };
function ownerLockRetryAt(options: CodexSwitchJournalOptions): number {
  try { return statSync(codexSwitchJournalOwnerLockPath(options)).mtimeMs + (options.ownerLockStalenessMs ?? CODEX_SWITCH_JOURNAL_STALENESS_MS); }
  catch { return (options.now ?? Date.now)() + (options.ownerLockStalenessMs ?? CODEX_SWITCH_JOURNAL_STALENESS_MS); }
}

type CodexSwitchJournalProbeOptions = CodexSwitchJournalOptions & Pick<CodexSwitchDeps, 'liveness'>;
/** An active owner is in progress until it is provably gone; one `ps` cannot read is never handed to recovery. */
async function journalInProgress(journal: CodexSwitchJournal, options: CodexSwitchJournalProbeOptions): Promise<boolean> {
  return journal.owner.state === 'active'
    && await (options.liveness ?? provenLiveness)(journal.owner) !== 'dead'
    && !(journal.owner.pid === process.pid && !executingCodexAttempts.has(journal.attemptId));
}

export type OrphanedCodexSwitchJournal = { journal: CodexSwitchJournal; held: HeldCodexSwitchJournalOwner };

/**
 * Probe under the caller's switch→auth locks; a live active owner wins at any lock age.
 * An orphaned journal is handed to `onOrphaned` while the owner lock is still held.
 */
export async function probeCodexSwitchJournal<T = undefined>(options: CodexSwitchJournalProbeOptions = {},
  onOrphaned?: (orphan: OrphanedCodexSwitchJournal) => Promise<T> | T): Promise<CodexSwitchJournalProbe<T>> {
  const initial = readCodexSwitchJournal(options);
  if (initial.state !== 'ok') return initial;
  if (await journalInProgress(initial.journal, options)) return { state: 'in-progress', journal: initial.journal };
  let acquired = false;
  try {
    return await withCodexSwitchJournalOwner<CodexSwitchJournalProbe<T>>(options, async (held) => {
      acquired = true;
      const reread = readCodexSwitchJournal(options);
      if (reread.state !== 'ok') return reread;
      // A successor may have replaced the journal while we waited for the owner lock.
      if (await journalInProgress(reread.journal, options)) return { state: 'in-progress', journal: reread.journal };
      return { state: 'orphaned', journal: reread.journal, result: await onOrphaned?.({ journal: reread.journal, held }) };
    });
  } catch (error) {
    // Only a timeout acquiring the owner lock is translated; onOrphaned's own errors propagate.
    if (acquired || !(error instanceof ClaudeCodeLockTimeout)) throw error;
    // A successor may hold the lock past our timeout: a live active owner wins at any lock age.
    const latest = readCodexSwitchJournal(options);
    if (latest.state !== 'ok') return latest;
    if (await journalInProgress(latest.journal, options)) return { state: 'in-progress', journal: latest.journal };
    return { state: 'owner-lock-not-yet-stale', journal: latest.journal, retryAt: ownerLockRetryAt(options) };
  }
}

export type CodexSwitchResult = {
  outcome: 'ok' | 'noop' | 'failed' | 'refused' | 'reverted-by-codex';
  from: string | null;
  reason?: string; message?: string;
  switchId?: number; attemptId?: string;
  watch?: { state: 'pending'; until: number } | { state: 'stopped' | 'unresolved'; reason: string };
  lockLostAfterCommit?: boolean;
  /** Only on a `codex-stop-latched` refusal: the newest stop and its evidence row, or why the latch cannot be read. */
  latch?: CodexSwitchLatch;
};
export type CodexSwitchLatch =
  | { state: 'set'; newestStopId: number; evidence: string | null }
  | { state: 'unknown'; reason: string };
export interface SwitchCodexInput {
  target: string; trigger: string;
  /** Store uses leftRecoveryAt; the durable journal deliberately says leftRecoveryAtMs. */
  decision?: { leftHeadroom?: number | null; leftRecoveryAt?: number | null; leftTrigger?: SwitchDecisionTrigger | null };
}
function withRecordedFrom(
  result: Omit<CodexSwitchResult, 'from'>,
  from: string | null,
): CodexSwitchResult {
  return { ...result, from };
}

const switchResult = (from: string | null, reason: string, message?: string): CodexSwitchResult =>
  withRecordedFrom({ outcome: 'refused', reason, ...(message === undefined ? {} : { message }) }, from);
function stopContext(deps: CodexSwitchDeps, lifecycleId: number | null): CodexStopContext {
  return { store: deps.store, now: deps.now, buildStamp: deps.buildStamp === undefined ? readBuildStamp() : deps.buildStamp,
    flagEnabled: deps.flagEnabled ?? CODEX_SWITCH_COMMAND_ENABLED, lifecycleId, autoLog: deps.autoLog };
}
/**
 * The sweep after work that has already committed (a switch row or watch
 * verdicts), so its stop is recorded now. A failure must not change that
 * work's result; the latch check before the next switch sweeps again.
 */
function sweepAfterCommit(deps: CodexSwitchDeps, lifecycleId?: number | null): void {
  try { sweepCodexStops(stopContext(deps, lifecycleId === undefined ? deps.lifecycleId?.() ?? null : lifecycleId)); }
  catch { /* swept again at the next latch check */ }
}
/**
 * KTD6 and KTD17: record any stop not yet recorded, then ask the pure admission
 * function. Null admits the switch. The refusal is never persisted: a
 * `switch_log` row would itself be evidence the sweep reads.
 */
function stopRulesRefusal(deps: CodexSwitchDeps, input: SwitchCodexInput, from: string | null, lifecycleId: number | null): CodexSwitchResult | null {
  const context = stopContext(deps, lifecycleId);
  sweepCodexStops(context);
  const raw = deps.store.readCodexStageLog();
  const log = toStageLog(raw);
  const decision = admitCodexAction({ log, flagEnabled: context.flagEnabled, action: { kind: 'switch', trigger: input.trigger } });
  if (decision.admitted) return null;
  const result = switchResult(from, decision.refusal);
  if (decision.refusal !== 'codex-stop-latched') return result;
  const latch = deriveLatch(log);
  if (latch.state === 'unknown') result.latch = { state: 'unknown', reason: latch.reason };
  else if (latch.state === 'latched') {
    result.latch = { state: 'set', newestStopId: latch.newestStopId,
      evidence: raw.events.find((event) => event.id === latch.newestStopId)?.evidence ?? null };
  }
  return result;
}
const CHECK_CODE = /^[a-z][a-z0-9-]{0,63}$/;
/** Codes meaning a check could not evaluate (an unreadable lifecycle phase, a check that threw), not that it found a problem. */
const GATE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(['phase-unavailable', 'check-threw']);
/** The latest stage start, while its run is open: neither its stage's close nor any stop has been recorded since. */
function openStageRun(events: CodexStageEvent[]): CodexStageEvent | null {
  let index = events.length - 1;
  while (index >= 0 && events[index].kind !== 'stage-start') index -= 1;
  const start = events[index];
  if (!start) return null;
  const ended = events.slice(index + 1).some((event) => event.kind === 'latch-set' || (event.kind === 'stage-close' && event.stage === start.stage));
  return ended ? null : start;
}
/**
 * U9 and KTD13: while a stage run is open, run the two Codex doctor checks. A
 * FAIL, or a WARN whose `<check>:<code>` is not on the run's allow-list (its
 * start row's), records a stop keyed on the check, the code and that start row,
 * so a repeat in the run is not recorded twice but a restarted run stops anew.
 * The switch is then refused as latched. A check that could not evaluate
 * refuses this switch without recording a stop. No other doctor check runs
 * here: `relogin:7d` would stop a Codex stage on Anthropic evidence.
 */
async function doctorGateRefusal(deps: CodexSwitchDeps, input: SwitchCodexInput, from: string | null, lifecycleId: number | null): Promise<CodexSwitchResult | null> {
  const log = deps.store.readCodexStageLog();
  // An unreadable log was refused by the latch check before this one, and is refused again before the pre-switch refresh.
  if (log.status !== 'readable') return null;
  const start = openStageRun(log.events);
  if (!start) return null;
  const rawAllow = (start.detail as { allow?: unknown } | null)?.allow;
  const allow = Array.isArray(rawAllow) ? rawAllow.filter((pair): pair is string => typeof pair === 'string') : [];
  const dbPath = deps.dbPath ?? deps.store.dbPath;
  const lifecycle = lifecyclePhase(dbPath);
  const checks = [codexSlotsCheck(dbPath, lifecycle.phase), codexFirstSwitchCheck(dbPath, lifecycle, deps.now())]
    .map((check) => ({ check, code: check.code !== undefined && CHECK_CODE.test(check.code) ? check.code : 'uncoded' }));
  const offending = checks.filter(({ check, code }) => check.level === 'FAIL'
    || (check.level === 'WARN' && !allow.includes(`${check.name}:${code}`)));
  if (offending.length === 0) return null;
  // A check that could not run is not evidence: refuse this switch, unpersisted, rather than end the run on a busy read.
  if (offending.some(({ code }) => GATE_UNAVAILABLE_CODES.has(code))) return switchResult(from, 'codex-doctor-gate-unavailable');
  const [{ check: stop, code }] = offending;
  try {
    await withCodexSwitchLocks(deps, (assertHeld) => {
      assertHeld();
      recordCodexStop(stopContext(deps, lifecycleId), {
        pointer: `doctor:${stop.name}:${code}@${start.id}`,
        detail: { rule: 'doctor-not-allowed', check: stop.name, code, level: stop.level, message: stop.message,
          offending: offending.map(({ check, code: pairCode }) => `${check.name}:${pairCode}`) },
      });
    });
  } catch (error) {
    if (error instanceof ClaudeCodeLockTimeout) return switchRefusal(deps, input, 'switch-busy');
    if (error instanceof ProperLockfileCompromised || error instanceof CodexAuthLockCompromised) return switchResult(from, 'lock-lost');
    throw error;
  }
  const latched = stopRulesRefusal(deps, input, from, lifecycleId);
  if (latched) return latched;
  // The stop is recorded but the latch does not read as set: refuse fail-closed rather than switch past it.
  const result = switchResult(from, 'codex-stop-latched');
  result.latch = { state: 'unknown', reason: 'doctor-gate' };
  return result;
}
function journalDecision(decision: SwitchCodexInput['decision']): CodexSwitchJournal['decision'] {
  return decision ? { leftHeadroom: decision.leftHeadroom ?? null, leftRecoveryAtMs: decision.leftRecoveryAt ?? null,
    leftTrigger: decision.leftTrigger ?? null } : null;
}
function switchRefusal(deps: CodexSwitchDeps, input: SwitchCodexInput, reason: string): CodexSwitchResult {
  const from = deps.store.getCodexActiveLogin();
  recordCodexSwitchRefusal(deps, { from, target: input.target, trigger: input.trigger, reason });
  return switchResult(from, reason);
}
/**
 * CX3: the grant an ok commit leaves live, read under the switch lock. An ok verdict already ties the target's
 * SQLite head to auth.json (resolveRecoveryVerdict); the grant counts only when a fresh Keychain read holds it too.
 */
function landedTarget(
  slots: Pick<CodexSlots, 'readSlot'>,
  journal: Pick<CodexSwitchJournal, 'to' | 'target'>,
  live: CodexAuthDocument | undefined,
): { fp: string; adoptedExternal: boolean } | null {
  if (!live) return null;
  const fp = codexFingerprint(live);
  let keychainFp: string | null;
  try { keychainFp = codexFingerprint(slots.readSlot(journal.to, { fresh: true }).document); } catch { keychainFp = null; }
  return keychainFp === fp ? { fp, adoptedExternal: fp !== journal.target.fingerprint } : null;
}
function openSessionsJson(deps: CodexSwitchDeps, sessions: CodexProcess[]): string {
  if (!deps.dbPath) return JSON.stringify(sessions);
  const history = readCodexSwitchHistory(deps.dbPath, { journalDir: deps.journalDir });
  const sets = holderSets(history.rows, history.observations);
  return JSON.stringify(sessions.map((session) => ({ ...session, holderSet: identitiesHeldAt(session, sets) })));
}

/** C6-20: roll a durable journal forward, but never guess through a fence. */
export async function reconcileCodexRecoveryLocked(
  deps: CodexSwitchDeps,
  assertHeld: () => void,
): Promise<{ state: 'clear' } | { state: 'fenced'; reason: string; message: string; accounts: Set<string> | '*'; retryAt?: number }> {
  assertCodexRunSealed(deps);
  if (!deps.journalDir || !deps.slots || !deps.keychain || !deps.list) throw new Error('Codex recovery dependencies are required');
  const slots = deps.slots;
  const keychain = deps.keychain;
  const list = deps.list;
  const options: CodexSwitchJournalProbeOptions = { ...deps.journalOptions, journalDir: deps.journalDir, now: deps.now, liveness: deps.liveness };
  const fenced = (reason: string, accounts: Set<string> | '*', retryAt?: number, message = codexRecoveryFenceMessage(reason)) => ({
    state: 'fenced' as const, reason, accounts, message,
    ...(retryAt === undefined ? {} : { retryAt }),
  });
  const accountSet = (journal: CodexSwitchJournal, involved: string[] | '*' = []): Set<string> | '*' =>
    involved === '*' ? '*' : new Set([journal.from, journal.to, ...involved]);
  /** Slot B's document, or undefined when its Keychain item is missing or unreadable (target-changed only). */
  const readTargetSlot = (accountId: string): CodexAuthDocument | undefined => {
    try { return slots.readSlot(accountId, { fresh: true }).document; } catch { return undefined; }
  };
  /**
   * Without attribution, a slot's SQLite head may only resolve recovery when its Keychain copy
   * backs it (read fresh): a missing, unreadable or different copy is a split and maps to null.
   */
  const verifySlotHeads = (slotHeads: Map<string, string | null>): void => {
    for (const [accountId, head] of slotHeads) {
      if (head === null) continue;
      let keychainFp: string | null;
      try { keychainFp = codexFingerprint(slots.readSlot(accountId, { fresh: true }).document); } catch { keychainFp = null; }
      if (keychainFp !== head) slotHeads.set(accountId, null);
    }
  };

  const resolveJournal = async (journal: CodexSwitchJournal, held: HeldCodexSwitchJournalOwner): Promise<ReturnType<typeof fenced> | { state: 'clear' }> => {
    assertHeld(); held.assertHeld();
    if (deps.store.findCommittedSwitchByAttempt('openai-codex', journal.attemptId)) {
      deleteCodexSwitchJournalIf(deps.journalDir!, journal.attemptId, held, options);
      return { state: 'clear' };
    }
    const observed = await deps.readLive();
    const targetRow = deps.store.getCodexSlot(journal.to);
    // Once B has changed outside this attempt, that attempt can never become ok.
    // Keep this fact in the journal before an adoption can make B match live,
    // so a crash between that adoption and the terminal commit cannot erase it.
    let classified = journal.unresolved?.reason === 'target-changed' ? 'target-changed' as const
      : classifyPostPublish({ journal, observed, targetSlotFp: targetRow?.fingerprint ?? '' });
    // §3.1: an unstable or unreadable read is pending, target-changed included; nothing is written.
    if (classified === 'target-changed' && (observed.status === 'unstable' || observed.status === 'unreadable')) {
      return fenced(`journal-verify-${observed.status}`, accountSet(journal, journal.unresolved?.involvedAccounts));
    }
    const live = observed.status === 'ok' ? observed.doc : undefined;
    const liveIdentity = live ? codexIdentity(live) : null;
    if (classified === 'target-changed' && journal.unresolved?.reason !== 'target-changed') {
      const involved = [journal.from, journal.to];
      if (liveIdentity && deps.store.getCodexSlot(liveIdentity)) involved.push(liveIdentity);
      assertHeld(); held.assertHeld();
      if (!markCodexSwitchJournalUnresolved(held, journal.attemptId, 'target-changed', involved, options)) {
        throw new Error('Codex switch journal changed before recovery target-changed mark');
      }
    }
    const slotHeads = new Map<string, string | null>();
    for (const accountId of [journal.from, journal.to]) slotHeads.set(accountId, deps.store.getCodexSlot(accountId)?.fingerprint ?? null);
    if (liveIdentity) slotHeads.set(liveIdentity, deps.store.getCodexSlot(liveIdentity)?.fingerprint ?? null);
    let attribution: CodexPhaseAttribution | undefined;
    // A classified ok with B moved by a recorded adoption is decided by its attribution (§3.1).
    const targetMoved = (targetRow?.fingerprint ?? '') !== journal.target.fingerprint;
    const attribute = (typeof classified === 'object' && classified.status === 'external') || classified === 'target-changed'
      || (classified === 'ok' && targetMoved);
    // With no live document (wiped, missing, unstable, unreadable) or no slot B there is nothing to
    // attribute: the verdict fences, or is pending, without it.
    // A target-changed attempt can resolve without attribution (§3.1), so an unreadable slot B
    // only makes attribution unavailable: B then has no established head.
    let target: CodexAuthDocument | undefined;
    if (attribute && live && targetRow) {
      if (classified === 'target-changed') {
        target = readTargetSlot(journal.to);
      } else {
        // C6-20d: otherwise a missing or corrupt B is a DB/Keychain disagreement, i.e. a slot-split;
        // any other Keychain error propagates, as on the watch tick (C6-21-R1).
        const validated = readValidatedTargetSlot(slots, journal.to, targetRow.fingerprint ?? '');
        if (validated.state === 'unavailable') {
          const involved = liveIdentity === null ? '*'
            : [...new Set([journal.from, journal.to, ...(deps.store.getCodexSlot(liveIdentity) ? [liveIdentity] : [])])].sort();
          assertHeld(); held.assertHeld();
          if (!markCodexSwitchJournalUnresolved(held, journal.attemptId, 'slot-split', involved, options)) {
            throw new Error('Codex switch journal changed before recovery slot-split mark');
          }
          return fenced('slot-split', unionRecoveryAccounts([journal.from, journal.to], journal.unresolved?.involvedAccounts ?? [], involved));
        }
        target = validated.document;
      }
    }
    if (attribute && live && targetRow && !target) {
      slotHeads.set(journal.to, null);
      verifySlotHeads(slotHeads);
    }
    if (target && live && targetRow) {
      const targetFp = codexFingerprint(target);
      attribution = await attributeAndStash(deps, () => { assertHeld(); held.assertHeld(); }, {
        phase: 'recovery', target: { accountId: journal.to, document: target, fingerprint: targetRow.fingerprint ?? undefined },
        activeSlotId: journal.from, live, recordedSessions: journal.openSessions, slotHeads,
        beforeSave: (_db, _dbPath, slotId) => {
          if (slotId !== journal.to || codexFingerprint(live) === targetFp) return undefined;
          assertHeld(); held.assertHeld();
          if (!markCodexSwitchJournalAdoptingTarget(held, journal.attemptId, codexFingerprint(live), options)) {
            throw new Error('Codex switch journal changed before recovery target adoption');
          }
          return undefined;
        },
      });
    }
    const verdict = resolveRecoveryVerdict(classified, attribution, {
      phase: 'recovery', journal, targetSlotFingerprint: deps.store.getCodexSlot(journal.to)?.fingerprint ?? '', slotHeads, live,
    });
    if (verdict.class === 'pending') return fenced(`journal-verify-${verdict.status}`, accountSet(journal, journal.unresolved?.involvedAccounts));
    if (verdict.class === 'unresolved') {
      assertHeld(); held.assertHeld();
      if (!markCodexSwitchJournalUnresolved(held, journal.attemptId, verdict.reason, verdict.involvedAccounts, options)) {
        throw new Error('Codex switch journal changed before recovery unresolved mark');
      }
      // §3.1: the fenced set is unioned and never shrinks until cleared.
      return fenced(verdict.reason, unionRecoveryAccounts([journal.from, journal.to],
        journal.unresolved?.involvedAccounts ?? [], verdict.involvedAccounts));
    }
    const effect = verdict.effect;
    const activeAccountId = 'activeAccountId' in effect ? effect.activeAccountId : undefined;
    // C6-Q2: a resolved target-changed records the slot whose head the live file equals.
    const liveSlot = effect.outcome === 'failed' && effect.detail === 'target-changed' && live
      ? [...slotHeads].find(([, head]) => head === codexFingerprint(live))?.[0] : undefined;
    const accountId = effect.outcome === 'ok' ? journal.to : effect.outcome === 'reverted-by-codex' ? effect.accountId
      : liveSlot ?? (activeAccountId === null ? null : journal.from);
    const outcome: CodexSwitchResult['outcome'] = effect.outcome === 'quiet' ? 'ok' : effect.outcome === 'stopped' ? 'failed' : effect.outcome;
    const detail = effect.outcome === 'failed' ? effect.detail : effect.outcome === 'stopped' ? effect.reason : null;
    assertHeld(); held.assertHeld(); deps.crashAt?.('recovery-before-commit');
    // §3.1: a revert moves active_login to the slot found in the file (`adopt`); C6-Q2 likewise.
    const setBy = liveSlot || effect.outcome === 'reverted-by-codex' ? 'adopt' : 'journal';
    deps.store.commitCodexSwitch({ now: deps.now(), accountId, setBy, fromAccount: journal.from, toAccount: journal.to,
      trigger: journal.trigger, outcome, attempt: journal.attemptId, via: 'journal', openSessionsJson: openSessionsJson(deps, journal.openSessions),
      publishedAt: detail === 'not-published' ? null : journal.publishedAt,
      published: outcome === 'ok' ? landedTarget(slots, journal, live) : null, committedAt: deps.now(), detail,
      // The file the switch published, from its journal; a recovering process in another home never substitutes its own.
      watchedAuth: journal.watchedAuth ?? null,
      outgoing: journal.from, target: journal.to,
      observation: live ? { identity: liveIdentity, lineageFp: codexFingerprint(live) } : { identity: null, lineageFp: null },
      decision: { leftHeadroom: journal.decision?.leftHeadroom ?? null, leftRecoveryAt: journal.decision?.leftRecoveryAtMs ?? null,
        leftTrigger: journal.decision?.leftTrigger ?? null } });
    assertHeld(); held.assertHeld(); deps.crashAt?.('recovery-after-commit');
    deleteCodexSwitchJournalIf(deps.journalDir!, journal.attemptId, held, options);
    return { state: 'clear' };
  };

  const probe = await probeCodexSwitchJournal(options, ({ journal, held }) => resolveJournal(journal, held));
  if (probe.state === 'malformed') return fenced('switch-recovery-malformed', '*');
  if (probe.state === 'in-progress') {
    return fenced('journal-in-progress', accountSet(probe.journal, probe.journal.unresolved?.involvedAccounts), undefined,
      codexInFlightMessage('journal-in-progress'));
  }
  if (probe.state === 'owner-lock-not-yet-stale') {
    return fenced('journal-owner-lock-not-yet-stale', accountSet(probe.journal, probe.journal.unresolved?.involvedAccounts), probe.retryAt,
      codexInFlightMessage('journal-owner-lock-not-yet-stale'));
  }
  // A resolved journal does not clear a config fence that is also stored: go on to it.
  if (probe.state === 'orphaned' && probe.result?.state === 'fenced') return probe.result;

  const fence = parseCodexRecoveryFence(deps.store.getConfig('codex.recoveryFence'));
  if (deps.store.hasConfig('codex.recoveryFence') && fence === null) return fenced('switch-recovery-malformed', '*');
  if (fence === null) return { state: 'clear' };
  // A config fence has no credential bytes. Its switch row supplies context;
  // the current B head is deliberately re-read under these locks.
  const targetRow = deps.store.getCodexSlot(fence.to);
  const pseudoJournal: CodexSwitchJournal = { v: 2, attemptId: fence.attempt, from: fence.from, to: fence.to,
    target: { identity: codexIdentityParts(fence.to), fingerprint: targetRow?.fingerprint ?? '' }, adoptingTarget: [], trigger: 'manual', decision: null,
    openSessions: [], outgoing: { sha256: '', inode: -1 }, publishedAt: fence.publishedAt,
    owner: { pid: 1, lstart: 'fence', state: 'released' } };
  const observed = await deps.readLive();
  const live = observed.status === 'ok' ? observed.doc : undefined;
  const liveIdentity = live ? codexIdentity(live) : null;
  const slotHeads = new Map<string, string | null>([[fence.from, deps.store.getCodexSlot(fence.from)?.fingerprint ?? null], [fence.to, targetRow?.fingerprint ?? null]]);
  if (liveIdentity) slotHeads.set(liveIdentity, deps.store.getCodexSlot(liveIdentity)?.fingerprint ?? null);
  // A fence has no journaled target fingerprint, so a target-changed fence stays target-changed:
  // it resolves only once live equals a current slot head (§3.1, C6-Q2).
  // An unstable or unreadable read stays pending even for a target-changed fence (§3.1).
  const transient = observed.status === 'unstable' || observed.status === 'unreadable';
  const classified: CodexPostPublishClassification = fence.reason === 'target-changed' && !transient ? 'target-changed'
    : classifyPostPublish({ journal: pseudoJournal, observed, targetSlotFp: targetRow?.fingerprint ?? '' });
  const fencedAccounts = unionRecoveryAccounts([fence.from, fence.to], fence.involvedAccounts);
  // A fence created from a watch-time split may classify ok from SQLite alone. It cannot
  // resolve until B's fresh Keychain document backs that same head and identity.
  const holdTargetSlotSplit = () => {
    // §3.1: the live identity's managed slot is fenced whatever the attribution says.
    if (liveIdentity && deps.store.getCodexSlot(liveIdentity) && fencedAccounts !== '*' && !fencedAccounts.has(liveIdentity)) {
      assertHeld();
      deps.store.setRecoveryFence({ ...fence, involvedAccounts: [liveIdentity] });
      const stored = parseCodexRecoveryFence(deps.store.getConfig('codex.recoveryFence'));
      return fenced(stored?.reason ?? fence.reason, unionRecoveryAccounts([fence.from, fence.to], stored?.involvedAccounts ?? '*'));
    }
    return fenced(fence.reason, fencedAccounts);
  };
  if (classified === 'ok') {
    const targetValidation = readValidatedTargetSlot(slots, fence.to, targetRow?.fingerprint ?? '');
    if (targetValidation.state === 'unavailable' || !targetValidation.matchesHead || !targetValidation.matchesIdentity) return holdTargetSlotSplit();
  }
  let attribution: CodexPhaseAttribution | undefined;
  const external = typeof classified === 'object' && classified.status === 'external';
  const attribute = (external || classified === 'target-changed') && live && targetRow;
  // An external observation may only defer B's head check for an attribution that can
  // repair/adopt B; a foreign identity is never eligible for that exception.
  const externalTargetValidation = external && targetRow
    ? readValidatedTargetSlot(slots, fence.to, targetRow.fingerprint ?? '') : undefined;
  if (externalTargetValidation?.state === 'available' && !externalTargetValidation.matchesIdentity) return holdTargetSlotSplit();
  // An unreadable slot B makes attribution unavailable: B has no established head, and a fence
  // that needs attribution to resolve is kept as stored, with no write.
  const target = externalTargetValidation?.state === 'available' ? externalTargetValidation.document
    : external ? undefined : attribute ? readTargetSlot(fence.to) : undefined;
  if (attribute && !target) {
    if (classified !== 'target-changed') return holdTargetSlotSplit();
    slotHeads.set(fence.to, null);
    verifySlotHeads(slotHeads);
  }
  if (target && live && targetRow) {
    attribution = await attributeAndStash(deps, assertHeld, {
      phase: 'recovery', target: { accountId: fence.to, document: target, fingerprint: targetRow.fingerprint ?? undefined },
      activeSlotId: fence.from, live, recordedSessions: { switchId: fence.switchId }, slotHeads,
    });
  }
  // An external observation may repair/adopt B during attribution. Every other
  // external outcome must still leave B backed by its current head and identity.
  if (external) {
    const targetValidation = readValidatedTargetSlot(slots, fence.to, deps.store.getCodexSlot(fence.to)?.fingerprint ?? '');
    if (targetValidation.state === 'unavailable' || !targetValidation.matchesHead || !targetValidation.matchesIdentity) return holdTargetSlotSplit();
  }
  const verdict = resolveRecoveryVerdict(classified, attribution, { phase: 'recovery', journal: pseudoJournal,
    targetSlotFingerprint: deps.store.getCodexSlot(fence.to)?.fingerprint ?? '', slotHeads, live });
  if (verdict.class === 'pending') {
    return fenced(`journal-verify-${verdict.status}`, fencedAccounts);
  }
  if (verdict.class === 'unresolved') {
    assertHeld();
    deps.store.setRecoveryFence({ ...fence, reason: verdict.reason, involvedAccounts: verdict.involvedAccounts, since: fence.since });
    // Report what was stored (the store keeps a target-changed reason and unions the set), so this
    // call and later codexRecoveryFenceState reads agree.
    const stored = parseCodexRecoveryFence(deps.store.getConfig('codex.recoveryFence'));
    return fenced(stored?.reason ?? verdict.reason,
      unionRecoveryAccounts([fence.from, fence.to], fence.involvedAccounts, verdict.involvedAccounts, stored?.involvedAccounts ?? []));
  }
  const effect = verdict.effect;
  // C6-Q2: a resolved target-changed records the slot whose head the live file equals.
  const liveSlot = effect.outcome === 'failed' && effect.detail === 'target-changed' && live
    ? [...slotHeads].find(([, head]) => head === codexFingerprint(live))?.[0] : undefined;
  const setActive = effect.outcome === 'reverted-by-codex' ? effect.accountId
    : liveSlot ?? ('activeAccountId' in effect && effect.activeAccountId === null ? null : undefined);
  deps.crashAt?.('recovery-before-fence-commit');
  assertHeld();
  deps.store.commitFenceResolution({ fence, effect: effect as Parameters<Store['commitFenceResolution']>[0]['effect'], setActive,
    attempt: fence.attempt, now: deps.now() });
  return { state: 'clear' };
}

/** Take switch → auth, then perform the sole journal/fence clearing path. */
export async function reconcileCodexRecovery(deps: CodexSwitchDeps): Promise<Awaited<ReturnType<typeof reconcileCodexRecoveryLocked>>> {
  assertCodexRunSealed(deps);
  // No durable artifact means there is nothing to clear. This fast read avoids
  // serializing ordinary switches; a journal racing in after it is still seen
  // by freshen/phase L under the switch lock.
  if (deps.journalDir && codexRecoveryFenceState(deps.journalDir, deps.store).state === 'none') return { state: 'clear' };
  return withCodexSwitchLocks(deps, (assertHeld) => reconcileCodexRecoveryLocked(deps, assertHeld));
}

/** X10b: a watch row consumed this long after its until ends on one final observation (C6-22 row; U5 verdicts). */
export const CODEX_WATCH_OVERDUE_MS = 60_000;

export interface CodexWatch {
  switchId: number;
  outgoing: string;
  target: string;
  trigger: string;
  attempt: string;
  publishedAt: number;
  openSessions: CodexProcess[];
  nextAt?: number;
  until: number;
}

export type CodexWatchTickResult =
  | { state: 'quiet' }
  /** This process's auth.json is not the one the switch published, or that file is unknown: nothing was judged and the row stays. */
  | { state: 'other-auth-file' }
  /** A recovery fence is set: the watch keeps its row until the fence resolves or the watch goes overdue. */
  | { state: 'fenced' }
  | { state: 'reverted' }
  | { state: 'stopped'; reason: string }
  | { state: 'unresolved'; reason: string }
  | { state: 'inconclusive' };

/**
 * Ends, under the switch lock, an overdue watch its tick could not observe: `superseded` only
 * when a later committed switch moved away from its target in its lifecycle, else inconclusive.
 */
function endUnobservedOverdueWatch(deps: CodexSwitchDeps, watch: CodexWatch, assertSwitchHeld: () => void, error: unknown): CodexWatchTickResult {
  const superseded = deps.store.codexWatchSupersededByCommit(watch.switchId, watch.target);
  assertSwitchHeld();
  if (superseded) {
    deps.store.endCodexWatch({ switchId: watch.switchId, verdict: 'superseded', now: deps.now() });
    return { state: 'stopped', reason: 'superseded' };
  }
  deps.store.endCodexWatch({ switchId: watch.switchId, verdict: 'inconclusive', now: deps.now(),
    detail: { error: error instanceof Error ? error.message : String(error) } });
  return { state: 'inconclusive' };
}

/**
 * Which file a publication to `authPath` writes: the final path resolved as the publisher resolves it (a final-path
 * symlink is followed), named by its directory's device and inode and the file's real path. Null when it cannot be
 * resolved, which no watch accepts.
 */
export function codexAuthFileIdentity(authPath: string | undefined): string | null {
  if (!authPath) return null;
  try {
    const target = publishTarget(authPath);
    const directory = dirname(target);
    const stat = statSync(directory, { bigint: true });
    return `${stat.dev}:${stat.ino}:${join(realpathSync(directory), basename(target))}`;
  } catch {
    return null;
  }
}

/** One locked, phase-safe observation of a committed switch's live Codex file. */
export async function codexWatchTick(deps: CodexSwitchDeps, watch: CodexWatch): Promise<CodexWatchTickResult> {
  assertCodexRunSealed(deps);
  const startedAtOrAfterUntil = deps.now() >= watch.until;
  const admitted = await deps.admitted?.(watch.trigger) ?? { ok: true };
  if (!deps.dbPath) throw new Error('Codex switch lock requires dbPath');
  if (!deps.slots || !deps.keychain || !deps.list || !deps.journalDir) throw new Error('Codex watch dependencies are required');
  const dbPath = deps.dbPath;
  const slots = deps.slots;
  const keychain = deps.keychain;
  const list = deps.list;
  /**
   * The generation guard (§3), read as the overdue ending reads it: this watch's own fence resolution reports its
   * effect; a later ok switch away from the target in its lifecycle supersedes it; any other later publication may
   * be QLB's own write to the live file, so the watch ends inconclusive and attributes nothing.
   */
  const settledByRows = (): CodexWatchTickResult | undefined => {
    const publications = deps.store.codexWatchPublicationsAfter(watch.switchId, watch.attempt);
    const own = publications.ownFence;
    if (own?.outcome === 'reverted-by-codex') return { state: 'reverted' };
    if (own && own.outcome !== 'ok') return { state: 'stopped', reason: own.detail ?? own.outcome };
    // An ok resolution before until leaves the watch open: keep observing the live file.
    if (own && !deps.store.hasCodexWatch(watch.switchId)) return { state: 'quiet' };
    if (deps.store.codexWatchSupersededByCommit(watch.switchId, watch.target)) return { state: 'stopped', reason: 'superseded' };
    return publications.other ? { state: 'inconclusive' } : undefined;
  };
  const observe = async (assertHeld: () => void): Promise<CodexWatchTickResult> => {
    await deps.hooks?.afterWatchLock?.();
    // X10b: an overdue watch ends on this tick. It still makes one final live
    // observation under the lock, so a write-back after until records reverted.
    const overdue = deps.now() >= watch.until + CODEX_WATCH_OVERDUE_MS;
    const before = settledByRows();
    if (before) return before;
    // The locked form: this tick already holds switch → auth (no re-entry).
    const recovery = await reconcileCodexRecoveryLocked(deps, assertHeld);
    if (recovery.state === 'fenced') {
      if (!overdue) return { state: 'fenced' };
      // Only this switch's own fence makes the ending unresolved; any other fence leaves it unobserved.
      const ownFence = parseCodexRecoveryFence(deps.store.getConfig('codex.recoveryFence'))?.switchId === watch.switchId;
      return { state: 'stopped', reason: ownFence ? 'unresolved' : 'fenced' };
    }
    // A fence this recovery resolved already wrote its effect row: report it, never attribute again.
    // A later switch's orphaned journal it committed supersedes the watch or ends it inconclusive.
    const after = settledByRows();
    if (after) return after;
    // A caller that loaded the same watch already consumed it (its stop row is unpublished, so the rows miss it).
    if (!deps.store.hasCodexWatch(watch.switchId)) return { state: 'stopped', reason: 'superseded' };
    // A watch judges only the auth.json its switch published. Another CODEX_HOME's file, or an unknown one, is no
    // evidence: nothing is written, and the row waits for a run in its own home or ends inconclusive once overdue.
    const watchedAuth = deps.store.codexWatchedAuthFile(watch.switchId);
    if (watchedAuth === null || watchedAuth !== codexAuthFileIdentity(deps.authPath)) {
      return overdue ? { state: 'inconclusive' } : { state: 'other-auth-file' };
    }
    const observed = await deps.readLive();
    if (observed.status === 'missing') return { state: 'stopped', reason: 'logged-out' };
    if (observed.status === 'unstable' || observed.status === 'unreadable') {
      return deps.now() >= watch.until ? { state: 'inconclusive' } : { state: 'quiet' };
    }
    if (observed.status === 'wiped') {
      assertHeld(); deps.store.recordCodexObservation({ identity: null, lineageFp: null, by: 'qlb-watch', now: deps.now() });
      return { state: 'stopped', reason: 'wiped' };
    }
    const live = observed.doc;
    const liveIdentity = codexIdentity(live);
    const targetRow = deps.store.getCodexSlot(watch.target);
    if (!targetRow?.fingerprint) throw new Error('Codex watch target slot is missing');
    // Settled on target = live equals slot B's recorded head, as in recovery; anything else is attributed.
    const targetFp = targetRow.fingerprint;
    const classified: CodexPostPublishClassification = codexFingerprint(live) === targetFp ? 'ok' : { status: 'external', doc: live };
    const slotHeads = new Map<string, string | null>([
      [watch.outgoing, deps.store.getCodexSlot(watch.outgoing)?.fingerprint ?? null],
      [watch.target, targetRow.fingerprint],
    ]);
    if (liveIdentity) slotHeads.set(liveIdentity, deps.store.getCodexSlot(liveIdentity)?.fingerprint ?? null);
    // C6-21b: B's Keychain copy must be the DB-recorded head, even when the
    // live file equals that head; otherwise the DB/Keychain split is fenced.
    const fenceTargetSlotSplit = (): CodexWatchTickResult => {
      // Fence {A, B} plus, per §3.1, the live identity's managed slot (as recovery's unreadable-B branch); '*' with no identity.
      const involvedAccounts = liveIdentity === null ? '*'
        : [...new Set([watch.outgoing, watch.target, ...(deps.store.getCodexSlot(liveIdentity) ? [liveIdentity] : [])])].sort();
      const reason = 'slot-split';
      assertHeld(); deps.store.setRecoveryFence({ v: 1, switchId: watch.switchId, attempt: watch.attempt, from: watch.outgoing, to: watch.target,
        publishedAt: watch.publishedAt, reason, involvedAccounts, since: deps.now() });
      return overdue ? { state: 'stopped', reason: 'unresolved' } : { state: 'unresolved', reason };
    };
    const targetValidation = readValidatedTargetSlot(slots, watch.target, targetFp);
    // C6-21-R1 (from C6-20d): a missing, corrupt, or wrong-identity B is a split.
    // A non-head B may reach attribution only to repair/adopt B; every other
    // external outcome is checked again below.
    if (targetValidation.state === 'unavailable' || !targetValidation.matchesIdentity
      || (classified === 'ok' && !targetValidation.matchesHead)) return fenceTargetSlotSplit();
    const target = targetValidation.document;
    let attribution: CodexPhaseAttribution | undefined;
    if (typeof classified === 'object' && classified.status === 'external') {
      // After the committed switch, B is the active login.
      attribution = await attributeAndStash(deps, assertHeld, {
        phase: 'watch', target: { accountId: watch.target, document: target, fingerprint: targetFp },
        activeSlotId: watch.target, live, recordedSessions: watch.openSessions, slotHeads,
      });
    }
    if (typeof classified === 'object' && classified.status === 'external') {
      const freshTargetValidation = readValidatedTargetSlot(slots, watch.target, deps.store.getCodexSlot(watch.target)?.fingerprint ?? '');
      if (freshTargetValidation.state === 'unavailable' || !freshTargetValidation.matchesHead || !freshTargetValidation.matchesIdentity) {
        return fenceTargetSlotSplit();
      }
    }
    assertHeld(); deps.store.recordCodexObservation({ identity: liveIdentity, lineageFp: codexFingerprint(live), by: 'qlb-watch', now: deps.now() });
    const journal: Pick<CodexSwitchJournal, 'from' | 'to' | 'target' | 'adoptingTarget'> = {
      from: watch.outgoing, to: watch.target, target: { identity: codexIdentityParts(watch.target), fingerprint: targetFp }, adoptingTarget: [],
    };
    const verdict = resolveRecoveryVerdict(classified, attribution, { phase: 'watch', watch: journal,
      targetSlotFingerprint: deps.store.getCodexSlot(watch.target)?.fingerprint ?? '', slotHeads, live });
    // classified is ok or external, so the verdict is never pending.
    if (verdict.class === 'pending') throw new Error('Codex watch verdict cannot be pending');
    if (verdict.class === 'unresolved') {
      assertHeld(); deps.store.setRecoveryFence({ v: 1, switchId: watch.switchId, attempt: watch.attempt, from: watch.outgoing, to: watch.target,
        publishedAt: watch.publishedAt, reason: verdict.reason, involvedAccounts: verdict.involvedAccounts, since: deps.now() });
      return overdue ? { state: 'stopped', reason: 'unresolved' } : { state: 'unresolved', reason: verdict.reason };
    }
    const effect = verdict.effect;
    if (effect.outcome === 'quiet') return overdue ? { state: 'stopped', reason: 'late' } : { state: 'quiet' };
    if (effect.outcome === 'reverted-by-codex') {
      deps.crashAt?.('watch-before-revert-commit');
      assertHeld(); deps.store.commitCodexWatchRevert({ watch, setActive: effect.accountId, attempt: watch.attempt, now: deps.now() });
      return { state: 'reverted' };
    }
    if (effect.outcome === 'stopped' && effect.reason === 'unknown-live-identity') {
      assertHeld(); deps.store.commitCodexWatchStop({ watch, attempt: watch.attempt, now: deps.now() });
      return { state: 'stopped', reason: 'unknown-live-identity' };
    }
    // Missing and wiped returned above; failed/ok are post/recovery effects only.
    throw new Error(`Codex watch cannot apply the ${effect.outcome} effect`);
  };
  const end = (verdict: CodexWatchVerdict): void =>
    deps.store.endCodexWatch({ switchId: watch.switchId, verdict, now: deps.now() });
  return withCodexSwitchLock(dbPath, async (switchLock): Promise<CodexWatchTickResult> => {
    if (!admitted.ok) {
      switchLock.assertNotCompromised(); end('not-admitted');
      return { state: 'stopped', reason: 'not-admitted' };
    }
    try {
      return await withCodexAuthLock(deps.authLockOptions, async (authLock) => {
        const assertHeld = (): void => { switchLock.assertNotCompromised(); authLock.assertNotCompromised(); };
        const tick = await observe(assertHeld);
        const verdict = codexWatchVerdict(tick, startedAtOrAfterUntil);
        if (verdict !== null) { assertHeld(); end(verdict); }
        return tick;
      });
    } catch (error) {
      if (!(error instanceof ClaudeCodeLockTimeout) || deps.now() < watch.until + CODEX_WATCH_OVERDUE_MS) throw error;
      return endUnobservedOverdueWatch(deps, watch, () => switchLock.assertNotCompromised(), error);
    }
  });
}

/** Verdicts for the reasons a tick reports `stopped`; any other reason is this switch's fence ending failed. */
const STOPPED_WATCH_VERDICTS: Readonly<Record<string, CodexWatchVerdict>> = {
  'not-admitted': 'not-admitted',
  superseded: 'superseded',
  'logged-out': 'inconclusive',
  wiped: 'wiped',
  'unknown-live-identity': 'unknown-live-identity',
  late: 'late',
  // Overdue under a fence that is not this switch's: the target was never observed.
  fenced: 'inconclusive',
};

/**
 * The verdict a tick result ends its watch with, or null while the watch goes
 * on. `observedAtOrAfterUntil` is whether the tick began at or after `until`,
 * so a quiet tick that started earlier is never confirmed.
 */
export function codexWatchVerdict(tick: CodexWatchTickResult, observedAtOrAfterUntil: boolean): CodexWatchVerdict | null {
  switch (tick.state) {
    case 'quiet':
      return observedAtOrAfterUntil ? 'confirmed' : null;
    case 'fenced':
    case 'unresolved':
    case 'other-auth-file':
      return null;
    case 'reverted':
      return 'reverted';
    case 'inconclusive':
      return 'inconclusive';
    case 'stopped':
      return STOPPED_WATCH_VERDICTS[tick.reason] ?? 'unresolved';
  }
}

const foregroundWatchDelays = [1_000, 5_000, 30_000] as const;
const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Reconstruct a foreground watch result after its lock finalizer reports a takeover. */
function foregroundWatchResultFromDurable(
  deps: CodexSwitchDeps,
  result: CodexSwitchResult,
  watch: CodexWatch,
): CodexSwitchResult {
  const durable = deps.store.readCodexWatchDurableResult(watch.switchId, watch.attempt);
  if (durable.completion?.outcome === 'reverted-by-codex') {
    return withRecordedFrom({ ...result, outcome: 'reverted-by-codex', watch: { state: 'stopped', reason: 'reverted-by-codex' } }, result.from);
  }
  if (!durable.hasWatch) {
    return withRecordedFrom({ ...result, watch: { state: 'stopped', reason: durable.completion?.detail ?? durable.completion?.outcome ?? 'watch-consumed' } }, result.from);
  }
  if (durable.recoveryFence?.switchId === watch.switchId && durable.recoveryFence.attempt === watch.attempt) {
    return withRecordedFrom({ ...result, watch: { state: 'unresolved', reason: durable.recoveryFence.reason } }, result.from);
  }
  if (durable.hasSupersedingPublication) {
    return withRecordedFrom({ ...result, watch: { state: 'stopped', reason: 'superseded' } }, result.from);
  }
  return result;
}

/** Run the three short post-commit checks; durable C8 work starts at +2 minutes. */
async function runForegroundCodexWatches(deps: CodexSwitchDeps, result: CodexSwitchResult, watch: CodexWatch, lifecycleId: number | null): Promise<CodexSwitchResult> {
  try { return await foregroundCodexWatchChecks(deps, result, watch); } finally { sweepAfterCommit(deps, lifecycleId); }
}

async function foregroundCodexWatchChecks(deps: CodexSwitchDeps, result: CodexSwitchResult, watch: CodexWatch): Promise<CodexSwitchResult> {
  let previous = 0;
  for (const at of foregroundWatchDelays) {
    await (deps.sleep ?? sleepFor)(at - previous);
    previous = at;
    // A foreground check must not turn an already committed switch into a
    // failure merely because another QLB operation owns the lock. Its durable
    // watch remains for C8's later due pass.
    let tick: CodexWatchTickResult;
    try { tick = await codexWatchTick(deps, watch); }
    catch (error) {
      // Contention at one foreground point does not cancel the remaining
      // scheduled checks; the durable row still covers C8 after this window.
      if (error instanceof ClaudeCodeLockTimeout) continue;
      throw error;
    }
    if (tick.state === 'reverted') return withRecordedFrom({ ...result, outcome: 'reverted-by-codex', watch: { state: 'stopped', reason: 'reverted-by-codex' } }, result.from);
    if (tick.state === 'stopped' || tick.state === 'inconclusive') {
      return withRecordedFrom({ ...result, watch: { state: 'stopped', reason: tick.state === 'stopped' ? tick.reason : 'inconclusive' } }, result.from);
    }
    if (tick.state === 'unresolved') return withRecordedFrom({ ...result, watch: { state: 'unresolved', reason: tick.reason } }, result.from);
  }
  return result;
}

/** C8 consumer: process only due persisted watches; foreground switching never calls this. */
export async function runDueCodexWatches(deps: CodexSwitchDeps, now: number): Promise<void> {
  assertCodexRunSealed(deps);
  // Record a stop from any verdict written here now, even when a later tick throws.
  try { await runDueCodexWatchTicks(deps, now); } finally { sweepAfterCommit(deps); }
}

async function runDueCodexWatchTicks(deps: CodexSwitchDeps, now: number): Promise<void> {
  for (const watch of deps.store.listDueCodexWatches(now)) {
    // The due query is intentionally one batch, but time-sensitive X10b
    // decisions use the live clock for each row: lock waits can span a minute.
    // An overdue watch is ended by the tick itself, after one final observation.
    try { await codexWatchTick(deps, watch); }
    catch (error) {
      if (error instanceof ClaudeCodeLockTimeout || !deps.dbPath || deps.now() < watch.until + CODEX_WATCH_OVERDUE_MS) throw error;
      await withCodexSwitchLock(deps.dbPath, (held) => {
        endUnobservedOverdueWatch(deps, watch, () => held.assertNotCompromised(), error);
      });
      continue;
    }
    if (!deps.store.hasCodexWatch(watch.switchId)) continue;
    const afterTickNow = deps.now();
    const nextAt = [watch.publishedAt + 120_000, watch.until].find((at) => at > afterTickNow);
    // A fenced or unresolved tick, or a quiet one begun before until, remains due: it is retried until it ends or goes overdue.
    if (nextAt !== undefined) deps.store.advanceCodexWatch(watch.switchId, nextAt);
  }
}

/** A completed switch row's outgoing account, used for the step-7 session report. */
export interface CodexOldAccountSwitchRow {
  from: string;
}

/** A still-running process whose conservative holder set includes the switched-away account. */
export interface CodexOldAccountSession {
  pid: number;
  host: string;
  identities: string[];
  ambiguous: boolean;
}

function identitiesHeldAt(process: CodexProcess, sets: ReturnType<typeof holderSets>): string[] {
  const startedAt = startTime(process.lstart);
  const applicable = startedAt !== null
    ? sets.filter((set) => (set.startsAt === null || startedAt >= set.startsAt)
      && (set.endsAt === null || startedAt < set.endsAt))
    : sets;
  return [...new Set(applicable.flatMap((set) => set.identities))].sort();
}

/**
 * Step 7: report only live processes whose conservative holder set still includes
 * the account switched away from. A second read drops a process only once it is
 * provably gone, PID reuse included; one that `ps` cannot read stays listed.
 */
export async function listCodexOldAccountSessions(
  deps: Pick<CodexSwitchDeps, 'dbPath' | 'journalDir' | 'list' | 'liveness'>,
  switchRow: CodexOldAccountSwitchRow,
): Promise<CodexOldAccountSession[]> {
  if (!deps.dbPath || !deps.list) throw new Error('Codex old-account session dependencies are required');
  const history = readCodexSwitchHistory(deps.dbPath, { journalDir: deps.journalDir });
  const sets = holderSets(history.rows, history.observations);
  const liveness = deps.liveness ?? provenLiveness;
  const current = await deps.list();
  const sessions = await Promise.all(current.map(async (process) => {
    if (await liveness(process) === 'dead') return undefined;
    const identities = identitiesHeldAt(process, sets);
    if (!identities.includes(switchRow.from)) return undefined;
    return { pid: process.pid, host: process.host, identities, ambiguous: identities.length > 1 } satisfies CodexOldAccountSession;
  }));
  return sessions.filter((session): session is CodexOldAccountSession => session !== undefined)
    .sort((left, right) => left.pid - right.pid);
}

/** Exact §4.4.1 step-7 status/doctor text for a surviving old-account session. */
export function codexOldAccountLine(oldAccountAlias: string, session: CodexOldAccountSession): string {
  if (session.ambiguous) {
    return `Codex running on ${session.identities.join(' or ')} (started during a switch): pid ${session.pid} (${session.host}) — restart to resolve`;
  }
  return `Codex running on old account ${oldAccountAlias}: pid ${session.pid} (${session.host}) — restart`;
}

/** C6-18: switch through the journaled publication; C6-20 supplies recovery. */
export async function switchCodex(deps: CodexSwitchDeps, input: SwitchCodexInput): Promise<CodexSwitchResult> {
  assertCodexRunSealed(deps);
  let recordedFrom = deps.store.getCodexActiveLogin();
  const admitted = await deps.admitted?.(input.trigger) ?? { ok: true };
  if (!admitted.ok) return switchResult(recordedFrom, admitted.reason ?? admitted.code ?? 'not-admitted');
  // Read once; under the switch lock only lifecycle admission is read again, at the journal write.
  const lifecycleId = deps.lifecycleId?.() ?? null;
  // Before recovery, preflight and the pre-switch refresh: a latched qlb starts none of them (KTD16). The doctor gate
  // runs only after this first check, so it never records a stop beside one that already latched qlb.
  const stopRefusal = stopRulesRefusal(deps, input, recordedFrom, lifecycleId);
  if (stopRefusal) return stopRefusal;
  await deps.hooks?.beforeDoctorGate?.();
  const doctorRefusal = await doctorGateRefusal(deps, input, recordedFrom, lifecycleId);
  if (doctorRefusal) return doctorRefusal;
  const recovery = await reconcileCodexRecovery(deps);
  recordedFrom = deps.store.getCodexActiveLogin();
  if (recovery.state === 'fenced') return switchResult(recordedFrom, recovery.reason, recovery.message);
  const preflight = await preflightCodexLive(deps);
  recordedFrom = deps.store.getCodexActiveLogin();
  if (preflight.kind === 'refused') return switchResult(recordedFrom, preflight.reason);
  const preconditions = checkCodexSwitchPreconditions(deps, input, { deferSpendHeld: true });
  if (preconditions.kind === 'refused') return switchResult(recordedFrom, preconditions.reason);
  if (!deps.authPath || !deps.journalDir || !deps.slots || !deps.list) throw new Error('Codex switch dependencies are required');

  const options: CodexSwitchJournalOptions = { ...deps.journalOptions, journalDir: deps.journalDir, now: deps.now };
  let freshenRound = 0;
  // One budget for the attempt: the first observation plus five restarts (§4.4.1 steps 1 and 4).
  let observeRestarts = 0;
  while (freshenRound < 2) {
    // A stop committed since the last check, by recovery or by the previous round, refuses before the pre-switch refresh.
    const beforeFreshen = stopRulesRefusal(deps, input, deps.store.getCodexActiveLogin(), lifecycleId);
    if (beforeFreshen) return beforeFreshen;
    await deps.hooks?.beforeFreshenLock?.();
    const freshen = await freshenCodexTarget(deps, { target: input.target, now: deps.now(), trigger: input.trigger, lifecycleId });
    if (freshen.kind === 'not-admitted') {
      const refused = stopRulesRefusal(deps, input, deps.store.getCodexActiveLogin(), lifecycleId);
      if (refused) return refused;
      const result = switchResult(deps.store.getCodexActiveLogin(), freshen.refusal);
      if (freshen.refusal === 'codex-stop-latched') result.latch = { state: 'unknown', reason: 'latch-check-failed' };
      return result;
    }
    if (freshen.kind === 'refused') return switchRefusal(deps, input, freshen.reason);
    let journalExists = false; let released = false; let renamed = false; let commitFailed = false;
    let committed: CodexSwitchResult | undefined;
    let committedWatch: CodexWatch | undefined;
    let foregroundWatchesStarted = false;
    try {
      const result = await withCodexSwitchLocks(deps, async (assertHeld) => {
        const fence = codexRecoveryFenceState(deps.journalDir!, deps.store);
        if (fence.state === 'fenced') return { result: switchResult(deps.store.getCodexActiveLogin(), fence.reason, fence.message) };
        // A stop committed since the first check (during the pre-switch refresh, say) is caught here, before anything is published.
        const stopRefusal = stopRulesRefusal(deps, input, deps.store.getCodexActiveLogin(), lifecycleId);
        if (stopRefusal) return { result: stopRefusal };
        assertHeld();
        const again = checkCodexSwitchPreconditions(deps, input);
        if (again.kind === 'refused') return { result: switchResult(deps.store.getCodexActiveLogin(), again.reason) };
        // A changed file restarts at step 2 under the same locks, never at the freshen.
        for (;; observeRestarts += 1) {
          if (observeRestarts > 5) return { result: switchRefusal(deps, input, 'codex-writing') };
          let live: ObserveLiveCodexResult;
          try { live = await observeLiveCodex(deps, assertHeld); } catch (error) {
            if (error instanceof CodexLiveChanged) continue;
            throw error;
          }
          if (live.outcome === 'refused') return { result: switchRefusal(deps, input, live.reason) };
          const outgoing = live.outgoing;
          if (codexIdentity(outgoing.document) === input.target) {
            assertHeld(); const now = deps.now();
            const id = deps.store.commitCodexSwitch({ now, accountId: input.target, setBy: input.trigger === 'manual' ? 'manual' : 'auto',
              fromAccount: input.target, toAccount: input.target, trigger: input.trigger, outcome: 'noop', attempt: deps.attempt,
              via: 'switch', openSessionsJson: '[]', publishedAt: null, published: null, committedAt: now, outgoing: input.target, target: input.target,
              observation: { identity: input.target, lineageFp: codexFingerprint(outgoing.document) },
              decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null } });
            committed = withRecordedFrom({ outcome: 'noop', switchId: id, attemptId: deps.attempt }, input.target);
            return { result: committed };
          }
          const target = deps.slots!.readSlot(input.target, { fresh: true });
          const targetIdentity = codexIdentity(target.document); const targetRow = deps.store.getCodexSlot(input.target);
          if (!targetIdentity || targetIdentity !== input.target || targetRow?.fingerprint !== codexFingerprint(target.document)) {
            return { result: switchRefusal(deps, input, 'target-slot-split') };
          }
          if (!expiresAfter(target.document, deps.now() + 300_000)) return { retryFreshen: true };
          // C6-10 owner identity: this process's `ps` start time, which provenLiveness compares. Read before the last live
          // observation, so no `ps` runs between that observation and the rename.
          const owner = deps.journalOwner ?? { pid: process.pid, lstart: await (deps.ownStartTime ?? ownStartTime)() };
          const sessions = await deps.list!(); const cas = await deps.readLive();
          if (!sameLiveObservation({ status: 'ok', doc: outgoing.document, sha256: outgoing.sha256, inode: outgoing.inode }, cas)) continue;
          assertHeld();
          const decision = journalDecision(input.decision);
          return withCodexSwitchJournalOwner(options, async (held) => {
            assertHeld(); held.assertHeld();
            await deps.hooks?.beforeJournal?.();
            const stillAdmitted = await deps.admitted?.(input.trigger) ?? { ok: true };
            if (!stillAdmitted.ok) return { result: switchResult(deps.store.getCodexActiveLogin(), stillAdmitted.reason ?? stillAdmitted.code ?? 'not-admitted') };
            const refusedAtJournal = stopRulesRefusal(deps, input, deps.store.getCodexActiveLogin(), lifecycleId);
            if (refusedAtJournal) return { result: refusedAtJournal };
            const publishedAt = deps.now();
            const journal: CodexSwitchJournal = { v: 2, attemptId: deps.attempt,
              from: codexIdentity(outgoing.document) ?? deps.store.getCodexActiveLogin() ?? '', to: input.target,
              target: { identity: codexIdentityParts(targetIdentity), fingerprint: codexFingerprint(target.document) }, adoptingTarget: [], trigger: input.trigger,
              decision, openSessions: sessions, outgoing: { sha256: outgoing.sha256, inode: outgoing.inode }, publishedAt,
              owner: { ...owner, state: 'active' } };
            // The file this publication writes, recorded before it is written, so its watch is bound to it whoever commits.
            const watchedAuth = codexAuthFileIdentity(deps.authPath);
            if (watchedAuth !== null) journal.watchedAuth = watchedAuth;
            if (!journal.from) throw new Error('Codex switch outgoing identity is required');
            recordedFrom = journal.from;
            writeCodexSwitchJournal(journal, options); journalExists = true;
            try {
              assertHeld(); held.assertHeld(); await deps.hooks?.beforeRename?.();
              assertHeld(); held.assertHeld();
              const publish = await publishCodexAuth(deps.authPath!, target.document); renamed = publish.stage === 'published';
              if (renamed) await deps.hooks?.afterRename?.();
              assertHeld(); held.assertHeld(); await deps.hooks?.beforeVerify?.();
              const observed = await deps.readLive();
              const classified = classifyPostPublish({ journal, publish, observed, targetSlotFp: targetRow.fingerprint! });
              // Missing verify reads are deliberately retried by recovery rather
              // than being turned into a logged-out fence by this first attempt.
              // A thrown rename is not-landed whatever the verify read shows (§3.1).
              if (classified !== 'not-landed'
                && (observed.status === 'missing' || observed.status === 'unstable' || observed.status === 'unreadable')) {
                assertHeld(); held.assertHeld();
                releaseCodexSwitchJournalHeld(held, deps.attempt, options); released = true;
                const pendingResult = withRecordedFrom({ outcome: 'failed', reason: `verify-${observed.status}`, attemptId: deps.attempt }, journal.from);
                return { result: pendingResult };
              }

              let attribution: CodexPhaseAttribution | undefined;
              let currentTarget = deps.store.getCodexSlot(input.target);
              const slotHeads = new Map<string, string | null>();
              for (const accountId of [journal.from, journal.to]) slotHeads.set(accountId, deps.store.getCodexSlot(accountId)?.fingerprint ?? null);
              const liveDocument = observed.status === 'ok' ? observed.doc : undefined;
              const liveIdentity = liveDocument ? codexIdentity(liveDocument) : null;
              if (liveIdentity !== null) slotHeads.set(liveIdentity, deps.store.getCodexSlot(liveIdentity)?.fingerprint ?? null);

              if (typeof classified === 'object' && classified.status === 'external' || classified === 'target-changed') {
                if (!currentTarget) throw new Error('Codex target slot disappeared during post-publish verification');
                const currentTargetDocument = observationDeps(deps).slots.readSlot(input.target, { fresh: true }).document;
                const currentTargetFp = codexFingerprint(currentTargetDocument);
                attribution = await attributeAndStash(deps, () => { assertHeld(); held.assertHeld(); }, {
                  phase: 'post',
                  target: { accountId: input.target, document: currentTargetDocument, fingerprint: currentTarget.fingerprint ?? undefined },
                  activeSlotId: journal.from,
                  live: liveDocument!,
                  // Post-publish aliveBefore comes from the journal snapshot,
                  // so a holder that exits before verification still counts.
                  recordedSessions: journal.openSessions,
                  slotHeads,
                  // The durable acknowledgement has to precede the target-slot
                  // adoption: a crash after attribution must not reclassify B′ as
                  // an import that replaced the original target.  It is written
                  // inside attribution's save, so a verdict that adopts nothing
                  // onto B (target-ancestor, slot-split) never records it (X17).
                  beforeSave: (_db, _dbPath, slotId) => {
                    if (slotId !== input.target || !liveDocument || codexFingerprint(liveDocument) === currentTargetFp) return undefined;
                    assertHeld(); held.assertHeld();
                    if (!markCodexSwitchJournalAdoptingTarget(held, deps.attempt, codexFingerprint(liveDocument), options)) {
                      throw new Error('Codex switch journal changed before the target adoption was recorded');
                    }
                    return undefined;
                  },
                });
                currentTarget = deps.store.getCodexSlot(input.target);
              }

              const verdict = resolveRecoveryVerdict(classified, attribution, {
                phase: 'post', journal, targetSlotFingerprint: currentTarget?.fingerprint ?? '',
                slotHeads, live: liveDocument,
              });
              if (verdict.class === 'pending') {
                assertHeld(); held.assertHeld();
                releaseCodexSwitchJournalHeld(held, deps.attempt, options); released = true;
                const pendingResult = withRecordedFrom({ outcome: 'failed', reason: `verify-${verdict.status}`, attemptId: deps.attempt }, journal.from);
                return { result: pendingResult };
              }
              if (verdict.class === 'unresolved') {
                assertHeld(); held.assertHeld();
                if (!markCodexSwitchJournalUnresolved(held, deps.attempt, verdict.reason, verdict.involvedAccounts, options)) {
                  throw new Error('Codex switch journal changed before the unresolved verdict was recorded');
                }
                releaseCodexSwitchJournalHeld(held, deps.attempt, options); released = true;
                const unresolvedResult = withRecordedFrom({ outcome: 'failed', reason: verdict.reason,
                  message: codexRecoveryFenceMessage(verdict.reason), attemptId: deps.attempt }, journal.from);
                return { result: unresolvedResult };
              }

              const effect = verdict.effect;
              assertHeld(); held.assertHeld(); const now = deps.now();
              const outcome: CodexSwitchResult['outcome'] = effect.outcome === 'quiet' || effect.outcome === 'stopped'
                ? effect.outcome === 'quiet' ? 'ok' : 'failed' : effect.outcome;
              const activeAccountId = 'activeAccountId' in effect ? effect.activeAccountId : undefined;
              const accountId = effect.outcome === 'ok' ? input.target
                : effect.outcome === 'reverted-by-codex' ? effect.accountId
                  : activeAccountId === null ? null : journal.from;
              const setBy = effect.outcome === 'reverted-by-codex' || activeAccountId === null
                ? 'adopt' : input.trigger === 'manual' ? 'manual' : 'auto';
              const detail = effect.outcome === 'failed' ? effect.detail : null;
              let id: number;
              try {
                id = deps.store.commitCodexSwitch({ now, accountId, setBy, fromAccount: journal.from, toAccount: input.target,
                  trigger: input.trigger, outcome, attempt: deps.attempt, via: 'switch', openSessionsJson: openSessionsJson(deps, sessions),
                  // I11: a not-landed row is the Q1 marker, so it never carries a publish time.
                  publishedAt: detail === 'not-published' ? null : publishedAt,
                  published: outcome === 'ok' ? landedTarget(deps.slots!, journal, liveDocument) : null, committedAt: now, detail,
                  watchedAuth: journal.watchedAuth ?? null,
                  outgoing: journal.from, target: input.target,
                  // The observation describes the document actually read: a not-landed
                  // row keeps C6-18's outgoing observation, and a wiped read is null/null
                  // (as in the pre-switch step), which records the wiped event.
                  observation: detail === 'not-published'
                    ? { identity: journal.from, lineageFp: codexFingerprint(outgoing.document) }
                    : liveDocument ? { identity: liveIdentity, lineageFp: codexFingerprint(liveDocument) }
                      : { identity: null, lineageFp: null },
                  decision: { leftHeadroom: decision?.leftHeadroom ?? null, leftRecoveryAt: decision?.leftRecoveryAtMs ?? null,
                    leftTrigger: decision?.leftTrigger ?? null } });
              } catch (error) { commitFailed = true; throw error; }
              if (outcome === 'ok') {
                committedWatch = { switchId: id, outgoing: journal.from, target: input.target, trigger: input.trigger,
                  attempt: deps.attempt, publishedAt, openSessions: sessions, nextAt: now + 120_000, until: now + 300_000 };
              }
              committed = withRecordedFrom({ outcome, switchId: id, attemptId: deps.attempt,
                ...(outcome === 'ok' ? { watch: { state: 'pending' as const, until: now + 300_000 } } : {}) }, journal.from);
              assertHeld(); held.assertHeld(); deleteCodexSwitchJournalIf(deps.journalDir!, deps.attempt, held, options); journalExists = false;
              return { result: committed };
            } catch (error) {
              // C6-10: a kept journal is released before the owner lock is.
              try { releaseCodexSwitchJournalHeld(held, deps.attempt, options); released = true; } catch { /* re-acquired below */ }
              throw error;
            }
          });
        }
      });
      if ('retryFreshen' in result) { freshenRound += 1; continue; }
      if (committedWatch && result.result.outcome === 'ok') {
        foregroundWatchesStarted = true;
        return await runForegroundCodexWatches(deps, result.result, committedWatch, lifecycleId);
      }
      // A committed failure or revert is itself stop evidence.
      if (committed) sweepAfterCommit(deps, lifecycleId);
      return result.result;
    } catch (error) {
      if (journalExists && !released) {
        try { await releaseCodexSwitchJournal(deps.attempt, options); } catch { /* preserved journal wins */ }
      }
      if (error instanceof ClaudeCodeLockTimeout) return switchRefusal(deps, input, 'switch-busy');
      if (error instanceof ProperLockfileCompromised || error instanceof CodexAuthLockCompromised) {
        if (committed) {
          const committedResult = foregroundWatchesStarted && committedWatch
            ? foregroundWatchResultFromDurable(deps, committed, committedWatch) : committed;
          return withRecordedFrom({ ...committedResult, lockLostAfterCommit: true }, committedResult.from);
        }
        if (renamed) return withRecordedFrom({ outcome: 'failed', reason: 'lock-lost-after-publish', attemptId: deps.attempt }, recordedFrom);
        return switchResult(recordedFrom, 'lock-lost');
      }
      // Only the commit itself maps to commit-failed; a committed attempt keeps its outcome.
      if (committed) { sweepAfterCommit(deps, lifecycleId); return committed; }
      if (commitFailed) return withRecordedFrom({ outcome: 'failed', reason: 'commit-failed', attemptId: deps.attempt }, recordedFrom);
      throw error;
    } finally { finishCodexSwitchAttempt(deps.attempt); }
  }
  return switchRefusal(deps, input, 'target-freshen-too-close');
}
