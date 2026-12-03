/*
 * Ported from claude-swap 0.28.0.
 * Upstream file(s): src/claude_swap/switcher.py:2199-2614,2641.
 * License: MIT.
 * Modified for QLB. See NOTICE.
 */

// The inactive-Claude refresh consume gate (§4.2.2, N8). Network, locks,
// clock, warning sink, and credential storage are injected at the boundary.

import { randomBytes } from 'node:crypto';
import {
  buildRefreshRequest,
  classifyRefreshResponse,
  credentialFingerprint,
  extractAccessToken,
  isOAuthTokenExpired,
  parseCredentialBlob,
  serializeCredentialBlob,
  type HttpRequestDescription,
} from './anthropic-oauth';
import { CLAUDE_LOCKED_POST_TIMEOUT_MS, withClaudeConsumeLock, withClaudeSwitchLock } from './cc-locks';
import { ClaudeSlots, spendHoldWarning, type ClaudeSlotStrike, type ReadClaudeSlot } from './cc-slots';

export interface RefreshHttpResponse {
  status: number;
  body: string;
}

export type ConsumeGateKind =
  | 'refreshed'
  | 'current'
  | 'busy'
  | 'held'
  | 'transient'
  | 'stash-unreadable'
  | 'slot-removed'
  | 'dead'
  | 'systemic'
  | 'consume-gate-unpersisted';

/** No credential bytes are included in diagnostics; the value is internal to callers. */
export interface ConsumeGateResult {
  kind: ConsumeGateKind;
  credential?: string;
  consumedFp?: string;
  deadReason?: ClaudeSlotStrike['reason'];
  stashed?: boolean;
  /** A non-secret typed explanation when an issued successor could not be stashed. */
  successorFailure?: { kind: 'successor-unpersisted'; stashFailure: string };
}

type GateLock = <T>(fn: () => Promise<T>) => Promise<T>;

export interface ConsumeGateDeps {
  slots: ClaudeSlots;
  /** HTTP is mandatory and injected: this module never calls global fetch. */
  postRefresh: (request: HttpRequestDescription) => Promise<RefreshHttpResponse>;
  /** Clock is injected so expiry and stash IDs are deterministic in tests. */
  now: () => number;
  withConsumeLock?: GateLock;
  withSwitchLock?: GateLock;
  /** A testable, collision-free stash identifier supplied by a host when needed. */
  stashTimestamp?: () => string;
  warn?: (message: string) => void;
}

export interface ConsumeClaudeSlotInput {
  accountId: string;
  /** Credential read by the caller before it entered the consume gate. */
  snapshot: string;
  beforePost?: (credential: string, consumedFp: string) => Promise<ConsumeGateResult | null>;
  postTimeoutMs?: number;
  /** The caller marks a dead result itself, after it has tried a stash rescue. */
  deferStrike?: boolean;
}

function slotMissing(error: unknown): boolean {
  return error instanceof Error && /item not found|slot not found/i.test(error.message);
}

function refreshedCredential(current: string, response: Extract<ReturnType<typeof classifyRefreshResponse>, { kind: 'success' }>, now: number): string | null {
  const blob = parseCredentialBlob(current);
  if (!blob?.oauth) return null;
  const oauth = blob.oauth;
  oauth.accessToken = response.accessToken;
  oauth.expiresAt = now + response.expiresInMs;
  if (response.refreshToken) oauth.refreshToken = response.refreshToken;
  if (response.scopes) oauth.scopes = response.scopes;
  return serializeCredentialBlob(blob);
}

/** Strike only while the source still holds the rejected lineage; an unreadable source leaves the slot row's lineage check to decide. */
export async function strikeRejectedLineage(
  slots: ClaudeSlots,
  accountId: string,
  strike: ClaudeSlotStrike,
  readSource: () => Promise<string | null>,
): Promise<'struck' | 'already-dead' | 'lineage-moved'> {
  let sourceNow: string | null = null;
  try { sourceNow = await readSource(); } catch { /* unreadable */ }
  if (sourceNow && credentialFingerprint(sourceNow) !== strike.struckFp) return 'lineage-moved';
  return slots.strikeDead(accountId, strike);
}

async function markSlotDead(deps: ConsumeGateDeps, switchLock: GateLock, accountId: string, consumedFp: string, reason: ClaudeSlotStrike['reason']): Promise<void> {
  try {
    await switchLock(() => strikeRejectedLineage(deps.slots, accountId, { reason, struckFp: consumedFp, ts: deps.now() },
      async () => (await deps.slots.readSlot(accountId, { fresh: true })).credential));
  } catch {
    try { deps.warn?.(`Claude slot ${accountId} could not be marked dead; log in to that account again and run qlb claude add --replace ${accountId}`); } catch { /* diagnostics only */ }
  }
}

/** Collision-free across processes while remaining a non-secret S36 identifier. */
export function defaultStashTimestamp(now: number): string {
  return `${new Date(now).toISOString().replace(/:/g, '-')}-${process.pid}-${randomBytes(12).toString('hex')}`;
}

/**
 * Spend an inactive slot's refresh token exactly once: locked re-read, POST,
 * then locked CAS/persist (or S36 stash). As in N8, only a *changed and
 * non-expired* access token skips the POST.
 */
export async function consumeClaudeSlot(deps: ConsumeGateDeps, input: ConsumeClaudeSlotInput): Promise<ConsumeGateResult> {
  const now = deps.now;
  const consumeLock = deps.withConsumeLock ?? ((fn) => withClaudeConsumeLock(input.accountId, fn));
  const switchLock = deps.withSwitchLock ?? ((fn) => withClaudeSwitchLock(fn));

  let issuedSuccessor: string | undefined;
  let issuedConsumedFp: string | undefined;
  const warn = (message: string): void => {
    try { deps.warn?.(message); } catch { /* A diagnostic sink cannot lose a successor. */ }
  };
  try {
    return await consumeLock(async () => {
      let reread: ReadClaudeSlot;
      try {
        const preAdopt = await switchLock(async () => {
          try {
            await deps.slots.adoptStashedSuccessor(input.accountId);
            return null;
          } catch (error) {
            if (error instanceof Error && /unclaimed credential unavailable/.test(error.message)) return 'stash-unreadable' as const;
            if (slotMissing(error)) return 'slot-removed' as const;
            return 'transient' as const;
          }
        });
        if (preAdopt) return { kind: preAdopt };
        const underLock = await switchLock(async () => {
          try { return await deps.slots.readSlot(input.accountId, { fresh: true }); } catch (error) {
            return slotMissing(error) ? 'slot-removed' as const : 'transient' as const;
          }
        });
        if (typeof underLock === 'string') return { kind: underLock };
        reread = underLock;
      } catch {
        return { kind: 'transient' };
      }

      const freshAccess = extractAccessToken(reread.credential);
      const snapshotAccess = extractAccessToken(input.snapshot);
      if (freshAccess && snapshotAccess && freshAccess !== snapshotAccess) {
        const expiresAt = parseCredentialBlob(reread.credential)?.oauth?.expiresAt;
        if (!isOAuthTokenExpired(expiresAt, now())) return { kind: 'current', credential: reread.credential, consumedFp: reread.fingerprint };
      }

      const consumedFp = credentialFingerprint(reread.credential) ?? reread.fingerprint;
      // Lineage remains refresh-token based, but the CAS must guard all bytes:
      // a concurrent access-token/expiry update may retain the refresh token.
      const consumedContentFingerprint = reread.contentFingerprint;
      const markDead = async (reason: ClaudeSlotStrike['reason']): Promise<ConsumeGateResult> => {
        if (!input.deferStrike) await markSlotDead(deps, switchLock, input.accountId, consumedFp, reason);
        return { kind: 'dead', consumedFp, deadReason: reason };
      };
      const request = buildRefreshRequest(reread.credential, input.postTimeoutMs);
      if (request.kind === 'no_refresh_token') return markDead('no_refresh_token');
      if (request.kind !== 'request') return { kind: 'transient', consumedFp };
      const instead = await input.beforePost?.(reread.credential, consumedFp);
      if (instead) return instead;
      try { deps.slots.assertHelperUsable(); } catch {
        warn(`Claude refresh not sent for account ${input.accountId}: the Keychain helper cannot store its successor`);
        return { kind: 'transient', consumedFp };
      }
      const spend = await deps.slots.beginSpend(input.accountId, consumedFp, now());
      if (spend.kind === 'rejected') return markDead('invalid_grant');
      if (spend.kind !== 'recorded') {
        warn(spendHoldWarning(input.accountId, spend));
        return { kind: 'held', consumedFp };
      }

      let response: RefreshHttpResponse;
      // Keep a pre-POST clock fallback so a faulty injected clock cannot
      // lose a successfully-issued successor after the POST.
      let issuedAt: number;
      try {
        issuedAt = now();
        response = await deps.postRefresh(request.request);
      } catch { return { kind: 'transient', consumedFp }; }
      try { issuedAt = now(); } catch { /* Preserve the safe pre-POST fallback. */ }
      const classified = classifyRefreshResponse(response.status, response.body, request.refreshToken);
      if (classified.kind === 'dead') {
        await deps.slots.rejectSpend(input.accountId, consumedFp).catch(() => false);
        return markDead('invalid_grant');
      }
      if (classified.kind === 'invalid_client') return { kind: 'systemic', consumedFp };
      if (classified.kind !== 'success') return { kind: 'transient', consumedFp };
      const issued = refreshedCredential(reread.credential, classified, issuedAt);
      if (!issued) return { kind: 'transient', consumedFp };
      if (credentialFingerprint(issued) === consumedFp) {
        try { await deps.slots.clearSpend(input.accountId, consumedFp); }
        catch { warn(`Claude refresh spend record for account ${input.accountId} could not be cleared after a definite answer`); }
      }
      issuedSuccessor = issued;
      issuedConsumedFp = consumedFp;

      const stash = async (reason: string, successor = issued): Promise<ConsumeGateResult> => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          let stashId: string;
          try {
            // Keep every potentially-throwing injected callback in this
            // attempt: after the POST, failures must return the successor.
            stashId = deps.stashTimestamp?.() ?? defaultStashTimestamp(now());
          } catch {
            const stashFailure = 'unclaimed stash id unavailable';
            warn('Claude refresh successor could not be persisted or stashed');
            return {
              kind: 'consume-gate-unpersisted', credential: successor, consumedFp, stashed: false,
              successorFailure: { kind: 'successor-unpersisted', stashFailure },
            };
          }
          try {
            await deps.slots.stashUnclaimed(stashId, successor, consumedFp, input.accountId);
            warn(`Claude refresh successor stashed after ${reason}`);
            return { kind: reason === 'consume-gate-cas-conflict' ? 'current' : 'transient', credential: successor, consumedFp, stashed: true };
          } catch (error) {
            // A collision reservation is never overwritten. Host-supplied ids
            // are intentional and should surface their failure; generated ids
            // get a fresh cross-process-safe retry.
            if (!deps.stashTimestamp && error instanceof Error && /already exists/.test(error.message) && attempt < 2) continue;
            const stashFailure = 'unable to persist unclaimed credential';
            warn('Claude refresh successor could not be persisted or stashed');
            return {
              kind: 'consume-gate-unpersisted', credential: successor, consumedFp, stashed: false,
              successorFailure: { kind: 'successor-unpersisted', stashFailure },
            };
          }
        }
        return {
          kind: 'consume-gate-unpersisted', credential: successor, consumedFp, stashed: false,
          successorFailure: { kind: 'successor-unpersisted', stashFailure: 'unclaimed stash id collision' },
        };
      };

      try {
        return await switchLock(async () => {
          let current: ReadClaudeSlot;
          try { current = await deps.slots.readSlot(input.accountId, { fresh: true }); } catch (error) {
            return slotMissing(error) ? stash('consume-gate-slot-removed') : stash('consume-gate-store-unreadable');
          }
          if (current.contentFingerprint !== consumedContentFingerprint) {
            // A content-only racer retained the refresh token just spent by
            // this POST. Preserve its concurrent fields while installing the
            // response token set; its refresh token is no longer safe.
            if (credentialFingerprint(current.credential) === consumedFp) {
              const successor = refreshedCredential(current.credential, classified, issuedAt);
              if (!successor) return stash('consume-gate-persist-failed');
              try {
                await deps.slots.writeSlot(input.accountId, successor, { cause: 'post', evidence: 'post' });
                return { kind: 'refreshed', credential: successor, consumedFp };
              } catch {
                return stash('consume-gate-persist-failed', successor);
              }
            }
            const stashed = await stash('consume-gate-cas-conflict');
            // A failed stash leaves the issued successor only in this result;
            // never relabel it as current or replace it with the racer's bytes.
            if (!stashed.stashed) return stashed;
            return { kind: 'current', credential: current.credential, consumedFp, stashed: true };
          }
          try {
            await deps.slots.writeSlot(input.accountId, issued, { cause: 'post', evidence: 'post' });
            return { kind: 'refreshed', credential: issued, consumedFp };
          } catch {
            return stash('consume-gate-persist-failed');
          }
        });
      } catch {
        return stash('consume-gate-persist-lock-failed');
      }
    });
  } catch {
    if (issuedSuccessor) {
      return {
        kind: 'consume-gate-unpersisted', credential: issuedSuccessor, consumedFp: issuedConsumedFp, stashed: false,
        successorFailure: { kind: 'successor-unpersisted', stashFailure: 'consume gate failed after refresh POST' },
      };
    }
    // The outer lock is solely local serialization before a successor exists.
    return { kind: 'busy' };
  }
}

export type StashAdoption =
  | { kind: 'now'; loginUnchanged: () => Promise<boolean> }
  | { kind: 'later' | 'needs-owner' };

export async function consumeClaudeSlotOrStash(
  deps: ConsumeGateDeps & { stashAdoption: (credential: string) => Promise<StashAdoption>; withCredentialLocks: GateLock },
  input: Pick<ConsumeClaudeSlotInput, 'accountId' | 'snapshot'>,
): Promise<ConsumeGateResult> {
  const consumeLock = deps.withConsumeLock ?? ((fn) => withClaudeConsumeLock(input.accountId, fn));
  const switchLock = deps.withSwitchLock ?? ((fn) => withClaudeSwitchLock(fn));
  const alreadyHeld: GateLock = (fn) => fn();
  const rejectedLineages = new Set<string>();
  const spendWhile = (loginUnchanged: () => Promise<boolean>, adopt?: () => Promise<void>): Promise<ConsumeGateResult> =>
    consumeLock(() => switchLock(() => deps.withCredentialLocks(async () => {
      if (!await loginUnchanged()) return { kind: 'busy' };
      await adopt?.();
      return consumeClaudeSlot({ ...deps, withConsumeLock: alreadyHeld, withSwitchLock: alreadyHeld }, {
        ...input,
        deferStrike: true,
        postTimeoutMs: CLAUDE_LOCKED_POST_TIMEOUT_MS,
        beforePost: async (_credential, consumedFp) => {
          if (rejectedLineages.has(consumedFp)) return { kind: 'dead', consumedFp, deadReason: 'invalid_grant' };
          return await loginUnchanged() ? null : { kind: 'busy', consumedFp };
        },
      });
    })));
  const struck = async (result: ConsumeGateResult, consumedFp: string): Promise<ConsumeGateResult> => {
    await markSlotDead(deps, switchLock, input.accountId, consumedFp, result.deadReason ?? 'invalid_grant');
    return result;
  };
  try {
    let result = await consumeClaudeSlot(deps, {
      ...input,
      deferStrike: true,
      beforePost: async (credential, consumedFp) => deps.slots.identityAdopted(input.accountId, consumedFp)
        ? { kind: 'busy', consumedFp, credential } : null,
    });
    if (result.kind === 'busy' && result.credential !== undefined) {
      const adoption = await deps.stashAdoption(result.credential);
      if (adoption.kind !== 'now') return { kind: 'busy' };
      result = await spendWhile(adoption.loginUnchanged);
    }
    for (;;) {
      const deadFp = result.consumedFp;
      if (result.kind !== 'dead' || !deadFp) return result;
      rejectedLineages.add(deadFp);
      const stash = await deps.slots.newestUnusedIdentityStash(input.accountId);
      if (stash === null) return struck(result, deadFp);
      const adoption = await deps.stashAdoption(stash.credential);
      if (adoption.kind === 'needs-owner') return struck(result, deadFp);
      if (adoption.kind !== 'now') return { kind: 'busy' };
      result = await spendWhile(adoption.loginUnchanged, () => deps.slots.adoptIdentityStash(stash.stashId, input.accountId, deadFp));
    }
  } catch (error) {
    const unreadable = error instanceof Error && /unclaimed credential unavailable/.test(error.message);
    return { kind: unreadable ? 'stash-unreadable' : 'transient' };
  }
}
