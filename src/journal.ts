import { createHash } from 'node:crypto';
import { rethrowPinRefusal } from './credential-pin';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { credentialFingerprint, type JsonObject } from './anthropic-oauth';
import { readClaudeConfig, readLiveClaudeCredentials, spliceOauthAccount, writeLiveClaudeCredentials } from './cc-credentials';
import { ClaudeCodeLockTimeout, ClaudeSwitchWriteFence, ProperLockfileCompromised, withClaudeConfigPathLock, withClaudeCredentialLocks, withClaudeSwitchLock } from './cc-locks';
import { claudePaths } from './cc-paths';
import {
  deleteStagedRollback,
  readStagedRollback,
  probeClaudeSwitchJournalOwner,
  readClaudeSwitchJournal,
  validateClaudeSwitchJournalIdentity,
  withClaudeSwitchJournalOwner,
  type ClaudeSwitchJournal,
  type ClaudeSwitchJournalOptions,
} from './cc-switch-journal';
import { checkClaudeCswapProcessPrecondition, fenceClaudeSwitchDeps, restoreConfigFromJournal, restoreLiveFromStaged, sameAccountCredential, targetOauthAccount, type ClaudeSwitchDeps } from './cc-switch';
import { CLAUDE_RELOGIN_FALLBACK } from './claude-login-expiry';
import { isCredentialNotFound } from './credential-backends';
import { atomicWriteText } from './fsutil';
import { provenLiveness, type ProcessLiveness } from './process-sighting';

function optionsFor(deps: ClaudeSwitchDeps): ClaudeSwitchJournalOptions {
  const paths = deps.live.paths ?? claudePaths({ home: deps.live.home ?? deps.home, env: deps.live.env ?? deps.env });
  return {
    journalDir: deps.journalDir,
    home: deps.home,
    env: deps.env,
    configPath: paths.globalConfigPath,
    keychainService: paths.keychainService,
  };
}

function sha256(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }

function finished(deps: ClaudeSwitchDeps, journal: ClaudeSwitchJournal): boolean {
  return journal.committed !== undefined
    || journal.closed !== null
    || deps.store.findCommittedSwitchByAttempt('anthropic', journal.attemptId) !== null;
}

function ownerLiveness(deps: ClaudeSwitchDeps, journal: ClaudeSwitchJournal): Promise<ProcessLiveness> {
  return (deps.ownerLiveness ?? provenLiveness)(journal.owner);
}

/** Why resolve leaves a journal to its owner: the owner still runs, or `ps` cannot show that it has stopped. */
function ownerRefusal(liveness: ProcessLiveness): string | null {
  if (liveness === 'dead') return null;
  return liveness === 'alive' ? 'owner-alive' : 'owner-liveness-unknown';
}

function journalIdentityValid(deps: ClaudeSwitchDeps, journal: ClaudeSwitchJournal): boolean {
  return validateClaudeSwitchJournalIdentity(journal, deps.slots.listSlots());
}

export type ClaudeJournalResolveDirection = 'forward' | 'back';
export type ClaudeJournalResolveResult = { outcome: 'resolved' | 'refused'; reason?: string; fingerprints?: string[]; cleanup?: string[] };

function prefix(fingerprint: string | null | undefined): string | null {
  return fingerprint == null ? null : fingerprint.replace(/^sha256(?:-full)?:/, '').slice(0, 12);
}

async function cleanupResolvedJournal(close: () => void, stage: () => Promise<void>, remove: () => void): Promise<string[]> {
  try { close(); } catch { return ['journal']; }
  try { await stage(); } catch { return ['staged']; }
  try { remove(); } catch { return ['journal']; }
  return [];
}

/**
 * Resolve a dead owner's unfinished journal only on explicit operator request;
 * forward completes it while automatic reconciliation remains rollback-only.
 */
export async function resolveClaudeSwitchJournal(
  deps: ClaudeSwitchDeps,
  direction: ClaudeJournalResolveDirection,
): Promise<ClaudeJournalResolveResult> {
  const cswap = checkClaudeCswapProcessPrecondition(deps);
  if (cswap !== null) return { outcome: 'refused', reason: cswap };
  const options = optionsFor(deps);
  const initial = readClaudeSwitchJournal(options);
  if (initial.state !== 'ok') return { outcome: 'refused', reason: initial.state === 'absent' ? 'journal-absent' : 'journal-malformed' };
  if (!journalIdentityValid(deps, initial.journal)) return { outcome: 'refused', reason: 'journal-identity-invalid' };
  if (finished(deps, initial.journal)) return { outcome: 'refused', reason: 'journal-finished' };
  if (probeClaudeSwitchJournalOwner(options) === 'held') return { outcome: 'refused', reason: 'owner-alive' };
  const leftToOwner = ownerRefusal(await ownerLiveness(deps, initial.journal));
  if (leftToOwner !== null) return { outcome: 'refused', reason: leftToOwner };
  const paths = deps.live.paths ?? claudePaths({ home: deps.live.home ?? deps.home, env: deps.live.env ?? deps.env });
  const switchLock = deps.locks?.switch ?? withClaudeSwitchLock;
  const credentialLock = deps.locks?.credential ?? withClaudeCredentialLocks;
  const ownerLock = deps.locks?.owner ?? withClaudeSwitchJournalOwner;
  const configLock = deps.locks?.configPath ?? withClaudeConfigPathLock;
  const unfenced = deps;
  let resolved: ClaudeJournalResolveResult | undefined;
  try {
    return await switchLock(async (held) => {
    const fence = new ClaudeSwitchWriteFence(held);
    // Under the lock, every effect goes through the fenced deps.
    const deps = fenceClaudeSwitchDeps(unfenced, fence);
    const { update, remove } = deps.journalOps;
    try {
    return await credentialLock({ configDir: paths.configHome, env: deps.env }, async (credentialHeld) => ownerLock(options, async (ownerHeld) => {
    const reread = readClaudeSwitchJournal(options);
    if (reread.state !== 'ok') return { outcome: 'refused', reason: reread.state === 'absent' ? 'journal-absent' : 'journal-malformed' };
    const journal = reread.journal;
    if (!journalIdentityValid(deps, journal)) return { outcome: 'refused', reason: 'journal-identity-invalid' };
    if (finished(deps, journal)) return { outcome: 'refused', reason: 'journal-finished' };
    const leftToOwner = ownerRefusal(await ownerLiveness(deps, journal));
    if (leftToOwner !== null) return { outcome: 'refused', reason: leftToOwner };
    const lockedCswap = checkClaudeCswapProcessPrecondition(deps);
    if (lockedCswap !== null) return { outcome: 'refused', reason: lockedCswap };

    if (direction === 'back') {
      let staged: string | null = null;
      let live: string | null = null;
      const outgoing = deps.slots.getSlot(journal.from);
      if (journal.credentialsWriteStarted) {
        try { staged = await readStagedRollback(deps.live.backend, journal.stagedBlobService); }
        catch { return { outcome: 'refused', reason: 'staged-unreadable' }; }
        if (staged === null) return { outcome: 'refused', reason: 'staged-unreadable' };
        try { live = await readLiveClaudeCredentials(deps.live); }
        catch (error) { rethrowPinRefusal(error); return { outcome: 'refused', reason: 'live-unreadable' }; }
        const liveFingerprint = credentialFingerprint(live);
        if (journal.credentialsWrittenHash === null) return { outcome: 'refused', reason: 'live-not-outgoing' };
        if (live !== staged && sha256(live) !== journal.credentialsWrittenHash
          && liveFingerprint !== outgoing?.fingerprint && liveFingerprint !== outgoing?.prevFingerprint) {
          return { outcome: 'refused', reason: 'live-not-outgoing' };
        }
      }
      await configLock(journal.configPath, { env: deps.env }, (held) => restoreConfigFromJournal(deps, journal, held));
      if (journal.credentialsWriteStarted && staged !== null && live !== null && sha256(live) === journal.credentialsWrittenHash) {
        await writeLiveClaudeCredentials(staged, deps.live, credentialHeld);
      }
      deps.store.recordSwitch({ ts: deps.now(), provider: 'anthropic', fromAccount: journal.from, toAccount: journal.to,
        trigger: journal.trigger, outcome: 'rolled-back', detail: journal.republish ? 'republish:journal-back' : 'journal-back', injected: journal.injected,
        stepsJson: JSON.stringify({ attempt: journal.attemptId }) });
      const cleanup = await cleanupResolvedJournal(
        () => update(ownerHeld, { closed: 'rolled-back' }, options),
        () => deleteStagedRollback(deps.live.backend, journal.stagedBlobService),
        () => remove(ownerHeld, options),
      );
      resolved = { outcome: 'resolved', fingerprints: [prefix(outgoing?.fingerprint), prefix(outgoing?.prevFingerprint)].filter((value): value is string => value !== null), cleanup };
      return resolved;
    }

    if (!journal.credentialsWritten) return { outcome: 'refused', reason: 'credentials-not-written' };
    let live: string;
    let target: string;
    try { live = await readLiveClaudeCredentials(deps.live); }
    catch (error) { rethrowPinRefusal(error); return { outcome: 'refused', reason: 'live-unreadable' }; }
    try { target = (await deps.slots.readSlot(journal.to, { fresh: true })).credential; }
    catch (error) {
      if (!isCredentialNotFound(error)) return { outcome: 'refused', reason: 'target-unreadable' };
      deps.warn?.(`Claude slot ${journal.to}: its stored login was removed. Run \`qlb claude journal resolve --back\`; once it resolves, log in to Claude Code as this account and run \`qlb claude add --replace ${journal.to}\`; ${CLAUDE_RELOGIN_FALLBACK}`);
      return { outcome: 'refused', reason: 'target-slot-removed' };
    }
    if (!sameAccountCredential(target, live)) return { outcome: 'refused', reason: 'target-lineage-missing' };
    const oauth = targetOauthAccount(deps.slots.getSlot(journal.to)?.configJson, journal.to);
    if (oauth === null) return { outcome: 'refused', reason: 'target-invalid' };
    const configResult = await configLock(journal.configPath, { env: deps.env }, async (held): Promise<string | null> => {
      let raw: string;
      let original: JsonObject['oauthAccount'];
      try {
        raw = (deps.live.readText ?? ((path: string) => readFileSync(path, 'utf8')))(journal.configPath);
        original = readClaudeConfig(journal.configPath, () => raw).oauthAccount;
      } catch { return 'config-invalid'; }
      const fromOauthAccount = original && typeof original === 'object' && !Array.isArray(original) ? original as JsonObject : null;
      if (journal.configWriteStarted) {
        if (journal.configWrittenHash !== null && sha256(raw) === journal.configWrittenHash) return null;
        if (journal.configText === null || raw !== journal.configText) return 'config-moved';
      }
      let planned: string | undefined;
      await spliceOauthAccount(journal.configPath, oauth, held, { readText: () => raw, writeText: (_path, text) => { planned = text; } });
      if (planned === undefined) throw new Error('config-plan-failed');
      if (journal.configWriteStarted) {
        if (journal.configWrittenHash === null || sha256(planned) !== journal.configWrittenHash) return 'config-moved';
      } else {
        update(ownerHeld, { step: 8, configText: raw, fromOauthAccount, configWrittenHash: sha256(planned), configWriteStarted: true }, options);
      }
      (deps.live.writeText ?? ((path: string, text: string) => { atomicWriteText(path, text, { mode: 0o600 }); }))(journal.configPath, planned);
      update(ownerHeld, { configWritten: true }, options);
      return null;
    });
    if (configResult !== null) return { outcome: 'refused', reason: configResult };
    deps.store.commitClaudeSwitch({ now: deps.now(), fromAccount: journal.from, toAccount: journal.to, trigger: journal.trigger,
      setBy: 'journal', attempt: journal.attemptId, outgoingKind: journal.outgoingKind,
      bindingJson: journal.bindingJson, stepsJson: JSON.stringify({ attempt: journal.attemptId, started: [8, 9] }),
      publishedAt: journal.publishedAt ?? null, injected: journal.injected,
      detail: journal.republish ? 'republish' : 'journal-forward', republish: journal.republish, decision: journal.decision });
    const cleanup = await cleanupResolvedJournal(
      () => update(ownerHeld, { committed: deps.now() }, options),
      () => deleteStagedRollback(deps.live.backend, journal.stagedBlobService),
      () => remove(ownerHeld, options),
    );
    resolved = { outcome: 'resolved', fingerprints: [prefix(credentialFingerprint(live))].filter((value): value is string => value !== null), cleanup };
    return resolved;
    }));
    } catch (error) {
      // With the lock lost, its journal handling wins over a pin refusal, which recurs at the next credential call.
      if (!fence.lost) throw error;
      deps.warn?.('another QLB process took over the Claude switch lock, so journal resolve stopped before its next write; run it again');
      if (fence.writes === 0) return { outcome: 'refused', reason: 'lock-timeout' };
      throw fence.lost;
    }
    }, { home: deps.home, env: deps.env });
  } catch (error) {
    if (resolved !== undefined && (error instanceof ClaudeCodeLockTimeout || error instanceof ProperLockfileCompromised)) {
      return { ...resolved, cleanup: [...(resolved.cleanup ?? []), ...(resolved.cleanup?.includes('lock-timeout') ? [] : ['lock-timeout'])] };
    }
    throw error;
  }
}

/**
 * Recover an orphaned, unfinished Claude switch by rolling its live effects
 * back. This deliberately never completes a switch forward.
 */
export async function reconcileClaudeSwitch(deps: ClaudeSwitchDeps): Promise<void> {
  // S24 must prevent recovery from acquiring any Claude Code lock too.
  const initialCswapProcessReason = checkClaudeCswapProcessPrecondition(deps);
  if (initialCswapProcessReason !== null) {
    deps.warn?.(initialCswapProcessReason);
    return;
  }

  const options = optionsFor(deps);
  const initial = readClaudeSwitchJournal(options);
  // An absent, malformed or completed journal, or one whose owner is not provably
  // gone, is left for the normal switch path. Malformed journals stay fail-closed.
  if (initial.state !== 'ok' || !journalIdentityValid(deps, initial.journal) || finished(deps, initial.journal)
    || probeClaudeSwitchJournalOwner(options) === 'held'
    || await ownerLiveness(deps, initial.journal) !== 'dead') return;

  const paths = deps.live.paths ?? claudePaths({ home: deps.live.home ?? deps.home, env: deps.live.env ?? deps.env });
  const switchLock = deps.locks?.switch ?? withClaudeSwitchLock;
  const credentialLock = deps.locks?.credential ?? withClaudeCredentialLocks;
  const ownerLock = deps.locks?.owner ?? withClaudeSwitchJournalOwner;
  const configLock = deps.locks?.configPath ?? withClaudeConfigPathLock;
  const unfenced = deps;

  await switchLock(async (held) => {
    const fence = new ClaudeSwitchWriteFence(held);
    // Under the lock, every effect goes through the fenced deps.
    const deps = fenceClaudeSwitchDeps(unfenced, fence);
    const { update: journalUpdate, remove: journalRemove } = deps.journalOps;
    try {
    await credentialLock({ configDir: paths.configHome, env: deps.env }, async (credentialHeld) => {
      await ownerLock(options, async (ownerHeld) => {
        const reread = readClaudeSwitchJournal(options);
        if (reread.state !== 'ok' || !journalIdentityValid(deps, reread.journal)
          || finished(deps, reread.journal) || await ownerLiveness(deps, reread.journal) !== 'dead') return;
        const journal = reread.journal;
        const lockedCswapProcessReason = checkClaudeCswapProcessPrecondition(deps);
        if (lockedCswapProcessReason !== null) {
          deps.warn?.(lockedCswapProcessReason);
          return;
        }

        if (journal.credentialsWriteStarted) {
          const liveResult = await restoreLiveFromStaged(deps, journal, credentialHeld);
          if (liveResult === 'live-moved' || liveResult === 'staged-unreadable') {
            deps.warn?.('reconcile-unresolved');
            return;
          }
        }

        await configLock(journal.configPath, { env: deps.env }, (heldConfigLock) =>
          restoreConfigFromJournal(deps, journal, heldConfigLock));
        deps.store.recordSwitch({
          ts: deps.now(), provider: 'anthropic', fromAccount: journal.from, toAccount: journal.to,
          trigger: journal.trigger, outcome: 'rolled-back', detail: journal.republish ? 'republish:crash-reconcile' : 'crash-reconcile', injected: journal.injected,
          stepsJson: JSON.stringify({ attempt: journal.attemptId }),
        });
        // Durable completion must precede cleanup: a cleanup failure then
        // leaves a finished journal for switchClaude's existing step-4 cleanup.
        journalUpdate(ownerHeld, { closed: 'rolled-back' }, options);
        await deleteStagedRollback(deps.live.backend, journal.stagedBlobService);
        journalRemove(ownerHeld, options);
      });
    });
    } catch (error) {
      // With the lock lost, its journal handling wins over a pin refusal, which recurs at the next credential call.
      if (!fence.lost) throw error;
      // The journal stays; with nothing written the caller carries on and its own switch-lock wait decides.
      deps.warn?.('another QLB process took over the Claude switch lock, so crash recovery stopped before its next write; the next qlb switch anthropic or agent tick runs it again');
      if (fence.writes > 0) throw fence.lost;
    }
  }, { home: deps.home, env: deps.env });
}
