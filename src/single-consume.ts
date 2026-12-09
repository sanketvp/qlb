// Single-account refresh consume gate for xAI and Kimi Coding (spec §4.5).
// The lock, Keychain, HTTP transport, clock and durable side effects are injectable.

import { createHash, randomUUID } from 'node:crypto';
import { rethrowPinRefusal } from './credential-pin';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { CREDENTIALS_STALENESS_MS, withProperLockfile } from './cc-locks';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from './keychain';
import { ADAPTER_ACCOUNT_IDS } from './migration';
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  parseGrant,
  waitForRefreshLease,
} from './refresh-lease';
import { sharedSingleGrantCoords, resolveSingleGrantKeychain, singleJournalAccount } from './single-grant-ownership';
import { refreshLeaseName, type Store } from './store';
import { refreshKimiCodingCredential } from './oauth/kimi-coding-refresh';
import {
  refreshXaiCredential,
  type OAuthRefreshCredential,
  type OAuthRefreshResult,
  type OAuthRefreshTransport,
} from './oauth/xai-refresh';
import {
  adoptStashedSuccessor,
  credentialLineage,
  persistStash,
  resolveQlbHome,
  SingleStashFailure,
  type OAuthCredential as StashCredential,
  type SingleStashKeychain,
} from './single-stash';

export type SingleConsumeProvider = 'xai' | 'kimi-coding';
export type OAuthCredential = OAuthRefreshCredential;
export type SingleRefreshResult = OAuthRefreshResult;
export type CredentialSnapshot = Pick<OAuthCredential, 'access' | 'expires'>;

export class SingleConsumeFailure extends Error {
  constructor(readonly code: 'credential-unavailable' | 'refresh-dead' | 'refresh-failed' | 'persist-failed' | 'cas-conflict' | 'stash-unreadable' | 'successor-unpersisted' | 'generic-ownership-unreadable' | 'generic-ownership-marker' | 'dual-ownership' | 'helper-unusable') {
    super(code);
    this.name = 'SingleConsumeFailure';
  }
}

export interface SingleConsumeLock {
  withLock<T>(provider: SingleConsumeProvider, work: () => Promise<T>): Promise<T>;
}

export type SingleConsumeStore = Pick<Store,
  'getMigration' | 'getConfig' | 'getGrantGeneration' | 'repairGrantGeneration'
  | 'runImmediate' | 'bumpGrantGeneration'
> & Partial<Pick<Store,
  'getLease' | 'acquireRefreshLease' | 'heartbeatRefreshLease'
  | 'releaseRefreshLease' | 'deleteLeaseIfHolder'
>>;

type RefreshLeaseStore = Required<Pick<SingleConsumeStore,
  'getLease' | 'acquireRefreshLease' | 'heartbeatRefreshLease'
  | 'releaseRefreshLease' | 'deleteLeaseIfHolder'
>>;

type SingleConsumeKeychain = SingleStashKeychain & Pick<KeychainBackend, 'assertHelperUsable'>;

export interface SingleConsumeDeps {
  keychain?: SingleConsumeKeychain;
  /** The ownership authority for the shared item. */
  store: SingleConsumeStore;
  /** P7a's journal directory; its presence is an ownership fact. */
  p7aJournalPath?: string;
  lock?: SingleConsumeLock;
  now?: () => number;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Gate refresh uses 60 s; the automatic loop supplies its 10-minute horizon. */
  dueWithinMs?: number;
  /**
   * Executes the provider POST; never supplied by production tests without a fake.
   * The signal aborts when a generic-held POST loses its refresh lease.
   */
  refresh: (credential: OAuthCredential, opts?: { signal?: AbortSignal; beforeRetry?: () => void }) => Promise<SingleRefreshResult>;
  /** Best-effort audit edge, called only after the replacement is durable. */
  onLineage?: (row: { provider: SingleConsumeProvider; fromFp: string; toFp: string }) => void;
  onDead?: (provider: SingleConsumeProvider) => void;
  /** Non-secret diagnostic sink. Diagnostics never change credential safety. */
  warn?: (message: string) => void;
}

export interface SingleConsumeResult {
  credential: OAuthCredential;
  outcome: 'refreshed' | 'winner';
}

interface StoredCredential { credential: OAuthCredential; bytes: string; }

const GATE_FRESHEN_MS = 60_000;
const PROCESS_UUID = randomUUID();
const RELOOP = Symbol('reloop');
/**
 * A writer outside the consume lock (native-resync) may move G between this
 * consumer's read and its lease attempt. Each such move is re-read, before any
 * POST, at most this many times; the next one refuses with cas-conflict.
 */
const MAX_STALE_REREADS = 3;

function credentialService(provider: SingleConsumeProvider): string {
  return qlbKeychainService(provider, 'default');
}

function parseCredential(raw: string): OAuthCredential {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new SingleConsumeFailure('credential-unavailable'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SingleConsumeFailure('credential-unavailable');
  const value = parsed as Record<string, unknown>;
  if (typeof value.access !== 'string' || !value.access || typeof value.refresh !== 'string' || !value.refresh
    || (value.expires !== undefined && typeof value.expires !== 'number')) {
    throw new SingleConsumeFailure('credential-unavailable');
  }
  // D-B55 preserves a legacy successor with unknown expiry. Normalize it to
  // immediately due so its next consume refreshes rather than stranding it.
  if (value.expires === undefined || !Number.isFinite(value.expires)) {
    return { ...value, expires: 0 } as OAuthCredential;
  }
  return value as OAuthCredential;
}

function contentFingerprint(bytes: string): string {
  return `sha256-full:${createHash('sha256').update(bytes, 'utf8').digest('hex')}`;
}

function readStoredCredential(provider: SingleConsumeProvider, keychain: Pick<SingleStashKeychain, 'getSync'>): StoredCredential {
  try {
    const bytes = keychain.getSync(credentialService(provider), QLB_KEYCHAIN_ACCOUNT);
    return { credential: parseCredential(bytes), bytes };
  } catch (error) {
    rethrowPinRefusal(error);
    if (error instanceof SingleConsumeFailure) throw error;
    throw new SingleConsumeFailure('credential-unavailable');
  }
}

function warn(deps: Pick<SingleConsumeDeps, 'warn'>, message: string): void {
  try { deps.warn?.(message); } catch { /* Diagnostics cannot affect credential safety. */ }
}

/** Proper-lockfile directory protocol is cross-process; tests replace it with the in-memory lock. */
export function defaultSingleConsumeLock(home = resolveQlbHome()): SingleConsumeLock {
  return {
    withLock: (provider, work) => withProperLockfile(
      join(home, '.qlb', 'locks', `consume-${provider}-default.lock`),
      { timeoutMs: CREDENTIALS_STALENESS_MS, stalenessMs: CREDENTIALS_STALENESS_MS },
      work,
    ),
  };
}

/** Deterministic no-I/O lock for concurrent unit tests. */
export function createInMemorySingleConsumeLock(): SingleConsumeLock {
  const tails = new Map<SingleConsumeProvider, Promise<void>>();
  return {
    async withLock<T>(provider: SingleConsumeProvider, work: () => Promise<T>): Promise<T> {
      const previous = tails.get(provider) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((resolve) => { release = resolve; });
      tails.set(provider, previous.then(() => mine));
      await previous;
      try { return await work(); } finally { release(); }
    },
  };
}

/** N8: only a changed and still-valid access token lets a waiting caller skip its POST. */
function winnerFor(snapshot: CredentialSnapshot, reread: OAuthCredential, now: number): boolean {
  return reread.access !== snapshot.access && reread.expires > now;
}

/** Defers termination only while the remote grant has been spent but not made durable. */
async function deferTermination<T>(work: () => Promise<T>): Promise<T> {
  let received: NodeJS.Signals | undefined;
  const handler = (signal: NodeJS.Signals): void => { received ??= signal; };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
  try { return await work(); } finally {
    process.off('SIGTERM', handler);
    process.off('SIGINT', handler);
    // Restore Node's conventional signal termination only after persist/stash.
    if (received) process.kill(process.pid, received);
  }
}

function notifyLineage(
  provider: SingleConsumeProvider,
  fromFp: string,
  successor: Pick<OAuthCredential, 'access' | 'refresh'>,
  deps: Pick<SingleConsumeDeps, 'onLineage' | 'warn'>,
): void {
  try {
    deps.onLineage?.({ provider, fromFp, toFp: credentialLineage(successor) });
  } catch {
    // Decision 3: an audit callback is never allowed to roll back or re-drive a durable grant.
    warn(deps, 'lineage callback failed');
  }
}

function notifyDead(provider: SingleConsumeProvider, deps: Pick<SingleConsumeDeps, 'onDead' | 'warn'>): void {
  try { deps.onDead?.(provider); } catch { warn(deps, 'dead callback failed'); }
}

function stashFailure(error: unknown): SingleConsumeFailure {
  if (error instanceof SingleConsumeFailure) return error;
  if (error instanceof SingleStashFailure) return new SingleConsumeFailure(error.code);
  return new SingleConsumeFailure('stash-unreadable');
}

type SharedItemOwner = 'p7a' | 'generic';

function p7aJournalPath(provider: SingleConsumeProvider, deps: Pick<SingleConsumeDeps, 'home' | 'p7aJournalPath'>): string {
  return join(deps.p7aJournalPath ?? join(resolveQlbHome(deps.home), '.qlb', 'journal'), `pi-migrate-${provider}.json`);
}

/** Resolves the owner facts before a P13 write; malformed generic evidence fails closed. */
function sharedItemOwner(provider: SingleConsumeProvider, deps: Pick<SingleConsumeDeps, 'store' | 'home' | 'p7aJournalPath'>): SharedItemOwner {
  // Untyped callers can still omit the store; without the authority, fail closed.
  if (!deps.store) throw new SingleConsumeFailure('generic-ownership-unreadable');
  const row = deps.store.getMigration(`pi-${provider}`);
  if (row?.state !== 'QLB_OWNED') return 'p7a';

  let detail: unknown;
  try { detail = JSON.parse(row.detail_json); } catch { throw new SingleConsumeFailure('generic-ownership-unreadable'); }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new SingleConsumeFailure('generic-ownership-unreadable');
  const accounts = (detail as { accounts?: unknown }).accounts;
  const account = singleJournalAccount(accounts);
  let coords;
  try { coords = resolveSingleGrantKeychain(provider, account); } catch { throw new SingleConsumeFailure('generic-ownership-unreadable'); }
  const shared = sharedSingleGrantCoords(provider);
  if (coords.service !== shared.service || coords.account !== shared.account) return 'p7a';

  const p7aOwned = deps.store.getConfig(`pi.${provider}.state`) === 'migrated'
    || existsSync(p7aJournalPath(provider, deps));
  if (p7aOwned) throw new SingleConsumeFailure('dual-ownership');
  if (['intent', 'rollbackDecision', 'handback'].some((key) => Object.prototype.hasOwnProperty.call(detail, key))) {
    throw new SingleConsumeFailure('generic-ownership-marker');
  }
  return 'generic';
}

/** The generic item as read outside the write transaction: its G and its exact bytes. */
interface GenericBaseline { generation: number; bytes: string; }

/** 'stale': G moved past the item between the two reads, so the item must be re-read. */
function genericBaseline(provider: SingleConsumeProvider, bytes: string, store: SingleConsumeStore): GenericBaseline | 'stale' {
  const accountId = ADAPTER_ACCOUNT_IDS[provider];
  const generation = store.getGrantGeneration(accountId);
  if (generation === null) throw new SingleConsumeFailure('generic-ownership-unreadable');
  const kgen = parseGrant(bytes).generation;
  if (kgen > generation) {
    store.repairGrantGeneration(accountId, generation, kgen);
    return { generation: kgen, bytes };
  }
  if (kgen < generation) return 'stale';
  return { generation, bytes };
}

type Holding = { owner: 'p7a' } | { owner: 'generic'; baseline: GenericBaseline };

function writePrimary(
  provider: SingleConsumeProvider,
  credential: OAuthCredential,
  holding: Holding,
  keychain: SingleStashKeychain,
  deps: Pick<SingleConsumeDeps, 'store' | 'home' | 'p7aJournalPath'>,
  refreshLeaseHolder?: string,
): StoredCredential & { holding: Holding; leaseReleased: boolean } {
  const { store } = deps;
  return store.runImmediate(() => {
    if (sharedItemOwner(provider, deps) !== holding.owner) throw new SingleConsumeFailure('cas-conflict');
    if (holding.owner === 'p7a') {
      const bytes = JSON.stringify(credential);
      keychain.setSync(credentialService(provider), QLB_KEYCHAIN_ACCOUNT, bytes);
      return { credential, bytes, holding, leaseReleased: false };
    }
    const { baseline } = holding;
    const accountId = ADAPTER_ACCOUNT_IDS[provider];
    if (store.getGrantGeneration(accountId) !== baseline.generation) throw new SingleConsumeFailure('cas-conflict');
    // A POST made under the refresh lease writes only while this holder still holds it.
    if (refreshLeaseHolder
      && (store as RefreshLeaseStore).getLease(refreshLeaseName(accountId))?.holder_id !== refreshLeaseHolder) {
      throw new SingleConsumeFailure('cas-conflict');
    }
    let bytes: string;
    try { bytes = keychain.getSync(credentialService(provider), QLB_KEYCHAIN_ACCOUNT); } catch (error) {
      rethrowPinRefusal(error);
      throw new SingleConsumeFailure('cas-conflict');
    }
    if (bytes !== baseline.bytes) throw new SingleConsumeFailure('cas-conflict');
    const generation = baseline.generation + 1;
    const stamped = { ...credential, generation, writtenBy: 'single-consume' } as OAuthCredential;
    const written = JSON.stringify(stamped);
    keychain.setSync(credentialService(provider), QLB_KEYCHAIN_ACCOUNT, written);
    if (store.bumpGrantGeneration(accountId, baseline.generation) !== 1) throw new SingleConsumeFailure('cas-conflict');
    if (refreshLeaseHolder) (store as RefreshLeaseStore).deleteLeaseIfHolder(refreshLeaseName(accountId), refreshLeaseHolder);
    return {
      credential: stamped,
      bytes: written,
      holding: { owner: 'generic', baseline: { generation, bytes: written } },
      leaseReleased: refreshLeaseHolder !== undefined,
    };
  });
}

/**
 * Consume one single-account refresh token. Every contender re-reads inside
 * the provider consume lock; the loser observes the persisted winner rather
 * than returning busy. That same lock covers every stash adoption/persistence
 * operation, as required by single-stash's reservation protocol.
 */
export async function consumeSingleCredential(
  provider: SingleConsumeProvider,
  snapshot: CredentialSnapshot,
  deps: SingleConsumeDeps,
): Promise<SingleConsumeResult> {
  const home = resolveQlbHome(deps.home);
  const keychain = deps.keychain ?? platformKeychain;
  const now = deps.now ?? Date.now;
  const lock = deps.lock ?? defaultSingleConsumeLock(home);
  const dueWithinMs = deps.dueWithinMs ?? GATE_FRESHEN_MS;
  const assertHelperUsable = (): void => {
    try { keychain.assertHelperUsable?.(); } catch { throw new SingleConsumeFailure('helper-unusable'); }
  };
  return lock.withLock(provider, async () => {
    let staleReads = 0;
    const noteStaleRead = (): void => {
      staleReads += 1;
      if (staleReads > MAX_STALE_REREADS) throw new SingleConsumeFailure('cas-conflict');
    };
    for (;;) {
    // A generic-held item may not spend a refresh token unless W2 admits it.
    const owner = sharedItemOwner(provider, deps);
    let current = readStoredCredential(provider, keychain);
    let holding: Holding;
    if (owner === 'generic') {
      const baseline = genericBaseline(provider, current.bytes, deps.store);
      if (baseline === 'stale') { noteStaleRead(); continue; }
      holding = { owner, baseline };
    } else {
      holding = { owner };
    }
    const adoptedFromFp = credentialLineage(current.credential);
    let adopted: StashCredential | null;
    try {
      adopted = await adoptStashedSuccessor(provider, current.credential as StashCredential, keychain, {
        home,
        warn: deps.warn,
        installPrimary: (credential) => {
          try {
            // Hand back the stamped bytes actually written, and refresh from them.
            const written = writePrimary(provider, credential as OAuthCredential, holding, keychain, deps);
            holding = written.holding;
            return written.credential as StashCredential;
          } catch (error) {
            if (error instanceof SingleConsumeFailure) throw error;
            throw new SingleStashFailure('stash-unreadable');
          }
        },
      });
    } catch (error) {
      throw stashFailure(error);
    }
    if (adopted) {
      // Single-stash has installed the primary before it returns. An unknown
      // expiry is still a newer rotated grant (D-B55), so keep it rather than
      // risking another POST. Newly issued credentials always have an expiry.
      const adoptedBytes = JSON.stringify(adopted);
      if (typeof adopted.expires !== 'number' || !Number.isFinite(adopted.expires)) {
        notifyLineage(provider, adoptedFromFp, adopted, deps);
        return { credential: adopted as OAuthCredential, outcome: 'winner' };
      }
      current = { credential: parseCredential(adoptedBytes), bytes: adoptedBytes };
      notifyLineage(provider, adoptedFromFp, current.credential, deps);
    }
    if (winnerFor(snapshot, current.credential, now()) || current.credential.expires - now() > dueWithinMs) {
      return { credential: current.credential, outcome: 'winner' };
    }

    const consumedFp = credentialLineage(current.credential);
    const consumedContentFingerprint = contentFingerprint(current.bytes);
    const leaseAbort = new AbortController();
    let refreshLeaseHolder: string | undefined;
    let leaseReleased = false;
    let heartbeat: NodeJS.Timeout | undefined;
    if (holding.owner === 'generic') {
      const { generation } = holding.baseline;
      const accountId = ADAPTER_ACCOUNT_IDS[provider];
      const leaseStore = deps.store as SingleConsumeStore & RefreshLeaseStore;
      const holderId = `${PROCESS_UUID}:${randomUUID()}`;
      const acquired = leaseStore.acquireRefreshLease(
        accountId,
        holderId,
        process.pid,
        generation,
        DEFAULT_LEASE_TTL_MS,
      );
      // Nothing has been POSTed in this pass: re-read the item G moved to.
      if (acquired === 'stale_gen') { noteStaleRead(); continue; }
      if (acquired === 'busy') {
        const waited = await waitForRefreshLease(leaseStore, accountId, generation, {
          timeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
          pollMs: DEFAULT_WAIT_POLL_MS,
        });
        if (waited === 'timeout') throw new SingleConsumeFailure('credential-unavailable');
        continue;
      }
      refreshLeaseHolder = holderId;
      heartbeat = setInterval(() => {
        // A throw here would be an uncaught exception mid-POST; treat it as a lost lease.
        let held = false;
        try {
          held = leaseStore.heartbeatRefreshLease(accountId, holderId, generation, DEFAULT_LEASE_TTL_MS);
        } catch {
          warn(deps, 'refresh lease heartbeat failed');
        }
        if (!held) {
          clearInterval(heartbeat);
          leaseAbort.abort('lease_lost_or_generation_moved');
        }
      }, DEFAULT_HEARTBEAT_MS);
    }

    // The handler is installed before the POST and stays in place until the
    // response is either primary-persisted or durably stashed.
    let result: SingleConsumeResult | typeof RELOOP;
    try {
    result = await deferTermination(async (): Promise<SingleConsumeResult | typeof RELOOP> => {
      assertHelperUsable();
      const refreshed = await deps.refresh(current.credential, { signal: leaseAbort.signal, beforeRetry: assertHelperUsable });
      if (refreshed.kind === 'dead') {
        // invalid_grant after the lease was lost or G moved is a lost race, not a revocation.
        if (holding.owner === 'generic' && (leaseAbort.signal.aborted
          || deps.store.getGrantGeneration(ADAPTER_ACCOUNT_IDS[provider]) !== holding.baseline.generation)) {
          warn(deps, 'invalid_grant after a lost refresh race');
          return RELOOP;
        }
        notifyDead(provider, deps);
        throw new SingleConsumeFailure('refresh-dead');
      }
      if (refreshed.kind !== 'success') throw new SingleConsumeFailure('refresh-failed');

      // Any exception after a successful POST must first make the issued pair durable.
      let afterPost: StoredCredential;
      try { afterPost = readStoredCredential(provider, keychain); } catch (error) {
        await persistStash(provider, refreshed.credential as StashCredential, consumedFp, keychain, { home, now: deps.now });
        throw error;
      }
      // A POST whose lease was lost never writes the primary; its pair may be the only live one.
      if (leaseAbort.signal.aborted || contentFingerprint(afterPost.bytes) !== consumedContentFingerprint) {
        await persistStash(provider, refreshed.credential as StashCredential, consumedFp, keychain, { home, now: deps.now });
        if (winnerFor(snapshot, afterPost.credential, now())) return { credential: afterPost.credential, outcome: 'winner' };
        throw new SingleConsumeFailure('cas-conflict');
      }

      let persisted: OAuthCredential;
      try {
        const written = writePrimary(provider, refreshed.credential, holding, keychain, deps, refreshLeaseHolder);
        persisted = written.credential;
        leaseReleased = written.leaseReleased;
      } catch (error) {
        await persistStash(provider, refreshed.credential as StashCredential, consumedFp, keychain, { home, now: deps.now });
        if (error instanceof SingleConsumeFailure) throw error;
        throw new SingleConsumeFailure('persist-failed');
      }
      notifyLineage(provider, consumedFp, persisted, deps);
      return { credential: persisted, outcome: 'refreshed' };
    });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (refreshLeaseHolder && !leaseReleased) {
        // A release failure must not replace the outcome; the lease then lapses by TTL.
        try { (deps.store as RefreshLeaseStore).releaseRefreshLease(ADAPTER_ACCOUNT_IDS[provider], refreshLeaseHolder); } catch {
          warn(deps, 'refresh lease release failed');
        }
      }
    }
    if (result === RELOOP) continue;
    return result;
    }
  });
}

async function fetchTransport(request: { url: string; method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal }): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(request.url, {
    method: request.method, headers: request.headers, body: request.body, redirect: 'manual',
    signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
  });
  let body: unknown = null;
  try { body = await response.json(); } catch { /* the classifier fails closed on malformed JSON */ }
  return { status: response.status, body };
}

function singleCredentialFromResult(result: SingleConsumeResult): OAuthCredential { return result.credential; }

type XaiConsumeOptions = Omit<SingleConsumeDeps, 'refresh'> & { transport?: OAuthRefreshTransport };
type KimiConsumeOptions = Omit<SingleConsumeDeps, 'refresh'> & { transport?: OAuthRefreshTransport; sleep?: (ms: number) => Promise<void> };

function isSnapshot(value: CredentialSnapshot | XaiConsumeOptions | KimiConsumeOptions): value is CredentialSnapshot {
  return 'access' in value && typeof value.access === 'string' && 'expires' in value && typeof value.expires === 'number';
}

/** The one-argument options form is retained for existing injected callers. */
export function consumeXaiCredential(deps: XaiConsumeOptions): Promise<OAuthCredential>;
export function consumeXaiCredential(snapshot: CredentialSnapshot, deps: XaiConsumeOptions): Promise<OAuthCredential>;
export async function consumeXaiCredential(
  snapshotOrDeps: CredentialSnapshot | XaiConsumeOptions,
  suppliedDeps?: XaiConsumeOptions,
): Promise<OAuthCredential> {
  const snapshot = isSnapshot(snapshotOrDeps) ? snapshotOrDeps : undefined;
  const deps = ((isSnapshot(snapshotOrDeps) ? suppliedDeps : snapshotOrDeps) ?? {}) as XaiConsumeOptions;
  const keychain = deps.keychain ?? platformKeychain;
  const observed = snapshot ?? readStoredCredential('xai', keychain).credential;
  return singleCredentialFromResult(await consumeSingleCredential('xai', observed, {
    ...deps,
    keychain,
    refresh: (credential, opts) => refreshXaiCredential(credential, {
      transport: deps.transport ?? { request: fetchTransport }, now: deps.now, signal: opts?.signal,
    }),
  }));
}

/** The one-argument options form is retained for existing injected callers. */
export function consumeKimiCodingCredential(deps: KimiConsumeOptions): Promise<OAuthCredential>;
export function consumeKimiCodingCredential(snapshot: CredentialSnapshot, deps: KimiConsumeOptions): Promise<OAuthCredential>;
export async function consumeKimiCodingCredential(
  snapshotOrDeps: CredentialSnapshot | KimiConsumeOptions,
  suppliedDeps?: KimiConsumeOptions,
): Promise<OAuthCredential> {
  const snapshot = isSnapshot(snapshotOrDeps) ? snapshotOrDeps : undefined;
  const deps = ((isSnapshot(snapshotOrDeps) ? suppliedDeps : snapshotOrDeps) ?? {}) as KimiConsumeOptions;
  const keychain = deps.keychain ?? platformKeychain;
  const observed = snapshot ?? readStoredCredential('kimi-coding', keychain).credential;
  const env = deps.env ?? process.env;
  return singleCredentialFromResult(await consumeSingleCredential('kimi-coding', observed, {
    ...deps,
    keychain,
    refresh: (credential, opts) => refreshKimiCodingCredential(credential, {
      transport: deps.transport ?? { request: fetchTransport }, now: deps.now, sleep: deps.sleep, signal: opts?.signal,
      beforeRetry: opts?.beforeRetry, oauthHost: env.KIMI_CODE_OAUTH_HOST ?? env.KIMI_OAUTH_HOST,
    }),
  }));
}
