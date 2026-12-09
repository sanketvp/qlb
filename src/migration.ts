// Crash-atomic Pi credential migration state machine (§4.8.3, §4.8.3a).
//
// States (journaled in `migrations`): NATIVE → MIRRORED → VALIDATED → QLB_OWNED → RETIRED
//
// The SINGLE commit point is the atomic rename
//   qlb-owner.json.staging → qlb-owner.json
// Everything before that is reversible staging (native file never touched).
// Everything after that is idempotent hygiene (native → .pre-qlb).
//
// =============================================================================
// Crash-point analysis — 8 forward (S1, S2, S3, C, H1, H2, H3, H4) + 4 rollback
// (R2/R3, R4, RC, RH1). Every point resolves to "native works" OR "QLB works",
// never neither. `qlb migrate status` reports the filesystem+journal view;
// `qlb migrate resume` converges as stated.
// =============================================================================
//
// FORWARD
//
// S1  Crash after MIRRORED intent journal, before Keychain writes,
//     upsertAccount(), or the staging owner file.
//     Owner file: absent. Native: intact. Journal: MIRRORED (target account
//     IDs already recorded).
//     Pi at next launch: NATIVE WORKS (native file never touched; staging
//     Keychain may be partial or absent).
//     status(): state=MIRRORED, ownerFile=absent.
//     resume(): MIRRORED → rollback (delete any staging Keychain entries
//     named in the journal, journal NATIVE). Native untouched.
//     Concurrent accounts prune: cannot observe "account row exists" without
//     also observing this MIRRORED journal, because the journal lands first.
//
// S2  Crash after stage, before rehearse.
//     Owner file: .staging only. Native: intact. Journal: MIRRORED.
//     Pi at next launch: NATIVE WORKS (staging file is ignored by both
//     extensions). status(): state=MIRRORED, ownerFile=staging.
//     resume(): before-commit + not VALIDATED → rollback (delete staging
//     Keychain entries + .staging file, journal NATIVE). Native untouched.
//
// S3  Crash mid-rehearse (or after a failed rehearse).
//     Owner file: .staging only. Native: intact. Journal: MIRRORED.
//     Pi at next launch: NATIVE WORKS. status(): same as S2.
//     resume(): same as S2 (rollback). Rehearse never refreshes; a failed
//     rehearsal leaves native untouched. Anthropic pool proof is written only
//     after every member succeeds, in one transaction. User re-runs stage/rehearse.
//
// C   Crash after the owner-file rename, before H1 (journal still VALIDATED
//     or MIRRORED). Owner file: PRESENT. Native: intact (not yet renamed).
//     Pi at next launch: QLB WORKS (owner file wins; native merely unused).
//     status(): ownerFile=present, nativeStore=intact, "hygiene pending".
//     resume(): owner present, no rollback intent → finishHygiene (H1–H2).
//     Does NOT re-run rehearse or duplicate the rename of .staging (already
//     gone). Converges to QLB_OWNED.
//
// H1  Crash after journal = QLB_OWNED, before native rename.
//     Owner file: present. Native: intact. Journal: QLB_OWNED.
//     Pi at next launch: QLB WORKS.
//     resume(): finishHygiene runs H2 (rename native → .pre-qlb + sidecar).
//
// H2  Crash after native renamed to .pre-qlb, before sidecar/auth hygiene.
//     Owner file: present. Native: .pre-qlb. Journal: QLB_OWNED.
//     Pi at next launch: QLB WORKS.
//     resume(): finishHygiene sees .pre-qlb, writes sidecar if missing, noop
//     otherwise. Converges to QLB_OWNED.
//
// H3  auth.json copy + refresh-token-free mirror (§4.8.3a). This Phase 2b
//     slice migrates the Pi pool file only; H3 is a documented no-op. Crash
//     here is indistinguishable from H2. QLB WORKS (qlb-pi never reads
//     auth.json). resume(): noop.
//
// H4  Rename extensions/anthropic-pool into extensions-disabled-by-qlb so the
//     owned gate's anthropic-pool-present prerequisite can pass.
//     F5  Crash after the owner entry, before the rename. The gate refuses
//         anthropic-pool-present until resume performs the rename.
//     B6  Crash after the rollback rename restores the extension, before the
//         owner claim is removed. The gate refuses anthropic-pool-present
//         until rollback is run again.
//     Both windows are bounded: re-running resume or rollback converges.
//
// ROLLBACK (only entered by explicit rollback() or resume() with
// detail.intent='rollback'. resume() never *starts* a post-commit rollback.)
//
// R2/R3  Crash after intent='rollback' is journaled, before native is
//        restored. Owner file: present. Native: .pre-qlb (+ maybe .staging).
//        Pi at next launch: QLB WORKS (owner still present).
//        resume(): sees intent=rollback → continueRollback (restore from
//        .pre-qlb, then unlink owner). Converges to VALIDATED.
//
// R4  Crash after native restored from .pre-qlb, before unlink of owner.
//     Owner file: present. Native: restored. Pi at next launch: QLB WORKS
//     (owner file still wins; native copy is fresh and unused).
//     resume(): intent=rollback && native present → continue at RC (unlink
//     owner). Without intent, a native file next to an owner file is the
//     stale-writer case and is only reported, not mutated.
//
// RC  Crash after unlink(qlb-owner.json), before journal = VALIDATED.
//     Owner file: absent. Native: restored. Journal: still QLB_OWNED.
//     Pi at next launch: NATIVE WORKS.
//     resume(): journal=QLB_OWNED && no owner && native present → RH1
//     (journal VALIDATED, drop intent, remove leftover sidecar).
//
// RH1 Crash after journal = VALIDATED, before leftover .pre-qlb/sidecar
//     cleanup. Owner absent, native restored. Pi at next launch: NATIVE
//     WORKS. resume(): RH2 cleanup if anything remains; otherwise noop.
//
// Invariant: owner file present ⇔ (journal ≥ QLB_OWNED ∨ resume pending
// after C). Owner file absent ⇒ native pool file present and parseable
// (or resume will restore it from .pre-qlb under rollback intent). There
// is NO row where the owner file is absent AND the native store has been
// renamed, because H2 is strictly after C and rollback restores native
// strictly before unlinking the owner file.

import { createHash, randomUUID } from 'node:crypto';
import { rethrowPinRefusal } from './credential-pin';
import { constants } from 'node:fs';
import { isCredentialNotFound } from './credential-backends';
import { fetchWithinOrigin } from './credentialed-fetch';
import {
  closeSync,
  fchmodSync,
  fstatSync,
  existsSync,
  mkdirSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assessAnthropicAdoption, planAnthropicAdoption } from './anthropic-adoption';
import {
  admitAnthropicCompleteSet,
  sourceWitnessForMembers,
  SourceMembershipInvalidError,
  type AdmittedAnthropicMember,
  type AnthropicStageBinding,
} from './anthropic-complete-set';
import {
  assessAnthropicForwardAdmission,
  isForwardRefusal,
  type ForwardAdmissionDecision,
} from './anthropic-forward-admission';
import { ANTHROPIC_OAUTH_BETA_HEADER, ANTHROPIC_USAGE_URL, buildProfileRequest, buildUsageRequest, sendClaudeRequest, type HttpRequestDescription } from './anthropic-oauth';
import {
  assembleIdentityProof,
  identityMismatchRefusal,
  readProfileIdentity,
  readUsageBuckets,
  type AnthropicHttpResult,
  type AnthropicPoolTransport,
} from './anthropic-rehearsal-proof';
import { config } from './config';
import { codexSlotIdFromAccessToken } from './codex-auth';
import { checkedWrites } from './checked-writes';
import { codexHeaderAccountId } from './codex-slots';
import { atomicWriteText, fsyncDirSync } from './fsutil';
import { qlbHomeDir } from './home';
import type { KeychainBackend } from './keychain';
import { openRouterMissingKeyMessage, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, readNativeOpenRouterKey } from './keychain';
import { assertFileNameComponent, assertMigrateEntry, assertPlannedPathUnchanged, MigratePathError, type MigratePathPlan } from './migrate-paths';
import { legacyPiAuthBackupPath, piAuthBackupPath, piAuthBackupRoot, readPiAuthBackup, restorePiAuthEntryLocked, writePiAuthBackup, type PiAuthBackup } from './pi-auth-backup';
import { canonicalDigest, fencedGeneration, handbackVerdict, isValidEntry, keychainDigest, NoSingleGrantRestoreSourceError, rankSingleGrantSource, restoreRecordFor } from './pi-handback-source';
import {
  JournalKeychainInvalidError,
  keptCopyStashService,
  resolveSingleGrantKeychain,
  sharedSingleGrantCoords,
  singleJournalAccount,
  type RollbackDecision,
  type SingleGrantKeychainCoords,
  type SingleGrantKeychainProvider,
} from './single-grant-ownership';
import { parseGrant } from './refresh-lease';
import { hasLegacyPiOwnerEntry, legacyOwnerAccounts, ownerFileUnreadableAdvice, ownerFileUnreadableError, PiOwnerLegacyError, readPiOwnerProviders, withPiAuthLock, writePiOwnerEntry, type AuthLockTiming, type LegacyOwnerAccounts } from './pi-migrate';
import { isPiPlaceholder, piPlaceholder } from './pi-placeholder';
import { validatePiOwnerDocument } from './pi-owner-document';
import { OPENROUTER_GATE_KEYCHAIN_SERVICE } from './token/openrouter';
import { refreshLeaseName, type Store } from './store';
import type { Grant } from './types';

export const DEFAULT_POOL_FILE = config.anthropicPoolPath;
export const DEFAULT_OWNER_FILE = join(dirname(config.piAuthJsonPath), 'qlb-owner.json');
export const DEFAULT_AUTH_JSON = config.piAuthJsonPath;
export const PI_POOL_STORE = 'pi-pool';

/**
 * Single-grant providers live as named top-level keys in Pi's shared
 * `auth.json` (one OAuth grant each). This is a DELIBERATE design difference
 * from Anthropic:
 *
 *   Anthropic  — dedicated multi-account file (`anthropic-pool.json`).
 *                Commit hygiene RENAMES it to `.pre-qlb`.
 *   xai / kimi-coding / openai-codex — one shared multi-provider file.
 *                Commit must NOT rename or delete `auth.json`, because Pi
 *                still needs it for every provider that has not been
 *                migrated yet. The native entry is shadow-retained on disk;
 *                QLB records ownership in a per-provider owner file
 *                (`qlb-owner-<provider>.json`) and in the migration journal.
 *                Once QLB-owned, qlb-pi / qlb-proxy MUST prefer the
 *                Keychain copy over reading `auth.json` for that provider.
 *
 * Static-key providers (OpenRouter) are a third shape, NOT stuffed into Grant:
 *
 *   openrouter — a single static API key in the platform credential store
 *                (macOS Keychain / libsecret / DPAPI file) service
 *                `pi-openrouter`. No OAuth, no refresh token, no expiry,
 *                no refresh-lease. Native source is READ-ONLY;
 *                QLB never writes `pi-openrouter`. Ownership is recorded in
 *                `qlb-owner-openrouter.json` + journal store `pi-openrouter`.
 *                The QLB Keychain payload is `{ type: 'api-key', access }`
 *                rather than an OAuth Grant (which requires refresh/expires).
 *                Native strategy is `keychain-retain`.
 *
 * Crash-safety is the same state machine (stage → rehearse → commit via
 * atomic owner-file rename → rollback / resume). Hygiene is simply simpler:
 * there is no native rename, so H1–H4 are journal/owner-file only.
 */
export const SINGLE_GRANT_PROVIDERS = ['xai', 'kimi-coding', 'openai-codex'] as const;
export type SingleGrantProvider = (typeof SINGLE_GRANT_PROVIDERS)[number];

/**
 * Static API-key providers. Distinct from SINGLE_GRANT_PROVIDERS because
 * `Grant` is OAuth-shaped (`access` + `refresh` + `expires`) and OpenRouter
 * has none of those fields except the key itself. Do not force a dummy
 * refresh token into Grant — persist `ApiKeyPayload` instead.
 */
export const STATIC_KEY_PROVIDERS = ['openrouter'] as const;
export type StaticKeyProvider = (typeof STATIC_KEY_PROVIDERS)[number];

export type MigrateProvider = 'anthropic' | SingleGrantProvider | StaticKeyProvider;
export type MigrationKind = 'pool' | 'single-grant' | 'static-key';
export type NativeStrategy = 'rename' | 'shadow-retain' | 'keychain-retain';

export const NATIVE_OPENROUTER_KEYCHAIN_SERVICE = config.openrouterKeychainService;

export function isSingleGrantProvider(value: string | undefined): value is SingleGrantProvider {
  return (
    value === 'xai' || value === 'kimi-coding' || value === 'openai-codex'
  );
}

export function isStaticKeyProvider(value: string | undefined): value is StaticKeyProvider {
  return value === 'openrouter';
}

export function isMigrateProvider(value: string | undefined): value is MigrateProvider {
  return value === 'anthropic' || isSingleGrantProvider(value) || isStaticKeyProvider(value);
}

/**
 * Phase 0 adapter accountId conventions. MUST stay in lockstep with
 * `src/adapters/{xai,kimi,codex,openrouter}.ts` so resolve/scoring keep
 * working after cutover. `codex-default` is a legacy name, recognised only
 * for old rows.
 */
export const ADAPTER_ACCOUNT_IDS: Record<SingleGrantProvider | StaticKeyProvider, string> = {
  xai: 'xai-default',
  'kimi-coding': 'kimi-default',
  'openai-codex': 'codex-default', // legacy name, recognised only for old rows
  openrouter: 'openrouter-default',
};

export const ADAPTER_ACCOUNT_LABELS: Record<SingleGrantProvider | StaticKeyProvider, string> = {
  xai: 'Grok (xAI)',
  'kimi-coding': 'Kimi K3',
  'openai-codex': 'codex-default',
  openrouter: 'OpenRouter',
};

export function migrationStoreNameFor(provider: string): string {
  if (provider === 'anthropic') return PI_POOL_STORE;
  return `pi-${provider}`;
}

export function defaultOwnerFileFor(_provider: MigrateProvider): string {
  return DEFAULT_OWNER_FILE;
}

export type MigrationState =
  | 'NATIVE'
  | 'MIRRORED'
  | 'VALIDATED'
  | 'QLB_OWNED'
  | 'RETIRED';

export interface StagedAccount {
  id: string;
  provider: string;
  label: string;
  fingerprint: string;
  grant: Grant;
}

export type RehearseFn = (
  account: StagedAccount,
) => Promise<{ ok: true } | { ok: false; error: string }>;

export interface OwnerFile {
  owner: 'qlb';
  stagedAt: number;
  committedAt: number | null;
  exportSeq: number;
  qlbAccountIds: string[];
  stores: string[];
  accounts: Array<{
    id: string;
    provider: string;
    label: string;
    fingerprint: string;
    keychain?: { service: string; account: string };
  }>;
  /**
   * `rename` (Anthropic pool): native file is moved to `.pre-qlb` after commit.
   * `shadow-retain` (single-grant): `auth.json` is left in place; ownership is
   * recorded only in this file + the journal.
   * `keychain-retain` (static-key / OpenRouter): native Keychain service
   * `pi-openrouter` is never written; ownership is this file + the journal.
   */
  nativeStrategy?: NativeStrategy;
  authJsonKey?: string;
  nativeKeychainService?: string;
  binding?: AnthropicStageBinding;
}

export interface MigrationStatus {
  store: string;
  state: MigrationState;
  updatedAt: number | null;
  ownerFile: 'absent' | 'staging' | 'present';
  nativeStore: 'intact' | 'pre-qlb' | 'missing' | 'both';
  piAtNextLaunch: 'native works' | 'QLB works' | 'unknown';
  resumeAction: string;
  next?: MigrateNextStep;
  detail: Record<string, unknown>;
  /** Cleanup-pending hand-back marker, formatted for status output. */
  handback?: Record<string, unknown>;
  nativeStrategy?: NativeStrategy;
  provider?: string;
}

/** Named crash points for MigrationConfig.afterStep; later rows add their own. */
export type MigrationCrashPoint = 'S1' | 'S1-kept-stash' | 'S1-stage' | 'S1-legacy-delete' | 'S1-legacy-unlink' | 'S2-reads' | 'S2' | 'S4a' | 'S5' | 'S6c1' | 'H1';
export type MigrationWritePoint = 'backup' | 'owner-entry' | 'placeholder';

export interface MigrationConfig {
  kind?: MigrationKind;
  provider?: string;
  authJsonKey?: string;
  /** Anthropic pool rollback's Pi auth.json path; defaults to Pi's canonical path. */
  authJsonPath?: string;
  /**
   * The CLI's prepared path plan. When present, every mutating command checks
   * it against the recorded identity on entry and re-checks it before each
   * durable write.
   */
  pathPlan?: MigratePathPlan;
  /** S2 test seam; defaults to a real synchronous wall-clock sleep. */
  sleepSync?: (ms: number) => void;
  /** S2 test seam for lease liveness and its bounded wait clock; defaults to Date.now. */
  now?: () => number;
  /**
   * Anthropic pool rehearsal transport. Tests supply a fake. Production uses
   * `anthropicPoolFetchTransport` and must not pass a live transport from tests.
   */
  anthropicPoolTransport?: AnthropicPoolTransport;
  /** S3 test seam for rollback/resume's Pi auth-lock acquisition timing. */
  authLockTiming?: AuthLockTiming;
  /**
   * Static-key (OpenRouter): injectable native-key reader.
   * Tests MUST pass a function that returns a fake key. The CLI passes
   * `readOpenRouterNativeKey` (read-only platform lookup of `pi-openrouter`).
   * Never writes the native service.
   */
  readNativeKey?: () => string;
  /** Test-only barrier after a pool takes the final owner-map lock. */
  beforePoolCommitLock?: () => void;
  /**
   * Test-only seam after both publication locks are held and before the final
   * source read. Distinct from `beforePoolCommitLock`.
   */
  beforeFinalPublicationAdmission?: () => void;
  /** Test-only seam after custom conversion writes v2 and before it unlinks v1. */
  beforePoolLegacyUnlink?: () => void;
  /** Test-only barrier immediately before single-grant stage takes Pi's auth lock. */
  beforeOwnershipLock?: () => void;
  /** Test-only directory durability seam for S6b cleanup. */
  fsyncDirectory?: (path: string) => void;
  /** Test-only crash seam after a named hand-back step (design §6; row 22 adds `S6c1`). */
  afterStep?: (point: MigrationCrashPoint) => void;
  /** Test-only crash seam for P7b6's ordered single-grant publication. */
  afterWrite?: (point: MigrationWritePoint) => void;
  /** CLI-only guard: v1 Anthropic conversion requires an explicit provider flag. */
  allowPoolLegacyConversion?: boolean;
  /**
   * Pool rehearse alias that must already be the active Claude login.
   * `rehearse()`'s argument wins when both are set.
   */
  initialActiveAlias?: string;
  /** P7a's in-progress journal directory; defaults to ~/.qlb/journal. */
  piMigrateJournalDir?: string;
}

/**
 * QLB Keychain payload for static API keys. Deliberately NOT a `Grant`:
 * Grant requires `refresh` + `expires` (OAuth). OpenRouter has neither.
 */
export interface ApiKeyPayload {
  type: 'api-key';
  access: string;
  writtenBy?: string;
}

export interface AuthJsonGrantInput {
  type?: string;
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
}

export interface PoolAccountInput {
  id?: string;
  name?: string;
  email?: string;
  credentials?: {
    type?: string;
    access?: string;
    refresh?: string;
    expires?: number;
  };
}

export interface PoolFileInput {
  version?: number;
  accounts?: PoolAccountInput[];
  [key: string]: unknown;
}

const STATE_RANK: Record<MigrationState, number> = {
  NATIVE: 0,
  MIRRORED: 1,
  VALIDATED: 2,
  QLB_OWNED: 3,
  RETIRED: 4,
};

export function fingerprintRefresh(refreshToken: string): string {
  return createHash('sha256').update(refreshToken, 'utf8').digest('hex');
}

/** SHA-256 of a static API key. Same hash as fingerprintRefresh; named for callers. */
export function fingerprintApiKey(key: string): string {
  return fingerprintRefresh(key);
}

export function parseApiKeyPayload(raw: string): ApiKeyPayload {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid api-key payload');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type !== 'api-key' || typeof obj.access !== 'string' || obj.access.length === 0) {
    throw new Error('invalid api-key payload: type/access required');
  }
  const out: ApiKeyPayload = { type: 'api-key', access: obj.access };
  if (typeof obj.writtenBy === 'string') out.writtenBy = obj.writtenBy;
  return out;
}

/**
 * In-memory Grant *view* of an ApiKeyPayload so RehearseFn can keep using
 * `account.grant.access`. This is NOT how the key is persisted — Keychain
 * stores ApiKeyPayload (no refresh/expires). `refresh` is '' and `expires`
 * is 0 (never expires / skip the OAuth expiry gate).
 */
export function grantViewFromApiKeyPayload(raw: string): Grant {
  const payload = parseApiKeyPayload(raw);
  const grant: Grant = {
    access: payload.access,
    refresh: '',
    expires: 0,
    generation: 0,
    extra: { type: 'api-key' },
  };
  if (payload.writtenBy) grant.writtenBy = payload.writtenBy;
  return grant;
}

/**
 * READ-ONLY lookup of the native OpenRouter API key from the platform
 * credential store (macOS Keychain service `pi-openrouter`, or the Linux/
 * Windows equivalent). Never writes that service or any `qlb:openrouter:*`
 * entry. Automated tests MUST NOT call this — inject a fake `readNativeKey`
 * into `createStaticKeyMigration` instead.
 */
export function readOpenRouterNativeKey(): string {
  return readNativeOpenRouterKey(NATIVE_OPENROUTER_KEYCHAIN_SERVICE);
}

export function stagingOwnerPath(ownerFilePath: string, provider?: string): string {
  return provider ? `${ownerFilePath}.${provider}.staging` : `${ownerFilePath}.staging`;
}

export function preQlbPath(poolFilePath: string): string {
  return `${poolFilePath}.pre-qlb`;
}

export function sidecarPath(poolFilePath: string): string {
  return `${poolFilePath}.pre-qlb.sidecar.json`;
}

function keychainCoords(provider: string, id: string, label: string): {
  service: string;
  account: string;
} {
  if (provider === 'openrouter') {
    return { service: OPENROUTER_GATE_KEYCHAIN_SERVICE, account: QLB_KEYCHAIN_ACCOUNT };
  }
  return {
    service: qlbKeychainService(provider, id),
    account: label || id,
  };
}

function sameCoords(a: SingleGrantKeychainCoords, b: SingleGrantKeychainCoords): boolean {
  return a.service === b.service && a.account === b.account;
}

function holdsStagedCopy(raw: string, fingerprint: unknown, kind: MigrationKind): boolean {
  if (typeof fingerprint !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  const secret = isObjectRecord(parsed) ? (kind === 'static-key' ? parsed.access : parsed.refresh) : undefined;
  if (typeof secret !== 'string') return false;
  return (kind === 'static-key' ? fingerprintApiKey(secret) : fingerprintRefresh(secret)) === fingerprint;
}

function piLoginGap(entry: unknown): string | null {
  if (!isObjectRecord(entry)) return 'entry missing';
  if (isPiPlaceholder(entry)) return 'QLB placeholder';
  if (typeof entry.refresh !== 'string' || entry.refresh === '') return 'refresh missing or empty';
  return null;
}

function stageRefusal(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { exitCode: 3 });
}

export const MIGRATE_NEXT_STEPS = ['stage', 'commit', 'rollback', 'resume'] as const;
export type MigrateNextStep = (typeof MIGRATE_NEXT_STEPS)[number];

const POOL_CUSTOM_OWNER_RACE = 'owner-file-orphan: custom owner document changed during conversion; roll back';

function providersBesideAnthropic(providers: readonly string[]): string[] {
  return [...new Set(providers.filter((provider) => provider !== 'anthropic'))];
}

function refusalWithNext(message: string, next: MigrateNextStep, fields: { exitCode?: 3; code?: string } = {}): Error {
  return Object.assign(new Error(message), fields, { next });
}

function pathIdentityDiffers(detail: string): MigratePathError {
  return new MigratePathError('', `recorded migration path identity differs; explicit recovery required: ${detail}. Nothing was changed. Run the command with the paths the migration recorded; if those now resolve elsewhere, a directory or link moved, so put it back. A migration recorded through a link before this check cannot continue from any spelling and needs a manual recovery`);
}

function lockLostRefusal(command: MigrateNextStep, wrote: boolean, cause: unknown): Error {
  const message = wrote
    ? `pi-auth-lock-lost: another run took a Pi auth lock over, so ${command} stopped before its next write and the migration is part-way. When that run is done, finish it`
    : `pi-auth-lock-lost: another run took a Pi auth lock over before ${command} wrote anything, so nothing was changed. When that run is done, run it again`;
  return Object.assign(new Error(message, { cause }), { code: 'pi-auth-lock-lost', exitCode: wrote ? 1 : 3, next: command });
}

function isLockLost(error: unknown): boolean {
  return isObjectRecord(error) && error.code === 'pi-auth-lock-lost';
}

function parseDetail(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed journal detail
  }
  return {};
}

/** The generic journal can bind a provider to a non-default Pi auth.json key. */
export function genericAuthJsonKey(provider: string, detailJson?: string | null): string {
  const key = parseDetail(detailJson).authJsonKey;
  return typeof key === 'string' && key.length > 0 ? key : provider;
}

function asState(raw: string | null | undefined): MigrationState {
  if (
    raw === 'NATIVE' ||
    raw === 'MIRRORED' ||
    raw === 'VALIDATED' ||
    raw === 'QLB_OWNED' ||
    raw === 'RETIRED'
  ) {
    return raw;
  }
  return 'NATIVE';
}

/** Only a definite ENOENT is absent; lstat-visible entries include dangling symlinks. */
function claimPathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error: unknown) {
    // Permission, path-shape, and other lookup errors remain ambiguous
    // durable evidence, so recovery must not classify them as absent.
    return !isObjectRecord(error) || error.code !== 'ENOENT';
  }
}

function stagedPoolAccount(member: AdmittedAnthropicMember): {
  id: string;
  provider: 'anthropic';
  label: string;
  grant: Grant;
  fingerprint: string;
} {
  const source = member.source as { id?: string; email?: string; name?: string };
  const id = source.id || source.email || source.name || `account-${member.ordinal + 1}`;
  const label = source.email || source.name || id;
  const grant: Grant = {
    access: member.access,
    refresh: member.refresh,
    expires: member.expires,
    generation: 0,
    writtenBy: 'migrate-stage',
    extra: { type: 'oauth' },
  };
  return {
    id,
    provider: 'anthropic',
    label,
    grant,
    fingerprint: fingerprintRefresh(grant.refresh),
  };
}

function assertDistinctStagedAccountIds(accounts: Array<{ id: string }>): void {
  const seen = new Set<string>();
  for (const account of accounts) {
    if (seen.has(account.id)) throw new SourceMembershipInvalidError();
    seen.add(account.id);
  }
}

/** Same derived-id refusal stage uses. A duplicate id is `source-membership-invalid`. */
export function distinctAnthropicStageAccounts(members: readonly AdmittedAnthropicMember[]) {
  const accounts = members.map((member) => stagedPoolAccount(member));
  assertDistinctStagedAccountIds(accounts);
  return accounts;
}

/**
 * A pool entry without string `access` and `refresh` is present but unreadable,
 * never absent: callers must not treat its account as removed.
 */
export function parsePoolFile(raw: string): {
  parsed: PoolFileInput;
  accounts: Array<{
    id: string;
    provider: 'anthropic';
    label: string;
    grant: Grant;
    fingerprint: string;
  }>;
  unreadable: Array<{ index: number; id: string }>;
} {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('pool file is not a JSON object');
  }
  const file = parsed as PoolFileInput;
  if (!Array.isArray(file.accounts)) {
    throw new Error('pool file missing accounts[]');
  }
  const accounts: Array<{
    id: string;
    provider: 'anthropic';
    label: string;
    grant: Grant;
    fingerprint: string;
  }> = [];
  const unreadable: Array<{ index: number; id: string }> = [];
  for (let i = 0; i < file.accounts.length; i++) {
    const a = file.accounts[i] ?? {};
    const id = a.id || a.email || a.name || `account-${i + 1}`;
    const creds = a.credentials;
    if (!creds || typeof creds.access !== 'string' || typeof creds.refresh !== 'string') {
      unreadable.push({ index: i, id });
      continue;
    }
    const label = a.email || a.name || id;
    const grant: Grant = {
      access: creds.access,
      refresh: creds.refresh,
      expires: Number(creds.expires) || 0,
      generation: 0,
      writtenBy: 'migrate-stage',
      extra: { type: creds.type ?? 'oauth' },
    };
    accounts.push({
      id,
      provider: 'anthropic',
      label,
      grant,
      fingerprint: fingerprintRefresh(grant.refresh),
    });
  }
  if (file.accounts.length === 0) {
    throw new Error('pool file has no importable OAuth accounts');
  }
  return { parsed: file, accounts, unreadable };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Status is diagnostic. Pool account labels, the commitment, and the source witness stay off this projection. */
export function projectMigrationStatusDetail(detail: Record<string, unknown>, redactAccountLabels: boolean): Record<string, unknown> {
  const redactedDetail = { ...detail };
  delete redactedDetail.sourceWitness;
  if (redactAccountLabels && Array.isArray(redactedDetail.accounts)) {
    redactedDetail.accounts = redactedDetail.accounts.map((account) => {
      if (!isObjectRecord(account)) return account;
      const projected = { ...account };
      delete projected.label;
      return projected;
    });
  }
  const binding = redactedDetail.binding;
  if (isObjectRecord(binding) && Object.hasOwn(binding, 'completeSetCommitment')) {
    const redacted = { ...binding };
    delete redacted.completeSetCommitment;
    redactedDetail.binding = redacted;
  }
  const adoption = redactedDetail.adoptionBinding;
  if (isObjectRecord(adoption)) {
    const aliases = Array.isArray(adoption.members)
      ? adoption.members.flatMap((member) => (
        isObjectRecord(member) && typeof member.alias === 'string' && /^member-\d{4,}$/.test(member.alias)
          ? [member.alias]
          : []
      ))
      : [];
    const initialActiveAlias = typeof adoption.initialActiveAlias === 'string'
      && /^member-\d{4,}$/.test(adoption.initialActiveAlias)
      ? adoption.initialActiveAlias
      : undefined;
    redactedDetail.adoptionBinding = {
      version: adoption.version === 1 ? 1 : null,
      cycle: typeof adoption.cycle === 'string' ? adoption.cycle : null,
      aliases,
      ...(initialActiveAlias === undefined ? {} : { initialActiveAlias }),
    };
  }
  const adoptionMarker = redactedDetail.adoption;
  if (isObjectRecord(adoptionMarker)) {
    redactedDetail.adoption = {
      version: adoptionMarker.version === 1 ? 1 : null,
      cycle: typeof adoptionMarker.cycle === 'string' ? adoptionMarker.cycle : null,
    };
  }
  return redactedDetail;
}

/** Bridge the shared Pi-gate document validator to migration's legacy v1 payload. */
function validatedMigrationOwnerFile(value: unknown): OwnerFile | null {
  try {
    const owner = validatePiOwnerDocument(value);
    return owner.owner === 'qlb' && Array.isArray(owner.accounts) ? owner as unknown as OwnerFile : null;
  } catch {
    return null;
  }
}

function chatgptAccountIdFromJwt(token: string | undefined): string | undefined {
  if (!token) return undefined;
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return undefined;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    if (!isObjectRecord(payload)) return undefined;
    const direct = payload.chatgpt_account_id;
    if (typeof direct === 'string' && direct.length > 0) return direct;
    for (const value of Object.values(payload)) {
      if (!isObjectRecord(value)) continue;
      const nested = value.chatgpt_account_id;
      if (typeof nested === 'string' && nested.length > 0) return nested;
    }
  } catch {
    // not a JWT — expected for test fixtures
  }
  return undefined;
}

/**
 * AccountId used for Keychain + journal. Must match Phase 0 adapters:
 *   xai.ts          → 'xai-default'
 *   kimi.ts         → 'kimi-default'
 *   codex.ts        → S29 slot identity
 */
export function legacyCodexAccountIdForSingleGrant(
  grant: { accountId?: string; access?: string },
): string {
  if (typeof grant.accountId === 'string' && grant.accountId.length > 0) {
    return grant.accountId;
  }
  return chatgptAccountIdFromJwt(grant.access) ?? ADAPTER_ACCOUNT_IDS['openai-codex'];
}

export function accountIdForSingleGrant(
  provider: SingleGrantProvider,
  grant: { accountId?: string; access?: string },
): string {
  if (provider === 'openai-codex') {
    const accountId = codexSlotIdFromAccessToken(grant.access ?? '', grant.accountId);
    if (!accountId) throw new Error('codex-identity-missing');
    return accountId;
  }
  return ADAPTER_ACCOUNT_IDS[provider];
}

export function labelForSingleGrant(
  provider: SingleGrantProvider,
  grant: { accountId?: string; access?: string },
): string {
  if (provider === 'openai-codex') {
    return accountIdForSingleGrant(provider, grant);
  }
  return ADAPTER_ACCOUNT_LABELS[provider];
}

export function parseAuthJsonGrant(raw: string, keyName: string): AuthJsonGrantInput {
  const parsed: unknown = JSON.parse(raw);
  if (!isObjectRecord(parsed)) {
    throw new Error('auth.json is not a JSON object');
  }
  const entry = parsed[keyName];
  if (!isObjectRecord(entry)) {
    throw new Error(`auth.json missing importable OAuth grant under key '${keyName}'`);
  }
  if (typeof entry.access !== 'string' || typeof entry.refresh !== 'string') {
    throw new Error(`auth.json key '${keyName}' is missing access/refresh`);
  }
  const out: AuthJsonGrantInput = {
    access: entry.access,
    refresh: entry.refresh,
    expires: Number(entry.expires) || 0,
  };
  if (typeof entry.type === 'string') out.type = entry.type;
  if (typeof entry.accountId === 'string' && entry.accountId.length > 0) {
    out.accountId = entry.accountId;
  }
  return out;
}

export async function defaultRehearseFn(
  account: StagedAccount,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (account.grant.expires > 0 && account.grant.expires <= Date.now()) {
    return {
      ok: false,
      error:
        'staged access token expired — use the native harness once so IT refreshes, then re-run. QLB will not refresh a grant it does not own',
    };
  }
  try {
    if (account.provider === 'anthropic') {
      const { status } = await anthropicGet({
        url: ANTHROPIC_USAGE_URL,
        method: 'GET',
        headers: { Authorization: `Bearer ${account.grant.access}`, 'anthropic-beta': ANTHROPIC_OAUTH_BETA_HEADER },
        timeoutMs: 10_000,
      });
      if (status < 200 || status > 299) return { ok: false, error: `rehearse HTTP ${status}` };
      return { ok: true };
    }
    if (account.provider === 'xai') {
      const res = await fetchWithinOrigin(fetch, {
        url: 'https://api.x.ai/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${account.grant.access}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'grok-4.6',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `rehearse HTTP ${res.status}` };
      return { ok: true };
    }
    if (account.provider === 'kimi-coding') {
      const res = await fetchWithinOrigin(fetch, {
        url: 'https://api.kimi.com/coding/v1/usages',
        method: 'GET',
        headers: { Authorization: `Bearer ${account.grant.access}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `rehearse HTTP ${res.status}` };
      return { ok: true };
    }
    if (account.provider === 'openai-codex') {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${account.grant.access}`,
        'Content-Type': 'application/json',
        originator: 'codex_cli_rs',
      };
      const accountId = codexHeaderAccountId(null, account.id);
      if (accountId !== undefined) headers['chatgpt-account-id'] = accountId;
      const res = await fetchWithinOrigin(fetch, {
        url: 'https://chatgpt.com/backend-api/codex/responses',
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'gpt-5.4',
          input: 'ping',
          store: false,
          stream: false,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
        return { ok: false, error: `rehearse HTTP ${res.status}` };
      }
      return { ok: true };
    }
    if (account.provider === 'openrouter') {
      const res = await fetchWithinOrigin(fetch, {
        url: 'https://openrouter.ai/api/v1/credits',
        method: 'GET',
        headers: { Authorization: `Bearer ${account.grant.access}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `rehearse HTTP ${res.status}` };
      return { ok: true };
    }
    return { ok: false, error: `no default rehearse implementation for ${account.provider}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export async function anthropicGet(request: HttpRequestDescription): Promise<AnthropicHttpResult> {
  const response = await sendClaudeRequest(fetch, request);
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: null };
  }
}

/** Profile GET then usage GET. No refresh, retry, or poll. Tests must not call this. */
export function anthropicPoolFetchTransport(): AnthropicPoolTransport {
  return {
    getProfile: (accessToken) => anthropicGet(buildProfileRequest(accessToken)),
    getUsage: (accessToken) => anthropicGet(buildUsageRequest(accessToken)),
  };
}

export class Migration {
  private readonly store: Store;
  private readonly keychain: KeychainBackend;
  private readonly poolFilePath: string;
  private readonly ownerFilePath: string;
  private readonly ownerMapPath: string;
  readonly storeName: string;
  readonly kind: MigrationKind;
  readonly provider: string | undefined;
  readonly authJsonKey: string | undefined;
  private readonly authJsonPath: string;
  private readonly pathPlan: MigratePathPlan | undefined;
  /** The auth.json whose lock guards the owner map. */
  private readonly ownerMapLockBasis: string;
  private commandWritesBefore = 0;
  private readonly readNativeKey: (() => string) | undefined;
  private readonly beforePoolCommitLock: (() => void) | undefined;
  private readonly beforeFinalPublicationAdmission: (() => void) | undefined;
  private ownerMapLockDepth = 0;
  private readonly beforePoolLegacyUnlink: (() => void) | undefined;
  private readonly beforeOwnershipLock: (() => void) | undefined;
  private readonly afterStep: ((point: MigrationCrashPoint) => void) | undefined;
  private readonly afterWrite: ((point: MigrationWritePoint) => void) | undefined;
  private readonly allowPoolLegacyConversion: boolean;
  private readonly initialActiveAlias: string | undefined;
  private readonly sleepSync: (ms: number) => void;
  /** Keeps Pi's auth.json lock fresh during S2's lease wait; throws lock-lost. */
  private piAuthLockRefresh: (() => void) | undefined;
  private readonly heldLockRefreshes: Array<() => void> = [];
  private durableWrites = 0;
  private lostLock: unknown;
  private readonly now: () => number;
  private readonly anthropicPoolTransport: AnthropicPoolTransport | undefined;
  private readonly authLockTiming: AuthLockTiming | undefined;
  private readonly fsyncDirectory: (path: string) => void;
  private readonly piMigrateJournalDir: string;

  constructor(
    store: Store,
    keychain: KeychainBackend,
    poolFilePath: string,
    ownerFilePath: string,
    storeName: string = PI_POOL_STORE,
    config: MigrationConfig = {},
  ) {
    this.store = checkedWrites(store, ['upsertMigration', 'upsertAccount', 'setAccountStatus', 'casGrantGeneration'], () => this.beforeDurableWrite());
    this.keychain = checkedWrites(keychain, ['setSync', 'deleteSync'], () => this.beforeDurableWrite());
    this.poolFilePath = poolFilePath;
    this.ownerFilePath = ownerFilePath;
    this.ownerMapPath = join(dirname(ownerFilePath), 'qlb-owner.json');
    this.storeName = storeName;
    this.kind = config.kind ?? 'pool';
    this.provider = config.provider;
    this.authJsonKey = config.authJsonKey ?? config.provider;
    this.authJsonPath = config.authJsonPath ?? DEFAULT_AUTH_JSON;
    this.pathPlan = config.pathPlan;
    this.ownerMapLockBasis = config.pathPlan?.ownerMapAuth.physical ?? join(dirname(this.ownerMapPath), 'auth.json');
    this.readNativeKey = config.readNativeKey;
    this.beforePoolCommitLock = config.beforePoolCommitLock;
    this.beforeFinalPublicationAdmission = config.beforeFinalPublicationAdmission;
    this.beforePoolLegacyUnlink = config.beforePoolLegacyUnlink;
    this.beforeOwnershipLock = config.beforeOwnershipLock;
    this.afterStep = config.afterStep;
    this.afterWrite = config.afterWrite;
    this.allowPoolLegacyConversion = config.allowPoolLegacyConversion ?? false;
    this.initialActiveAlias = config.initialActiveAlias;
    this.sleepSync = config.sleepSync ?? ((ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    });
    this.now = config.now ?? Date.now;
    this.anthropicPoolTransport = config.anthropicPoolTransport;
    this.authLockTiming = config.authLockTiming;
    this.fsyncDirectory = config.fsyncDirectory ?? fsyncDirSync;
    this.piMigrateJournalDir = config.piMigrateJournalDir ?? join(qlbHomeDir(), '.qlb', 'journal');
  }

  /**
   * Every mutating command starts here, before any lock or write: the
   * recorded identity (P7g-4), then the prepared plan and its footprint (P7g-3).
   */
  private admitPathPlan(startsMigration: boolean): void {
    this.commandWritesBefore = this.durableWrites;
    if (this.pathPlan === undefined) return;
    if (!startsMigration) this.assertRecordedPathIdentity();
    this.assertPathPlanHolds();
  }

  /** Also run before every durable write, so a swap during the lock wait stops the run. */
  private assertPathPlanHolds(): void {
    const plan = this.pathPlan;
    if (plan === undefined) return;
    const consequence = this.durableWrites > this.commandWritesBefore
      ? 'The migration stopped part-way, before its next write; put it back, then run `qlb migrate status`'
      : 'Nothing was changed; put it back, then run the same command again';
    for (const planned of [plan.owner, plan.ownerMapAuth, plan.native, plan.auth]) {
      if (planned !== undefined) assertPlannedPathUnchanged(planned, consequence);
    }
    for (const [path, kind] of this.pathFootprint()) assertMigrateEntry(path, kind);
  }

  /** Every entry this migration may create, replace, rename, lock or remove. */
  private pathFootprint(): Array<[string, 'file' | 'lock' | 'dir']> {
    const staging = this.stagingPath();
    const files = [this.ownerFilePath, this.ownerMapPath, staging, `${staging}.rollback`];
    const locks = [this.ownerMapLockBasis];
    const dirs: string[] = [];
    const legacySidecar = this.legacySidecarPath();
    if (legacySidecar !== null) files.push(legacySidecar);
    if (this.kind !== 'static-key') {
      const auth = this.kind === 'pool' ? this.authJsonPath : this.poolFilePath;
      const key = this.kind === 'pool' ? 'anthropic' : this.singleGrantAuthKey();
      const backup = piAuthBackupPath(auth, key);
      files.push(
        this.poolFilePath,
        preQlbPath(this.poolFilePath),
        sidecarPath(this.poolFilePath),
        auth,
        backup,
        legacyPiAuthBackupPath(auth, key),
      );
      locks.push(auth);
      // The backup writer creates these; `.qlb` and `backups` are QLB home directories the owner may relocate.
      dirs.push(dirname(piAuthBackupRoot()), piAuthBackupRoot(), dirname(backup));
    }
    return [
      ...files.map((path): [string, 'file'] => [path, 'file']),
      ...locks.map((path): [string, 'lock'] => [`${path}.lock`, 'lock']),
      ...dirs.map((path): [string, 'dir'] => [path, 'dir']),
    ];
  }

  /**
   * P7g-4: a migration continues only on the path identity its first run
   * recorded. A prepared plan naming other physical paths (a moved link, or a
   * spelling recorded before path plans) refuses before any lock or write.
   */
  private assertRecordedPathIdentity(): void {
    const row = this.store.getMigration(this.storeName);
    if (!row) return;
    const detail = parseDetail(row.detail_json);
    const recorded: Array<[string, unknown, string]> = [['owner file', detail.ownerFilePath, this.ownerFilePath]];
    if (this.kind !== 'static-key') {
      recorded.push([this.kind === 'pool' ? 'pool file' : 'auth.json', detail.poolFilePath, this.poolFilePath]);
    }
    for (const [what, was, now] of recorded) {
      if (typeof was === 'string' && was !== now) {
        throw pathIdentityDiffers(`the ${what} was recorded as ${was}, but this run resolves it to ${now}`);
      }
    }
    const backup = this.cycleBackupElsewhere(detail.authBackupCycle);
    if (backup !== null) {
      throw pathIdentityDiffers(`this migration's Pi auth backup is ${backup.found}, but this run would read ${backup.expected}`);
    }
  }

  /** The current cycle's auth backup, when it sits under another auth path's hash than this run's. */
  private cycleBackupElsewhere(cycle: unknown): { found: string; expected: string } | null {
    if (typeof cycle !== 'string' || this.kind === 'static-key') return null;
    const key = this.kind === 'pool' ? 'anthropic' : this.singleGrantAuthKey();
    const expected = piAuthBackupPath(this.kind === 'pool' ? this.authJsonPath : this.poolFilePath, key);
    const root = piAuthBackupRoot();
    let hashes: string[];
    try {
      hashes = readdirSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    for (const hash of hashes) {
      const found = join(root, hash, `${key}.json`);
      if (found === expected) continue;
      let text: string;
      try {
        text = readFileSync(found, 'utf8');
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
        throw error;
      }
      let recordedCycle: unknown;
      try {
        recordedCycle = (JSON.parse(text) as { cycleId?: unknown }).cycleId;
      } catch {
        continue;
      }
      if (recordedCycle === cycle) return { found, expected };
    }
    return null;
  }

  private assertNotP7aOwned(): void {
    if (this.kind === 'pool' || !this.provider) return;
    const p7aState = this.store.getConfig(`pi.${this.provider}.state`);
    const p7aJournal = join(this.piMigrateJournalDir, `pi-migrate-${this.provider}.json`);
    if (p7aState !== 'migrated' && !existsSync(p7aJournal)) return;

    const { committed, rollbackInProgress, handbackPending } = this.ownershipFacts();

    // C1 must precede C2: otherwise a generic command could mistake its own
    // durable ownership evidence for a plain P7a-owned provider.
    if (committed || rollbackInProgress || handbackPending) {
      throw refusalWithNext(`dual-ownership: run \`qlb pi rollback ${this.provider}\` first, then roll back`, 'rollback', { exitCode: 3 });
    }
    throw Object.assign(
      new Error(`owned-by-pi-migrate: run \`qlb pi rollback ${this.provider}\``),
      { exitCode: 3 },
    );
  }

  /** Design §2 S0 `Claim` = `O` ∨ `L` ∨ `Oc` (a custom `--owner-file` v1 document naming this provider). */
  private claimPresent(): boolean {
    const claim = this.ownershipClaim();
    return claim !== null && claim.kind !== 'unreadable';
  }

  private claimPathPresent(path: string): boolean {
    return claimPathPresent(path);
  }

  private unreadableOwnerMapAt(path: string): boolean {
    // Do not rely on readPiOwnerProviders' existsSync() guard: existsSync()
    // reports a dangling symlink as absent. lstat makes only ENOENT absent.
    if (!this.claimPathPresent(path)) return false;
    try {
      readFileSync(path, 'utf8');
      readPiOwnerProviders(path);
      return false;
    } catch (error) {
      // A legacy v1 file is readable and has its own explicit rejection at
      // the static-key commit boundary; it is not an ambiguous O claim.
      return !(error instanceof PiOwnerLegacyError);
    }
  }

  private unreadableLegacySidecarAt(path: string): boolean {
    // As above, lstat detects a dangling L symlink before readFileSync can
    // otherwise be hidden by existsSync()-based callers.
    if (!this.claimPathPresent(path)) return false;
    try {
      JSON.parse(readFileSync(path, 'utf8'));
      return false;
    } catch {
      return true;
    }
  }

  private unreadableCustomOwnerFileAt(path: string): boolean {
    // Oc is a v1 document, so preserve ownershipClaim's read-then-parse probe
    // while making it independently available to the fail-closed assertion.
    if (!this.claimPathPresent(path)) return false;
    try {
      readFileSync(path, 'utf8');
      hasLegacyPiOwnerEntry(path, this.ownerProvider());
      return false;
    } catch {
      return true;
    }
  }

  private ownershipClaim(): { kind: 'O' | 'L' | 'Oc' | 'unreadable'; path: string } | null {
    // The pool path deliberately preserves its pre-P7b claim semantics. C6
    // does not classify it, and its callers still need the committed claim.
    if (this.kind === 'pool') {
      return this.ownerEntryPresent() ? { kind: 'L', path: this.ownerFilePath } : null;
    }

    if (this.ownerEntryPresentAt(this.ownerMapPath)) return { kind: 'O', path: this.ownerMapPath };
    if (this.unreadableOwnerMapAt(this.ownerMapPath)) return { kind: 'unreadable', path: this.ownerMapPath };

    const legacyPath = this.legacySidecarPath();
    if (legacyPath) {
      if (this.legacySidecarOwned()) return { kind: 'L', path: legacyPath };
      if (this.unreadableLegacySidecarAt(legacyPath)) return { kind: 'unreadable', path: legacyPath };
    }

    if (this.ownerFilePath === this.ownerMapPath || this.ownerFilePath === legacyPath) return null;
    // lstat the custom path before its existsSync()-based reader so dangling
    // Oc symlinks are ambiguous evidence, not an absent claim.
    if (!this.claimPathPresent(this.ownerFilePath)) return null;
    if (this.unreadableCustomOwnerFileAt(this.ownerFilePath)) {
      return { kind: 'unreadable', path: this.ownerFilePath };
    }
    if (hasLegacyPiOwnerEntry(this.ownerFilePath, this.ownerProvider())) {
      return { kind: 'Oc', path: this.ownerFilePath };
    }
    return null;
  }

  /** Design §2 S0 facts `Gen`, `Rb` and `Hb`, read from this path's own durable evidence. */
  private ownershipFacts(): { committed: boolean; rollbackInProgress: boolean; handbackPending: boolean } {
    const row = this.store.getMigration(this.storeName);
    const state = asState(row?.state);
    const detail = parseDetail(row?.detail_json);
    const legacySidecar = this.legacySidecarOwned();
    const claim = this.claimPresent();
    const commitGenerationSet = Object.prototype.hasOwnProperty.call(detail, 'commitGeneration');
    const commitStartedSet = Object.prototype.hasOwnProperty.call(detail, 'commitStarted');
    return {
      committed: state === 'QLB_OWNED'
        || state === 'RETIRED'
        || (state === 'VALIDATED' && claim && (legacySidecar || commitGenerationSet || commitStartedSet)),
      rollbackInProgress: detail.intent === 'rollback'
        || Object.prototype.hasOwnProperty.call(detail, 'rollbackDecision'),
      handbackPending: isObjectRecord(detail.handback) && detail.handback.phase === 'cleanup-pending',
    };
  }

  /** C3/C4: only resume/rollback may advance an active hand-back marker. */
  private assertNoActiveHandbackMarker(): void {
    const rawDetail = this.store.getMigration(this.storeName)?.detail_json;
    let detail: Record<string, unknown>;
    if (!rawDetail) {
      detail = {};
    } else {
      try {
        const parsed: unknown = JSON.parse(rawDetail);
        if (!isObjectRecord(parsed)) throw new Error('not an object');
        detail = parsed;
      } catch {
        throw Object.assign(
          new Error('journal-detail-malformed: inspect and repair it before retrying.'),
          { exitCode: 3 },
        );
      }
    }
    if (isObjectRecord(detail.handback) && detail.handback.phase === 'cleanup-pending') {
      throw refusalWithNext('handback-cleanup-pending: resume this migration', 'resume');
    }
    if (detail.intent === 'pre-commit-rollback') {
      throw refusalWithNext('rollback-in-progress: resume this migration', 'resume', { exitCode: 3 });
    }
    if (detail.intent === 'rollback' || Object.prototype.hasOwnProperty.call(detail, 'rollbackDecision')) {
      throw refusalWithNext('rollback-in-progress: resume this migration', 'resume', { exitCode: 3 });
    }
  }

  /** Ambiguous O/L/Oc evidence fails closed, regardless of journal state. */
  private assertNoUnreadableOwnershipClaim(): void {
    if (this.kind === 'pool') return;

    // Do not use ownershipClaim() here: it deliberately returns the first
    // valid claim by precedence, but every claim form is durable evidence and
    // any unreadable form must fail closed.
    const legacyPath = this.legacySidecarPath();
    const unreadableOwnerMap = this.unreadableOwnerMapAt(this.ownerMapPath);
    const unreadableLegacySidecar = legacyPath !== null
      && this.unreadableLegacySidecarAt(legacyPath);
    const unreadableCustomOwnerFile = this.ownerFilePath !== this.ownerMapPath
      && this.ownerFilePath !== legacyPath
      && this.unreadableCustomOwnerFileAt(this.ownerFilePath);
    const unreadablePath = unreadableOwnerMap
      ? this.ownerMapPath
      : unreadableLegacySidecar
        ? legacyPath
        : unreadableCustomOwnerFile
          ? this.ownerFilePath
          : null;
    if (!unreadablePath) return;
    throw Object.assign(
      new Error(`owner-file-orphan: ${unreadablePath} could not be read; inspect and repair it before retrying.`),
      { exitCode: 3 },
    );
  }

  /** C6: a claim without this path's durable evidence must never be cleaned up. */
  private assertNoOrphanOwnershipClaim(): void {
    // C6 classifies the generic paths only; the pool's existing C5 recovery
    // owns its v1 commit-point crash window.
    if (this.kind === 'pool') return;
    const facts = this.ownershipFacts();
    const claim = this.ownershipClaim();
    if (!claim || facts.committed || facts.rollbackInProgress || facts.handbackPending) return;
    const message = claim.kind === 'O'
      ? `owner-file-orphan: QLB has no record of committing ${this.ownerProvider()}, but the shared owner map ${claim.path} has a QLB entry for it. Remove only the ${this.ownerProvider()} entry from that file; do not delete the file (other providers' entries live there).`
      : `owner-file-orphan: QLB has no record of committing ${this.ownerProvider()}, but the owner file ${claim.path} has a QLB entry for it. Remove the file ${claim.path} before retrying.`;
    throw Object.assign(new Error(message), { exitCode: 3 });
  }

  private ownerProvider(): MigrateProvider {
    return (this.provider as MigrateProvider | undefined) ?? 'anthropic';
  }

  private stagingPath(): string {
    return stagingOwnerPath(this.ownerMapPath, this.kind === 'pool' ? undefined : this.ownerProvider());
  }

  private legacySidecarPath(): string | null {
    return this.kind === 'pool'
      ? null
      : join(dirname(this.ownerMapPath), `qlb-owner-${this.ownerProvider()}.json`);
  }

  private ownerEntryPresentAt(path: string): boolean {
    try {
      const entry = readPiOwnerProviders(path)[this.ownerProvider()];
      return !!entry && typeof entry === 'object' && !Array.isArray(entry)
        && (entry as Record<string, unknown>).mode === 'qlb';
    } catch {
      return false;
    }
  }

  private legacySidecarOwned(): boolean {
    const path = this.legacySidecarPath();
    if (!path || !existsSync(path)) return false;
    try {
      const owner: unknown = JSON.parse(readFileSync(path, 'utf8'));
      return !!owner && typeof owner === 'object' && !Array.isArray(owner)
        && (owner as Record<string, unknown>).owner === 'qlb';
    } catch {
      return false;
    }
  }

  private ownerEntryPresent(): boolean {
    // Pool migration continues to read its pre-P7b v1 document until P7b8.
    // A shared v2 map is not an Anthropic claim unless it names Anthropic.
    if (this.kind === 'pool') {
      return this.poolLegacyOwnerPresent() || this.ownerEntryPresentAt(this.ownerMapPath);
    }
    return this.ownerEntryPresentAt(this.ownerMapPath) || this.legacySidecarOwned();
  }

  private poolLegacyOwnerPresent(): boolean {
    if (this.kind !== 'pool' || this.poolCustomOwnerDocumentChangedDuringConversion()) return false;
    try {
      return hasLegacyPiOwnerEntry(this.ownerFilePath, 'anthropic');
    } catch (cause) {
      throw ownerFileUnreadableError(this.ownerFilePath, cause);
    }
  }

  private poolOwnerDocumentUnreadable(): boolean {
    try {
      this.poolLegacyOwnerPresent();
      return false;
    } catch (error) {
      if (isObjectRecord(error) && error.code === 'owner-file-unreadable') return true;
      throw error;
    }
  }

  private readPoolAuthForPublication(): Record<string, unknown> {
    if (!existsSync(this.authJsonPath)) return {};
    let auth: unknown;
    try {
      auth = JSON.parse(readFileSync(this.authJsonPath, 'utf8'));
    } catch {
      throw this.poolRollbackRefusal('Pi auth.json is malformed');
    }
    if (!isObjectRecord(auth)) throw this.poolRollbackRefusal('Pi auth.json is not an object');
    return auth;
  }

  private poolPlaceholderPresent(): boolean {
    if (!existsSync(this.authJsonPath)) return false;
    return isPiPlaceholder(this.readPoolAuthForPublication().anthropic);
  }

  private poolNativeEntryChangedSinceStage(): boolean {
    const cycle = parseDetail(this.store.getMigration(this.storeName)?.detail_json).authBackupCycle;
    if (typeof cycle !== 'string') return false;
    let backup: PiAuthBackup | null;
    try {
      backup = readPiAuthBackup(this.authJsonPath, 'anthropic');
    } catch {
      return false;
    }
    if (backup?.cycleId !== cycle) return false;
    try {
      const auth = this.readPoolAuthForPublication();
      const hasLiveEntry = Object.prototype.hasOwnProperty.call(auth, 'anthropic');
      const live = auth.anthropic;
      if (!backup.entryPresent) return hasLiveEntry && !isPiPlaceholder(live);
      return !isObjectRecord(live) || typeof live.refresh !== 'string'
        || !isObjectRecord(backup.entry) || typeof backup.entry.refresh !== 'string'
        || fingerprintRefresh(live.refresh) !== fingerprintRefresh(backup.entry.refresh);
    } catch {
      return false;
    }
  }

  /** Write only after B and O, while the configured Pi auth.json lock is held. */
  private writePoolAnthropicPlaceholder(): void {
    const auth = this.readPoolAuthForPublication();
    auth.anthropic = piPlaceholder();
    this.beforeDurableWrite();
    atomicWriteText(this.authJsonPath, JSON.stringify(auth, null, 2) + '\n', { mode: 0o600, followSymlinks: false, reportEveryFailure: true, syncDirectory: this.fsyncDirectory });
  }

  /** Whether resume must finish the only permitted v1-to-v2 conversion window. */
  private poolNeedsV2Publication(current: MigrationStatus): boolean {
    if (this.kind !== 'pool') return false;
    const legacy = this.poolLegacyOwnerPresent();
    const v2 = this.ownerEntryPresentAt(this.ownerMapPath);
    // Dual claims are an incomplete conversion. Never fall through to hygiene
    // while the v2 claim lacks its required placeholder.
    if (legacy && v2) return true;
    if (legacy) return this.allowPoolLegacyConversion && current.state === 'QLB_OWNED';
    return v2
      && (STATE_RANK[current.state] < STATE_RANK.QLB_OWNED
        || !this.poolPlaceholderPresent()
        || this.claimPathPresent(this.stagingPath())
        || this.poolLiveNativeWouldBeRetired());
  }

  /** True when finishHygiene would rename the live pool. Already-retired natives are not a new write. */
  private poolLiveNativeWouldBeRetired(): boolean {
    if (this.retainsNative()) return false;
    return existsSync(this.poolFilePath) && !existsSync(preQlbPath(this.poolFilePath));
  }

  private poolLegacyOwnerAccounts(): LegacyOwnerAccounts | null {
    if (!existsSync(this.ownerFilePath) || this.poolCustomOwnerDocumentChangedDuringConversion()) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.ownerFilePath, 'utf8'));
    } catch (cause) {
      throw ownerFileUnreadableError(this.ownerFilePath, cause);
    }
    if (!isObjectRecord(parsed) || Object.prototype.hasOwnProperty.call(parsed, 'providers')) return null;
    return legacyOwnerAccounts(parsed);
  }

  private poolLegacyOwnerProviders(): readonly string[] | null {
    const accounts = this.poolLegacyOwnerAccounts();
    if (accounts === null) return null;
    if (accounts.kind === 'not-v1') throw ownerFileUnreadableError(this.ownerFilePath);
    if (accounts.kind === 'names-no-provider') throw PiOwnerLegacyError.namingNoProvider(this.ownerFilePath);
    return accounts.providers;
  }

  private assertPoolLegacyOwnerClaimsOnlyAnthropic(): void {
    if (!this.poolLegacyOwnerPresent()) return;
    const others = providersBesideAnthropic(this.poolLegacyOwnerProviders() ?? []);
    if (others.length > 0) throw PiOwnerLegacyError.claimingOthers(others);
  }

  private poolLegacyOwnerRepairAdvice(): string | null {
    const accounts = this.poolLegacyOwnerAccounts();
    if (accounts?.kind === 'names-no-provider') {
      return `malformed v1 owner document: fix or remove the entries that name no provider in ${this.ownerFilePath}, then re-run`;
    }
    return accounts?.kind === 'v1' && providersBesideAnthropic(accounts.providers).length > 0
      ? `mixed v1 owner document: remove the other providers' entries from ${this.ownerFilePath}, then re-run`
      : null;
  }

  private poolCustomOwnerDocumentChangedDuringConversion(): boolean {
    if (this.kind !== 'pool' || this.ownerFilePath === this.ownerMapPath || !existsSync(this.ownerFilePath)) return false;
    if (!this.ownerEntryPresentAt(this.ownerMapPath) && !this.rollbackLeftCustomOwnerDocument()) return false;
    let document: unknown;
    try {
      document = JSON.parse(readFileSync(this.ownerFilePath, 'utf8'));
    } catch (cause) {
      if (cause instanceof SyntaxError) return true;
      throw ownerFileUnreadableError(this.ownerFilePath, cause);
    }
    return !isObjectRecord(document)
      || Object.prototype.hasOwnProperty.call(document, 'providers')
      || legacyOwnerAccounts(document).kind !== 'v1';
  }

  private rollbackLeftCustomOwnerDocument(): boolean {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    return detail.intent === 'rollback' && detail.customOwnerDocumentLeft === true;
  }

  private poolCustomOwnerDocumentRaceError(): Error {
    return refusalWithNext(POOL_CUSTOM_OWNER_RACE, 'rollback', { exitCode: 3, code: 'owner-file-orphan' });
  }

  /** A placeholder may only be resumed from the current cycle's valid backup. */
  private assertPoolPlaceholderBackupLineage(): void {
    if (!this.poolPlaceholderPresent()) return;
    const cycle = parseDetail(this.store.getMigration(this.storeName)?.detail_json).authBackupCycle;
    let backup: PiAuthBackup | null;
    try {
      backup = readPiAuthBackup(this.authJsonPath, 'anthropic');
    } catch {
      throw this.poolRollbackRefusal('Anthropic auth backup is invalid');
    }
    if (typeof cycle !== 'string' || backup?.cycleId !== cycle || (backup.entryPresent && !isValidEntry(backup.entry))) {
      throw this.poolRollbackRefusal('Anthropic placeholder has no valid backup for this migration cycle');
    }
  }

  /** B is write-once within a cycle; it must never capture QLB's placeholder. */
  private writePoolAnthropicBackupOnce(): void {
    this.assertPoolPlaceholderBackupLineage();
    if (this.poolPlaceholderPresent()) return;
    const cycle = this.ensureAuthBackupCycle();
    let backup: PiAuthBackup | null;
    try {
      backup = readPiAuthBackup(this.authJsonPath, 'anthropic');
    } catch {
      throw this.poolRollbackRefusal('Anthropic auth backup is invalid');
    }
    if (backup?.cycleId === cycle) {
      if (backup.entryPresent && !isValidEntry(backup.entry)) throw this.poolRollbackRefusal('Anthropic auth backup is invalid');
      if (this.poolNativeEntryChangedSinceStage()) {
        throw this.poolNativeEntryChangedSinceStageError();
      }
      return;
    }
    this.beforeDurableWrite();
    writePiAuthBackup(this.authJsonPath, 'anthropic', cycle);
    this.afterWrite?.('backup');
  }

  private poolNativeEntryChangedSinceStageError(): Error {
    return refusalWithNext('native entry changed since stage; roll back', 'rollback', { exitCode: 3 });
  }

  private poolProofUnavailable(): Error {
    return Object.assign(new Error('proof-unavailable'), { exitCode: 3 });
  }

  private poolAdmissionError(code: string): Error {
    return Object.assign(new Error(code), { exitCode: 3 });
  }

  /** `poolV2PublicationStarted` is not an input. A v2 entry is only `canonicalOwnerEntry`. */
  private forwardAdmissionEvidence(canonicalOwnerEntry: boolean) {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const rawBinding = isObjectRecord(detail.binding) ? detail.binding : null;
    const commitment = rawBinding && isObjectRecord(rawBinding.completeSetCommitment)
      ? rawBinding.completeSetCommitment
      : null;
    const binding = rawBinding
      && typeof rawBinding.cycle === 'string'
      && typeof rawBinding.memberCount === 'number'
      && Array.isArray(rawBinding.aliases)
      && Array.isArray(rawBinding.identityKinds)
      && commitment
      && typeof commitment.digest === 'string'
      ? {
          cycle: rawBinding.cycle,
          memberCount: rawBinding.memberCount,
          aliases: rawBinding.aliases as string[],
          identityKinds: rawBinding.identityKinds as Array<'email' | 'accountUuid'>,
          commitmentDigest: commitment.digest,
        }
      : null;
    const sourcePresent = existsSync(this.poolFilePath);
    let recomputedWitnessDigest: string | null = null;
    let recomputedCommitmentDigest: string | null = null;
    let admittedPool: ReturnType<typeof admitAnthropicCompleteSet> | null = null;
    if (sourcePresent) {
      try {
        const admitted = admitAnthropicCompleteSet(readFileSync(this.poolFilePath, 'utf8'));
        distinctAnthropicStageAccounts(admitted.members);
        admittedPool = admitted;
        recomputedCommitmentDigest = admitted.commitment.digest;
        recomputedWitnessDigest = sourceWitnessForMembers(admitted.members).digest;
      } catch {
        recomputedWitnessDigest = null;
        recomputedCommitmentDigest = null;
      }
    }
    const marker = detail.postOwnerAdmission;
    const postOwnerCycle = isObjectRecord(marker)
      && marker.version === 1
      && typeof marker.cycle === 'string'
      && marker.cycle.length > 0
      ? marker.cycle
      : null;
    const adoptionMarker = detail.adoption;
    const adoptionMarkerCycle = isObjectRecord(adoptionMarker)
      && adoptionMarker.version === 1
      && typeof adoptionMarker.cycle === 'string'
      && adoptionMarker.cycle.length > 0
      ? adoptionMarker.cycle
      : null;
    const adoptionMismatch = admittedPool !== null && binding !== null
      && assessAnthropicAdoption(
        detail.adoptionBinding,
        admittedPool,
        this.store.listClaudeAdoptionSlots(),
        this.store.getActiveLogin('anthropic')?.accountId ?? null,
        binding.cycle,
        this.now(),
      ) !== 'ok';
    return {
      canonicalOwnerEntry,
      postOwnerCycle,
      binding,
      storedWitness: detail.sourceWitness,
      recomputedWitnessDigest,
      recomputedCommitmentDigest,
      sourcePresent,
      identityProof: detail.identityProof,
      identityMismatch: identityMismatchRefusal(detail),
      adoptionMismatch,
      adoptionMarkerCycle,
      now: this.now(),
    };
  }

  private poolForwardDecision(canonicalOwnerEntry: boolean): ForwardAdmissionDecision {
    return assessAnthropicForwardAdmission(
      this.forwardAdmissionEvidence(canonicalOwnerEntry),
      canonicalOwnerEntry ? 'post-owner-recovery' : 'pre-owner',
    );
  }

  private poolPublicationGuidance(): string {
    const decision = this.poolForwardDecision(this.ownerEntryPresentAt(this.ownerMapPath));
    return decision === 'ADMIT_PRE_OWNER' || decision === 'ADMIT_POST_OWNER_RECOVERY'
      ? 'rehearsal succeeded; complete commit'
      : decision === 'PUBLISHED'
        ? 'rehearsal succeeded; complete commit'
        : decision;
  }

  /**
   * Resume still blocks bare MIRRORED and unmatched legacy claims. A v2 entry
   * or `poolV2PublicationStarted` does not unblock publication; those attempts
   * reach `commitPoolV2`, which admits under both locks.
   */
  private poolForwardBlocked(current: MigrationStatus, forResume: boolean): boolean {
    if (!forResume) return false;
    if (this.poolNeedsV2Publication(current)) return false;
    if (
      current.state === 'VALIDATED'
      && this.claimPathPresent(this.stagingPath())
      && this.readStagingOwnerFile() !== null
    ) {
      return false;
    }
    if (this.poolLegacyOwnerPresent()) {
      return !(current.state === 'VALIDATED' && this.readOwnerFileAt(this.ownerFilePath) !== null);
    }
    return current.state === 'MIRRORED' || current.state === 'VALIDATED';
  }

  /** P7b8's ordered pool publication: B → O → placeholder → hygiene. */
  private commitPoolV2(current: MigrationStatus): MigrationStatus {
    const staging = this.stagingPath();
    const stagingPresent = this.claimPathPresent(staging);
    const legacy = this.poolLegacyOwnerPresent();
    const v2 = this.ownerEntryPresentAt(this.ownerMapPath);

    if (stagingPresent) {
      if (this.readStagingOwnerFile() === null) throw this.invalidStagingError(staging);
      if (current.state !== 'VALIDATED' && current.state !== 'QLB_OWNED') {
        throw this.poolProofUnavailable();
      }
    } else if (legacy) {
      if (!this.allowPoolLegacyConversion) {
        throw Object.assign(new Error('legacy Anthropic conversion requires explicit `--provider anthropic`'), { exitCode: 3 });
      }
      if (current.state !== 'VALIDATED' && current.state !== 'QLB_OWNED') {
        throw new Error('cannot convert legacy Anthropic owner before VALIDATED');
      }
    } else if (!v2) {
      throw new Error(`cannot commit: missing ${staging}`);
    }

    return this.withPoolAuthLockUnlessHeld(() => {
      this.withOwnerMapLockUnlessHeld(() => {
        this.beforePoolCommitLock?.();
        this.beforeFinalPublicationAdmission?.();
        if (!this.poolPlaceholderPresent() && this.poolNativeEntryChangedSinceStage()) {
          throw this.poolNativeEntryChangedSinceStageError();
        }
        if (!this.poolPlaceholderPresent() && this.poolCustomOwnerDocumentChangedDuringConversion()) {
          throw this.poolCustomOwnerDocumentRaceError();
        }
        const lockedLegacy = this.poolLegacyOwnerPresent();
        const lockedV2 = this.ownerEntryPresentAt(this.ownerMapPath);
        const decision = this.poolForwardDecision(lockedV2);
        if (isForwardRefusal(decision)) throw this.poolAdmissionError(decision);
        this.assertPoolLegacyOwnerClaimsOnlyAnthropic();
        this.assertPoolPlaceholderBackupLineage();
        this.assertAnthropicPoolExtensionMovable();
        const writeOwner = (replaceLegacyDocument: boolean): void => this.withOwnerMapLockUnlessHeld(() => {
          this.beforeDurableWrite();
          writePiOwnerEntry(
            this.ownerMapPath,
            'anthropic',
            true,
            {
              replaceLegacyDocument,
              legacyDocumentPath: replaceLegacyDocument ? this.ownerFilePath : undefined,
              beforeLegacyUnlink: () => {
                this.beforePoolLegacyUnlink?.();
                this.beforeDurableWrite();
              },
            },
          );
        });
        if (lockedLegacy && lockedV2) {
          writeOwner(true);
          this.afterWrite?.('owner-entry');
        }
        this.writePoolAnthropicBackupOnce();
        if (!(lockedLegacy && lockedV2)) {
          writeOwner(lockedLegacy);
          this.afterWrite?.('owner-entry');
        }
        const admittedBinding = parseDetail(this.store.getMigration(this.storeName)?.detail_json).binding;
        const admittedCycle = isObjectRecord(admittedBinding) && typeof admittedBinding.cycle === 'string'
          ? admittedBinding.cycle
          : null;
        if (admittedCycle !== null && this.ownerEntryPresentAt(this.ownerMapPath)) {
          this.journal(current.state, {
            postOwnerAdmission: { version: 1, cycle: admittedCycle },
            adoption: { version: 1, cycle: admittedCycle },
          });
        }
        this.writePoolAnthropicPlaceholder();
        this.afterWrite?.('placeholder');
        this.recordAnthropicPoolExtension(this.disableAnthropicPoolExtension());
      });
      if (stagingPresent) this.unlinkIfExists(staging);
      return this.finishHygiene();
    });
  }

  private staticKeychainLocations(): Array<{ service: string; account: string }> {
    if (this.kind !== 'static-key' || this.ownerProvider() !== 'openrouter') return [];
    return [
      keychainCoords('openrouter', ADAPTER_ACCOUNT_IDS.openrouter, ADAPTER_ACCOUNT_LABELS.openrouter),
      {
        service: qlbKeychainService('openrouter', ADAPTER_ACCOUNT_IDS.openrouter),
        account: ADAPTER_ACCOUNT_LABELS.openrouter,
      },
    ];
  }

  /** Gate coordinates supersede the pre-P7b4 OpenRouter Keychain location. */
  private staticKeychainCoords(): { service: string; account: string } | null {
    for (const coords of this.staticKeychainLocations()) {
      try {
        this.keychain.getSync(coords.service, coords.account);
        return coords;
      } catch (error) {
        rethrowPinRefusal(error);
        // Try the pre-P7b4 coordinates after the gate location.
      }
    }
    return null;
  }

  /** Remove every managed OpenRouter copy; only an absent item is idempotent. */
  private deleteStaticKeychain(): void {
    // Keep the gate credential available until the legacy copy is gone. A
    // non-not-found legacy failure therefore leaves the owner claim and the
    // working gate credential intact for a safe rollback retry.
    for (const coords of this.staticKeychainLocations().reverse()) {
      try {
        this.keychain.deleteSync(coords.service, coords.account);
      } catch (error) {
        rethrowPinRefusal(error);
        if (isCredentialNotFound(error)) continue;
        throw new Error(
          `OpenRouter rollback Keychain delete failed at service=${coords.service} account=${coords.account}`,
        );
      }
    }
  }

  private withOwnerMapLock<T>(fn: () => T): T {
    return withPiAuthLock(this.ownerMapLockBasis, (refresh) => this.holdingLock(refresh, fn));
  }

  private assertPoolRollbackPreconditions(): void {
    this.assertPoolAuthDirectoryForAuthState();
    this.assertPoolRollbackOwnerDocumentSafe();
  }

  private assertPoolRollbackOwnerDocumentSafe(): void {
    const legacyProviders = this.poolLegacyOwnerProviders();
    if (!legacyProviders?.includes('anthropic')) return;
    const others = providersBesideAnthropic(legacyProviders);
    if (others.length > 0) throw PiOwnerLegacyError.claimingOthers(others);
  }

  private removePoolOwnerEntry(): void {
    // A crash after publishing v2 but before retiring a custom v1 document
    // leaves both claims. Rollback owns and removes both, never just the v1.
    // Re-read the legacy document under the rollback auth lock immediately
    // before unlinking: foreign provider claims must survive unchanged.
    const legacyProviders = this.poolLegacyOwnerProviders();
    if (legacyProviders?.includes('anthropic')) {
      const others = providersBesideAnthropic(legacyProviders);
      if (others.length > 0) throw PiOwnerLegacyError.claimingOthers(others);
      this.unlinkIfExists(this.ownerFilePath);
    }
    if (this.ownerEntryPresentAt(this.ownerMapPath)) {
      if (this.poolCustomOwnerDocumentChangedDuringConversion()) this.journal(this.journalState(), { customOwnerDocumentLeft: true });
      this.withOwnerMapLockUnlessHeld(() => this.writeOwnerEntryLocked(false));
    }
  }

  private poolRollbackRefusal(message: string): Error {
    return Object.assign(new Error(message), { exitCode: 3 });
  }

  private assertPoolAuthDirectoryForAuthState(): void {
    if (this.poolOwnsAuthState() && !this.poolAuthDirectoryPresent()) throw this.poolAuthDirectoryMissingError();
  }

  /** A v2 owner entry or durable backup is evidence that this migration owns Pi auth.json state. */
  private poolOwnsAuthState(): boolean {
    return this.ownerEntryPresentAt(this.ownerMapPath)
      || existsSync(piAuthBackupPath(this.authJsonPath, 'anthropic'))
      || existsSync(legacyPiAuthBackupPath(this.authJsonPath, 'anthropic'));
  }

  /** A malformed recorded rollback source is tampering and must retain ownership. */
  private readPoolAnthropicBackup(): PiAuthBackup | null {
    try {
      return readPiAuthBackup(this.authJsonPath, 'anthropic');
    } catch {
      throw this.poolRollbackRefusal('rollback-source-tampered');
    }
  }

  private restorePoolAnthropicAuthIfPlaceholder(): void {
    if (!existsSync(this.authJsonPath)) {
      const backup = this.readPoolAnthropicBackup();
      if (!backup) throw this.poolRollbackRefusal('no Anthropic auth backup');
      this.restorePoolAnthropicBackup(backup);
      return;
    }
    let auth: unknown;
    try {
      auth = JSON.parse(readFileSync(this.authJsonPath, 'utf8'));
    } catch {
      throw this.poolRollbackRefusal('Pi auth.json is malformed');
    }
    if (!isObjectRecord(auth)) throw this.poolRollbackRefusal('Pi auth.json is not an object');
    const entryPresent = Object.prototype.hasOwnProperty.call(auth, 'anthropic');
    const entry = auth.anthropic;
    // A valid newer Pi OAuth credential wins without parsing an old backup.
    if (entryPresent && isValidEntry(entry)) return;
    // Only QLB's own complete placeholder is safe to replace. Preserve every
    // other present shape for the user to repair or remove explicitly.
    const placeholder = isObjectRecord(entry)
      && isPiPlaceholder(entry)
      && typeof entry.expires === 'number'
      && Number.isFinite(entry.expires);
    if (entryPresent && !placeholder) {
      throw this.poolRollbackRefusal('Anthropic auth entry is invalid; fix or remove it before rollback');
    }
    const backup = this.readPoolAnthropicBackup();
    if (!backup) throw this.poolRollbackRefusal('no Anthropic auth backup');
    this.restorePoolAnthropicBackup(backup);
  }

  private restorePoolAnthropicBackup(backup: PiAuthBackup): void {
    if (backup.entryPresent && !isValidEntry(backup.entry)) {
      throw this.poolRollbackRefusal('Anthropic auth backup is invalid');
    }
    this.beforeDurableWrite();
    restorePiAuthEntryLocked(this.authJsonPath, 'anthropic', backup);
    // The backup helper preserves unrelated keys. When this placeholder was
    // the only key in a file that did not exist at backup time, remove the
    // now-empty file as part of restoring that original absence.
    if (!backup.filePresent && !backup.entryPresent && existsSync(this.authJsonPath)) {
      const restoredAuth: unknown = JSON.parse(readFileSync(this.authJsonPath, 'utf8'));
      if (!isObjectRecord(restoredAuth)) throw this.poolRollbackRefusal('Pi auth.json is not an object');
      if (Object.keys(restoredAuth).length === 0) this.unlinkIfExists(this.authJsonPath);
    }
    const verified = existsSync(this.authJsonPath)
      ? (JSON.parse(readFileSync(this.authJsonPath, 'utf8')) as Record<string, unknown>).anthropic
      : undefined;
    const expected = backup.entryPresent ? backup.entry : undefined;
    if (!isDeepStrictEqual(verified, expected)) {
      throw this.poolRollbackRefusal('Anthropic auth restore verification failed');
    }
  }

  /**
   * Run `fn` under the owner-map lock. rollback()/resume() already hold Pi's
   * auth.json lock, which is that lock when both files share a directory; it is
   * not re-entrant, so only a different one is taken. A held lock refuses with
   * exit 3, like a held auth lock.
   */
  private withOwnerMapLockUnlessHeld<T>(fn: () => T): T {
    if (this.ownerMapLockDepth > 0) return fn();
    const heldAuthPath = this.kind === 'pool' ? this.authJsonPath : this.poolFilePath;
    if (resolve(this.ownerMapLockBasis) === resolve(heldAuthPath)) return fn();
    this.ownerMapLockDepth += 1;
    try {
      return this.withOwnerMapLock(fn);
    } catch (error: unknown) {
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'pi-auth-locked') {
        throw Object.assign(error, { exitCode: 3 });
      }
      throw error;
    } finally {
      this.ownerMapLockDepth -= 1;
    }
  }

  /**
   * S4b: remove the generic path's legacy claims after S4a released its v2
   * entry. Returns every directory to make durable before S5, always including
   * the owner map's (S4a's write).
   */
  private unlinkSingleGrantLegacyOwnerFiles(): string[] {
    const directories = new Set<string>([resolve(dirname(this.ownerMapPath))]);
    const unlinkClaim = (path: string): void => {
      this.unlinkIfExists(path);
      directories.add(resolve(dirname(path)));
    };

    if (resolve(this.ownerFilePath) === resolve(this.ownerMapPath)) {
      // A custom --owner-file may name qlb-owner.json itself (user decision
      // 2026-10-30). Decide and unlink under the owner-map lock, before any
      // other unlink, so a refusal changes nothing and no other writer can
      // swap in a v2 map between the check and the unlink.
      this.withOwnerMapLockUnlessHeld(() => {
        if (this.mapPathV1NamesOnlyThisProvider()) unlinkClaim(this.ownerMapPath);
      });
    } else if (hasLegacyPiOwnerEntry(this.ownerFilePath, this.ownerProvider())) {
      // Oc is a v1 claim only. A v2 map, a foreign v1 document, or no file is
      // not this migration's claim and must survive.
      unlinkClaim(this.ownerFilePath);
    }

    const legacySidecar = this.legacySidecarPath();
    if (legacySidecar) unlinkClaim(legacySidecar);
    return [...directories];
  }

  /**
   * For the map path: false for a v2 map or no file (S4a owns those), true for
   * a v1 document whose accounts all name this provider; a foreign-only v1
   * document is kept while this provider's sidecar is unlinked, while mixed or
   * ownerless v1 documents refuse owner-file-orphan (exit 3).
   */
  private mapPathV1NamesOnlyThisProvider(): boolean {
    try {
      readPiOwnerProviders(this.ownerMapPath);
      return false;
    } catch (error) {
      if (!(error instanceof PiOwnerLegacyError)) throw error;
    }
    const owner: unknown = JSON.parse(readFileSync(this.ownerMapPath, 'utf8'));
    const accounts = isObjectRecord(owner) && Array.isArray(owner.accounts) ? owner.accounts : [];
    const provider = this.ownerProvider();
    const isThisProvider = (account: unknown): boolean => isObjectRecord(account) && account.provider === provider;
    if (hasLegacyPiOwnerEntry(this.ownerMapPath, provider) && accounts.every(isThisProvider)) return true;
    // A v1 pool document belonging entirely to another provider is not this
    // migration's claim. Keep it byte-for-byte and continue unlinking this
    // provider's legacy sidecar; only a document that also claims this
    // provider is ambiguous and must fail closed.
    if (accounts.length > 0 && !accounts.some(isThisProvider)) return false;
    const detail = accounts.some((account) => !isThisProvider(account))
      ? 'names another provider'
      : `does not record a QLB claim for ${provider} alone`;
    throw Object.assign(
      new Error(`owner-file-orphan: ${this.ownerMapPath} is a v1 owner file that ${detail}; leave it in place and repair it before retrying.`),
      { exitCode: 3 },
    );
  }

  /** True when commit must not rename/delete the native store. */
  private retainsNative(): boolean {
    return this.kind === 'single-grant' || this.kind === 'static-key';
  }

  private strategy(): NativeStrategy {
    if (this.kind === 'static-key') return 'keychain-retain';
    if (this.kind === 'single-grant') return 'shadow-retain';
    return 'rename';
  }

  status(): MigrationStatus {
    const row = this.store.getMigration(this.storeName);
    const state = asState(row?.state);
    const detail = parseDetail(row?.detail_json);
    const poolOwnerUnreadable = this.poolOwnerDocumentUnreadable();
    const ownerPresent = poolOwnerUnreadable ? this.ownerEntryPresentAt(this.ownerMapPath) : this.ownerEntryPresent();
    const ownerStaging = this.claimPathPresent(this.stagingPath());
    const nativePresent =
      this.kind === 'static-key' ? true : existsSync(this.poolFilePath);
    const prePresent =
      this.kind === 'static-key' ? false : existsSync(preQlbPath(this.poolFilePath));
    const intent = detail.intent === 'rollback';
    const preCommitRollbackIntent = detail.intent === 'pre-commit-rollback';
    const rawHandback = isObjectRecord(detail.handback) && detail.handback.phase === 'cleanup-pending'
      ? detail.handback
      : undefined;
    const handback = rawHandback
      ? {
        ...rawHandback,
        decision: rawHandback.decision === null
          ? 'not fenced'
          : rawHandback.decision,
        fencedGeneration: rawHandback.fencedGeneration === null
          ? 'not fenced'
          : rawHandback.fencedGeneration,
      }
      : undefined;
    const staticCredential = this.staticKeychainCoords();
    const singleGrantV2Owner = this.kind === 'single-grant' && this.ownerEntryPresentAt(this.ownerMapPath);
    const poolV2Owner = this.kind === 'pool' && this.ownerEntryPresentAt(this.ownerMapPath);
    const poolLegacyOwner = !poolOwnerUnreadable && this.poolLegacyOwnerPresent();
    let singleGrantPlaceholder = false;
    let poolPlaceholder = false;
    let poolAuthMalformed = false;
    if (this.kind === 'single-grant') {
      try { singleGrantPlaceholder = isPiPlaceholder(this.readSingleGrantAuth()[this.singleGrantAuthKey()]); } catch { /* status reports recovery without parsing credentials */ }
    }
    if (this.kind === 'pool') {
      try { poolPlaceholder = this.poolPlaceholderPresent(); } catch { poolAuthMalformed = true; }
    }

    let ownerFile: MigrationStatus['ownerFile'] = 'absent';
    if (ownerPresent) ownerFile = 'present';
    else if (ownerStaging) ownerFile = 'staging';

    let nativeStore: MigrationStatus['nativeStore'] = 'missing';
    if (this.kind === 'static-key') {
      // Native Keychain service is never mutated by QLB.
      nativeStore = 'intact';
    } else if (nativePresent && prePresent) nativeStore = 'both';
    else if (nativePresent) nativeStore = 'intact';
    else if (prePresent) nativeStore = 'pre-qlb';

    let piAtNextLaunch: MigrationStatus['piAtNextLaunch'] = 'unknown';
    if (ownerPresent && (this.kind !== 'static-key' || staticCredential) && (!poolV2Owner || poolPlaceholder)) piAtNextLaunch = 'QLB works';
    else if (nativePresent) piAtNextLaunch = 'native works';

    const retains = this.retainsNative();
    const staticKey = this.kind === 'static-key';
    const poolLegacyRepair = poolLegacyOwner ? this.poolLegacyOwnerRepairAdvice() : null;
    let resumeAction: string;
    let next: MigrateNextStep | undefined;
    if (rawHandback) {
      resumeAction = 'hand-back complete, cleanup pending; resume';
      next = 'resume';
    } else if (intent) {
      resumeAction = staticKey
        ? 'continue rollback to VALIDATED (owner unlinked; native Keychain was never moved)'
        : retains
          ? 'continue rollback to NATIVE (owner unlinked; auth.json was never moved)'
          : 'continue rollback to VALIDATED (native restored, owner unlinked)';
    } else if (poolOwnerUnreadable) {
      resumeAction = `${ownerFileUnreadableAdvice(this.ownerFilePath)}, then re-run`;
    } else if (poolLegacyRepair !== null) {
      resumeAction = poolLegacyRepair;
    } else if (
      ownerPresent
      && this.kind !== 'static-key'
      && state === 'VALIDATED'
      && !(this.kind === 'pool' && poolV2Owner)
      && !this.revalidateCommittedOwnerFile('validate-only')
    ) {
      resumeAction = 'invalid published owner; roll back';
      next = 'rollback';
    } else if (poolV2Owner && !ownerStaging && !poolPlaceholder && !poolAuthMalformed) {
      resumeAction = 'owner-file-orphan: v2 Anthropic ownership has no staging file or pool publication journal; remove its Anthropic claim before retrying';
    } else if (poolV2Owner && poolAuthMalformed) {
      resumeAction = 'Pi auth.json is malformed; repair it before resuming';
    } else if (!poolPlaceholder && this.poolCustomOwnerDocumentChangedDuringConversion()) {
      resumeAction = POOL_CUSTOM_OWNER_RACE;
      next = 'rollback';
    } else if (this.kind === 'pool' && state !== 'NATIVE' && !poolPlaceholder && this.poolNativeEntryChangedSinceStage()) {
      resumeAction = 'stale native writer: auth.json[anthropic] is not the placeholder; roll back';
      next = 'rollback';
    } else if (poolLegacyOwner && !poolV2Owner && !(state === 'VALIDATED' && this.readOwnerFileAt(this.ownerFilePath) !== null)) {
      resumeAction = 'proof-unavailable';
    } else if (ownerPresent && STATE_RANK[state] < STATE_RANK.QLB_OWNED) {
      resumeAction = this.kind === 'pool' && poolV2Owner && !poolPlaceholder
        ? this.poolPublicationGuidance()
        : staticKey
          ? 'already committed; finish hygiene (journal only; native Keychain retained) → QLB_OWNED'
          : (singleGrantV2Owner && !singleGrantPlaceholder)
            ? 'complete commit: back up Pi auth.json, then write its placeholder → QLB_OWNED'
            : retains
              ? 'already committed; finish hygiene → QLB_OWNED'
              : 'already committed; finish hygiene (H1–H2) → QLB_OWNED';
    } else if (ownerPresent && nativePresent && !prePresent && !retains
      && !(this.kind === 'pool' && poolV2Owner && !poolPlaceholder)) {
      resumeAction = this.kind === 'pool' && poolV2Owner
        ? this.poolPublicationGuidance()
        : 'finish hygiene: rename native → .pre-qlb';
    } else if (ownerPresent && singleGrantV2Owner && !singleGrantPlaceholder) {
      resumeAction = `stale native writer: auth.json[${this.singleGrantAuthKey()}] is not the placeholder; roll back`;
      next = 'rollback';
    } else if (ownerPresent && poolV2Owner && !poolPlaceholder) {
      resumeAction = 'v2 Anthropic owner is missing its Pi auth.json placeholder; roll back';
      next = 'rollback';
    } else if (ownerPresent) {
      resumeAction = staticKey
        ? 'noop (already QLB_OWNED; native Keychain retained)'
        : retains
          ? 'noop (already QLB_OWNED; auth.json placeholder present)'
          : 'noop (already QLB_OWNED)';
    } else if (state === 'QLB_OWNED' && !ownerPresent && nativePresent) {
      resumeAction = 'post-RC hygiene: journal VALIDATED';
    } else if (preCommitRollbackIntent) {
      resumeAction = 'before commit: roll back staging (native untouched)';
    } else if (state === 'VALIDATED' && ownerStaging && this.readStagingOwnerFile() !== null) {
      resumeAction = this.kind === 'pool'
        ? this.poolPublicationGuidance()
        : 'rehearsal succeeded; complete commit';
    } else if (state === 'MIRRORED' || ownerStaging) {
      resumeAction = this.kind === 'pool'
        ? this.poolPublicationGuidance()
        : 'before commit: roll back staging (native untouched)';
    } else {
      resumeAction = this.kind === 'single-grant' ? 'nothing to roll back' : 'noop';
    }
    const extensionRefusal = this.anthropicPoolExtensionRefusal();
    if (extensionRefusal) {
      resumeAction = extensionRefusal;
      next = undefined;
    }

    return {
      store: this.storeName,
      state,
      updatedAt: row?.updated_at ?? null,
      ownerFile,
      nativeStore,
      piAtNextLaunch,
      resumeAction,
      ...(next === undefined ? {} : { next }),
      detail: projectMigrationStatusDetail(detail, this.kind === 'pool'),
      handback,
      nativeStrategy: this.strategy(),
      provider: this.provider,
    };
  }

  /**
   * S2 — copy native credentials into the QLB Keychain as a STAGING copy
   * and write qlb-owner.json.staging. Native file is never written.
   *
   * MIRRORED is journaled (with target account IDs) BEFORE Keychain writes
   * and upsertAccount() so a concurrent `accounts prune` cannot observe an
   * unprotected account row (S1). The later staging-file write does not
   * change the journal payload.
   *
   * Pool (Anthropic): N accounts from anthropic-pool.json.
   * Single-grant: 1 account from a named top-level key in auth.json.
   * Static-key (OpenRouter): 1 API key from native Keychain (read-only).
   */
  stage(): MigrationStatus {
    // A stage from NATIVE starts a migration and records this run's paths.
    this.admitPathPlan(this.journalState() === 'NATIVE');
    return this.stopOnLostLock('stage', () => {
      // D-B68 / OD-10: stage's P7a ownership check and first write share
      // Pi's auth.json lock with `qlb pi migrate`'s started journal write.
      if (this.kind === 'single-grant') {
        this.beforeOwnershipLock?.();
        return withPiAuthLock(resolve(this.poolFilePath), (refresh) => this.holdingLock(refresh, () => this.stageSingleGrant()));
      }

      this.assertNotP7aOwned();
      this.assertNoActiveHandbackMarker();
      this.assertNoUnreadableOwnershipClaim();
      this.assertNoOrphanOwnershipClaim();
      // OpenRouter publishes into the v2 map, so reject a v1 Anthropic
      // document before creating any staged Keychain or filesystem state.
      if (this.kind === 'static-key') readPiOwnerProviders(this.ownerMapPath);
      const current = this.status();
      if (current.ownerFile === 'present' || current.state === 'QLB_OWNED' || current.state === 'RETIRED') {
        throw new Error(
          `cannot stage: migration already ${current.state} (owner file ${current.ownerFile})`,
        );
      }
      if (this.kind === 'static-key') {
        return this.stageStaticKey(current);
      }
      if (!existsSync(this.poolFilePath)) {
        throw new Error(`pool file not found: ${this.poolFilePath}`);
      }

      return this.withPoolAuthLockUnlessHeld(() => this.stageAdmittedPool());
    });
  }

  private stageAdmittedPool(): MigrationStatus {
    const admitted = admitAnthropicCompleteSet(readFileSync(this.poolFilePath, 'utf8'));
    const sourceWitness = sourceWitnessForMembers(admitted.members);
    const mtime = statSync(this.poolFilePath).mtimeMs;
    const stagedAt = Date.now();
    const authBackupCycle = randomUUID();
    const accounts = distinctAnthropicStageAccounts(admitted.members);
    const binding: AnthropicStageBinding = {
      version: 1,
      cycle: authBackupCycle,
      stagedAt,
      memberCount: admitted.memberCount,
      aliases: admitted.aliases,
      identityKinds: admitted.identityKinds,
      completeSetCommitment: admitted.commitment,
    };
    const owner: OwnerFile = {
      owner: 'qlb',
      stagedAt,
      committedAt: null,
      exportSeq: 0,
      qlbAccountIds: accounts.map((account) => account.id),
      stores: [this.storeName],
      accounts: accounts.map((account) => ({
        id: account.id,
        provider: account.provider,
        label: account.label,
        fingerprint: account.fingerprint,
      })),
      binding,
    };
    // Intent journal FIRST so a concurrent prune cannot observe the account
    // row without a MIRRORED journal naming it.
    this.journal('MIRRORED', {
      accounts: owner.accounts,
      qlbAccountIds: owner.qlbAccountIds,
      nativeMtime: mtime,
      poolFilePath: this.poolFilePath,
      ownerFilePath: this.ownerFilePath,
      stagedAt,
      authBackupCycle,
      binding,
      sourceWitness,
      identityProof: undefined,
      rehearseRefusal: undefined,
      adoptionBinding: undefined,
      poolV2PublicationStarted: undefined,
    });

    for (const account of accounts) {
      const { service, account: keychainAccount } = keychainCoords(account.provider, account.id, account.label);
      this.keychain.setSync(service, keychainAccount, JSON.stringify(account.grant));
      this.store.upsertAccount(account.id, account.provider, account.label, 'imported-unvalidated');
    }

    this.writeStagingOwnerFile(owner);
    return this.status();
  }

  /**
   * S3. Non-pool providers make one injected call per staged account.
   * The Anthropic pool instead profiles then reads usage once per admitted
   * member, with no refresh, retry, or poll, and persists only if every
   * member succeeds.
   */
  async rehearse(
    rehearseFn: RehearseFn,
    poolTransport?: AnthropicPoolTransport,
    initialActive?: string,
  ): Promise<MigrationStatus> {
    this.admitPathPlan(false);
    if (this.kind === 'pool') {
      return this.rehearseAnthropicPool(poolTransport, initialActive ?? this.initialActiveAlias);
    }
    return this.rehearseAccounts(rehearseFn);
  }

  private poolRehearseTransport(explicit: AnthropicPoolTransport | undefined): AnthropicPoolTransport {
    const transport = explicit ?? this.anthropicPoolTransport;
    if (transport) return transport;
    if (process.env.QLB_TEST_MODE === '1') {
      throw new Error('anthropic pool rehearse requires an injected transport under QLB_TEST_MODE');
    }
    return anthropicPoolFetchTransport();
  }

  private failAnthropicRehearsal(code:
    | 'identity-mismatch'
    | 'proof-unavailable'
    | 'token-expired'
    | 'adoption-slot-missing'
    | 'adoption-ambiguous'
    | 'adoption-slot-unusable'
    | 'initial-active-invalid'
  ): never {
    const row = this.store.getMigration(this.storeName);
    const detail = parseDetail(row?.detail_json);
    const proved = Object.hasOwn(detail, 'identityProof') || asState(row?.state) === 'VALIDATED';
    const persists = code !== 'proof-unavailable';
    if (persists || proved) {
      this.journal('MIRRORED', {
        identityProof: undefined,
        adoptionBinding: undefined,
        rehearse: undefined,
        rehearseRefusal: persists ? { code } : undefined,
      });
    }
    throw Object.assign(
      new Error(persists ? code : 'rehearse failed'),
      { exitCode: 3 },
    );
  }

  private async rehearseAnthropicPool(
    explicit: AnthropicPoolTransport | undefined,
    initialActive: string | undefined,
  ): Promise<MigrationStatus> {
    const current = this.status();
    if (current.state !== 'MIRRORED' && current.state !== 'VALIDATED') {
      throw new Error(`cannot rehearse from state ${current.state}`);
    }
    this.assertNoUnreadableOwnershipClaim();
    this.assertNoActiveHandbackMarker();
    const transport = this.poolRehearseTransport(explicit);
    const stagedOwner = this.readStagingOwnerFile();
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const binding = stagedOwner?.binding;
    if (!binding || !isDeepStrictEqual(binding, detail.binding)) {
      return this.failAnthropicRehearsal('proof-unavailable');
    }
    const admitted = admitAnthropicCompleteSet(readFileSync(this.poolFilePath, 'utf8'));
    const sameAdmission = admitted.memberCount === binding.memberCount
      && admitted.commitment.digest === binding.completeSetCommitment.digest
      && admitted.aliases.every((alias, index) => alias === binding.aliases[index])
      && admitted.identityKinds.every((kind, index) => kind === binding.identityKinds[index]);
    if (!sameAdmission) return this.failAnthropicRehearsal('proof-unavailable');
    const derived = distinctAnthropicStageAccounts(admitted.members);
    const stagedById = new Map(this.readStagedAccounts().map((account) => [account.id, account]));
    const grants = derived.map((account) => {
      const loaded = stagedById.get(account.id);
      if (!loaded || loaded.provider !== 'anthropic') this.failAnthropicRehearsal('proof-unavailable');
      return loaded;
    });
    const activeAccountId = this.store.getActiveLogin('anthropic')?.accountId ?? null;
    const plan = planAnthropicAdoption(admitted, this.store.listClaudeAdoptionSlots(), activeAccountId, this.now());
    if (plan.code) return this.failAnthropicRehearsal(plan.code);
    const chosen = initialActive === undefined
      ? undefined
      : plan.members.find((member) => member.alias === initialActive);
    if (!chosen || chosen.slot !== 'matched' || chosen.slotAccountId !== activeAccountId) {
      return this.failAnthropicRehearsal('initial-active-invalid');
    }
    const slotByAlias = new Map(plan.members.map((member) => [member.alias, member.slotAccountId]));
    const provedAt = this.now();
    for (let index = 0; index < grants.length; index += 1) {
      const expires = grants[index]?.grant.expires ?? 0;
      if (expires > 0 && expires <= provedAt) return this.failAnthropicRehearsal('token-expired');
    }
    const readings: Array<{ providerUuid: string; buckets: { '5h': number; '7d': number } }> = [];
    const seen = new Set<string>();
    for (let index = 0; index < admitted.members.length; index += 1) {
      const member = admitted.members[index];
      const token = grants[index]?.grant.access ?? '';
      if (!member || token.length === 0) return this.failAnthropicRehearsal('proof-unavailable');
      let profile: AnthropicHttpResult;
      try {
        profile = await transport.getProfile(token);
      } catch {
        return this.failAnthropicRehearsal('proof-unavailable');
      }
      const identity = readProfileIdentity(member.identityKind, member.identity, profile);
      if (!identity.ok) return this.failAnthropicRehearsal(identity.code);
      if (identity.providerUuid !== slotByAlias.get(binding.aliases[index] ?? '')) {
        return this.failAnthropicRehearsal('identity-mismatch');
      }
      if (seen.has(identity.providerUuid)) return this.failAnthropicRehearsal('identity-mismatch');
      seen.add(identity.providerUuid);
      let usage: AnthropicHttpResult;
      try {
        usage = await transport.getUsage(token);
      } catch {
        return this.failAnthropicRehearsal('proof-unavailable');
      }
      const buckets = readUsageBuckets(usage);
      if (!buckets.ok) return this.failAnthropicRehearsal(buckets.code);
      readings.push({ providerUuid: identity.providerUuid, buckets: buckets.buckets });
    }
    const assembled = assembleIdentityProof({
      cycle: binding.cycle,
      provedAt,
      aliases: binding.aliases,
      identityKinds: binding.identityKinds,
      readings,
    });
    if (!assembled.ok) return this.failAnthropicRehearsal(assembled.code);
    const proof = assembled.proof;
    try {
      this.store.runImmediate(() => {
        for (const account of derived) this.store.setAccountStatus(account.id, 'validated');
        this.journal('VALIDATED', {
          identityProof: proof,
          adoptionBinding: {
            version: 1,
            cycle: binding.cycle,
            members: plan.members.map((member) => ({
              alias: member.alias,
              slotAccountId: member.slotAccountId,
            })),
            initialActiveAlias: chosen.alias,
          },
          rehearse: { ok: true, validatedAt: provedAt },
          rehearseRefusal: undefined,
        });
      });
    } catch {
      throw Object.assign(new Error('rehearse failed'), { exitCode: 3 });
    }
    return this.status();
  }

  private async rehearseAccounts(rehearseFn: RehearseFn): Promise<MigrationStatus> {
    const current = this.status();
    if (current.state !== 'MIRRORED' && current.state !== 'VALIDATED') {
      throw new Error(`cannot rehearse from state ${current.state}`);
    }
    this.assertNoUnreadableOwnershipClaim();
    this.assertNoActiveHandbackMarker();
    const staged = this.readStagedAccounts();
    if (staged.length === 0) {
      throw new Error('no staged Keychain credentials to rehearse');
    }

    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const acct of staged) {
      if (acct.grant.expires > 0 && acct.grant.expires <= Date.now()) {
        throw new Error(
          `account ${acct.id}: staged access token expired — use the native harness once so IT refreshes, then re-run. QLB will not refresh a grant it does not own`,
        );
      }
      const result = await rehearseFn(acct);
      results.push({
        id: acct.id,
        ok: result.ok,
        error: result.ok ? undefined : result.error,
      });
      if (!result.ok) {
        this.journal('MIRRORED', {
          rehearse: { ok: false, results, failedAt: Date.now() },
        });
        throw new Error(`rehearse failed for ${acct.id}: ${result.error}`);
      }
      this.store.setAccountStatus(acct.id, 'validated');
    }

    this.journal('VALIDATED', {
      rehearse: { ok: true, results, validatedAt: Date.now() },
    });
    return this.status();
  }

  commit(): MigrationStatus {
    this.admitPathPlan(false);
    return this.stopOnLostLock('commit', () => (this.kind === 'single-grant'
      ? withPiAuthLock(resolve(this.poolFilePath), (refresh) => this.holdingLock(refresh, () => this.commitUnlocked()))
      : this.commitUnlocked()));
  }

  private commitUnlocked(): MigrationStatus {
    this.assertNotP7aOwned();
    this.assertNoActiveHandbackMarker();
    this.assertNoUnreadableOwnershipClaim();
    this.assertNoOrphanOwnershipClaim();
    // OpenRouter must fail closed rather than add providers to a v1 Anthropic
    // document. Read before checking or mutating any migration artifact.
    if (this.kind === 'static-key') readPiOwnerProviders(this.ownerMapPath);
    const current = this.status();
    if (this.kind === 'pool') {
      if (!this.poolAuthDirectoryPresent()) throw this.poolAuthDirectoryMissingError();
      if (this.poolForwardBlocked(current, false)) throw this.poolProofUnavailable();
      return this.commitPoolV2(current);
    }
    if (this.ownerEntryPresent()) {
      this.assertCommittedOwnerFileRevalidated();
      this.completeSingleGrantClaimForward(current);
      return this.finishHygiene();
    }
    const staging = this.stagingPath();
    if (!this.claimPathPresent(staging)) {
      throw new Error(`cannot commit: missing ${staging}`);
    }
    if (this.readStagingOwnerFile() === null) {
      throw this.invalidStagingError(staging);
    }
    if (current.state !== 'VALIDATED' && current.state !== 'QLB_OWNED') {
      throw new Error(
        `cannot commit from state ${current.state} (rehearse must succeed first)`,
      );
    }

    if (this.kind === 'static-key') {
      this.withOwnerMapLock(() => {
        // Write-ahead journal: a crash after O can still be classified as this
        // path's commit rather than P7a-only ownership.
        this.journal(current.state, { commitStarted: true });
        this.writeOwnerEntryLocked(true);
      });
      this.unlinkIfExists(staging);
      return this.finishHygiene();
    }

    readPiOwnerProviders(this.ownerMapPath);
    const account = Array.isArray(current.detail.accounts) ? current.detail.accounts[0] : null;
    if (this.provider === 'xai' || this.provider === 'kimi-coding') {
      const coords = resolveSingleGrantKeychain(this.provider, account);
      const shared = sharedSingleGrantCoords(this.provider);
      if (coords.service !== shared.service || coords.account !== shared.account) {
        throw Object.assign(new Error('staged-under-legacy-keychain'), {
          code: 'staged-under-legacy-keychain',
          exitCode: 3,
        });
      }
    }
    const id = isObjectRecord(account) && typeof account.id === 'string' ? account.id : null;
    const generation = id ? this.store.getGrantGeneration(id) : null;
    if (generation === null) throw new Error('single-grant commit has no account generation');
    const authKey = this.singleGrantAuthKey();
    const stagedFingerprint = isObjectRecord(account) && typeof account.fingerprint === 'string'
      ? account.fingerprint
      : null;
    const auth = this.readSingleGrantAuth();
    const native = auth[authKey];
    const gap = piLoginGap(native);
    if (gap !== null) {
      throw this.piLoginMissing(authKey, gap, "QLB's staged copy");
    }
    if (!isObjectRecord(native) || typeof native.refresh !== 'string' || !stagedFingerprint
      || fingerprintRefresh(native.refresh) !== stagedFingerprint) {
      throw this.nativeEntryChangedSinceStage();
    }
    this.journal(current.state, { commitGeneration: generation });
    const cycle = this.ensureAuthBackupCycle();
    this.beforeDurableWrite();
    writePiAuthBackup(this.poolFilePath, authKey, cycle);
    this.afterWrite?.('backup');
    this.withOwnerMapLockUnlessHeld(() => this.writeOwnerEntryLocked(true));
    this.afterWrite?.('owner-entry');
    this.writeSingleGrantPlaceholder(authKey);
    this.afterWrite?.('placeholder');
    this.unlinkIfExists(staging);
    return this.finishHygiene();
  }

  /** A pre-acquire lock timeout refuses with exit 3; errors from fn pass through unchanged. */
  private withRollbackAuthLock<T>(authPath: string, fn: () => T): T {
    let acquired = false;
    try {
      return withPiAuthLock(
        authPath,
        (refresh) => { acquired = true; return this.holdingPiAuthLock(refresh, fn); },
        this.authLockTiming,
      );
    } catch (error: unknown) {
      if (!acquired && error && typeof error === 'object' && (error as { code?: unknown }).code === 'pi-auth-locked') {
        throw Object.assign(error, { exitCode: 3 });
      }
      throw error;
    }
  }

  /** S3 precondition: a lock timeout refuses `pi-auth-locked` (exit 3) with the decision kept. */
  private withSingleGrantRollbackAuthLock<T>(fn: () => T): T {
    return this.withRollbackAuthLock(resolve(this.poolFilePath), fn);
  }

  private withPoolAuthLockUnlessHeld<T>(fn: () => T): T {
    if (this.piAuthLockRefresh) return fn();
    if (!this.poolAuthDirectoryPresent()) throw this.poolAuthDirectoryMissingError();
    return this.withRollbackAuthLock(this.authJsonPath, fn);
  }

  private poolAuthDirectoryPresent(): boolean {
    return statSync(dirname(this.authJsonPath), { throwIfNoEntry: false })?.isDirectory() === true;
  }

  private poolAuthDirectoryMissingError(): Error {
    return Object.assign(
      new Error(`pi-auth-dir-missing: Pi's auth.json directory ${dirname(this.authJsonPath)} does not exist, so QLB cannot take Pi's auth.json lock. Nothing was changed. Check --auth-json, or restore that directory, then run the same command again`),
      { code: 'pi-auth-dir-missing', exitCode: 3 },
    );
  }

  private withPiAuthLockWhenTakeable<T>(fn: () => T): T {
    if (this.kind === 'single-grant') return this.withSingleGrantRollbackAuthLock(fn);
    if (this.kind === 'pool' && this.poolAuthDirectoryPresent()) return this.withPoolAuthLockUnlessHeld(fn);
    return fn();
  }

  rollback(): MigrationStatus {
    this.admitPathPlan(false);
    return this.stopOnLostLock('rollback', () => this.withPiAuthLockWhenTakeable(() => this.rollbackUnlocked()));
  }

  private rollbackUnlocked(): MigrationStatus {
    this.assertNotP7aOwned();
    this.assertNoUnreadableOwnershipClaim();
    const current = this.status();
    const handback = current.detail.handback;
    const facts = this.ownershipFacts();
    // C3 precedes C4: a completed hand-back is terminal except for its
    // idempotent cleanup record, which is shared with resume.
    if (facts.handbackPending && isObjectRecord(handback)) {
      return this.finishCleanupPendingHandback(handback);
    }
    // C4 continues the already-journaled rollback directly. In particular,
    // do not re-journal intent through postCommitRollback or re-rank a
    // recorded decision.
    if (facts.rollbackInProgress) {
      return this.continueJournaledRollback();
    }
    // C5: a VALIDATED journal with this path's own commit evidence (`Gen`) is
    // a crash after the commit point. Finish the forward journal transition,
    // then take the ordinary post-commit hand-back path. The pool path is not
    // classified.
    if (this.kind !== 'pool' && this.journalState() === 'VALIDATED') {
      if (facts.committed) this.finishHygiene();
    }
    this.assertNoOrphanOwnershipClaim();
    if (this.pastCommitPoint()) return this.postCommitRollback();
    if (current.detail.intent === 'pre-commit-rollback') {
      return this.preCommitRollback();
    }
    // C7-C9: only an active pre-commit migration has rollback work. In
    // particular, a finished single-grant hand-back has no claim or staging
    // file but can intentionally retain K_m; deleting it here would destroy
    // the retained copy on a repeated rollback.
    if (
      this.kind !== 'pool'
      && this.journalState() !== 'MIRRORED'
      && !this.claimPathPresent(this.stagingPath())
    ) {
      return this.status();
    }
    return this.preCommitRollback();
  }

  private pastCommitPoint(): boolean {
    return this.claimPresent() || this.journalState() === 'QLB_OWNED';
  }

  /**
   * Deterministic resume:
   *   - rollback intent journaled            → continueRollback
   *   - owner file present (past C)          → finishHygiene (forward)
   *   - QLB_OWNED, owner gone, native back   → RH1 (journal VALIDATED)
   *   - VALIDATED + readable staging         → commit (rehearsal proved it)
   *   - MIRRORED / staging leftovers         → preCommitRollback
   */
  resume(): MigrationStatus {
    this.admitPathPlan(false);
    return this.stopOnLostLock('resume', () => this.withPiAuthLockWhenTakeable(() => this.resumeUnlocked()));
  }

  private resumeUnlocked(): MigrationStatus {
    this.assertNotP7aOwned();
    this.assertNoUnreadableOwnershipClaim();
    const current = this.status();
    const handback = current.detail.handback;
    const facts = this.ownershipFacts();
    // C3 precedes C4: a completed hand-back is already terminal, so resume
    // records S7 rather than falling through to commit's marker refusal.
    if (facts.handbackPending && isObjectRecord(handback)) {
      return this.finishCleanupPendingHandback(handback);
    }

    // C4: a durable decision is already past source selection. On this main
    // Pi's retained native entry satisfies S3's guard, so continue the
    // existing post-commit path without re-ranking or invoking commit().
    if (facts.rollbackInProgress) {
      return this.continueJournaledRollback();
    }
    this.assertNoOrphanOwnershipClaim();
    if (this.kind === 'pool' && this.pastCommitPoint()) this.assertPoolAuthDirectoryForAuthState();
    if (this.kind === 'pool' && this.poolForwardBlocked(current, true)) throw this.poolProofUnavailable();
    // P7b8 resumes only the Anthropic pool's v2 publication window, or the
    // explicit QLB_OWNED v1-to-v2 conversion. Other ownership claims keep
    // their existing forward-recovery path.
    if (this.kind === 'pool' && this.poolNeedsV2Publication(current)) {
      return this.commitPoolV2(current);
    }
    // Any claim, including a custom owner file (Oc), is past C: finish forward.
    if (this.claimPresent()) {
      this.assertCommittedOwnerFileRevalidated();
      this.completeSingleGrantClaimForward(current);
      return this.finishHygiene();
    }
    if (
      current.state === 'QLB_OWNED' &&
      (this.kind === 'static-key' || existsSync(this.poolFilePath))
    ) {
      return this.finishRollbackJournal();
    }
    if (current.detail.intent === 'pre-commit-rollback') {
      return this.preCommitRollback();
    }
    if (this.invalidRegularStagingOwnerFile()) {
      throw this.invalidStagingError(this.stagingPath());
    }
    if (
      current.state === 'VALIDATED'
      && this.claimPathPresent(this.stagingPath())
      && this.readStagingOwnerFile() !== null
    ) {
      return this.commitUnlocked();
    }
    if (current.state === 'MIRRORED' || this.claimPathPresent(this.stagingPath())) {
      return this.preCommitRollback();
    }
    // C9: native and unstaged VALIDATED single-grant migrations are at rest.
    // Keep K_m, the journal, and all migration files exactly as they are.
    return current;
  }

  // --- internals -----------------------------------------------------------

  /**
   * S2 for a static API key (OpenRouter). Reads native Keychain via the
   * injected `readNativeKey` (tests: fake key; CLI: read-only `pi-openrouter`).
   * Writes QLB Keychain `qlb:openrouter:openrouter-default` as ApiKeyPayload.
   * NEVER writes the native `pi-openrouter` service.
   */
  private stageStaticKey(current: MigrationStatus): MigrationStatus {
    if (!this.provider || !isStaticKeyProvider(this.provider)) {
      throw new Error('static-key migration requires provider openrouter');
    }
    if (!this.readNativeKey) {
      throw new Error(
        'static-key migration requires readNativeKey (tests must inject a fake key; never call the real Keychain from automated tests)',
      );
    }
    const key = this.readNativeKey().trim();
    if (!key) {
      throw new Error(openRouterMissingKeyMessage(NATIVE_OPENROUTER_KEYCHAIN_SERVICE));
    }
    const id = ADAPTER_ACCOUNT_IDS[this.provider];
    const label = ADAPTER_ACCOUNT_LABELS[this.provider];
    const payload: ApiKeyPayload = {
      type: 'api-key',
      access: key,
      writtenBy: 'migrate-stage',
    };
    const fingerprint = fingerprintApiKey(key);
    const { service, account } = keychainCoords(this.provider, id, label);
    const serialized = JSON.stringify(payload);
    const stagedFingerprint = this.stagedBeforeCommit(current) ? this.readJournalOwnerPayload()?.accounts[0]?.fingerprint : undefined;
    this.clearStageDestination({ service, account }, serialized, stagedFingerprint);

    const owner: OwnerFile = {
      owner: 'qlb',
      stagedAt: Date.now(),
      committedAt: null,
      exportSeq: 0,
      qlbAccountIds: [id],
      stores: [this.storeName],
      accounts: [{ id, provider: this.provider, label, fingerprint }],
      nativeStrategy: 'keychain-retain',
      nativeKeychainService: NATIVE_OPENROUTER_KEYCHAIN_SERVICE,
    };
    this.journal('MIRRORED', {
      accounts: owner.accounts,
      qlbAccountIds: owner.qlbAccountIds,
      ownerFilePath: this.ownerFilePath,
      stagedAt: owner.stagedAt,
      nativeStrategy: 'keychain-retain',
      nativeKeychainService: NATIVE_OPENROUTER_KEYCHAIN_SERVICE,
      provider: this.provider,
      commitStarted: undefined,
    });

    this.keychain.setSync(service, account, serialized);
    this.store.upsertAccount(id, this.provider, label, 'imported-unvalidated');
    this.writeStagingOwnerFile(owner);
    return this.status();
  }

  /**
   * S2 for a single OAuth grant in auth.json. Writes Keychain + staging
   * owner file. NEVER writes auth.json.
   */
  private stageSingleGrant(): MigrationStatus {
    // This method is called only while stage() holds Pi's auth.json lock.
    // Keep the P7a ownership classifier here so it is adjacent to the
    // single-grant's first durable write (the MIRRORED journal).
    this.assertNotP7aOwned();
    this.assertNoActiveHandbackMarker();
    this.assertNoUnreadableOwnershipClaim();
    this.assertNoOrphanOwnershipClaim();
    const current = this.status();
    if (current.ownerFile === 'present' || current.state === 'QLB_OWNED' || current.state === 'RETIRED') {
      throw new Error(
        `cannot stage: migration already ${current.state} (owner file ${current.ownerFile})`,
      );
    }
    if (!this.provider || !isSingleGrantProvider(this.provider)) {
      throw new Error('single-grant migration requires provider xai|kimi-coding|openai-codex');
    }

    const keyName = this.authJsonKey ?? this.provider;
    if (!existsSync(this.poolFilePath)) {
      throw new Error(`auth.json not found: ${this.poolFilePath}`);
    }

    const gap = piLoginGap(this.readSingleGrantAuth()[keyName]);
    if (gap !== null) {
      throw Object.assign(
        stageRefusal(`pi-login-missing: Pi's auth.json has no usable ${keyName} login (${gap}), so stage has nothing to copy. Nothing was changed. Log in to Pi natively (pi --no-extensions, then /login), then run stage again, or rollback to drop a copy staged earlier.`),
        { code: 'pi-login-missing' },
      );
    }
    const raw = readFileSync(this.poolFilePath, 'utf8');
    const parsed = parseAuthJsonGrant(raw, keyName);
    const mtime = statSync(this.poolFilePath).mtimeMs;

    const staged = this.stagedBeforeCommit(current)
      && (this.provider === 'xai' || this.provider === 'kimi-coding')
      && current.detail.accounts !== undefined
      ? this.journalStagedKeychain(this.provider, true)
      : null;

    const id = accountIdForSingleGrant(this.provider, parsed);
    const label = labelForSingleGrant(this.provider, parsed);
    const extra: Record<string, unknown> = { type: parsed.type ?? 'oauth', authJsonKey: keyName };
    if (parsed.accountId) extra.accountId = parsed.accountId;
    const grant: Grant = {
      access: parsed.access,
      refresh: parsed.refresh,
      expires: parsed.expires,
      generation: this.store.getGrantGeneration(id) ?? 0,
      writtenBy: 'migrate-stage',
      extra,
    };
    const fingerprint = fingerprintRefresh(grant.refresh);
    const keychain = this.provider === 'xai' || this.provider === 'kimi-coding'
      ? sharedSingleGrantCoords(this.provider)
      : keychainCoords(this.provider, id, label);

    const payload = JSON.stringify(grant);
    if (this.provider === 'xai' || this.provider === 'kimi-coding') {
      this.clearStageDestination(keychain, payload, staged !== null && sameCoords(staged.coords, keychain) ? staged.fingerprint : undefined);
    }
    // OQ-2(a): an old pre-commit xai/kimi journal names the legacy per-account
    // item. Do this only after the incoming auth.json grant has parsed, so an
    // invalid source cannot destroy a recoverable old staged copy. A malformed
    // journal or staging file refuses before any delete. The stale staging file goes with the old item before
    // the journal moves to the shared item, so every crash leaves a journal and
    // staging file that rollback and resume accept. A journal that records no
    // account names no old item, so there is nothing to delete. C9 (NATIVE)
    // keeps a kept legacy copy (OQ-8).
    if (staged && !sameCoords(staged.coords, keychain)) {
      this.deleteStagedCopy(staged.coords, this.provider, staged.label, 'stage', staged.fingerprint);
      this.afterStep?.('S1-legacy-delete');
      this.unlinkIfExists(this.stagingPath());
      this.afterStep?.('S1-legacy-unlink');
    }

    const owner: OwnerFile = {
      owner: 'qlb',
      stagedAt: Date.now(),
      committedAt: null,
      exportSeq: 0,
      qlbAccountIds: [id],
      stores: [this.storeName],
      accounts: [{
        id,
        provider: this.provider,
        label,
        fingerprint,
        ...(this.provider === 'xai' || this.provider === 'kimi-coding' ? { keychain } : {}),
      }],
      nativeStrategy: 'shadow-retain',
      authJsonKey: keyName,
    };
    this.journal('MIRRORED', {
      accounts: owner.accounts,
      qlbAccountIds: owner.qlbAccountIds,
      nativeMtime: mtime,
      poolFilePath: this.poolFilePath,
      ownerFilePath: this.ownerFilePath,
      stagedAt: owner.stagedAt,
      nativeStrategy: 'shadow-retain',
      authJsonKey: keyName,
      provider: this.provider,
      authBackupCycle: randomUUID(),
      commitGeneration: undefined,
      commitStarted: undefined,
      rollbackDecision: undefined,
      handback: undefined,
      lastRollback: undefined,
    });
    this.afterStep?.('S1-stage');

    this.store.upsertAccount(id, this.provider, label, 'imported-unvalidated');
    this.store.setAccountStatus(id, 'imported-unvalidated');
    this.keychain.setSync(keychain.service, keychain.account, payload);
    this.writeStagingOwnerFile(owner);
    return this.status();
  }

  private journalState(): MigrationState {
    return asState(this.store.getMigration(this.storeName)?.state);
  }

  private journal(state: MigrationState, extra: Record<string, unknown> = {}): void {
    const prev = this.store.getMigration(this.storeName);
    const detail = { ...parseDetail(prev?.detail_json), ...extra };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete detail[key];
    }
    this.store.upsertMigration(this.storeName, state, JSON.stringify(detail));
  }

  private ownerFileMatchesJournal(owner: OwnerFile): boolean {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    if (!Array.isArray(detail.accounts) || !owner.stores.includes(this.storeName)) return false;
    const journalAccounts = detail.accounts;
    if (journalAccounts.length !== owner.accounts.length) return false;
    const journalIdentities = new Set<string>();
    for (const account of journalAccounts) {
      if (!isObjectRecord(account) || typeof account.provider !== 'string' || typeof account.id !== 'string') return false;
      journalIdentities.add(`${account.provider}\u0000${account.id}`);
    }
    if (journalIdentities.size !== journalAccounts.length) return false;
    return owner.accounts.every((account) => account.provider === this.ownerProvider()
      && journalIdentities.has(`${account.provider}\u0000${account.id}`));
  }

  private readOwnerFileAt(path: string): OwnerFile | null {
    try {
      if (!lstatSync(path).isFile()) return null;
      const owner = validatedMigrationOwnerFile(JSON.parse(readFileSync(path, 'utf8')) as unknown);
      return owner && this.ownerFileMatchesJournal(owner) ? owner : null;
    } catch {
      return null;
    }
  }

  private readStagingOwnerFile(): OwnerFile | null {
    return this.readOwnerFileAt(this.stagingPath());
  }

  private writeStagingOwnerFile(owner: OwnerFile): void {
    this.beforeDurableWrite();
    atomicWriteText(this.stagingPath(), JSON.stringify(owner, null, 2) + '\n', {
      mode: 0o600, followSymlinks: false, chmod: 'best-effort', reportEveryFailure: true, syncDirectory: this.fsyncDirectory,
    });
  }

  /** A malformed regular staging file must be explicitly rolled back, not silently deleted by resume. */
  private invalidRegularStagingOwnerFile(): boolean {
    try {
      return lstatSync(this.stagingPath()).isFile() && this.readStagingOwnerFile() === null;
    } catch {
      return false;
    }
  }

  private invalidStagingError(path: string): Error {
    return refusalWithNext(`cannot commit: invalid staging ${path}; roll back`, 'rollback', { exitCode: 3 });
  }

  private invalidPublishedOwnerError(): Error {
    return refusalWithNext(`cannot commit: invalid published owner ${this.ownerFilePath}; roll back`, 'rollback', { exitCode: 3 });
  }

  /** C5 retries must re-check the post-rename destination before hygiene. */
  private assertCommittedOwnerFileRevalidated(): void {
    if (
      this.kind !== 'static-key'
      && this.journalState() === 'VALIDATED'
      && !this.revalidateCommittedOwnerFile('harden')
    ) {
      throw this.invalidPublishedOwnerError();
    }
  }

  /**
   * Validate the durable claim actually published by this migration. Only
   * commit and resume harden it; `status` must stay read-only (P7g-5).
   */
  private revalidateCommittedOwnerFile(mode: 'validate-only' | 'harden'): boolean {
    if (this.ownerEntryPresentAt(this.ownerMapPath)) {
      // v2's durable claim is providers[provider], not a legacy sidecar.
      // writePiOwnerEntry already publishes this map atomically at mode 0600.
      return true;
    }
    const legacyPath = this.kind === 'pool'
      ? this.ownerFilePath
      : this.legacySidecarOwned()
        ? this.legacySidecarPath()
        : this.ownerFilePath;
    if (!legacyPath) return false;
    return this.revalidateLegacyOwnerFile(legacyPath, mode);
  }

  /** Re-open a legacy v1 owner document by descriptor before hardening it. */
  private revalidateLegacyOwnerFile(path: string, mode: 'validate-only' | 'harden'): boolean {
    try {
      // lstat distinguishes a symlink before open; O_NOFOLLOW closes the
      // remaining gap before fchmod operates on this descriptor.
      if (!lstatSync(path).isFile()) return false;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!fstatSync(fd).isFile()) return false;
        const owner = validatedMigrationOwnerFile(JSON.parse(readFileSync(fd, 'utf8')) as unknown);
        if (!owner || !this.ownerFileMatchesJournal(owner)) return false;
        if (mode === 'validate-only') return true;
        try {
          fchmodSync(fd, 0o600);
        } catch {
          // Permission hardening remains best-effort, as it was before the
          // descriptor-based revalidation.
        }
        return true;
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  private readOwnerPayload(): OwnerFile | null {
    return this.readStagingOwnerFile() ?? this.readJournalOwnerPayload();
  }

  private readJournalOwnerPayload(): OwnerFile | null {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const accounts = Array.isArray(detail.accounts)
      ? (detail.accounts as OwnerFile['accounts'])
      : [];
    if (accounts.length === 0) return null;
    return {
      owner: 'qlb',
      stagedAt: Number(detail.stagedAt) || 0,
      committedAt: null,
      exportSeq: 0,
      qlbAccountIds: accounts.map((a) => a.id),
      stores: [this.storeName],
      accounts,
    };
  }

  private readStagedAccounts(): StagedAccount[] {
    const staged = this.readStagingOwnerFile();
    const owner = staged ?? this.readJournalOwnerPayload();
    if (!owner) return [];
    // Rehearse reads a generic journal only when it holds exactly one account.
    if (!staged && this.kind === 'single-grant' && singleJournalAccount(owner.accounts) === undefined) return [];
    const out: StagedAccount[] = [];
    for (const meta of owner.accounts) {
      const { service, account } = this.kind === 'single-grant'
        && (this.provider === 'xai' || this.provider === 'kimi-coding')
        ? resolveSingleGrantKeychain(this.provider, meta)
        : keychainCoords(meta.provider, meta.id, meta.label);
      const raw = this.keychain.getSync(service, account);
      const grant =
        this.kind === 'static-key'
          ? grantViewFromApiKeyPayload(raw)
          : parseGrant(raw);
      out.push({
        id: meta.id,
        provider: meta.provider,
        label: meta.label,
        fingerprint: meta.fingerprint,
        grant,
      });
    }
    return out;
  }

  /** S6a + S6b + S7. C3 removes backups and staging before recording cleanup completion. */
  private finishCleanupPendingHandback(handback: Record<string, unknown>): MigrationStatus {
    const syncedDirectories = new Set<string>();
    const fsyncDirectoryIfPresent = (path: string): boolean => {
      try {
        statSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      this.fsyncDirectory(path);
      return true;
    };
    const fsyncDirectoryOnce = (path: string): void => {
      const canonicalPath = resolve(path);
      if (syncedDirectories.has(canonicalPath)) return;
      if (fsyncDirectoryIfPresent(path)) syncedDirectories.add(canonicalPath);
    };
    if (this.kind === 'single-grant') {
      const authKey = this.singleGrantAuthKey();
      const exactBackup = piAuthBackupPath(this.poolFilePath, authKey);
      const legacyBackup = legacyPiAuthBackupPath(this.poolFilePath, authKey);
      // S6a precedes S6b/S7. Any failure leaves the marker durable so the
      // next resume retries backup removal before clearing the hand-back.
      this.unlinkIfExists(exactBackup);
      this.unlinkIfExists(legacyBackup);
      // A retry must re-sync backup parents: an earlier unlink may not be
      // durable yet. S6a must be durable before S7 clears the retry marker.
      fsyncDirectoryOnce(dirname(exactBackup));
      fsyncDirectoryOnce(dirname(legacyBackup));
    }
    const staging = this.stagingPath();
    this.unlinkIfExists(staging);
    // S6b must be durable before S7 clears the retry marker.
    fsyncDirectoryIfPresent(dirname(staging));
    // S6c1: the recorded verdict is the sole deletion authority. Read the
    // Keychain coordinates from the durable journal rather than deriving them
    // from the current migration configuration.
    if (this.kind === 'single-grant' && handback.keychainDisposition === 'delete') {
      const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
      const journalAccount = singleJournalAccount(detail.accounts);
      if (
        !isObjectRecord(journalAccount)
        || typeof journalAccount.provider !== 'string'
        || typeof journalAccount.id !== 'string'
        || typeof journalAccount.label !== 'string'
      ) {
        throw new Error('cleanup-pending hand-back has no valid journal account coordinates');
      }
      if (journalAccount.provider !== this.provider) {
        throw new Error(`cleanup-pending hand-back journal names ${journalAccount.provider}, not ${this.provider}`);
      }
      const coords = journalAccount.provider === 'xai' || journalAccount.provider === 'kimi-coding'
        ? resolveSingleGrantKeychain(journalAccount.provider, journalAccount)
        : keychainCoords(journalAccount.provider, journalAccount.id, journalAccount.label);
      try {
        this.keychain.deleteSync(coords.service, coords.account);
      } catch (error) {
        if (!isCredentialNotFound(error)) throw error;
      }
      // S6c2 follows S6c1 so a crash leaves the marker and retry observes
      // the same recorded delete verdict (with not-found treated as done).
      this.afterStep?.('S6c1');
      this.store.setAccountStatus(journalAccount.id, 'handed-back');
    }
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    this.journal(this.journalState(), {
      handback: undefined,
      ...(detail.intent === 'rollback' ? { intent: undefined } : {}),
      rollbackDecision: undefined,
      lastRollback: {
        ...handback,
        rolledBackFrom: 'post-commit',
        cleanedAt: Date.now(),
      },
    });
    return this.status();
  }

  /** H1 + H2. Idempotent. Called after C and by resume() when owner is present. */
  private finishHygiene(): MigrationStatus {
    const now = Date.now();
    this.journal('QLB_OWNED', { committedAt: now, intent: undefined });

    if (this.retainsNative()) {
      // single-grant: auth.json is a shared multi-provider file. Renaming it
      // would steal every unmigrated provider's grant.
      // static-key: native Keychain service `pi-openrouter` is never written.
      // Ownership is the owner file + journal in both cases.
      return this.status();
    }

    const native = this.poolFilePath;
    const retired = preQlbPath(native);
    if (existsSync(native) && !existsSync(retired)) {
      this.beforeDurableWrite();
      renameSync(native, retired);
      this.afterStep?.('H1');
    }
    if (existsSync(retired) && !existsSync(sidecarPath(native))) {
      const owner = this.readOwnerPayload();
      const fingerprints: Record<string, string> = {};
      for (const a of owner?.accounts ?? []) {
        fingerprints[a.id] = a.fingerprint;
      }
      this.beforeDurableWrite();
      atomicWriteText(
        sidecarPath(native),
        JSON.stringify(
          {
            retiredAt: now,
            fingerprint: fingerprints,
            qlbAccountIds: owner?.qlbAccountIds ?? [],
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600, followSymlinks: false },
      );
    }
    this.recordAnthropicPoolExtension(this.disableAnthropicPoolExtension());
    return this.status();
  }

  private anthropicPoolExtensionPaths(): { src: string; dst: string } {
    const agentDir = dirname(this.poolFilePath);
    return {
      src: join(agentDir, 'extensions', 'anthropic-pool'),
      dst: join(agentDir, 'extensions-disabled-by-qlb', 'anthropic-pool'),
    };
  }

  private pathPresent(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private assertAnthropicPoolExtensionMovable(): void {
    if (this.kind !== 'pool') return;
    const paths = this.anthropicPoolExtensionPaths();
    if (this.pathPresent(paths.src) && this.pathPresent(paths.dst)) {
      throw this.poolAdmissionError('anthropic-pool-dir-ambiguous');
    }
  }

  /** F1–F4. Idempotent. Both directories present is a refusal and moves nothing. */
  private disableAnthropicPoolExtension(): 'disabled' | 'absent' {
    if (this.kind !== 'pool') return 'absent';
    const paths = this.anthropicPoolExtensionPaths();
    const src = this.pathPresent(paths.src);
    const dst = this.pathPresent(paths.dst);
    if (src && dst) throw this.poolAdmissionError('anthropic-pool-dir-ambiguous');
    if (!src && !dst) return 'absent';
    if (src) {
      this.beforeDurableWrite();
      mkdirSync(dirname(paths.dst), { recursive: true, mode: 0o700 });
      renameSync(paths.src, paths.dst);
    }
    this.syncAnthropicPoolExtensionDirectories(paths);
    return 'disabled';
  }

  private syncAnthropicPoolExtensionDirectories(paths: { src: string; dst: string }): void {
    for (const dir of [dirname(this.poolFilePath), dirname(paths.src), dirname(paths.dst)]) {
      if (this.pathPresent(dir)) this.fsyncDirectory(dir);
    }
  }

  private recordAnthropicPoolExtension(disposition: 'disabled' | 'absent' | 'restored'): void {
    if (this.kind !== 'pool') return;
    this.journal(this.journalState(), { anthropicPoolExtension: disposition });
  }

  private anthropicPoolExtensionRefusal(): string | null {
    if (this.kind !== 'pool') return null;
    const paths = this.anthropicPoolExtensionPaths();
    const src = this.pathPresent(paths.src);
    const dst = this.pathPresent(paths.dst);
    if (src && dst) return 'anthropic-pool-dir-ambiguous';
    const recorded = parseDetail(this.store.getMigration(this.storeName)?.detail_json).anthropicPoolExtension;
    if (!src && !dst && recorded === 'disabled') return 'anthropic-pool-dir-missing';
    return null;
  }

  /** B1–B4'. Refusals leave the owner claim in place. */
  private restoreAnthropicPoolExtension(): void {
    if (this.kind !== 'pool') return;
    const paths = this.anthropicPoolExtensionPaths();
    const src = this.pathPresent(paths.src);
    const dst = this.pathPresent(paths.dst);
    const recorded = parseDetail(this.store.getMigration(this.storeName)?.detail_json).anthropicPoolExtension;
    if (src && dst) throw this.poolAdmissionError('anthropic-pool-dir-ambiguous');
    if (!src && !dst) {
      if (recorded === 'disabled') throw this.poolAdmissionError('anthropic-pool-dir-missing');
      return;
    }
    if (!src && dst) {
      this.beforeDurableWrite();
      mkdirSync(dirname(paths.src), { recursive: true, mode: 0o700 });
      renameSync(paths.dst, paths.src);
    }
    this.syncAnthropicPoolExtensionDirectories(paths);
    this.recordAnthropicPoolExtension('restored');
  }

  private deleteStagedKeychain(accounts: OwnerFile['accounts'] | undefined): void {
    if (!accounts) return;
    for (const meta of accounts) {
      if (meta.provider === 'openrouter') {
        for (const coords of this.staticKeychainLocations().reverse()) this.deleteStagedCopy(coords, meta.provider, meta.label, 'rollback', meta.fingerprint);
        continue;
      }
      this.deleteStagedCopy(keychainCoords(meta.provider, meta.id, meta.label), meta.provider, meta.label, 'rollback', meta.fingerprint);
    }
  }

  private deleteStagedCopy(
    coords: SingleGrantKeychainCoords,
    provider: string,
    label: string,
    operation: 'rollback' | 'stage',
    fingerprint: unknown,
  ): void {
    const failed = `migration ${operation} failed to delete staged Keychain credential for provider=${provider} account=${label}`;
    if (this.kind !== 'pool') {
      let existing: string;
      try {
        existing = this.keychain.getSync(coords.service, coords.account);
      } catch (error) {
        rethrowPinRefusal(error);
        if (isCredentialNotFound(error)) return;
        throw new Error(failed, { cause: error });
      }
      if (!holdsStagedCopy(existing, fingerprint, this.kind)) return;
    }
    try {
      this.keychain.deleteSync(coords.service, coords.account);
    } catch (error) {
      rethrowPinRefusal(error);
      if (isCredentialNotFound(error)) return;
      throw new Error(failed);
    }
  }

  /**
   * The journal is the xai/kimi-coding pre-commit delete authority. It must
   * hold exactly one account, and a staging owner file that resolves to a
   * different Keychain item refuses, so every check runs before any delete.
   * With refuseInvalidStagingFile, stage fails closed when an lstat-visible
   * staging entry is invalid. Rollback deliberately uses the lenient default:
   * its lstat presence check reaches this journal fallback, deletes the
   * journaled staged item, and removes that entry (including a dangling link).
   */
  private journalStagedKeychain(
    provider: SingleGrantKeychainProvider,
    refuseInvalidStagingFile = false,
  ): { coords: SingleGrantKeychainCoords; label: string; fingerprint: unknown } {
    const journalAccounts = parseDetail(this.store.getMigration(this.storeName)?.detail_json).accounts;
    if (!Array.isArray(journalAccounts) || journalAccounts.length !== 1) {
      throw new JournalKeychainInvalidError();
    }
    const meta = journalAccounts[0] as OwnerFile['accounts'][number];
    const coords = resolveSingleGrantKeychain(provider, meta);
    const staging = this.readStagingOwnerFile();
    if (!staging && refuseInvalidStagingFile && this.claimPathPresent(this.stagingPath())) {
      throw new JournalKeychainInvalidError();
    }
    if (staging) {
      const stagedAccounts: unknown = staging.accounts;
      if (!Array.isArray(stagedAccounts) || stagedAccounts.length !== 1) {
        throw new JournalKeychainInvalidError();
      }
      const staged = resolveSingleGrantKeychain(provider, stagedAccounts[0]);
      if (staged.service !== coords.service || staged.account !== coords.account) {
        throw new JournalKeychainInvalidError();
      }
    }
    return { coords, label: meta.label, fingerprint: meta.fingerprint };
  }

  private deleteJournalStagedKeychain(provider: SingleGrantKeychainProvider): void {
    const { coords, label, fingerprint } = this.journalStagedKeychain(provider);
    this.deleteStagedCopy(coords, provider, label, 'rollback', fingerprint);
  }

  private stagedBeforeCommit(current: MigrationStatus): boolean {
    return current.state === 'MIRRORED' || (current.state === 'VALIDATED' && this.claimPathPresent(this.stagingPath()));
  }

  private readStageItem(service: string, account: string): string | undefined {
    try {
      return this.keychain.getSync(service, account);
    } catch (error) {
      rethrowPinRefusal(error);
      if (isCredentialNotFound(error)) return undefined;
      throw stageRefusal(`keychain-unavailable: cannot read ${service} (account ${account})`, error);
    }
  }

  private clearStageDestination(coords: SingleGrantKeychainCoords, payload: string, stagedFingerprint: unknown): void {
    const existing = this.readStageItem(coords.service, coords.account);
    if (existing === undefined || existing === payload) return;
    if (!holdsStagedCopy(existing, stagedFingerprint, this.kind)) {
      const stash = this.keptCopyStash();
      if (stash === null) {
        throw stageRefusal(
          `destination-occupied: the Keychain item ${coords.service} (account ${coords.account}) holds a credential this migration did not stage, and stage would overwrite it. Nothing was changed, and the item is kept. Do not delete the item: it can hold the only copy of a login. Stop and bring this message to the owner, who finds out what wrote it.`,
        );
      }
      this.stashKeptCopy(stash, existing, coords.service);
    }
    try {
      this.keychain.deleteSync(coords.service, coords.account);
    } catch (error) {
      rethrowPinRefusal(error);
      if (!isCredentialNotFound(error)) throw stageRefusal(`keychain-unavailable: cannot delete ${coords.service} (account ${coords.account})`, error);
    }
  }

  private keptCopyStash(): string | null {
    if (this.provider !== 'xai' && this.provider !== 'kimi-coding') return null;
    if (this.journalState() !== 'NATIVE') return null;
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const lastRollback = detail.lastRollback;
    if (!isObjectRecord(lastRollback) || lastRollback.keychainDisposition !== 'keep') return null;
    if (typeof lastRollback.cleanedAt !== 'number' || !Number.isFinite(lastRollback.cleanedAt)) return null;
    try {
      if (!sameCoords(resolveSingleGrantKeychain(this.provider, singleJournalAccount(detail.accounts)), sharedSingleGrantCoords(this.provider))) return null;
    } catch {
      return null;
    }
    return keptCopyStashService(this.provider, lastRollback.cleanedAt);
  }

  private stashKeptCopy(stash: string, kept: string, service: string): void {
    const present = this.readStageItem(stash, QLB_KEYCHAIN_ACCOUNT);
    if (present === kept) return;
    if (present !== undefined) {
      throw stageRefusal(`kept-copy-stash-occupied: ${stash} (account ${QLB_KEYCHAIN_ACCOUNT}) already holds a different credential, so the kept copy in ${service} cannot be set aside before stage overwrites it. Nothing was changed. Compare the two items before you remove either.`);
    }
    this.keychain.setSync(stash, QLB_KEYCHAIN_ACCOUNT, kept);
    if (this.readStageItem(stash, QLB_KEYCHAIN_ACCOUNT) !== kept) {
      let left = '';
      try {
        this.keychain.deleteSync(stash, QLB_KEYCHAIN_ACCOUNT);
      } catch (error) {
        rethrowPinRefusal(error);
        if (!isCredentialNotFound(error)) left = `; the unverified stash ${stash} was left in place`;
      }
      throw stageRefusal(`kept-copy-stash-unverified: the kept copy did not read back from ${stash}${left}. Nothing else was changed; run stage again`);
    }
    this.afterStep?.('S1-kept-stash');
  }

  /**
   * The journal owns the Pi auth.json key once staging has recorded it. A
   * rebuilt default migration must therefore use that durable key, while an
   * explicitly supplied non-default key is an assertion that must agree.
   */
  private singleGrantAuthKey(): string {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const journalKey = typeof detail.authJsonKey === 'string' ? detail.authJsonKey : undefined;
    if (journalKey) {
      if (this.authJsonKey && this.authJsonKey !== this.provider && this.authJsonKey !== journalKey) {
        throw new Error('single-grant rollback auth.json key mismatch');
      }
      // Backup file names interpolate the key, so a journal value must stay one name.
      assertFileNameComponent(journalKey, 'journal authJsonKey');
      return journalKey;
    }
    const key = this.authJsonKey ?? this.provider;
    if (!key) throw new Error('single-grant rollback has no auth.json key');
    return key;
  }

  /** Finish a single-grant commit that stopped after its owner entry: backup if missing, placeholder, then staging removal. */
  private completeSingleGrantClaimForward(current: MigrationStatus): void {
    if (this.kind !== 'single-grant' || !this.ownerEntryPresentAt(this.ownerMapPath)
      || STATE_RANK[current.state] >= STATE_RANK.QLB_OWNED) return;
    const authKey = this.singleGrantAuthKey();
    const auth = this.readSingleGrantAuth();
    if (isPiPlaceholder(auth[authKey])) {
      this.resyncPlaceholderLeftByEarlierAttempt();
    } else {
      const cycle = this.ensureAuthBackupCycle();
      const existing = readPiAuthBackup(this.poolFilePath, authKey);
      if (existing?.cycleId === cycle) {
        const live = auth[authKey];
        const backedUp = existing.entry;
        if (!isObjectRecord(live) || typeof live.refresh !== 'string'
          || !isObjectRecord(backedUp) || typeof backedUp.refresh !== 'string'
          || fingerprintRefresh(live.refresh) !== fingerprintRefresh(backedUp.refresh)) {
          throw this.nativeEntryChangedSinceStage();
        }
      } else {
        this.beforeDurableWrite();
        writePiAuthBackup(this.poolFilePath, authKey, cycle);
        this.afterWrite?.('backup');
      }
      this.writeSingleGrantPlaceholder(authKey);
      this.afterWrite?.('placeholder');
    }
    this.unlinkIfExists(this.stagingPath());
  }

  private nativeEntryChangedSinceStage(): Error {
    return refusalWithNext('native entry changed since stage; roll back', 'rollback');
  }

  /** The backup cycle is durable before B is written, including C5 recovery of old journals. */
  private ensureAuthBackupCycle(): string {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    if (typeof detail.authBackupCycle === 'string') return detail.authBackupCycle;
    const cycle = randomUUID();
    this.journal(this.journalState(), { authBackupCycle: cycle });
    return cycle;
  }

  private removeCurrentCycleAuthBackup(authKey: string): void {
    const cycle = parseDetail(this.store.getMigration(this.storeName)?.detail_json).authBackupCycle;
    if (typeof cycle !== 'string') return;
    const backup = readPiAuthBackup(this.poolFilePath, authKey);
    if (backup?.cycleId !== cycle) return;
    this.unlinkIfExists(piAuthBackupPath(this.poolFilePath, authKey));
    this.unlinkIfExists(legacyPiAuthBackupPath(this.poolFilePath, authKey));
  }

  /** Call only while the single-grant auth lock is held. */
  private writeSingleGrantPlaceholder(authKey: string): void {
    const auth = this.readSingleGrantAuth();
    auth[authKey] = piPlaceholder();
    this.beforeDurableWrite();
    atomicWriteText(this.poolFilePath, JSON.stringify(auth, null, 2) + '\n', { mode: 0o600, followSymlinks: false, reportEveryFailure: true, syncDirectory: this.fsyncDirectory });
  }

  private resyncPlaceholderLeftByEarlierAttempt(): void {
    this.fsyncDirectory(dirname(this.poolFilePath));
  }

  private preCommitRollback(): MigrationStatus {
    // Resolve (and validate) the journaled auth key before any cleanup, so a
    // conflicting key refuses with every staged artifact still in place.
    const authKey = this.kind === 'single-grant' ? this.singleGrantAuthKey() : undefined;
    const journaledSingleGrant = this.kind === 'single-grant' && (this.provider === 'xai' || this.provider === 'kimi-coding');
    const stagedAccounts = journaledSingleGrant ? undefined : this.readOwnerPayload()?.accounts;
    // Validate the delete authority before removing the staging evidence.
    // `pre-commit-rollback` makes a crash after that removal resumable.
    if (authKey !== undefined) {
      const stagedCopies = journaledSingleGrant
        ? [this.journalStagedKeychain(this.provider)]
        : (stagedAccounts ?? []).map((meta) => ({ coords: keychainCoords(meta.provider, meta.id, meta.label), fingerprint: meta.fingerprint }));
      for (const staged of stagedCopies) this.assertPiStillHoldsLogin(authKey, staged);
    }
    const staging = this.stagingPath();
    const rollbackStaging = `${staging}.rollback`;
    if (this.claimPathPresent(staging)) {
      if (this.claimPathPresent(rollbackStaging)) {
        throw Object.assign(
          new Error(`cannot roll back: staging recovery entry exists ${rollbackStaging}`),
          { exitCode: 3 },
        );
      }
      let stagingEntry;
      try {
        stagingEntry = lstatSync(staging);
      } catch {
        throw Object.assign(
          new Error(`cannot roll back: staging entry cannot be inspected ${staging}`),
          { exitCode: 3 },
        );
      }
      if (!stagingEntry.isFile() && !stagingEntry.isSymbolicLink()) {
        throw Object.assign(
          new Error(`cannot roll back: staging entry is not removable ${staging}`),
          { exitCode: 3 },
        );
      }
      this.journal(this.journalState(), { intent: 'pre-commit-rollback' });
      // Rename proves the staging entry can leave its claim path before K_m is
      // deleted. The marker lets resume complete a crash in this interval.
      this.beforeDurableWrite();
      renameSync(staging, rollbackStaging);
    }
    try {
      if (journaledSingleGrant) {
        this.deleteJournalStagedKeychain(this.provider);
      } else {
        this.deleteStagedKeychain(stagedAccounts);
      }
    } catch (error) {
      // Keep the ordinary retry surface when the Keychain delete is refused.
      if (this.claimPathPresent(rollbackStaging)) {
        this.beforeDurableWrite();
        renameSync(rollbackStaging, staging);
      }
      throw error;
    }
    this.unlinkIfExists(rollbackStaging);
    if (authKey !== undefined) this.removeCurrentCycleAuthBackup(authKey);
    this.journal('NATIVE', {
      intent: undefined,
      binding: undefined,
      identityProof: undefined,
      rehearseRefusal: undefined,
      adoptionBinding: undefined,
      sourceWitness: undefined,
      postOwnerAdmission: undefined,
      adoption: undefined,
      rolledBackAt: Date.now(),
      rolledBackFrom: 'pre-commit',
    });
    return this.status();
  }

  private assertPiStillHoldsLogin(authKey: string, staged: { coords: SingleGrantKeychainCoords; fingerprint: unknown }): void {
    const gap = piLoginGap(this.readSingleGrantAuth()[authKey]);
    if (gap === null) return;
    const item = this.readStageItem(staged.coords.service, staged.coords.account);
    if (item === undefined || !holdsStagedCopy(item, staged.fingerprint, this.kind)) return;
    throw this.piLoginMissing(authKey, gap, `the staged copy in ${staged.coords.service} (account ${staged.coords.account})`);
  }

  private piLoginMissing(authKey: string, gap: string, stagedCopy: string): Error {
    return refusalWithNext(
      `pi-login-missing: Pi's auth.json has no usable ${authKey} login (${gap}), so ${stagedCopy} is the only copy of that grant. Nothing was changed. Log in to Pi natively (pi --no-extensions, then /login), then roll back`,
      'rollback',
      { exitCode: 3, code: 'pi-login-missing' },
    );
  }

  private postCommitRollback(): MigrationStatus {
    if (this.kind === 'pool') this.assertPoolRollbackPreconditions();
    this.journal(this.journalState(), {
      intent: 'rollback',
    });
    this.afterStep?.('S1');
    return this.continueRollback();
  }

  private continueJournaledRollback(): MigrationStatus {
    if (this.kind === 'pool') this.assertPoolRollbackPreconditions();
    return this.continueRollback();
  }

  private continueRollback(): MigrationStatus {
    if (this.retainsNative()) {
      // Native was never moved (auth.json shadow-retained, or Keychain retained).
      if (this.kind === 'static-key') {
        // Delete both QLB coordinate generations before dropping ownership;
        // a non-not-found failure leaves the claim in place for a safe retry.
        this.deleteStaticKeychain();
        if (this.ownerEntryPresentAt(this.ownerMapPath)) {
          this.withOwnerMapLock(() => this.writeOwnerEntryLocked(false));
        }
        const legacy = this.legacySidecarPath();
        if (legacy) this.unlinkIfExists(legacy);
      } else {
        // S2 runs after S1's durable intent. It checks a live refresh lease
        // inside its fence transaction, then waits before the existing un-own
        // path. Once it records a decision, C4 resumes here without ranking
        // again; the decision is copied into S5's marker below.
        const journalAccount = this.singleGrantJournalAccount();
        const authKey = this.singleGrantAuthKey();
        this.decideAndFenceSingleGrantRollback(journalAccount, authKey);
        // S3 under the auth lock that rollback()/resume() hold. Guard (a): a
        // valid native entry (a newer login, or Pi's rotation) is kept and
        // nothing is written. Guard (b) restores the recorded source and
        // verifies it (or refuses native-entry-missing for kind:none); guard
        // (c) keeps an intentionally absent key absent; guard (d) refuses a
        // defined, non-placeholder, invalid entry. All of this precedes the
        // un-own below (OD-4).
        this.singleGrantNativeEntryWins(authKey);
        // Validate and check for a live refresh before un-owning, so a refusal
        // leaves the claim intact.
        this.refuseDuringRefresh(journalAccount.id);
        // S4a: atomic and idempotent, under the owner-map lock. rollback()/resume()
        // already hold Pi's auth.json lock, which is that lock when both files share
        // a directory; it is not re-entrant, so only a different one is taken here.
        // A v1 document at the map path has no v2 entry to remove; the owner-file
        // unlink below handles it, as before S4a.
        const unown = () => {
          try {
            this.writeOwnerEntryLocked(false);
          } catch (error: unknown) {
            if (!(error instanceof PiOwnerLegacyError)) throw error;
          }
        };
        this.withOwnerMapLockUnlessHeld(unown);
        this.afterStep?.('S4a');
        // S4b unlinks L and only this provider's v1 Oc; it never deletes the
        // shared v2 map. S4a's map write and every unlink must be durable
        // before S5's terminal marker.
        for (const path of this.unlinkSingleGrantLegacyOwnerFiles()) this.fsyncDirectory(path);
        // The un-own must survive power loss before S5 records the hand-back:
        // resume after S5 never revisits the owner claim.
        // rollback()/resume() already hold Pi's auth.json lock for the whole
        // single-grant path. S5 therefore reads A under that existing lock;
        // withPiAuthLock is not re-entrant.
        return this.recordSingleGrantHandbackAndCleanup(journalAccount, authKey);
      }
      this.unlinkIfExists(this.stagingPath());
      return this.finishRollbackJournal();
    }

    const native = this.poolFilePath;
    const retired = preQlbPath(native);

    // R4 — restore native from .pre-qlb while the owner file is STILL present.
    if (!existsSync(native) && existsSync(retired)) {
      this.beforeDurableWrite();
      renameSync(retired, native);
    }
    if (existsSync(native)) this.restoreAnthropicPoolExtension();

    // RC — restore any P7b8 Anthropic placeholder and only then unlink its
    // owner claim.
    if (existsSync(native)) {
      if (this.poolOwnsAuthState()) {
        this.withPoolAuthLockUnlessHeld(() => {
          this.restorePoolAnthropicAuthIfPlaceholder();
          this.removePoolOwnerEntry();
          this.unlinkIfExists(piAuthBackupPath(this.authJsonPath, 'anthropic'));
          this.unlinkIfExists(legacyPiAuthBackupPath(this.authJsonPath, 'anthropic'));
        });
      } else {
        this.removePoolOwnerEntry();
      }
      this.unlinkIfExists(this.stagingPath());
    } else {
      // Cannot yet drop the owner file — native is not restored. Leave it.
      return this.status();
    }

    return this.finishRollbackJournal();
  }

  private singleGrantJournalAccount(): {
    provider: string;
    id: string;
    label: string;
    keychain: SingleGrantKeychainCoords;
  } {
    const detail = parseDetail(this.store.getMigration(this.storeName)?.detail_json);
    const journalAccount = singleJournalAccount(detail.accounts);
    if (
      !isObjectRecord(journalAccount)
      || typeof journalAccount.provider !== 'string'
      || typeof journalAccount.id !== 'string'
      || typeof journalAccount.label !== 'string'
      || journalAccount.provider !== this.provider
    ) {
      throw new Error('single-grant hand-back has no valid journal account coordinates');
    }
    const keychain = this.provider === 'xai' || this.provider === 'kimi-coding'
      ? resolveSingleGrantKeychain(this.provider, journalAccount)
      : keychainCoords(journalAccount.provider, journalAccount.id, journalAccount.label);
    return { provider: journalAccount.provider, id: journalAccount.id, label: journalAccount.label, keychain };
  }

  private readSingleGrantRollbackKeychain(service: string, account: string): Grant | null {
    let raw: string;
    try {
      raw = this.keychain.getSync(service, account);
    } catch (error) {
      rethrowPinRefusal(error);
      if (isCredentialNotFound(error)) return null;
      throw Object.assign(new Error('keychain-unavailable', { cause: error }), { exitCode: 3 });
    }
    try {
      return parseGrant(raw);
    } catch {
      throw Object.assign(new Error('rollback-source-malformed'), { exitCode: 3 });
    }
  }

  /**
   * S2: rank outside the transaction, then atomically verify G and K_m, fence
   * them, and persist the full decision. Lease re-checks land in later rows.
   */
  private decideAndFenceSingleGrantRollback(
    journalAccount: { provider: string; id: string; label: string; keychain: SingleGrantKeychainCoords },
    authKey: string,
  ): void {
    const existing = parseDetail(this.store.getMigration(this.storeName)?.detail_json).rollbackDecision;
    if (existing !== undefined && existing !== null) return;

    class RetryS2 extends Error {}
    // Private control-flow signal: runImmediate rolls back before S2 sleeps.
    class LeaseWaitS2 extends Error {}
    const refreshInProgress = () => Object.assign(new Error('refresh-in-progress'), { exitCode: 3 });
    let leaseWaitStartedAt: number | undefined;
    let attempts = 0;
    while (attempts < 8) {
      const g0 = this.store.getGrantGeneration(journalAccount.id);
      if (g0 === null) throw new Error('single-grant rollback has no account generation');

      const keychainGrant = this.readSingleGrantRollbackKeychain(
        journalAccount.keychain.service,
        journalAccount.keychain.account,
      );
      const k0 = keychainGrant?.generation ?? -1;

      const backup = readPiAuthBackup(this.poolFilePath, authKey);
      const exactBackup = backup && existsSync(piAuthBackupPath(this.poolFilePath, authKey)) ? backup : null;
      const legacyBackup = backup && !exactBackup ? backup : null;
      let nativeEntry: unknown;
      let nativeEntryPresent = false;
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.poolFilePath, 'utf8'));
        if (isObjectRecord(parsed)) {
          nativeEntryPresent = Object.prototype.hasOwnProperty.call(parsed, authKey);
          nativeEntry = parsed[authKey];
        }
      } catch {
        // S2 only ranks the read-only native entry; later S3 owns its guards.
      }

      let ranked;
      try {
        ranked = rankSingleGrantSource({
          keychainGrant,
          storeGeneration: g0,
          commitGeneration: (() => {
            const value = parseDetail(this.store.getMigration(this.storeName)?.detail_json).commitGeneration;
            return typeof value === 'number' ? value : undefined;
          })(),
          exactBackup,
          legacyBackup,
          nativeEntryPresent,
          nativeEntry,
        });
      } catch (error) {
        if (error instanceof NoSingleGrantRestoreSourceError) {
          throw refusalWithNext(
            'no-restore-source: log in to Pi natively (pi --no-extensions, then /login with a subscription; an API key is not enough), then resume this migration',
            'resume',
            { exitCode: 3, code: 'no-restore-source' },
          );
        }
        throw error;
      }
      const decidedAt = this.now();
      const sourceBackup = ranked.kind === 'exact-backup'
        ? exactBackup
        : ranked.kind === 'legacy-backup'
          ? legacyBackup
          : null;
      const record = ranked.kind === 'keychain'
        ? restoreRecordFor({
          authPath: this.poolFilePath,
          key: authKey,
          decidedAt,
          filePresent: true,
          entryPresent: true,
          entry: this.piEntryFromGrant(ranked.grant, backup),
        })
        : ranked.kind === 'none'
          ? null
          // Design §2 S3: a backup kind's record is the normalised backup as
          // readPiAuthBackup returns it, with its own cycleId.
          : sourceBackup;
      const decision: Omit<RollbackDecision, 'fencedGeneration'> = {
        kind: ranked.kind,
        generation: ranked.kind === 'none' ? null : ranked.generation,
        fingerprint: ranked.kind === 'none' ? null : ranked.fingerprint,
        entryPresent: record?.entryPresent ?? nativeEntryPresent,
        sourceDigest: record ? canonicalDigest(record) : null,
        kd0: keychainDigest(keychainGrant),
        decidedAt,
      };
      this.afterStep?.('S2-reads');

      try {
        const fenced = this.transaction(() => {
          if (this.store.getGrantGeneration(journalAccount.id) !== g0) throw new RetryS2();
          const transactionKeychainGrant = this.readSingleGrantRollbackKeychain(
            journalAccount.keychain.service,
            journalAccount.keychain.account,
          );
          if (keychainDigest(transactionKeychainGrant) !== decision.kd0) throw new RetryS2();
          // S2 (iii): roll back, then wait outside the transaction for a live
          // lease. Expired leases are ignored, like acquireRefreshLease.
          const lease = this.store.getLease(refreshLeaseName(journalAccount.id));
          if (lease && lease.until > this.now()) throw new LeaseWaitS2();
          const fence = fencedGeneration(g0, k0);
          if (this.store.casGrantGeneration(journalAccount.id, g0, fence) !== 1) {
            throw new RetryS2();
          }
          this.journal(this.journalState(), {
            rollbackDecision: { ...decision, fencedGeneration: fence },
          });
          return fence;
        });
        if (fenced >= 0) {
          this.afterStep?.('S2');
          return;
        }
      } catch (error) {
        if (error instanceof LeaseWaitS2) {
          const waitedAt = this.now();
          if (leaseWaitStartedAt === undefined) leaseWaitStartedAt = waitedAt;
          if (waitedAt - leaseWaitStartedAt >= 30_000) throw refreshInProgress();
          // Pi treats auth.json.lock as stale after 10 s of an unchanged mtime.
          this.piAuthLockRefresh?.();
          this.sleepSync(100);
          this.piAuthLockRefresh?.();
          // Re-enter at the outside reads; lease waits do not spend RETRY attempts.
          continue;
        }
        if (error instanceof RetryS2) {
          attempts += 1;
          continue;
        }
        throw error;
      }
    }
    throw refreshInProgress();
  }

  private holdingPiAuthLock<T>(refresh: () => void, fn: () => T): T {
    this.piAuthLockRefresh = refresh;
    try { return this.holdingLock(refresh, fn); } finally { this.piAuthLockRefresh = undefined; }
  }

  private transaction<T>(fn: () => T): T {
    const writes = this.durableWrites;
    try {
      return this.store.runImmediate(fn);
    } catch (error) {
      this.durableWrites = writes;
      throw error;
    }
  }

  private holdingLock<T>(refresh: () => void, fn: () => T): T {
    this.heldLockRefreshes.push(refresh);
    try { return fn(); } finally { this.heldLockRefreshes.pop(); }
  }

  private beforeDurableWrite(): void {
    this.assertPathPlanHolds();
    try {
      for (const refresh of this.heldLockRefreshes) refresh();
    } catch (error) {
      if (isLockLost(error)) this.lostLock ??= error;
      throw error;
    }
    this.durableWrites += 1;
  }

  private stopOnLostLock<T>(command: MigrateNextStep, run: () => T): T {
    const writesBefore = this.durableWrites;
    this.lostLock = undefined;
    try {
      return run();
    } catch (error) {
      const lost = this.lostLock ?? (isLockLost(error) ? error : undefined);
      if (lost === undefined) throw error;
      throw lockLostRefusal(command, this.durableWrites > writesBefore, lost);
    }
  }

  private unlinkIfExists(path: string): void {
    if (!claimPathPresent(path)) return;
    this.beforeDurableWrite();
    rmSync(path);
  }

  private writeOwnerEntryLocked(owned: boolean): void {
    this.beforeDurableWrite();
    writePiOwnerEntry(this.ownerMapPath, this.ownerProvider(), owned);
  }

  /** S3 guards: retain a valid native entry; otherwise restore the recorded non-none source under the held auth lock. */
  private singleGrantNativeEntryWins(authKey: string): boolean {
    let auth: Record<string, unknown>;
    try {
      auth = this.readSingleGrantAuth();
    } catch {
      // An unreadable or non-object auth.json retains main's existing path.
      return false;
    }

    const entryPresent = Object.prototype.hasOwnProperty.call(auth, authKey);
    const entry = auth[authKey];
    if (entryPresent && this.isValidSingleGrantRestoreEntry(entry, true)) return true;

    const recordedDecision = parseDetail(this.store.getMigration(this.storeName)?.detail_json).rollbackDecision;
    const decision = isObjectRecord(recordedDecision) ? recordedDecision as unknown as RollbackDecision : null;
    // Guard (b): preserve the fenced decision; do not rank again when Pi's
    // formerly valid entry disappears or becomes the P7a placeholder.
    // S2 ranks kind:none only when A was valid, so kind:none itself proves A was
    // present; that also covers decisions recorded before entryPresent was kept.
    if (isPiPlaceholder(entry) || (!entryPresent && (decision?.kind === 'none' || decision?.entryPresent))) {
      if (decision?.kind === 'none') {
        throw Object.assign(new Error('native-entry-missing'), { exitCode: 3 });
      }
      this.restoreRecordedSingleGrantEntry(authKey, decision);
      return true;
    }
    // Guard (c): a recorded absent source is already satisfied and must never
    // resurrect the key on a retry.
    if (!entryPresent && decision?.entryPresent === false) return true;

    // Guard (d): a defined, non-placeholder, invalid entry is never replaced.
    throw Object.assign(new Error('native-entry-invalid'), { exitCode: 3 });
  }

  private restoreRecordedSingleGrantEntry(authKey: string, decision: RollbackDecision | null): void {
    if (!decision || decision.kind === 'none') {
      throw Object.assign(new Error('native-entry-missing'), { exitCode: 3 });
    }

    // Design §2 S3 Materialise: any difference from what S2 recorded,
    // including a source that is now absent or unreadable, is tampering.
    const tampered = () => Object.assign(new Error('rollback-source-tampered'), { exitCode: 3 });
    const readRecordedBackup = (): PiAuthBackup | null => {
      try {
        return readPiAuthBackup(this.poolFilePath, authKey);
      } catch {
        throw tampered();
      }
    };
    let record: PiAuthBackup | null;
    if (decision.kind === 'keychain') {
      const journalAccount = this.singleGrantJournalAccount();
      const grant = this.readSingleGrantRollbackKeychain(
        journalAccount.keychain.service,
        journalAccount.keychain.account,
      );
      if (!grant || keychainDigest(grant) !== decision.kd0) throw tampered();
      record = restoreRecordFor({
        authPath: this.poolFilePath,
        key: authKey,
        decidedAt: decision.decidedAt,
        filePresent: true,
        entryPresent: true,
        entry: this.piEntryFromGrant(grant, readRecordedBackup()),
      });
    } else {
      record = readRecordedBackup();
    }
    if (!record || canonicalDigest(record) !== decision.sourceDigest) throw tampered();

    // Check the source before writing: a retry's guard (a) must never find an
    // entry here that the strict verify below would have rejected.
    if (record.entryPresent && !isValidEntry(record.entry)) {
      throw Object.assign(new Error('rollback-source-malformed'), { exitCode: 3 });
    }
    this.beforeDurableWrite();
    this.restoreSingleGrantPiAuthEntry(authKey, record);
    const restored = this.readSingleGrantAuth();
    const restoredPresent = Object.prototype.hasOwnProperty.call(restored, authKey);
    const restoredEntry = restored[authKey];
    if (
      restoredPresent !== record.entryPresent
      || (record.entryPresent && (!isDeepStrictEqual(restoredEntry, record.entry) || !isValidEntry(restoredEntry)))
    ) {
      throw Object.assign(new Error('restore verification failed'), { exitCode: 3 });
    }
  }

  /** Test seam; callers already hold withPiAuthLock, which is deliberately not re-entrant. */
  private restoreSingleGrantPiAuthEntry(authKey: string, record: PiAuthBackup): unknown {
    return restorePiAuthEntryLocked(this.poolFilePath, authKey, record);
  }

  private isValidSingleGrantRestoreEntry(entry: unknown, entryPresent: boolean): boolean {
    if (!entryPresent) return true;
    return isObjectRecord(entry)
      && !isPiPlaceholder(entry)
      && typeof entry.refresh === 'string'
      && entry.refresh.length > 0;
  }

  private readSingleGrantAuth(): Record<string, unknown> {
    // A directory at auth.json is treated as an unwritable absent file so a
    // later restore (row 37) fails before ownership can be released.
    if (!existsSync(this.poolFilePath) || !statSync(this.poolFilePath).isFile()) return {};
    const parsed: unknown = JSON.parse(readFileSync(this.poolFilePath, 'utf8'));
    if (!isObjectRecord(parsed)) throw new Error('auth.json is not a JSON object');
    return parsed;
  }

  /** Pi's entry for a Keychain grant, keeping the backup entry's other fields (design §2 S3). */
  private piEntryFromGrant(grant: Grant, backup: PiAuthBackup | null): Record<string, unknown> {
    const previous = isObjectRecord(backup?.entry) ? backup.entry : {};
    const type = typeof grant.extra?.type === 'string'
      ? grant.extra.type
      : typeof previous.type === 'string' ? previous.type : 'oauth';
    const accountId = grant.extra?.accountId;
    return {
      ...previous,
      type,
      access: grant.access,
      refresh: grant.refresh,
      expires: grant.expires,
      ...(typeof accountId === 'string' ? { accountId } : {}),
    };
  }

  /**
   * S5's existing post-fence check for a live refresh lease. S2 now checks
   * its lease in the fence transaction and waits in a bounded loop before
   * fencing.
   */
  private refuseDuringRefresh(accountId: string): void {
    const lease = this.store.getLease(refreshLeaseName(accountId));
    if (lease && lease.until > this.now()) throw new Error('refresh-in-progress');
  }

  /** S5, followed by the existing C3 path (S6 → S7). Caller holds Pi's auth lock. */
  private recordSingleGrantHandbackAndCleanup(
    journalAccount: { provider: string; id: string; label: string; keychain: SingleGrantKeychainCoords },
    authKey: string,
  ): MigrationStatus {
    let piEntry: unknown = null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.poolFilePath, 'utf8'));
      if (isObjectRecord(parsed)) piEntry = parsed[authKey];
    } catch {
      // An unreadable or malformed Pi entry is invalid for the S5 verdict.
      piEntry = null;
    }

    const coords = journalAccount.keychain;
    let kmRead: unknown = null;
    try {
      const raw = this.keychain.getSync(coords.service, coords.account);
      try {
        kmRead = JSON.parse(raw);
      } catch {
        // S5 treats a malformed payload as a non-match, never as delete.
        kmRead = null;
      }
    } catch (error) {
      rethrowPinRefusal(error);
      if (!isCredentialNotFound(error)) {
        // The pre-existing rollback intent remains durable because S5 has not
        // written its terminal row yet.
        throw new Error('keychain-unavailable', { cause: error });
      }
    }

    // A refresh that took its lease after the pre-unlink check may still be
    // live around the K_m read above.
    this.refuseDuringRefresh(journalAccount.id);

    const verdict = handbackVerdict(kmRead, piEntry);
    const recordedDecision = parseDetail(this.store.getMigration(this.storeName)?.detail_json).rollbackDecision;
    const decision = isObjectRecord(recordedDecision) ? recordedDecision as unknown as RollbackDecision : null;
    const handback = {
      phase: 'cleanup-pending' as const,
      keychainDisposition: verdict.keychainDisposition,
      piFingerprint: verdict.piFingerprint,
      decision,
      fencedGeneration: decision?.fencedGeneration ?? null,
      rolledBackAt: Date.now(),
    };
    // This is S5's sole durable write. Its full marker shape is complete from
    // the first write, before the C3 cleanup can delete any artifacts.
    this.journal('NATIVE', {
      intent: undefined,
      rollbackDecision: undefined,
      commitGeneration: undefined,
      handback,
    });
    this.afterStep?.('S5');
    return this.finishCleanupPendingHandback(handback);
  }

  /** RH1 + RH2 */
  private finishRollbackJournal(): MigrationStatus {
    if (this.kind !== 'static-key' && this.poolFilePath) {
      this.unlinkIfExists(sidecarPath(this.poolFilePath));
      this.unlinkIfExists(preQlbPath(this.poolFilePath));
    }
    this.journal('VALIDATED', {
      intent: undefined,
      commitGeneration: undefined,
      commitStarted: undefined,
      poolV2PublicationStarted: undefined,
      rollbackDecision: undefined,
      sourceWitness: undefined,
      postOwnerAdmission: undefined,
      adoption: undefined,
      identityProof: undefined,
      adoptionBinding: undefined,
      customOwnerDocumentLeft: undefined,
      rolledBackAt: Date.now(),
      rolledBackFrom: 'post-commit',
    });
    return this.status();
  }
}

export function createSingleGrantMigration(
  store: Store,
  keychain: KeychainBackend,
  provider: SingleGrantProvider,
  authJsonPath: string,
  ownerFilePath: string,
  keyName: string = provider,
  config: Omit<MigrationConfig, 'kind' | 'provider' | 'authJsonKey'> = {},
): Migration {
  return new Migration(
    store,
    keychain,
    authJsonPath,
    ownerFilePath,
    migrationStoreNameFor(provider),
    { ...config, kind: 'single-grant', provider, authJsonKey: keyName },
  );
}

/**
 * OpenRouter (and future static-key providers): no auth.json, no OAuth Grant.
 * `readNativeKey` is required so tests inject a fake and never touch the real
 * `pi-openrouter` Keychain service. The CLI passes `readOpenRouterNativeKey`.
 */
export function createStaticKeyMigration(
  store: Store,
  keychain: KeychainBackend,
  provider: StaticKeyProvider,
  ownerFilePath: string,
  readNativeKey: () => string,
  config: Pick<MigrationConfig, 'pathPlan'> = {},
): Migration {
  return new Migration(
    store,
    keychain,
    '',
    ownerFilePath,
    migrationStoreNameFor(provider),
    { ...config, kind: 'static-key', provider, readNativeKey },
  );
}
