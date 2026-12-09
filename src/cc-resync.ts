/*
 * Ported from claude-swap 0.28.0.
 * Upstream file(s): src/claude_swap/switcher.py:4292-5038,5671-5730.
 * License: MIT.
 * Modified for QLB. See NOTICE.
 */

// Pure provenance decisions for the active Claude credential path. Effects
// (locks, live-store reads, POSTs, and slot writes) deliberately land in K6-3.

import { appendFileSync, mkdirSync } from 'node:fs';
import { rethrowPinRefusal } from './credential-pin';
import { dirname, join } from 'node:path';
import {
  accessTokenFingerprint,
  buildProfileRequest,
  buildRefreshRequest,
  classifyRefreshResponse,
  credentialFingerprint,
  extractAccessToken,
  isOAuthTokenExpired,
  loginExpiresAtIso,
  parseCredentialBlob,
  parseProfileResponse,
  parseUsageResponse,
  serializeCredentialBlob,
  type HttpRequestDescription,
} from './anthropic-oauth';
import {
  mergeSharedCredentialFields,
  readClaudeConfig,
  readLiveClaudeCredentials,
  sharedCredentialFields,
  writeLiveClaudeCredentials,
  type ClaudeCredentialsOptions,
} from './cc-credentials';
import { claudePaths } from './cc-paths';
import {
  CLAUDE_LOCKED_POST_TIMEOUT_MS,
  assertA1Held,
  ClaudeCodeLockTimeout,
  ClaudeSwitchLockLost,
  ClaudeSwitchWriteFence,
  withClaudeConfigPathLock,
  withClaudeConsumeLock,
  withClaudeCredentialLocks,
  withClaudeSwitchLock,
  type HeldClaudeCredentialLocks,
  type HeldClaudeSwitchLock,
} from './cc-locks';
import { defaultStashTimestamp, strikeRejectedLineage } from './cc-consume';
import { CLAUDE_SLOT_WRITES, ClaudeSlots, sameTokenCopyIsNewer, spendHoldWarning, type ReadClaudeSlot } from './cc-slots';
import { CREDENTIAL_BACKEND_WRITES, isCredentialNotFound } from './credential-backends';
import { listCswapProcesses, type CswapProcess } from './cswap-processes';
import { externalLoginCheck, isSuccessor, lineageOrder, recordTransition, type HolderObservation } from './lineage-log';
import { listReloginEvents, recordRelogin } from './relogin';
import { reloginDetailValue } from './relogin-fields';
import type { Store } from './store';
import { CLAUDE_RELOGIN_FALLBACK } from './claude-login-expiry';

export type ActiveFetchSentinel =
  | 'token-expired'
  | 'foreign-credential'
  | 'keychain-unavailable'
  | 'no-credentials'
  | 'relogin-needed';

/** The value-free result handed to the usage collector by later K6 slices. */
export interface ActiveFetchRecord {
  usage?: unknown;
  /** Lineage of the credential that produced accepted usage; never credential content. */
  servedLineage?: string | null;
  error?: string;
  sentinel?: ActiveFetchSentinel;
  retryAfterS?: number;
  unpersisted?: true;
}

export type RefreshOutcome = (
  | { outcome: 'posted'; working: string }
  | { outcome: 'restored'; working: string }
  | { outcome: 'adopted'; working: string }
  | { outcome: 'posted-live-unwritten'; working: string }
  | { outcome: 'posted-slot-unwritten'; working: string }
  | { outcome: 'stashed'; working: string }
  | { outcome: 'unpersisted'; working: string; successorFailure: string }
  | { outcome: 'failed'; reason: 'refresh-not-sent' | 'refresh-failed' | 'invalid_client' | 'foreign-credential' | 'slot-removed' }
  | { outcome: 'dead'; reason: 'invalid_grant' | 'no_refresh_token'; struckFp: string | null }
  | { outcome: 'deferred'; deferReason: 'degraded-read' | 'unattributable' | 'live-read-error' | 'identity-mismatch' | 'live-unattributed-newer' | 'live-moved' | 'locks-held' | 'budget-exhausted' | 'slot-write-failed' | 'unexpected' }
  | { outcome: 'refused'; reason: 'cswap-process-alive' | 'cswap-process-check-failed' | 'store-unmirrored' | 'refresh-held' | 'claude-lock-lost' }
) & { forceRecord?: ActiveFetchRecord };

export interface ProbeVerdict {
  match: boolean;
  source: 'post' | 'oracle';
}

/**
 * In-process, lineage-bound profile verdict cache. It holds no credential
 * bytes; warnings are independently once-only per account/email/condition.
 */
export class ProbeVerdictMemo {
  private readonly verdicts = new Map<string, ProbeVerdict>();
  private readonly warned = new Set<string>();

  private key(accountId: string, email: string, lineageFp: string, orgUuid: string): string {
    return `${accountId}\u0000${email}\u0000${orgUuid}\u0000${lineageFp}`;
  }

  get(accountId: string, email: string, lineageFp: string, orgUuid: string): ProbeVerdict | undefined {
    return this.verdicts.get(this.key(accountId, email, lineageFp, orgUuid));
  }

  set(accountId: string, email: string, lineageFp: string, orgUuid: string, verdict: ProbeVerdict): void {
    this.verdicts.set(this.key(accountId, email, lineageFp, orgUuid), verdict);
  }

  matches(accountId: string, email: string, lineageFp: string, orgUuid: string): boolean {
    return this.get(accountId, email, lineageFp, orgUuid)?.match === true;
  }

  warnOnce(accountId: string, email: string, condition: string): boolean {
    const key = `${accountId}\u0000${email}\u0000${condition}`;
    if (this.warned.has(key)) return false;
    this.warned.add(key);
    return true;
  }
}

export interface LiveIdentity {
  accountId: string;
  email: string;
  orgUuid: string;
}

/** Read Claude Code's current oauthAccount without accepting a partial identity. */
export function liveIdentity(configPath: string, readText?: (path: string) => string): LiveIdentity | null {
  const oauthAccount = readClaudeConfig(configPath, readText).oauthAccount;
  if (!oauthAccount || typeof oauthAccount !== 'object' || Array.isArray(oauthAccount)) return null;
  const account = oauthAccount as Record<string, unknown>;
  if (typeof account.accountUuid !== 'string' || typeof account.emailAddress !== 'string') return null;
  return { accountId: account.accountUuid, email: account.emailAddress, orgUuid: typeof account.organizationUuid === 'string' ? account.organizationUuid : '' };
}

/** Credential lineage is a refresh-token fingerprint, never credential bytes. */
export function credentialLineage(credentials: string | null | undefined): string | null {
  return credentials ? credentialFingerprint(credentials) : null;
}

function oauthExpiry(credentials: string | null): unknown {
  return credentials ? parseCredentialBlob(credentials)?.oauth?.expiresAt : undefined;
}

function hasUsablePair(credentials: string | null): boolean {
  const oauth = credentials ? parseCredentialBlob(credentials)?.oauth : null;
  return typeof oauth?.accessToken === 'string' && Boolean(oauth.accessToken) &&
    typeof oauth.refreshToken === 'string' && Boolean(oauth.refreshToken);
}

function isFreshPair(credentials: string | null, now: number): boolean {
  return hasUsablePair(credentials) && !isOAuthTokenExpired(oauthExpiry(credentials), now);
}

function sameLineageAndAccess(live: string, creds: string): boolean {
  return hasUsablePair(live) && credentialLineage(live) === credentialLineage(creds)
    && accessTokenFingerprint(live) === accessTokenFingerprint(creds);
}

export interface PreLockAttributionInput {
  creds: string;
  slotFp: string | null;
  slotPrevFp: string | null;
  verdict?: ProbeVerdict;
}

/** Local lineage or a memoized oracle result licenses an active credential. */
export function preLockAttribution(input: PreLockAttributionInput): boolean {
  const fp = credentialLineage(input.creds);
  return (fp !== null && (fp === input.slotFp || fp === input.slotPrevFp)) || input.verdict?.match === true;
}

export type AdoptRotatedLiveDecision =
  | { kind: 'none' }
  | { kind: 'foreign' }
  | { kind: 'unattributed' }
  | { kind: 'adopt'; working: string; writeSlot: boolean };

export interface AdoptRotatedLiveInput {
  creds: string;
  live: string | null;
  backup: string;
  slotFp: string | null;
  liveSuperseded: boolean;
  liveFollowsSlot: boolean;
  verdict?: ProbeVerdict;
  now: number;
}

export function adoptRotatedLive(input: AdoptRotatedLiveInput): AdoptRotatedLiveDecision {
  const { live } = input;
  if (!live || live === input.creds || input.liveSuperseded || !isFreshPair(live, input.now)) return { kind: 'none' };
  if (input.verdict?.match === false) return { kind: 'foreign' };
  if (credentialLineage(live) === input.slotFp) return { kind: 'adopt', working: live, writeSlot: sameTokenCopyIsNewer(live, input.backup) };
  if (input.verdict?.match === true) return { kind: 'adopt', working: live, writeSlot: true };
  return input.liveFollowsSlot ? { kind: 'adopt', working: live, writeSlot: false } : { kind: 'unattributed' };
}

export type RefreshInputDecision =
  | { kind: 'post'; input: string; inputLineageIsSlot: boolean; source: 'live' | 'slot' }
  | { kind: 'restore' }
  | { kind: 'defer'; reason: 'unattributable' | 'live-unattributed-newer' | 'live-moved' };

export interface ChooseRefreshInput {
  /** The credential observed before locks were taken. */
  creds: string;
  /** The locked live-store read; null means the live store was cleared. */
  live: string | null;
  /** The locked slot backup. */
  backup: string | null;
  backupUsable: boolean;
  slotFp: string | null;
  /** A same-pass memo verdict or durable successor proof. */
  attributed: boolean;
  liveSuperseded: boolean;
  forceRefresh: boolean;
  now: number;
}

function postDecision(input: string, slotFp: string | null, source: 'live' | 'slot'): Extract<RefreshInputDecision, { kind: 'post' }> {
  return { kind: 'post', input, inputLineageIsSlot: credentialLineage(input) === slotFp, source };
}

function backupDecision(input: ChooseRefreshInput, mayPostLive: boolean): RefreshInputDecision {
  if (!input.backup || !input.backupUsable) {
    return mayPostLive ? postDecision(input.creds, input.slotFp, 'live') : { kind: 'defer', reason: 'unattributable' };
  }
  if (!input.forceRefresh && !isOAuthTokenExpired(oauthExpiry(input.backup), input.now)) return { kind: 'restore' };
  return postDecision(input.backup, input.slotFp, 'slot');
}

/**
 * Choose only a safe refresh source. A lineage that appeared while locks were
 * pending is never consumed. A stranded, usable slot backup is restored before
 * spending another grant unless recovery was explicitly forced.
 */
export function chooseRefreshInput(input: ChooseRefreshInput): RefreshInputDecision {
  if (!input.live) return backupDecision(input, input.attributed);

  const liveFp = credentialLineage(input.live);
  if (liveFp !== null && liveFp === input.slotFp) return postDecision(input.live, input.slotFp, 'live');
  if (input.liveSuperseded) return backupDecision(input, false);
  if (input.live !== input.creds) return { kind: 'defer', reason: 'live-moved' };

  const backupFp = credentialLineage(input.backup);
  if (liveFp !== null && liveFp === backupFp) return postDecision(input.live, input.slotFp, 'live');
  if (!hasUsablePair(input.live)) return backupDecision(input, input.attributed);
  return input.attributed ? postDecision(input.live, input.slotFp, 'live') : { kind: 'defer', reason: 'live-unattributed-newer' };
}

export interface RefreshHttpResponse {
  status: number;
  body: string;
}

type Lock = <T>(fn: () => Promise<T>, options?: { timeoutMs?: number }) => Promise<T>;
type SwitchLock = <T>(fn: (held?: HeldClaudeSwitchLock) => Promise<T>, options?: { timeoutMs?: number }) => Promise<T>;
type CredentialLock = <T>(fn: (held: HeldClaudeCredentialLocks) => Promise<T>, options?: { timeoutMs?: number }) => Promise<T>;
type ConfigLock = <T>(fn: () => Promise<T>, options?: { timeoutMs?: number }) => Promise<T>;

export interface RefreshActiveLoginDeps {
  slots: ClaudeSlots;
  store: Store;
  live: ClaudeCredentialsOptions;
  readLiveIdentity?: () => LiveIdentity | null;
  postRefresh: (request: HttpRequestDescription) => Promise<RefreshHttpResponse>;
  now: () => number;
  warn?: (message: string) => void;
  verdicts: ProbeVerdictMemo;
  env: NodeJS.ProcessEnv;
  by: 'qlb-auto' | 'qlb-gate' | 'qlb-cli';
  cswapProcesses?: () => CswapProcess[];
  withConsumeLock?: Lock;
  withSwitchLock?: SwitchLock;
  withCredentialLocks?: CredentialLock;
  withConfigLock?: ConfigLock;
  stashTimestamp?: () => string;
  deferSignals?: <T>(fn: () => Promise<T>) => Promise<T>;
  autoLog?: (line: string) => void;
}

export interface RefreshActiveLoginInput {
  accountId: string;
  email: string;
  orgUuid: string;
  /** Credentials observed by the caller before it entered the locked path. */
  creds: string;
  forceRecord?: ActiveFetchRecord;
  degraded: boolean;
  /** Retained for compatibility with K6-2 callers; D-B65 deliberately ignores it. */
  deadlineAt?: number;
  /** Retained for compatibility with K6-2 callers; D-B65 deliberately ignores it. */
  postFloorMs?: number;
}

/** Resolve S24 once, treating test mode in either the process or injected env as hermetic. */
export function resolveCswapCheck(
  injected: (() => CswapProcess[]) | undefined,
  depsEnv: NodeJS.ProcessEnv,
  list: () => CswapProcess[] = listCswapProcesses,
): () => CswapProcess[] {
  if (injected) return injected;
  return process.env.QLB_TEST_MODE === '1' || depsEnv.QLB_TEST_MODE === '1' ? () => [] : list;
}

function withForce<T extends Omit<RefreshOutcome, 'forceRecord'>>(
  input: RefreshActiveLoginInput,
  outcome: T,
): T & Pick<RefreshOutcome, 'forceRecord'> {
  return (input.forceRecord === undefined ? outcome : { ...outcome, forceRecord: input.forceRecord }) as T & Pick<RefreshOutcome, 'forceRecord'>;
}

function warn(deps: RefreshActiveLoginDeps, message: string): void {
  try { deps.warn?.(message); } catch { /* diagnostics never affect a credential safety path */ }
}

function autoLog(deps: RefreshActiveLoginDeps, line: string): void {
  try { (deps.autoLog ?? ((entry) => defaultAutoLog(deps.store, entry)))(line); } catch {}
}

function refreshedCredential(current: string, response: Extract<ReturnType<typeof classifyRefreshResponse>, { kind: 'success' }>, now: number): string | null {
  const blob = parseCredentialBlob(current);
  if (!blob?.oauth) return null;
  blob.oauth.accessToken = response.accessToken;
  blob.oauth.expiresAt = now + response.expiresInMs;
  if (response.refreshToken) blob.oauth.refreshToken = response.refreshToken;
  if (response.scopes) blob.oauth.scopes = response.scopes;
  return serializeCredentialBlob(blob);
}

function defaultDeferSignals<T>(fn: () => Promise<T>): Promise<T> {
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const seen: NodeJS.Signals[] = [];
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const handler = (): void => { seen.push(signal); };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return fn().finally(() => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    // Re-raise only after all persistence attempts completed. A test can inject
    // this seam instead of delivering a process signal to its runner.
    for (const signal of seen) process.kill(process.pid, signal);
  });
}

export function defaultAutoLog(store: Store, line: string): void {
  try {
    const directory = dirname(store.dbPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(join(directory, 'auto.log'), `${line}\n`, { mode: 0o600 });
  } catch { /* audit evidence must not discard an issued successor */ }
}

function identityMatches(observed: LiveIdentity | null, input: Pick<RefreshActiveLoginInput, 'accountId' | 'email' | 'orgUuid'>): boolean {
  return observed !== null && observed.accountId === input.accountId
    && observed.email === input.email && observed.orgUuid === input.orgUuid;
}

function slotUsable(credential: string | null): boolean {
  return credential !== null && hasUsablePair(credential);
}

export interface ActiveUsageResponse {
  status: number;
  body: string;
  retryAfterS?: number;
}

export interface AcceptedUsageContext {
  accountId: string;
  email: string;
  orgUuid: string;
  creds: string;
  usage: unknown;
}

export interface FetchActiveUsageDeps extends RefreshActiveLoginDeps {
  getUsage: (accessToken: string) => Promise<ActiveUsageResponse>;
  /** Best-effort hook for the K6-5 resync path; never runs from a degraded read. */
  afterAcceptedUsage?: (context: AcceptedUsageContext) => void | Promise<void>;
}

export type FetchActiveUsageInput = Omit<RefreshActiveLoginInput, 'forceRecord'>;

function httpRecord(response: ActiveUsageResponse): ActiveFetchRecord {
  const record: ActiveFetchRecord = { error: `http-${response.status}` };
  if (response.retryAfterS !== undefined) record.retryAfterS = response.retryAfterS;
  return record;
}

async function fetchUsageRecord(
  deps: FetchActiveUsageDeps,
  input: FetchActiveUsageInput,
  creds: string,
): Promise<ActiveFetchRecord> {
  const accessToken = extractAccessToken(creds);
  if (!accessToken) return { sentinel: 'no-credentials' };

  let response: ActiveUsageResponse;
  try {
    response = await deps.getUsage(accessToken);
  } catch {
    return { error: 'usage-fetch-failed' };
  }
  if (response.status < 200 || response.status >= 300) return httpRecord(response);

  let usage: unknown;
  try {
    usage = parseUsageResponse(JSON.parse(response.body));
  } catch {
    return { error: 'usage-unreadable' };
  }
  if (deps.verdicts.get(input.accountId, input.email, credentialLineage(creds) ?? '', input.orgUuid)?.match === false) {
    return { sentinel: 'foreign-credential' };
  }
  if (!input.degraded) {
    try {
      await deps.afterAcceptedUsage?.({
        accountId: input.accountId,
        email: input.email,
        orgUuid: input.orgUuid,
        creds,
        usage,
      });
    } catch {
      // Resync is intentionally best-effort; accepted usage remains usable.
      warn(deps, 'Claude active usage resync failed');
    }
  }
  if (deps.verdicts.get(input.accountId, input.email, credentialLineage(creds) ?? '', input.orgUuid)?.match === false) {
    return { sentinel: 'foreign-credential' };
  }
  return { usage, servedLineage: credentialLineage(creds) };
}

export type RefreshOutcomeMapping = ActiveFetchRecord | { working: string };

/** Map the closed refresh result union without ever exposing an unsafe successor. */
export function mapRefreshOutcome(outcome: RefreshOutcome): RefreshOutcomeMapping {
  switch (outcome.outcome) {
    case 'posted':
    case 'posted-slot-unwritten':
    case 'restored':
    case 'adopted':
      return { working: outcome.working };
    case 'posted-live-unwritten':
    case 'stashed':
      return { sentinel: 'token-expired' };
    case 'unpersisted':
      return { sentinel: 'token-expired', unpersisted: true };
    case 'failed':
      switch (outcome.reason) {
        case 'foreign-credential': return { sentinel: 'foreign-credential' };
        case 'refresh-not-sent': return { error: 'refresh-failed' };
        default: return { error: outcome.reason };
      }
    case 'dead':
      return { sentinel: 'relogin-needed', error: outcome.reason };
    case 'deferred':
      if (outcome.deferReason === 'degraded-read') {
        return outcome.forceRecord ?? { sentinel: 'keychain-unavailable' };
      }
      return outcome.forceRecord ?? { sentinel: 'token-expired' };
    case 'refused':
      return { error: outcome.reason };
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

/**
 * Fetch usage for the active Claude login. The only recovery POST is delegated
 * to refreshActiveLogin; this wrapper keeps usage I/O outside every credential
 * lock and translates every closed RefreshOutcome into collector-safe data.
 */
export async function fetchActiveUsage(
  deps: FetchActiveUsageDeps,
  input: FetchActiveUsageInput,
): Promise<ActiveFetchRecord> {
  // A strike binds to the slot, not the live blob.  Check it before even a
  // locally-valid access token can make a usage request.
  if (deps.slots.getSlot(input.accountId)?.dead) return { sentinel: 'relogin-needed' };

  const accessToken = extractAccessToken(input.creds);
  if (!accessToken) return { sentinel: 'no-credentials' };

  let forceRecord: ActiveFetchRecord | undefined;
  let refreshCreds = input.creds;
  if (!isOAuthTokenExpired(oauthExpiry(input.creds), deps.now())) {
    const initial = await fetchUsageRecord(deps, input, input.creds);
    if (initial.error !== 'http-401') return initial;

    // A different access generation means Claude Code already rotated; never
    // consume a grant based on the rejected snapshot in that case.
    try {
      const live = await readLiveClaudeCredentials({ ...deps.live, env: deps.live.env ?? deps.env });
      if (!live || accessTokenFingerprint(live) !== accessTokenFingerprint(input.creds)) return initial;
      // Bind a forced recovery to live only when it is still the caller's
      // lineage. Metadata-only rewrites retain their shared fields, while a
      // different or partial live snapshot remains subject to the locked
      // provenance decisions below.
      if (hasUsablePair(live) && credentialLineage(live) === credentialLineage(input.creds)) {
        refreshCreds = live;
      }
    } catch (error) {
      rethrowPinRefusal(error);
      return initial;
    }
    forceRecord = initial;
  }

  const outcome = await refreshActiveLogin(deps, { ...input, creds: refreshCreds, forceRecord });
  const mapped = mapRefreshOutcome(outcome);
  if (!('working' in mapped)) return mapped;
  // A fresh live adoption may retain the access generation just rejected by
  // the server. Do not make a second GET with that rejected generation.
  if (outcome.outcome === 'adopted' && forceRecord !== undefined
    && accessTokenFingerprint(mapped.working) === accessTokenFingerprint(input.creds)) {
    return forceRecord;
  }
  return fetchUsageRecord(deps, input, mapped.working);
}

/**
 * Refresh the one active Claude credential under the complete consume/switch/
 * Claude-Code lock hierarchy. No caller is allowed to reuse an unlocked slot
 * read: every provenance, restore, and strike decision below starts with the
 * fresh slot read performed inside those locks.
 */
export async function refreshActiveLogin(
  deps: RefreshActiveLoginDeps,
  input: RefreshActiveLoginInput,
): Promise<RefreshOutcome> {
  const finish = (outcome: RefreshOutcome): RefreshOutcome => withForce(input, outcome as Omit<RefreshOutcome, 'forceRecord'>) as RefreshOutcome;
  const effectiveEnv = deps.live.env ?? deps.env;
  const liveOptions = { ...deps.live, env: effectiveEnv };
  const earlySlot = deps.slots.getSlot(input.accountId);
  if (earlySlot?.dead) return finish({ outcome: 'dead', reason: earlySlot.deadReason === 'no_refresh_token' ? 'no_refresh_token' : 'invalid_grant', struckFp: null });
  if (effectiveEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR) return finish({ outcome: 'refused', reason: 'store-unmirrored' });
  if (input.degraded) return finish({ outcome: 'deferred', deferReason: 'degraded-read' });

  const earlyVerdict = deps.verdicts.get(input.accountId, input.email, credentialLineage(input.creds) ?? '', input.orgUuid);
  if (!preLockAttribution({ creds: input.creds, slotFp: earlySlot?.fingerprint ?? null, slotPrevFp: earlySlot?.prevFingerprint ?? null, verdict: earlyVerdict })
    && !slotUsable(input.creds)) {
    if (deps.verdicts.warnOnce(input.accountId, input.email, 'unattributable')) warn(deps, 'Claude refresh deferred: credential is unattributable');
    return finish({ outcome: 'deferred', deferReason: 'unattributable' });
  }

  try {
    if (resolveCswapCheck(deps.cswapProcesses, deps.env)().length > 0) return finish({ outcome: 'refused', reason: 'cswap-process-alive' });
  } catch {
    return finish({ outcome: 'refused', reason: 'cswap-process-check-failed' });
  }

  const paths = liveOptions.paths ?? claudePaths(liveOptions);
  const lockEnv = effectiveEnv;
  const consumeLock: Lock = deps.withConsumeLock ?? ((fn, options) => withClaudeConsumeLock(input.accountId, fn, {
    home: deps.live.home, env: lockEnv, timeoutMs: options?.timeoutMs,
  }));
  const switchLock: SwitchLock = deps.withSwitchLock ?? ((fn, options) => withClaudeSwitchLock(fn, {
    home: deps.live.home, env: lockEnv, timeoutMs: options?.timeoutMs,
  }));
  const credentialLocks: CredentialLock = deps.withCredentialLocks ?? ((fn, options) => withClaudeCredentialLocks({
    configDir: paths.configHome, env: lockEnv, timeoutMs: options?.timeoutMs,
  }, fn));
  const configLock: ConfigLock = deps.withConfigLock ?? ((fn, options) => withClaudeConfigPathLock(paths.globalConfigPath, {
    env: lockEnv, timeoutMs: options?.timeoutMs,
  }, () => fn()));

  try {
    return await consumeLock(() => switchLock((held) => credentialLocks(async (heldLocks) => {
      // Every write under the switch lock is fenced, except stashSuccessor's
      // unclaimed stash: it holds an issued successor's only durable copy.
      const fence = new ClaudeSwitchWriteFence(held);
      const slots = fence.wrap(deps.slots, CLAUDE_SLOT_WRITES);
      const store = fence.wrap(deps.store, ['recordClaudeWipeEpisode', 'recordLineage']);
      const fencedLive = { ...liveOptions, backend: fence.wrap(liveOptions.backend, CREDENTIAL_BACKEND_WRITES) };
      // This is deliberately the sole slot input for all work beneath it.
      const row = deps.slots.getSlot(input.accountId);
      if (!row) throw new Error('Claude slot is absent');
      let locked: ReadClaudeSlot;
      try { locked = await deps.slots.readSlot(input.accountId, { fresh: true }); } catch (error) {
        if (isCredentialNotFound(error)) return finish({ outcome: 'failed', reason: 'slot-removed' });
        throw error;
      }
      if (row.dead) return finish({ outcome: 'dead', reason: row.deadReason === 'no_refresh_token' ? 'no_refresh_token' : 'invalid_grant', struckFp: null });

      let live: string | null;
      try { live = await readLiveClaudeCredentials(liveOptions); } catch (error) {
        rethrowPinRefusal(error);
        return finish({ outcome: 'deferred', deferReason: 'live-read-error' });
      }
      const readIdentity = deps.readLiveIdentity ?? (() => liveIdentity(paths.globalConfigPath, liveOptions.readText));
      if (!identityMatches(readIdentity(), input)) return finish({ outcome: 'deferred', deferReason: 'identity-mismatch' });

      let backup: ReadClaudeSlot = locked;
      let slotFp: string | null = locked.fingerprint;
      const liveFp = credentialLineage(live);
      const ordered = (from: string | null, to: string | null) => lineageOrder(deps.store, 'anthropic', input.accountId, from, to);
      const liveSuperseded = (): boolean => ordered(liveFp, slotFp) === 'forward' || ordered(liveFp, row.fingerprint) === 'forward';
      const liveFollowsSlot = (): boolean => ordered(slotFp, liveFp) === 'forward';
      const memo = liveFp ? deps.verdicts.get(input.accountId, input.email, liveFp, input.orgUuid) : undefined;
      const decisionCreds = input.forceRecord !== undefined && live && sameLineageAndAccess(live, input.creds) ? live : input.creds;
      if (input.forceRecord !== undefined && memo?.match === false) {
        return finish({ outcome: 'failed', reason: 'foreign-credential' });
      }
      const deferred = (reason: Extract<RefreshInputDecision, { kind: 'defer' }>['reason']): RefreshOutcome => {
        if (reason === 'live-unattributed-newer' && deps.verdicts.warnOnce(input.accountId, input.email, reason)) {
          warn(deps, `Claude refresh for account ${input.accountId} deferred: nothing QLB has recorded orders the live login after the slot, so QLB sends neither and changes neither. Use Claude Code once so it renews its login, logging in again if it asks; or log in to Claude Code again and run \`qlb claude add --replace ${input.accountId}\`; ${CLAUDE_RELOGIN_FALLBACK}`);
        }
        return finish({ outcome: 'deferred', deferReason: reason });
      };
      const keychainCopyAheadOfUnorderedLive = liveFp !== null && liveFp === row.fingerprint && slotFp !== liveFp
        && ordered(liveFp, slotFp) === 'unordered';
      if (keychainCopyAheadOfUnorderedLive) return deferred('live-unattributed-newer');
      const adopted = adoptRotatedLive({ creds: decisionCreds, live, backup: backup.credential, slotFp, liveSuperseded: liveSuperseded(), liveFollowsSlot: liveFollowsSlot(), verdict: memo, now: deps.now() });
      if (adopted.kind === 'foreign') return finish({ outcome: 'failed', reason: 'foreign-credential' });
      if (adopted.kind === 'unattributed') return deferred('live-unattributed-newer');
      if (adopted.kind === 'adopt') {
        if (adopted.writeSlot) {
          try { await slots.writeSlot(input.accountId, adopted.working, { cause: 'adopt', by: deps.by, evidence: memo?.source === 'post' ? 'post' : memo ? 'oracle' : 'lineage' }); }
          catch { warn(deps, 'Claude rotated live credential could not repair slot'); }
        }
        return finish({ outcome: 'adopted', working: adopted.working });
      }

      const decide = (): RefreshInputDecision => {
        const attributed = liveFp !== null
          && (deps.verdicts.matches(input.accountId, input.email, liveFp, input.orgUuid) || liveFollowsSlot());
        return chooseRefreshInput({ creds: decisionCreds, live, backup: backup.credential, backupUsable: slotUsable(backup.credential), slotFp, attributed, liveSuperseded: liveSuperseded(), forceRefresh: input.forceRecord !== undefined, now: deps.now() });
      };
      const liveTarget = (working: string, mergeLive: boolean): string => {
        const shared = mergeLive ? sharedCredentialFields(live) : null;
        return shared ? mergeSharedCredentialFields(working, shared) : working;
      };
      const endWipedEpisode = (): void => {
        try { store.recordClaudeWipeEpisode({ accountId: input.accountId, wiped: false, ts: deps.now() }); } catch {}
      };
      const restore = async (): Promise<RefreshOutcome> => {
        try {
          await configLock(async () => {
            if (await readLiveClaudeCredentials(liveOptions) !== live) throw new Error('Claude login changed before it was restored');
            await writeLiveClaudeCredentials(liveTarget(backup.credential, true), fencedLive, heldLocks);
          });
          endWipedEpisode();
          return finish({ outcome: 'restored', working: backup.credential });
        } catch (error) { rethrowPinRefusal(error); return finish({ outcome: 'deferred', deferReason: 'unexpected' }); }
      };

      let choice = decide();
      if (choice.kind === 'defer') return deferred(choice.reason);
      if (choice.kind === 'restore') return restore();

      // S36's key is the currently locked slot lineage. It must be checked
      // immediately before spending a grant, not before waiting for locks.
      const stashed = await slots.adoptStashedSuccessor(input.accountId);
      if (stashed) {
        backup = stashed;
        slotFp = stashed.fingerprint;
        choice = decide();
        if (choice.kind === 'defer') return deferred(choice.reason);
        if (choice.kind === 'restore') return restore();
      }

      let slotBeforePost = backup.credential;
      if (!choice.inputLineageIsSlot) {
        const evidence = memo?.source === 'post' ? 'post' : memo ? 'oracle' : 'lineage';
        try { await slots.writeSlot(input.accountId, choice.input, { cause: 'adopt', by: deps.by, evidence }); }
        catch { return finish({ outcome: 'deferred', deferReason: 'slot-write-failed' }); }
        slotFp = credentialLineage(choice.input);
        slotBeforePost = choice.input;
      }

      const request = buildRefreshRequest(choice.input, CLAUDE_LOCKED_POST_TIMEOUT_MS);
      if (request.kind === 'no_refresh_token') {
        const fp = credentialLineage(choice.input);
        if (!fp) return finish({ outcome: 'failed', reason: 'refresh-not-sent' });
        try {
          const strike = await slots.strikeDead(input.accountId, { reason: 'no_refresh_token', struckFp: fp, ts: deps.now() });
          return strike === 'lineage-moved' ? finish({ outcome: 'failed', reason: 'refresh-not-sent' }) : finish({ outcome: 'dead', reason: 'no_refresh_token', struckFp: fp });
        } catch (error) { rethrowPinRefusal(error); warn(deps, 'Claude dead-token strike failed'); return finish({ outcome: 'failed', reason: 'refresh-not-sent' }); }
      }
      if (request.kind !== 'request') return finish({ outcome: 'failed', reason: 'refresh-not-sent' });
      try { deps.slots.assertHelperUsable(); } catch {
        warn(deps, `Claude refresh not sent for account ${input.accountId}: the Keychain helper cannot store its successor`);
        return finish({ outcome: 'failed', reason: 'refresh-not-sent' });
      }

      return (deps.deferSignals ?? defaultDeferSignals)(async () => {
        const postedFp = credentialLineage(choice.input);
        if (!postedFp) return finish({ outcome: 'failed', reason: 'refresh-not-sent' });
        const spend = await slots.beginSpend(input.accountId, postedFp, deps.now());
        if (spend.kind !== 'recorded') {
          warn(deps, spendHoldWarning(input.accountId, spend));
          autoLog(deps, `claude:refresh-held provider=anthropic account=${input.accountId} at=${deps.now()}`);
          return finish({ outcome: 'refused', reason: 'refresh-held' });
        }
        try { assertA1Held(heldLocks); } catch {
          warn(deps, `Claude refresh not sent for account ${input.accountId}: another process took over Claude Code's credential lock`);
          try { await slots.clearSpend(input.accountId, postedFp); }
          catch { warn(deps, `Claude refresh spend record for account ${input.accountId} could not be cleared after the refresh was not sent`); }
          return finish({ outcome: 'refused', reason: 'claude-lock-lost' });
        }
        let response: RefreshHttpResponse;
        try { response = await deps.postRefresh(request.request); } catch { return finish({ outcome: 'failed', reason: 'refresh-failed' }); }
        const classified = classifyRefreshResponse(response.status, response.body, request.refreshToken);
        if (classified.kind === 'dead') {
          try {
            const strike = await strikeRejectedLineage(slots, input.accountId, { reason: 'invalid_grant', struckFp: postedFp, ts: deps.now() },
              async () => choice.source === 'live'
                ? readLiveClaudeCredentials(liveOptions)
                : (await deps.slots.readSlot(input.accountId, { fresh: true })).credential);
            return strike === 'lineage-moved' ? finish({ outcome: 'failed', reason: 'refresh-failed' }) : finish({ outcome: 'dead', reason: 'invalid_grant', struckFp: postedFp });
          } catch (error) { rethrowPinRefusal(error); warn(deps, 'Claude dead-token strike failed'); return finish({ outcome: 'failed', reason: 'refresh-failed' }); }
        }
        if (classified.kind === 'invalid_client') return finish({ outcome: 'failed', reason: 'invalid_client' });
        if (classified.kind !== 'success') return finish({ outcome: 'failed', reason: 'refresh-failed' });
        const working = refreshedCredential(choice.input, classified, deps.now());
        if (!working) return finish({ outcome: 'failed', reason: 'refresh-failed' });
        const workingFp = credentialLineage(working);
        if (workingFp === postedFp) {
          try { await slots.clearSpend(input.accountId, postedFp); }
          catch { warn(deps, `Claude refresh spend record for account ${input.accountId} could not be cleared after the server kept its refresh token`); }
        }
        if (workingFp) deps.verdicts.set(input.accountId, input.email, workingFp, input.orgUuid, { match: true, source: 'post' });

        const stashSuccessor = async (): Promise<RefreshOutcome> => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              const stashId = deps.stashTimestamp?.() ?? defaultStashTimestamp(deps.now());
              await deps.slots.stashUnclaimed(stashId, working, postedFp, input.accountId);
              return finish({ outcome: 'stashed', working });
            } catch (error) {
              if (!deps.stashTimestamp && error instanceof Error && /already exists/.test(error.message) && attempt < 2) continue;
              break;
            }
          }
          const successorFailure = 'unable to persist refresh successor';
          autoLog(deps, `claude:unpersisted-token provider=anthropic account=${input.accountId} at=${deps.now()}`);
          return finish({ outcome: 'unpersisted', working, successorFailure });
        };

        let spentUnchanged = false;
        let slotWritten = false;
        let liveWritten = false;
        try {
          await configLock(async () => {
            spentUnchanged = (await deps.slots.readSlot(input.accountId, { fresh: true })).credential === slotBeforePost
              && await readLiveClaudeCredentials(liveOptions) === live;
            if (!spentUnchanged) return;
            try {
              await slots.writeSlot(input.accountId, working, { cause: 'post', by: deps.by, evidence: 'post' });
              slotWritten = true;
            } catch {
              warn(deps, 'Claude refresh successor slot write failed');
              if (workingFp) {
                try { recordTransition(store, { provider: 'anthropic', accountId: input.accountId, fromFp: postedFp, toFp: workingFp, cause: 'post', by: deps.by, evidence: 'post' }); }
                catch { warn(deps, 'Claude refresh successor lineage write failed'); }
              }
            }
            try {
              await writeLiveClaudeCredentials(liveTarget(working, choice.input !== live), fencedLive, heldLocks);
              liveWritten = true;
            } catch { warn(deps, 'Claude refresh successor live write failed'); }
          });
        } catch {
          // After the POST the successor goes to its slot or the stash first; a pin refusal recurs at the next credential call.
        }
        if (liveWritten) endWipedEpisode();
        if (!spentUnchanged) {
          warn(deps, 'Claude refresh successor stashed: the login changed, or could not be checked, after the refresh');
          return stashSuccessor();
        }
        if (slotWritten && liveWritten) return finish({ outcome: 'posted', working });
        if (!slotWritten && liveWritten) return finish({ outcome: 'posted-slot-unwritten', working });
        if (slotWritten) return finish({ outcome: 'posted-live-unwritten', working });
        return stashSuccessor();
      });
    })), { timeoutMs: undefined });
  } catch (error) {
    rethrowPinRefusal(error);
    if (error instanceof ClaudeCodeLockTimeout || error instanceof ClaudeSwitchLockLost) return finish({ outcome: 'deferred', deferReason: 'locks-held' });
    warn(deps, 'Claude active refresh failed unexpectedly');
    return finish({ outcome: 'deferred', deferReason: 'unexpected' });
  }
}

export interface ResyncProfileResponse {
  status: number;
  body: string;
}

/** Dependencies for the post-usage, no-POST rotated-backup reconciliation. */
export interface ResyncRotatedBackupDeps {
  slots: ClaudeSlots;
  store: Store;
  live: ClaudeCredentialsOptions;
  env: NodeJS.ProcessEnv;
  verdicts: ProbeVerdictMemo;
  now: () => number;
  /** Reads Claude Code's config identity; it is checked again while locked. */
  readLiveIdentity?: () => LiveIdentity | null;
  getProfile: (request: HttpRequestDescription) => Promise<ResyncProfileResponse>;
  warn?: (message: string) => void;
  /** X1's durable confirmation that refreshTokenExpiresAt is L41 evidence. */
  l41Verified?: boolean;
  withSwitchLock?: SwitchLock;
  withCredentialLocks?: CredentialLock;
  /** Consumer attribution for the repair lineage row. */
  by?: 'qlb-auto' | 'qlb-cli' | 'tool';
}

function resyncWarn(deps: ResyncRotatedBackupDeps, message: string): void {
  try { deps.warn?.(message); } catch { /* resync diagnostics are best effort */ }
}

export interface ResyncRotatedBackupInput {
  accountId: string;
  email: string;
  orgUuid: string;
  /** The just-accepted credential; it is never persisted unless attributed. */
  creds: string;
  /** The caller's pre-lock slot view, used only to decide whether resync is needed. */
  slot: Pick<ReadClaudeSlot, 'fingerprint'>;
  holderObservation?: HolderObservation;
}

/** UUID is authoritative; a supplied organization corroborates rather than replaces it. */
export function resolvedMatchesSlotIdentity(
  resolved: ReturnType<typeof parseProfileResponse>,
  input: Pick<ResyncRotatedBackupInput, 'accountId' | 'orgUuid'>,
): boolean | null {
  if (!resolved?.uuid) return null;
  if (resolved.uuid !== input.accountId) return false;
  if (resolved.organizationUuid && input.orgUuid && resolved.organizationUuid !== input.orgUuid) return false;
  return true;
}

/**
 * Attribute a live credential to its registered slot with the profile oracle.
 * A partial or unsuccessful response is deliberately not memoized.
 */
export async function cacheProfileVerdict(
  deps: Pick<ResyncRotatedBackupDeps, 'getProfile' | 'verdicts'>,
  input: Pick<ResyncRotatedBackupInput, 'accountId' | 'email' | 'orgUuid' | 'creds'>,
): Promise<boolean | null> {
  const servedFp = credentialLineage(input.creds);
  const accessToken = extractAccessToken(input.creds);
  if (!servedFp || !accessToken) return null;
  const response = await deps.getProfile(buildProfileRequest(accessToken));
  if (response.status < 200 || response.status >= 300) return null;
  const resolved = parseProfileResponse(JSON.parse(response.body));
  const matches = resolvedMatchesSlotIdentity(resolved, input);
  if (matches === null) return null;
  deps.verdicts.set(input.accountId, input.email, servedFp, input.orgUuid, { match: matches, source: 'oracle' });
  return matches;
}

function livePairWithLineage(live: string | null, fingerprint: string): live is string {
  return live !== null && hasUsablePair(live) && credentialLineage(live) === fingerprint;
}

function expiryMovedForward(before: string, after: string): boolean {
  try {
    const oldExpiry = loginExpiresAtIso(before);
    const newExpiry = loginExpiresAtIso(after);
    return oldExpiry !== null && newExpiry !== null && newExpiry > oldExpiry;
  } catch {
    return false;
  }
}

/**
 * The locked half of rotated-backup resync. Exported so undo can perform the
 * same re-read inside its already-held switch/credential-lock hierarchy.
 */
export async function resyncUnderHeldLocks(
  deps: ResyncRotatedBackupDeps,
  input: ResyncRotatedBackupInput,
): Promise<void> {
  const servedFp = credentialLineage(input.creds);
  if (!servedFp) return;
  const effectiveEnv = deps.live.env ?? deps.env;
  const liveOptions = { ...deps.live, env: effectiveEnv };
  const paths = liveOptions.paths ?? claudePaths(liveOptions);
  const readIdentity = deps.readLiveIdentity ?? (() => liveIdentity(paths.globalConfigPath, liveOptions.readText));

  // The live identity and the stored identity are both authority boundaries:
  // a verdict issued for an earlier slot identity must not survive a rebuild.
  const identity = readIdentity();
  const current = deps.slots.getSlot(input.accountId);
  if (!identityMatches(identity, input) || !current
    || current.email !== input.email || (current.orgUuid ?? '') !== input.orgUuid) return;

  if (current.fingerprint === servedFp) return;
  // I1: a current successor is the only issued refresh chain. A positive
  // attribution memo never licenses discarding it for its served ancestor.
  if ((current.fingerprint !== null
      && isSuccessor(deps.store, 'anthropic', input.accountId, servedFp, current.fingerprint))
    || servedFp === current.prevFingerprint) return;
  const memo = deps.verdicts.get(input.accountId, input.email, servedFp, input.orgUuid);
  const successor = current.fingerprint !== null
    && isSuccessor(deps.store, 'anthropic', input.accountId, current.fingerprint, servedFp);
  if (memo?.match !== true && !successor) return;

  let live: string;
  try { live = await readLiveClaudeCredentials(liveOptions); } catch (error) { rethrowPinRefusal(error); return; }
  if (!livePairWithLineage(live, servedFp)) return;

  if (!successor) {
    const l41Verified = deps.l41Verified ?? deps.store.getConfig('claude.l41Verified') === '1';
    const hard = externalLoginCheck({
      provider: 'anthropic', successor: false, qlbPost: memo?.source === 'post', oracleOwnAccount: memo?.source === 'oracle',
      l41Verified, loginExpiryMoved: expiryMovedForward((await deps.slots.readSlot(input.accountId, { fresh: true })).credential, live),
    });
    const classification = hard === 'hard'
      ? hard
      : input.holderObservation === undefined
        ? 'none'
        : externalLoginCheck({ provider: 'anthropic', successor: false, qlbPost: memo?.source === 'post', oracleOwnAccount: memo?.source === 'oracle',
          l41Verified, loginExpiryMoved: false, holderObservation: input.holderObservation });
    if (classification !== 'none') {
      const detail = reloginDetailValue(servedFp);
      const alreadyRecorded = listReloginEvents(deps.store.dbPath).some((row) => row.provider === 'anthropic'
        && row.accountId === input.accountId && row.kind === 'external-login' && row.detail === detail);
      if (!alreadyRecorded) recordRelogin(deps.store, {
        ts: deps.now(), provider: 'anthropic', accountId: input.accountId, kind: 'external-login', detail: servedFp,
        evidence: classification === 'hard' ? 'login-expiry-jump' : 'unattributed-rotation',
      });
    }
  }

  const evidence = memo?.source === 'post' ? 'post' : memo?.source === 'oracle' ? 'oracle' : 'lineage';
  await deps.slots.writeSlot(input.accountId, live, { cause: 'resync', by: deps.by ?? 'tool', evidence });
}

/**
 * Best-effort reconciliation after an accepted usage GET. The profile request
 * is deliberately outside all locks; only the final live re-read and slot
 * write are serialized with Claude Code's credential writers.
 */
export async function resyncRotatedBackup(
  deps: ResyncRotatedBackupDeps,
  input: ResyncRotatedBackupInput,
): Promise<void> {
  const servedFp = credentialLineage(input.creds);
  if (!servedFp || !hasUsablePair(input.creds) || input.slot.fingerprint === servedFp) return;
  const cached = deps.verdicts.get(input.accountId, input.email, servedFp, input.orgUuid);
  if (cached?.match === false) return;

  let attributed = cached?.match === true
    || isSuccessor(deps.store, 'anthropic', input.accountId, input.slot.fingerprint, servedFp);
  if (!attributed) {
    try {
      const matches = await cacheProfileVerdict(deps, input);
      if (matches === null) return;
      if (!matches) {
        if (deps.verdicts.warnOnce(input.accountId, input.email, 'resync-foreign')) {
          resyncWarn(deps, 'Claude rotated backup resync left foreign credential untouched');
        }
        return;
      }
      attributed = true;
    } catch {
      resyncWarn(deps, 'Claude rotated backup ownership probe failed');
      return;
    }
  }
  if (!attributed) return;

  const effectiveEnv = deps.live.env ?? deps.env;
  const paths = deps.live.paths ?? claudePaths({ ...deps.live, env: effectiveEnv });
  const switchLock: SwitchLock = deps.withSwitchLock ?? ((fn, options) => withClaudeSwitchLock(fn, {
    home: deps.live.home, env: effectiveEnv, timeoutMs: options?.timeoutMs,
  }));
  const credentialLocks: CredentialLock = deps.withCredentialLocks ?? ((fn, options) => withClaudeCredentialLocks({
    configDir: paths.configHome, env: effectiveEnv, timeoutMs: options?.timeoutMs,
  }, fn));
  try {
    await switchLock((held) => credentialLocks(() => {
      const fence = new ClaudeSwitchWriteFence(held);
      return resyncUnderHeldLocks({ ...deps, slots: fence.wrap(deps.slots, CLAUDE_SLOT_WRITES), store: fence.wrap(deps.store, ['recordRelogin']) }, input);
    }));
  } catch {
    resyncWarn(deps, 'Claude rotated backup resync failed');
  }
}

/** Adapt K6-4's accepted-usage hook to K6-5 with its shared verdict memo. */
export function resyncHook(
  deps: ResyncRotatedBackupDeps,
  options: { holderObservation?: HolderObservation } = {},
): (context: AcceptedUsageContext) => Promise<void> {
  return async (context) => {
    const slot = await deps.slots.readSlot(context.accountId, { fresh: true });
    await resyncRotatedBackup(deps, { ...context, slot, holderObservation: options.holderObservation });
  };
}
