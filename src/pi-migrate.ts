// Pi single-provider credential migration (S28, S49, S58, S63).
// Credential bytes live only in the Keychain and the 0600 baseline file.

import { createHash, randomUUID } from 'node:crypto';
import { rethrowPinRefusal } from './credential-pin';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import { atomicWriteText, fsyncDirSync, publishTarget } from './fsutil';
import { parseCredentialBlob } from './anthropic-oauth';
import { ADAPTER_ACCOUNT_IDS } from './migration';
import { isCredentialNotFound } from './credential-backends';
import { isNativeOpenRouterKeyNotFound, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from './keychain';
import { qlbHomeDir } from './home';
import { isValidEntry } from './pi-handback-source';
import { isPiPlaceholder, piPlaceholder } from './pi-placeholder';
import { genericHoldsSharedItem, keptCopyStashService, resolveSingleGrantKeychain, sharedSingleGrantCoords, singleJournalAccount } from './single-grant-ownership';
import type { Store } from './store';

export const PI_SINGLE_PROVIDERS = ['xai', 'kimi-coding', 'openrouter'] as const;
export type PiSingleProvider = (typeof PI_SINGLE_PROVIDERS)[number];
export const PI_MIGRATE_PROVIDERS = [...PI_SINGLE_PROVIDERS, 'openai-codex', 'anthropic'] as const;
export type PiMigrateProvider = (typeof PI_MIGRATE_PROVIDERS)[number];
export const ENABLED_PI_MIGRATE_PROVIDERS: ReadonlySet<PiMigrateProvider> = new Set(PI_SINGLE_PROVIDERS);
type OAuthProvider = Exclude<PiMigrateProvider, 'openrouter'>;
const JOURNAL_PHASES = ['started', 'baseline', 'credential-saved', 'consumption-recorded', 'pool-moved', 'publishing', 'published', 'committed'] as const;
type JournalPhase = (typeof JOURNAL_PHASES)[number];
type CrashPoint = 'baseline' | 'credential-saved' | 'placeholder' | 'publishing' | 'owner-entry' | 'before-committed' | 'not-applicable' | 'phase-dropped' | 'consumption-recorded' | 'pool-moved' | 'migrated-at' | 'baseline-consumed-by' | 'journal-cleared' | 'state-cleared' | 'entry-restored' | 'pool-rewritten' | 'rows-deleted' | 'pool-dir-restored';

export interface PiMigratePaths { authJsonPath: string; ownerPath: string; journalPath: string; baselineDir: string; poolFilePath: string; poolLockDir: string; extensionsDir: string; disabledExtensionsDir: string; }
export interface AuthLockTiming { staleMs?: number; retries?: number; retryMs?: number; now?: () => number; }
type PiAuthLocks = <T>(path: string, fn: (refresh: () => void, target: string) => T) => T;
export interface PiMigrateDeps {
  keychain: Pick<KeychainBackend, 'getSync' | 'setSync' | 'deleteSync'>;
  store?: Pick<Store, 'getMigration' | 'getConfig' | 'setConfig' | 'recordLineage' | 'upsertAccount' | 'getAccount' | 'setAccountStatus' | 'listAnthropicSlotLineageChains' | 'replacePiExportTargets' | 'listPiExportTargets' | 'getActiveLogin'>;
  enabledProviders?: ReadonlySet<PiMigrateProvider>;
  readNativeOpenRouterKey?: () => string;
  withAuthLock?: <T>(path: string, fn: (refresh: () => void) => T) => T;
  authLockTiming?: AuthLockTiming;
  afterWrite?: (point: CrashPoint) => void;
  checkWritablePath?: (path: string) => void;
}
export interface PiMigrateResult { provider: PiMigrateProvider; state: 'migrated' | 'not-applicable'; resumed: boolean; wouldWrite: string[]; reason?: 'no-pi-credential'; warnings?: string[]; }
interface Journal { provider: PiMigrateProvider; phase: JournalPhase; ownerPid: number; updatedAt: number; priorBaselineConsumedBy?: string; }
type JsonObject = Record<string, unknown>;

function isPiSingleProvider(value: string): value is PiSingleProvider { return (PI_SINGLE_PROVIDERS as readonly string[]).includes(value); }
function isProvider(value: string): value is PiMigrateProvider { return (PI_MIGRATE_PROVIDERS as readonly string[]).includes(value); }
export function assertPiMigrateProvider(value: string): asserts value is PiMigrateProvider { if (!isProvider(value)) throw new Error('provider must be xai, kimi-coding, openrouter, openai-codex, or anthropic'); }
function isNoImportProvider(provider: PiMigrateProvider): provider is 'openai-codex' | 'anthropic' { return provider === 'openai-codex' || provider === 'anthropic'; }
function refusal(code: string, detail?: string): Error { return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, exitCode: 3 }); }
function assertEnabledProvider(provider: PiMigrateProvider, enabled: ReadonlySet<PiMigrateProvider>): void {
  if (!enabled.has(provider)) throw refusal('provider-not-enabled');
}
function assertProviderImplemented(provider: PiMigrateProvider): void {
  // Anthropic remains gated until its no-import path lands. OpenAI Codex is
  // Anthropic migrate remains gated until P7-6; its rollback is available
  // behind the enabledProviders test seam from P7-5.
  if (!isPiSingleProvider(provider) && provider !== 'openai-codex') throw refusal('provider-not-enabled');
}
function assertRollbackProviderImplemented(provider: PiMigrateProvider): void {
  if (!isPiSingleProvider(provider) && provider !== 'openai-codex' && provider !== 'anthropic') throw refusal('provider-not-enabled');
}
function requireStore(provider: PiMigrateProvider, deps: PiMigrateDeps): void { if (isNoImportProvider(provider) && !deps.store) throw refusal('store-required'); }

/** authJsonPath may be overridden; QLB state always stays below qlbHome. */
export function defaultPiMigratePaths(home: string = qlbHomeDir(), authJsonPath = join(home, '.pi', 'agent', 'auth.json'), poolFilePath = join(dirname(authJsonPath), 'anthropic-pool.json')): PiMigratePaths {
  const extensionsDir = join(dirname(authJsonPath), 'extensions');
  return {
    authJsonPath,
    ownerPath: join(dirname(authJsonPath), 'qlb-owner.json'),
    journalPath: join(home, '.qlb', 'journal'),
    baselineDir: join(home, '.qlb', 'backups', 'pi-auth'),
    poolFilePath,
    poolLockDir: join(dirname(poolFilePath), 'anthropic-pool.pool.lock'),
    extensionsDir,
    disabledExtensionsDir: join(dirname(extensionsDir), 'extensions-disabled-by-qlb'),
  };
}
function asObject(value: unknown, message: string): JsonObject { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message); return value as JsonObject; }
function readAuth(path: string): JsonObject { return existsSync(path) ? asObject(JSON.parse(readFileSync(path, 'utf8')), 'Pi auth.json is not an object') : {}; }
export class PiOwnerLegacyError extends Error {
  readonly code = 'owner-file-legacy-v1';
  readonly exitCode = 3;
  private constructor(detail: string) {
    super(`owner-file-legacy-v1: ${detail}`);
    this.name = 'PiOwnerLegacyError';
  }

  static whereV2Expected(): PiOwnerLegacyError {
    return new PiOwnerLegacyError('the Pi owner file is a pre-v2 QLB owner document; roll back the Anthropic pool migration that wrote it, then retry');
  }

  static claimingOthers(otherProviders: readonly string[]): PiOwnerLegacyError {
    return new PiOwnerLegacyError(`legacy owner document also claims ${otherProviders.join(', ')}; remove the other providers' entries before retrying`);
  }

  static namingNoProvider(path: string): PiOwnerLegacyError {
    return new PiOwnerLegacyError(`${path} has an entry that names no provider; fix or remove that entry, then run the same command again`);
  }
}
export type LegacyOwnerAccounts =
  | { readonly kind: 'v1'; readonly providers: readonly string[] }
  | { readonly kind: 'not-v1' }
  | { readonly kind: 'names-no-provider' };

export function legacyOwnerAccounts(owner: JsonObject): LegacyOwnerAccounts {
  if (owner.owner !== 'qlb' || !Array.isArray(owner.accounts)) return { kind: 'not-v1' };
  const providers: string[] = [];
  for (const account of owner.accounts) {
    const provider: unknown = account && typeof account === 'object' && !Array.isArray(account) ? (account as JsonObject).provider : undefined;
    if (typeof provider !== 'string') return { kind: 'names-no-provider' };
    providers.push(provider);
  }
  return { kind: 'v1', providers };
}
/** Read only the canonical v2 provider map; v1 documents must be converted by the Anthropic path. */
export function readPiOwnerProviders(path: string): JsonObject {
  if (!lstatPresent(path)) return {};
  const owner = asObject(JSON.parse(readFileSync(path, 'utf8')), 'Pi owner file is not an object');
  if (Object.prototype.hasOwnProperty.call(owner, 'providers') && owner.providers && typeof owner.providers === 'object' && !Array.isArray(owner.providers)) return owner.providers as JsonObject;
  if (!Object.prototype.hasOwnProperty.call(owner, 'providers') && (Object.prototype.hasOwnProperty.call(owner, 'owner') || Object.prototype.hasOwnProperty.call(owner, 'accounts'))) throw PiOwnerLegacyError.whereV2Expected();
  throw new Error('Pi owner file is malformed');
}
/** Whether a v1 owner record claims this provider. */
export function hasLegacyPiOwnerEntry(path: string, provider: string): boolean {
  if (!lstatPresent(path)) return false;
  const owner = asObject(JSON.parse(readFileSync(path, 'utf8')), 'Pi owner file is not an object');
  return !Object.prototype.hasOwnProperty.call(owner, 'providers') && owner.owner === 'qlb' && Array.isArray(owner.accounts) && owner.accounts.some((account) =>
    !!account && typeof account === 'object' && !Array.isArray(account) && (account as JsonObject).provider === provider,
  );
}
export interface WritePiOwnerEntryOptions {
  /** P7b8 Anthropic conversion only: replace a legacy v1 owner document. */
  replaceLegacyDocument?: boolean;
  /** The v1 document being converted when it is not at the canonical map path. */
  legacyDocumentPath?: string;
  /** Test seam after the v2 write and immediately before revalidating the v1 unlink. */
  beforeLegacyUnlink?: () => void;
}

export function ownerFileUnreadableAdvice(path: string): string {
  return `owner-file-unreadable: QLB cannot read ${path} as an owner document; fix or remove it`;
}

export function ownerFileUnreadableError(path: string, cause?: unknown): Error {
  return Object.assign(new Error(`${ownerFileUnreadableAdvice(path)}, then run the same command again`, { cause }), { code: 'owner-file-unreadable', exitCode: 3 });
}

function legacyDocumentChangedDuringConversion(): Error {
  return Object.assign(refusal('owner-file-orphan', 'legacy owner document changed during conversion; roll back'), { next: 'rollback' });
}

function assertLegacyDocumentClaimsOnly(path: string, provider: string, v2: 'unwritten' | 'written'): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    if (v2 === 'written' && cause instanceof SyntaxError) throw legacyDocumentChangedDuringConversion();
    throw ownerFileUnreadableError(path, cause);
  }
  const owner = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonObject : null;
  if (owner && Object.prototype.hasOwnProperty.call(owner, 'providers')) throw legacyDocumentChangedDuringConversion();
  const accounts: LegacyOwnerAccounts = owner ? legacyOwnerAccounts(owner) : { kind: 'not-v1' };
  if (accounts.kind !== 'v1' && v2 === 'written') throw legacyDocumentChangedDuringConversion();
  if (accounts.kind === 'names-no-provider') throw PiOwnerLegacyError.namingNoProvider(path);
  if (accounts.kind === 'not-v1') throw ownerFileUnreadableError(path);
  const others = [...new Set(accounts.providers.filter((name) => name !== provider))];
  if (others.length > 0) throw PiOwnerLegacyError.claimingOthers(others);
}

/** Atomic, caller-lock-protected mutation of the canonical v2 owner map. */
export function writePiOwnerEntry(
  path: string,
  provider: string,
  owned: boolean,
  options: WritePiOwnerEntryOptions = {},
): void {
  const legacyPath = options.legacyDocumentPath ?? path;
  if (options.replaceLegacyDocument && lstatPresent(legacyPath)) {
    assertLegacyDocumentClaimsOnly(legacyPath, provider, 'unwritten');
  }
  let current: JsonObject;
  try {
    current = readPiOwnerProviders(path);
  } catch (error) {
    if (!(error instanceof PiOwnerLegacyError) || !options.replaceLegacyDocument) throw error;
    assertLegacyDocumentClaimsOnly(path, provider, 'unwritten');
    current = {};
  }
  const providers = { ...current };
  if (owned) providers[provider] = { mode: 'qlb', since: Date.now() };
  else delete providers[provider];
  if (Object.keys(providers).length === 0) { if (lstatPresent(path)) unlinkSync(path); return; }
  writeJson(path, { providers });
  if (options.replaceLegacyDocument && resolve(legacyPath) !== resolve(path) && lstatPresent(legacyPath)) {
    options.beforeLegacyUnlink?.();
    // The custom document may be outside the canonical-map lock. Re-read it
    // under the caller's auth lock so a concurrently published shared v2 map
    // is never mistaken for the v1 document selected before locking.
    assertLegacyDocumentClaimsOnly(legacyPath, provider, 'written');
    // Accepted stable-namespace limit: Node has no descriptor-relative unlinkat.
    unlinkSync(legacyPath);
  }
}
function writeJson(path: string, value: unknown): void { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); atomicWriteText(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); }
function writePiAuth(path: string, auth: JsonObject): void { atomicWriteText(path, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600, followSymlinks: false, reportEveryFailure: true, syncDirectory: fsyncDirSync }); }
function resyncPiAuth(paths: PiMigratePaths): void { fsyncDirSync(dirname(paths.authJsonPath)); }
function writeJournal(path: string, journal: Journal, refresh?: () => void): void { refresh?.(); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); atomicWriteText(path, `${JSON.stringify(journal)}\n`, { mode: 0o600 }); }
function journalPath(paths: PiMigratePaths, provider: PiMigrateProvider): string { return join(paths.journalPath, `pi-migrate-${provider}.json`); }
function baselinePath(paths: PiMigratePaths, provider: PiMigrateProvider): string { return join(paths.baselineDir, `${provider}.json`); }
function readJournal(paths: PiMigratePaths, provider: PiMigrateProvider): Journal | null {
  const path = journalPath(paths, provider); if (!existsSync(path)) return null;
  const parsed = asObject(JSON.parse(readFileSync(path, 'utf8')), 'Pi migration journal is malformed');
  if (parsed.provider !== provider || typeof parsed.phase !== 'string' || !JOURNAL_PHASES.includes(parsed.phase as JournalPhase) || (Object.prototype.hasOwnProperty.call(parsed, 'priorBaselineConsumedBy') && typeof parsed.priorBaselineConsumedBy !== 'string')) throw new Error('Pi migration journal is malformed');
  return { provider, phase: parsed.phase as JournalPhase, ownerPid: Number(parsed.ownerPid) || 0, updatedAt: Number(parsed.updatedAt) || 0, ...(typeof parsed.priorBaselineConsumedBy === 'string' ? { priorBaselineConsumedBy: parsed.priorBaselineConsumedBy } : {}) };
}
function placeholderBaselineError(provider: PiMigrateProvider): Error { return new Error(`Pi ${provider} baseline would be a placeholder; run qlb pi rollback or restore auth.json`); }
function phaseAtLeast(actual: JournalPhase, expected: JournalPhase): boolean { return JOURNAL_PHASES.indexOf(actual) >= JOURNAL_PHASES.indexOf(expected); }
function updatePhase(paths: PiMigratePaths, provider: PiMigrateProvider, phase: JournalPhase, refresh?: () => void, fields?: Pick<Journal, 'priorBaselineConsumedBy'>): void {
  const current = readJournal(paths, provider);
  writeJournal(journalPath(paths, provider), { provider, phase, ownerPid: process.pid, updatedAt: Date.now(), ...(current?.priorBaselineConsumedBy !== undefined ? { priorBaselineConsumedBy: current.priorBaselineConsumedBy } : {}), ...fields }, refresh);
}
function fingerprint(value: string): string { return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`; }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as JsonObject;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function managedService(provider: PiMigrateProvider): string { return qlbKeychainService(provider, 'default'); }
function parseOAuth(entry: unknown, provider: OAuthProvider): JsonObject { const credential = asObject(entry, `Pi auth.json has no ${provider} credential`); if (typeof credential.access !== 'string' || !credential.access || typeof credential.refresh !== 'string' || !credential.refresh || typeof credential.expires !== 'number' || !Number.isFinite(credential.expires)) throw new Error(`Pi auth.json ${provider} credential is invalid`); return credential; }

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function lockedError(): Error { return Object.assign(new Error('pi-auth-locked'), { code: 'pi-auth-locked', name: 'PiAuthLockedError' }); }
function lockLostError(detail = '', cause?: Error): Error { return Object.assign(new Error(`pi-auth-lock-lost: another run took the auth.json lock over${detail}`, cause ? { cause } : undefined), { code: 'pi-auth-lock-lost', name: 'PiAuthLockLostError' }); }
/**
 * P7a-r-Q2: run fn under the auth lock; a lost lock exits 3 before the run's first write and 1 once a write may have landed.
 * Every write is preceded by a passing refresh(), so "a refresh passed" over-reports writes, never under-reports them.
 */
export function underAuthLock<T>(lock: PiAuthLocks, authPath: string, fn: (refresh: () => void, target: string) => T): T {
  let wrote = false;
  try {
    return lock(authPath, (refresh, target) => fn(() => { refresh(); wrote = true; }, target));
  } catch (error) {
    if ((error as { code?: unknown }).code === 'pi-auth-lock-lost') Object.assign(error as object, { exitCode: wrote ? 1 : 3 });
    throw error;
  }
}
export const PI_AUTH_LOCK_STALE_MS = 30_000;
interface AuthLockOwner { pid: number; nonce: string; }
const LEGACY_LOCK_OWNER = 'qlb-lock-owner.json';
function ownerRecordName(owner: AuthLockOwner): string { return `qlb-lock-owner.${owner.pid}.${owner.nonce}`; }
function lockRecords(lock: string): string[] | null {
  try { return readdirSync(lock).filter((name) => name.startsWith('qlb-lock-owner.')); } catch { return null; }
}
function recordOwner(lock: string, name: string): AuthLockOwner | null {
  const named = /^qlb-lock-owner\.(\d+)\.(.+)$/.exec(name);
  if (named) return Number(named[1]) > 0 ? { pid: Number(named[1]), nonce: named[2] } : null;
  if (name !== LEGACY_LOCK_OWNER) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(lock, name), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { pid, nonce } = parsed as { pid?: unknown; nonce?: unknown };
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof nonce === 'string' && nonce.length > 0 ? { pid, nonce } : null;
  } catch { return null; }
}
function ownsSoleRecord(lock: string, owner: AuthLockOwner): boolean {
  const records = lockRecords(lock);
  return records?.length === 1 && records[0] === ownerRecordName(owner);
}
function ownerIsDead(owner: AuthLockOwner): boolean {
  try { process.kill(owner.pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}
type LockDirectory = Pick<Stats, 'dev' | 'ino' | 'birthtimeMs'>;
function lockDirectory(lock: string): Stats | null {
  try { return statSync(lock); } catch { return null; }
}
function sameLockDirectory(left: LockDirectory, right: LockDirectory | null): boolean {
  return right !== null && left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}
function claimableLock(lock: string, staleMs: number, now: () => number): { records: string[]; directory: LockDirectory } | undefined {
  const records = lockRecords(lock);
  if (records === null) return undefined;
  const directory = lockDirectory(lock);
  const threshold = records.length === 0 ? Math.max(staleMs, PI_AUTH_LOCK_STALE_MS) : staleMs;
  if (directory === null || now() - directory.mtimeMs <= threshold) return undefined;
  const liveOwner = records.some((name) => {
    const owner = recordOwner(lock, name);
    return owner !== null && !ownerIsDead(owner);
  });
  return liveOwner ? undefined : { records, directory };
}
function dropRecord(lock: string, owner: AuthLockOwner): boolean {
  try { unlinkSync(join(lock, ownerRecordName(owner))); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function releaseLock(lock: string, owner: AuthLockOwner): void {
  if (!dropRecord(lock, owner)) return;
  try { rmdirSync(lock); } catch (error) {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}
function claimLockDirectory(lock: string, staleMs: number, now: () => number): LockDirectory | null {
  try {
    mkdirSync(lock, { recursive: false, mode: 0o700 });
    return lockDirectory(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const claimable = claimableLock(lock, staleMs, now);
  if (claimable === undefined) return null;
  for (const name of claimable.records) {
    try { unlinkSync(join(lock, name)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  return claimable.directory;
}
function tryAcquireLock(lock: string, owner: AuthLockOwner, staleMs: number, now: () => number): boolean {
  const claimed = claimLockDirectory(lock, staleMs, now);
  if (claimed === null) return false;
  try { writeFileSync(join(lock, ownerRecordName(owner)), '', { flag: 'wx', mode: 0o600 }); } catch (error) {
    if (['ENOENT', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  if (!sameLockDirectory(claimed, lockDirectory(lock))) {
    dropRecord(lock, owner);
    return false;
  }
  if (ownsSoleRecord(lock, owner)) return true;
  releaseLock(lock, owner);
  return false;
}
export function withPiAuthLock<T>(authPath: string, fn: (refresh: () => void) => T, timing: AuthLockTiming = {}): T {
  const lock = `${authPath}.lock`; const staleMs = timing.staleMs ?? 10_000; const retries = timing.retries ?? 20; const retryMs = timing.retryMs ?? 250; const now = timing.now ?? Date.now;
  const owner: AuthLockOwner = { pid: process.pid, nonce: randomUUID() };
  for (let attempt = 0; !tryAcquireLock(lock, owner, staleMs, now); attempt += 1) {
    if (attempt >= retries) throw lockedError();
    sleepSync(retryMs);
  }
  const record = join(lock, ownerRecordName(owner));
  const refresh = () => {
    if (!existsSync(record)) throw lockLostError();
    try { utimesSync(lock, new Date(now()), new Date(now())); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw lockLostError();
      throw error;
    }
    if (!existsSync(record)) throw lockLostError();
  };
  try { refresh(); return fn(refresh); } finally { releaseLock(lock, owner); }
}

export const PI_AUTH_SYMLINK_CHAIN = 'auth-json-symlink-chain';

/** Pi locks only the link and its final target, so a link in between could change under both locks. */
function singleHopTarget(path: string): string {
  const target = publishTarget(path);
  if (target !== path && lstatSync(resolve(dirname(path), readlinkSync(path)), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw refusal(PI_AUTH_SYMLINK_CHAIN, `${path} leads to its file through more than one link; point Pi's auth.json directly at the real file`);
  }
  return target;
}

/** Pi before 1.5.1 locks the auth.json path and later versions lock its link target, so a symlinked file needs both. */
export function withPiAuthLocks<T>({ path, target: given }: { path: string; target?: string }, fn: (refresh: () => void, target: string) => T, timing: AuthLockTiming = {}): T {
  return withPiAuthLock(path, (refreshLink) => {
    const resolved = singleHopTarget(path);
    const target = given ?? resolved;
    return target === path
      ? fn(refreshLink, target)
      : withPiAuthLock(target, (refreshTarget) => fn(() => { refreshLink(); refreshTarget(); }, target), timing);
  }, timing);
}

function writesPiAuth(provider: PiMigrateProvider): boolean { return provider !== 'openrouter'; }

function assertPiReads(link: string, provider: PiMigrateProvider, sees: (entry: unknown) => boolean): void {
  const entry = readAuth(link)[provider];
  if (sees(entry)) return;
  const reads = entry === undefined ? 'no entry' : isPiPlaceholder(entry) ? 'the QLB placeholder' : 'a credential QLB did not write';
  throw refusal('auth-json-changed', `Pi reads ${reads} for ${provider} through ${link}, so a link changed after QLB wrote it. QLB kept its Keychain item and left the migration state as it was. Point auth.json directly at the real file, then run qlb pi rollback ${provider}`);
}
function readsAs(expected: unknown): (entry: unknown) => boolean { return (entry) => canonicalJson(entry) === canonicalJson(expected); }

function underPiAuthLocks<T>(provider: PiMigrateProvider, paths: PiMigratePaths, deps: PiMigrateDeps, fn: (refresh: () => void, paths: PiMigratePaths) => T): T {
  const seam = deps.withAuthLock;
  const lock: PiAuthLocks = seam
    ? (path, run) => seam(path, (refresh) => run(refresh, writesPiAuth(provider) ? singleHopTarget(path) : path))
    : writesPiAuth(provider)
      ? (path, run) => withPiAuthLocks({ path }, run, deps.authLockTiming)
      : (path, run) => withPiAuthLock(path, (refresh) => run(refresh, path), deps.authLockTiming);
  return underAuthLock(lock, paths.authJsonPath, (refresh, target) => fn(refresh, { ...paths, authJsonPath: target }));
}

/** Resolve symlinks even for a not-yet-created leaf, then probe its real parent. */
function realPathAllowMissing(path: string): string {
  const suffix: string[] = []; let ancestor = resolve(path);
  while (!existsSync(ancestor)) { suffix.unshift(ancestor.slice(ancestor.lastIndexOf('/') + 1)); const parent = dirname(ancestor); if (parent === ancestor) break; ancestor = parent; }
  return join(realpathSync(ancestor), ...suffix);
}
function assertOutsideGitWorktree(path: string, qlbHome: string): void {
  const resolved = realPathAllowMissing(path); const exempt = realPathAllowMissing(join(qlbHome, '.qlb'));
  if (resolved === exempt || resolved.startsWith(`${exempt}/`)) return;
  try { const top = String(execFileSync('git', ['-C', dirname(resolved), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim(); if (top) throw refusal('pi-path-in-git-worktree', `refusing Pi migration write inside git work tree: ${resolved}`); } catch (error) { if ((error as { code?: unknown }).code === 'pi-path-in-git-worktree') throw error; }
}
export function assertDirOutsideGitWorktree(dir: string, qlbHome: string): void {
  const resolved = realPathAllowMissing(dir); const exempt = realPathAllowMissing(join(qlbHome, '.qlb'));
  if (resolved === exempt || resolved.startsWith(`${exempt}/`)) return;
  let probe = resolved;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try { const top = String(execFileSync('git', ['-C', probe, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim(); if (top) throw refusal('pi-path-in-git-worktree', `refusing Pi migration write inside git work tree: ${resolved}`); } catch (error) { if ((error as { code?: unknown }).code === 'pi-path-in-git-worktree') throw error; }
}
function checkPaths(paths: PiMigratePaths, deps: PiMigrateDeps, provider?: PiMigrateProvider): void {
  for (const path of [paths.authJsonPath, paths.ownerPath, ...(provider === 'anthropic' ? [paths.poolFilePath] : [])]) {
    deps.checkWritablePath?.(path); assertOutsideGitWorktree(path, qlbHomeDir());
  }
  if (provider === 'anthropic') {
    for (const dir of [paths.extensionsDir, paths.disabledExtensionsDir]) {
      try { assertDirOutsideGitWorktree(dir, qlbHomeDir()); } catch (error) {
        if ((error as { code?: unknown }).code === 'pi-path-in-git-worktree') {
          throw refusal('pi-extensions-dir-in-git-worktree', '~/.pi/agent/extensions resolves into a git work tree; re-link it as a real directory of per-extension symlinks (P7-OQ-12), then re-run');
        }
        throw error;
      }
    }
  }
}
export function isPiQlbOwnerEntry(entry: unknown): boolean {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as JsonObject).mode === 'qlb';
}
function baselineValue(provider: PiMigrateProvider, auth: JsonObject, deps: PiMigrateDeps): unknown {
  if (provider !== 'openrouter') return auth[provider];
  if (!deps.readNativeOpenRouterKey) throw new Error('native OpenRouter reader is required');
  try { const key = deps.readNativeOpenRouterKey(); return key ? { type: 'api-key', access: key } : undefined; } catch (error) {
    if (isNativeOpenRouterKeyNotFound(error)) return undefined;
    throw error;
  }
}
function keychainPayload(provider: PiMigrateProvider, baseline: unknown): string { if (provider === 'openrouter') { const value = asObject(baseline, 'openrouter credential is invalid'); if (typeof value.access !== 'string' || !value.access) throw new Error('openrouter credential is invalid'); return JSON.stringify({ type: 'api-key', access: value.access }); } return JSON.stringify(parseOAuth(baseline, provider)); }
function managedValue(provider: PiMigrateProvider, deps: PiMigrateDeps): unknown | undefined { try { return JSON.parse(deps.keychain.getSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT)); } catch (error) { rethrowPinRefusal(error); return undefined; } }
/** Only an explicit not-found or an invalid stored value counts as unusable; any other read error fails closed. */
function usableManaged(provider: PiMigrateProvider, deps: PiMigrateDeps): boolean {
  let raw: string;
  try { raw = deps.keychain.getSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT); } catch (error) { if (isCredentialNotFound(error)) return false; throw error; }
  try { keychainPayload(provider, JSON.parse(raw)); return true; } catch { return false; }
}

/** The owner-file probes shared by the S0.6 admission and S66 delete guard. */
function genericMigrationPathFacts(
  provider: PiMigrateProvider,
  paths: PiMigratePaths,
  detail: JsonObject | undefined,
): { hasStaging: boolean; hasLegacySidecar: boolean; hasCustomOwnerFile: boolean } {
  const canonicalDir = dirname(paths.ownerPath);
  const canonicalStaging = join(canonicalDir, `qlb-owner.json.${provider}.staging`);
  const legacySidecar = join(canonicalDir, `qlb-owner-${provider}.json`);
  const ownerFilePath = typeof detail?.ownerFilePath === 'string' ? detail.ownerFilePath : undefined;
  const recordedStaging = ownerFilePath && join(dirname(ownerFilePath), `qlb-owner.json.${provider}.staging`);
  const customOwner = ownerFilePath && ownerFilePath !== paths.ownerPath ? ownerFilePath : undefined;
  return {
    hasStaging: lstatPresent(canonicalStaging) || !!(recordedStaging && lstatPresent(recordedStaging)),
    hasLegacySidecar: lstatPresent(legacySidecar),
    hasCustomOwnerFile: !!(customOwner && lstatPresent(customOwner)),
  };
}

/** S0.6: generic ownership must be quiescent before P7a may begin. */
function genericMigrationAtRest(provider: PiMigrateProvider, paths: PiMigratePaths, deps: PiMigrateDeps, ownJournal: Journal | null): boolean {
  const genericName = provider === 'anthropic' ? 'pi-pool' : `pi-${provider}`;
  const row = deps.store?.getMigration(genericName);
  let detail: JsonObject | undefined;
  if (row) {
    if (row.state !== 'NATIVE' && row.state !== 'VALIDATED') return false;
    try { detail = asObject(JSON.parse(row.detail_json), 'generic migration journal is malformed'); } catch { return false; }
  }

  const pathFacts = genericMigrationPathFacts(provider, paths, detail);
  let canonicalOwnerClaim = false;
  let legacyOwnerClaim = false;
  let danglingOwnerPath = false;
  try { canonicalOwnerClaim = isPiQlbOwnerEntry(readPiOwnerProviders(paths.ownerPath)[provider]); } catch {
    try { danglingOwnerPath = lstatSync(paths.ownerPath).isSymbolicLink(); } catch { /* malformed regular files are validated by the operation before writing */ }
  }
  try { legacyOwnerClaim = hasLegacyPiOwnerEntry(paths.ownerPath, provider); } catch {
    try { danglingOwnerPath ||= lstatSync(paths.ownerPath).isSymbolicLink(); } catch { /* malformed regular files are validated by the operation before writing */ }
  }
  const ownPublishedClaim = ownJournal?.phase === 'publishing' || ownJournal?.phase === 'published' || ownJournal?.phase === 'committed'
    || deps.store?.getConfig(`pi.${provider}.state`) === 'migrated';
  const anthropicPathFacts = provider === 'anthropic' && (
    lstatPresent(join(dirname(paths.ownerPath), 'qlb-owner.json.staging'))
    || lstatPresent(`${paths.poolFilePath}.pre-qlb`)
  );
  return !pathFacts.hasStaging
    && !pathFacts.hasLegacySidecar
    && !pathFacts.hasCustomOwnerFile
    && !anthropicPathFacts
    && (provider !== 'anthropic' || !legacyOwnerClaim)
    && (provider !== 'anthropic' || !danglingOwnerPath)
    && (!canonicalOwnerClaim || ownPublishedClaim)
    && detail?.intent !== 'rollback'
    && detail?.rollbackDecision == null
    && detail?.handback == null;
}

function genericMigrationOwnedError(): Error {
  return Object.assign(new Error('owned-by-generic-migrate'), { code: 'owned-by-generic-migrate', exitCode: 3 });
}

function genericRollbackOwnershipUnreadableError(provider: OAuthProvider): Error {
  return Object.assign(
    new Error(`generic-ownership-unreadable: cannot determine whether generic migration pi-${provider} owns the shared item; run \`qlb migrate rollback --provider ${provider}\` first`),
    { code: 'generic-ownership-unreadable', exitCode: 3 },
  );
}

function genericRollbackOwnedError(provider: OAuthProvider): Error {
  return Object.assign(
    new Error(`owned-by-generic-migrate: generic migration pi-${provider} owns the shared item; run \`qlb migrate rollback --provider ${provider}\` first`),
    { code: 'owned-by-generic-migrate', exitCode: 3 },
  );
}

function keptCopyStashUnverifiedError(): Error {
  return Object.assign(new Error('kept-copy-stash-unverified'), { code: 'kept-copy-stash-unverified', exitCode: 3 });
}

function journalKeychainInvalidError(cause: unknown): Error {
  return Object.assign(new Error('journal-keychain-invalid', { cause }), { code: 'journal-keychain-invalid', exitCode: 3 });
}

/** Not-found is undefined; any other read error fails closed. */
function readKeychainItem(deps: PiMigrateDeps, service: string, account: string): string | undefined {
  try { return deps.keychain.getSync(service, account); } catch (error) { if (isCredentialNotFound(error)) return undefined; throw error; }
}

/** OQ-7 (c1): preserve a generic hand-back's kept copy under a name fixed by lastRollback.cleanedAt. */
function stashKeptGenericCopy(
  provider: PiMigrateProvider,
  deps: PiMigrateDeps,
  readOwnJournal: () => Journal | null,
  assertLockHeld: () => void,
): void {
  if (!isPiSingleProvider(provider) || provider === 'openrouter' || deps.store?.getConfig(`pi.${provider}.state`) === 'migrated') return;
  const generic = deps.store?.getMigration(`pi-${provider}`);
  if (!generic || generic.state !== 'NATIVE') return;

  const detail = asObject(JSON.parse(generic.detail_json), 'generic migration journal is malformed');
  const lastRollback = detail.lastRollback;
  if (!lastRollback || typeof lastRollback !== 'object' || Array.isArray(lastRollback)) return;
  const rollback = lastRollback as JsonObject;
  if (rollback.keychainDisposition !== 'keep') return;
  // Read Pi's own journal only once a kept copy is in play, so a malformed
  // journal never blocks the rollback that would otherwise clear it.
  if (readOwnJournal()) return;
  let coords;
  try { coords = resolveSingleGrantKeychain(provider, singleJournalAccount(detail.accounts)); } catch (error) { throw journalKeychainInvalidError(error); }
  const shared = sharedSingleGrantCoords(provider);
  if (coords.service !== shared.service || coords.account !== shared.account) return;
  if (typeof rollback.cleanedAt !== 'number' || !Number.isFinite(rollback.cleanedAt)) {
    throw new Error('generic migration lastRollback cleanedAt is invalid');
  }
  const stashService = keptCopyStashService(provider, rollback.cleanedAt);
  if (readKeychainItem(deps, stashService, QLB_KEYCHAIN_ACCOUNT) !== undefined) return;
  const kept = readKeychainItem(deps, shared.service, shared.account);
  if (kept === undefined) return;
  assertLockHeld();
  deps.keychain.setSync(stashService, QLB_KEYCHAIN_ACCOUNT, kept);
  if (readKeychainItem(deps, stashService, QLB_KEYCHAIN_ACCOUNT) !== kept) {
    // A stash that does not hold the kept copy must not read as "already preserved" on the next run.
    try { assertLockHeld(); } catch (error) {
      // Lock lost: removing it now could delete the new holder's stash, so name what is left behind.
      if ((error as { code?: unknown }).code !== 'pi-auth-lock-lost') throw error;
      throw lockLostError(`; the unverified kept-copy stash ${stashService} (account ${QLB_KEYCHAIN_ACCOUNT}) was left in place`, keptCopyStashUnverifiedError());
    }
    try { deps.keychain.deleteSync(stashService, QLB_KEYCHAIN_ACCOUNT); } catch (error) { if (!isCredentialNotFound(error)) throw error; }
    throw keptCopyStashUnverifiedError();
  }
}

interface CodexMigrationPreflight {
  journal: Journal | null;
  auth: JsonObject;
  owner: JsonObject;
  current: JsonObject | undefined;
  baseline: JsonObject | undefined;
  chosen: JsonObject | undefined;
  alreadyMigrated: boolean;
  notApplicable: boolean;
}

/** All P7-2 refusal decisions and refresh-rule reads happen before its first write. */
function preflightCodexMigration(paths: PiMigratePaths, deps: PiMigrateDeps): CodexMigrationPreflight {
  const journal = readJournal(paths, 'openai-codex');
  if (!genericMigrationAtRest('openai-codex', paths, deps, journal)) throw genericMigrationOwnedError();
  const auth = readAuth(paths.authJsonPath); const owner = readPiOwnerProviders(paths.ownerPath);
  const rawCurrent = auth['openai-codex'];
  const stateMigrated = deps.store!.getConfig('pi.openai-codex.state') === 'migrated';
  const ownerPresent = isPiQlbOwnerEntry(owner['openai-codex']);
  const alreadyMigrated = !journal && isPiPlaceholder(rawCurrent) && ownerPresent;
  const file = baselinePath(paths, 'openai-codex');
  if (alreadyMigrated) {
    if (!existsSync(file)) throw refusal('baseline-unreadable');
    try {
      const baseline = parseOAuth(JSON.parse(readFileSync(file, 'utf8')), 'openai-codex');
      return { journal, auth, owner, current: undefined, baseline, chosen: undefined, alreadyMigrated, notApplicable: false };
    } catch { throw refusal('baseline-unreadable'); }
  }
  if (!journal && stateMigrated && rawCurrent !== undefined && !isPiPlaceholder(rawCurrent)) throw refusal('native-entry-rewritten');
  if (rawCurrent === undefined && (stateMigrated || ownerPresent) && (!journal || !phaseAtLeast(journal.phase, 'baseline'))) {
    throw refusal('native-entry-removed', 'run qlb pi rollback openai-codex, then re-run');
  }
  if (isPiPlaceholder(rawCurrent) && (!journal || !phaseAtLeast(journal.phase, 'baseline'))) throw placeholderBaselineError('openai-codex');
  const noEvidence = rawCurrent === undefined && !stateMigrated && !ownerPresent && (!journal || journal.phase === 'started');
  if (noEvidence) return { journal, auth, owner, current: undefined, baseline: undefined, chosen: undefined, alreadyMigrated: false, notApplicable: true };

  let baseline: JsonObject | undefined;
  if (existsSync(file)) {
    try { baseline = parseOAuth(JSON.parse(readFileSync(file, 'utf8')), 'openai-codex'); } catch { throw new Error('Pi openai-codex baseline is invalid'); }
  }
  let current: JsonObject | undefined;
  if (rawCurrent !== undefined && !isPiPlaceholder(rawCurrent)) current = parseOAuth(rawCurrent, 'openai-codex');
  if (!current && !baseline) {
    if (journal && phaseAtLeast(journal.phase, 'publishing')) throw new Error('Pi openai-codex entry changed after publication');
    throw new Error('Pi auth.json has no openai-codex credential');
  }
  if (journal && phaseAtLeast(journal.phase, 'publishing')) {
    if (!baseline) throw new Error('Pi auth.json has no openai-codex credential');
    if (!isPiPlaceholder(rawCurrent) && canonicalJson(rawCurrent) !== canonicalJson(baseline)) throw new Error('Pi openai-codex entry changed after publication');
  }
  const chosen = current && (!baseline || canonicalJson(current) !== canonicalJson(baseline)) ? current : baseline!;
  return { journal, auth, owner, current, baseline, chosen, alreadyMigrated: false, notApplicable: false };
}

/** S61's no-import OpenAI Codex migration. It never reads or writes Keychain. */
function migrateOpenAiCodex(paths: PiMigratePaths, deps: PiMigrateDeps, options: { dryRun?: boolean }): PiMigrateResult {
  const wouldWrite = ['baseline:openai-codex', 'placeholder:openai-codex', 'owner:openai-codex'];
  if (options.dryRun) {
    checkPaths(paths, deps);
    const preflight = preflightCodexMigration(paths, deps);
    return { provider: 'openai-codex', state: preflight.notApplicable ? 'not-applicable' : 'migrated', resumed: preflight.journal !== null, wouldWrite, ...(preflight.notApplicable ? { reason: 'no-pi-credential' as const } : {}) };
  }
  checkPaths(paths, deps);
  let resumed = false;
  let state: PiMigrateResult['state'] = 'migrated';
  let reason: PiMigrateResult['reason'];
  const link = paths.authJsonPath;
  underPiAuthLocks('openai-codex', paths, deps, (refresh, paths) => {
    const preflight = preflightCodexMigration(paths, deps);
    resumed = preflight.journal !== null;
    if (preflight.alreadyMigrated) return;
    let journal = preflight.journal;
    if (preflight.notApplicable) {
      if (!journal) {
        updatePhase(paths, 'openai-codex', 'started', refresh, { priorBaselineConsumedBy: deps.store!.getConfig('pi.openai-codex.baselineConsumedBy') ?? '' });
        journal = readJournal(paths, 'openai-codex');
      }
      refresh(); deps.store!.setConfig('pi.openai-codex.state', 'not-applicable'); deps.afterWrite?.('not-applicable');
      refresh(); rmSync(journalPath(paths, 'openai-codex'), { force: true });
      state = 'not-applicable'; reason = 'no-pi-credential';
      return;
    }
    if (!journal) {
      updatePhase(paths, 'openai-codex', 'started', refresh, { priorBaselineConsumedBy: deps.store!.getConfig('pi.openai-codex.baselineConsumedBy') ?? '' });
      journal = readJournal(paths, 'openai-codex')!;
    }
    // P7-4 adds its consumer computation immediately before this shared re-entry.
    if (journal.phase === 'consumption-recorded') {
      updatePhase(paths, 'openai-codex', 'baseline', refresh);
      journal = readJournal(paths, 'openai-codex')!;
      deps.afterWrite?.('phase-dropped');
    }
    let baseline = preflight.baseline;
    const chosenIsCurrent = preflight.current !== undefined && preflight.chosen === preflight.current;
    if (!phaseAtLeast(journal.phase, 'publishing') && chosenIsCurrent && (!baseline || canonicalJson(preflight.current) !== canonicalJson(baseline))) {
      refresh(); writeJson(baselinePath(paths, 'openai-codex'), preflight.current);
      baseline = preflight.current;
      updatePhase(paths, 'openai-codex', 'baseline', refresh);
      journal = readJournal(paths, 'openai-codex')!;
      deps.afterWrite?.('baseline');
    } else if (!phaseAtLeast(journal.phase, 'baseline')) {
      updatePhase(paths, 'openai-codex', 'baseline', refresh);
      journal = readJournal(paths, 'openai-codex')!;
      deps.afterWrite?.('baseline');
    }
    if (!baseline) throw new Error('Pi auth.json has no openai-codex credential');
    if (phaseAtLeast(journal.phase, 'publishing')) {
      if (!isPiPlaceholder(preflight.auth['openai-codex'])) {
        if (canonicalJson(preflight.auth['openai-codex']) !== canonicalJson(baseline)) throw new Error('Pi openai-codex entry changed after publication');
        preflight.auth['openai-codex'] = piPlaceholder(); refresh(); writePiAuth(paths.authJsonPath, preflight.auth); deps.afterWrite?.('placeholder');
      } else resyncPiAuth(paths);
    } else {
      updatePhase(paths, 'openai-codex', 'publishing', refresh);
      journal = readJournal(paths, 'openai-codex')!;
      deps.afterWrite?.('publishing');
      preflight.auth['openai-codex'] = piPlaceholder(); refresh(); writePiAuth(paths.authJsonPath, preflight.auth); deps.afterWrite?.('placeholder');
    }
    if (!isPiQlbOwnerEntry(readPiOwnerProviders(paths.ownerPath)['openai-codex'])) {
      refresh(); writePiOwnerEntry(paths.ownerPath, 'openai-codex', true); deps.afterWrite?.('owner-entry');
    }
    if (!phaseAtLeast(journal.phase, 'published')) {
      updatePhase(paths, 'openai-codex', 'published', refresh);
      journal = readJournal(paths, 'openai-codex')!;
    }
    assertPiReads(link, 'openai-codex', isPiPlaceholder);
    refresh(); deps.store!.setConfig('pi.openai-codex.state', 'migrated');
    refresh(); deps.store!.setConfig('pi.openai-codex.migratedAt', String(Date.now()));
    deps.afterWrite?.('before-committed');
    updatePhase(paths, 'openai-codex', 'committed', refresh); refresh(); rmSync(journalPath(paths, 'openai-codex'), { force: true });
  });
  return { provider: 'openai-codex', state, resumed, wouldWrite, ...(reason ? { reason } : {}) };
}

/** P7a migration with S58's credential-first publication order. */
export function migratePiSingleProvider(provider: PiMigrateProvider, paths: PiMigratePaths = defaultPiMigratePaths(), deps: PiMigrateDeps, options: { dryRun?: boolean } = {}): PiMigrateResult {
  assertPiMigrateProvider(provider);
  const enabled = deps.enabledProviders ?? ENABLED_PI_MIGRATE_PROVIDERS;
  assertEnabledProvider(provider, enabled);
  requireStore(provider, deps);
  assertProviderImplemented(provider);
  if (provider === 'openai-codex') return migrateOpenAiCodex(paths, deps, options);
  const existing = readJournal(paths, provider); const wouldWrite = [managedService(provider), `placeholder:${provider}`, `owner:${provider}`];
  if (options.dryRun) return { provider, state: 'migrated', resumed: existing !== null, wouldWrite };
  checkPaths(paths, deps);
  let journal: Journal;
  let resumed = false;
  let state: PiMigrateResult['state'] = 'not-applicable';
  const link = paths.authJsonPath;
  underPiAuthLocks(provider, paths, deps, (refresh, paths) => {
    const inLockJournal = readJournal(paths, provider);
    journal = inLockJournal ?? { provider, phase: 'started', ownerPid: process.pid, updatedAt: Date.now() };
    resumed = inLockJournal !== null;
    if (!genericMigrationAtRest(provider, paths, deps, inLockJournal)) throw genericMigrationOwnedError();
    const auth = readAuth(paths.authJsonPath); const currentOwner = readPiOwnerProviders(paths.ownerPath);
    const alreadyMigrated = !inLockJournal && (provider === 'openrouter' || isPiPlaceholder(auth[provider])) && isPiQlbOwnerEntry(currentOwner[provider]);
    if (alreadyMigrated) {
      state = 'migrated';
    } else {
      // D-B74: refuse a placeholder baseline before the first write (no stray 'started' journal).
      if (!inLockJournal && provider !== 'openrouter' && isPiPlaceholder(auth[provider])) throw placeholderBaselineError(provider);
      // OQ-7 (c1): after admission and before the first write, so a crash never leaves a P7a journal ahead of the stash.
      stashKeptGenericCopy(provider, deps, () => inLockJournal, refresh);
      if (!inLockJournal) updatePhase(paths, provider, 'started', refresh);
      let baseline: unknown; const baselineFile = baselinePath(paths, provider);
      if (phaseAtLeast(journal.phase, 'baseline') && existsSync(baselineFile)) baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
      else {
        baseline = baselineValue(provider, auth, deps);
        if (baseline === undefined) {
          refresh(); deps.store?.setConfig(`pi.${provider}.state`, 'not-applicable');
          updatePhase(paths, provider, 'committed', refresh); refresh(); rmSync(journalPath(paths, provider), { force: true });
          return;
        }
        if (isPiPlaceholder(baseline)) throw placeholderBaselineError(provider);
        refresh(); writeJson(baselineFile, baseline); updatePhase(paths, provider, 'baseline', refresh); journal = { ...journal, phase: 'baseline' }; deps.afterWrite?.('baseline');
      }
      if (provider !== 'openrouter' && phaseAtLeast(journal.phase, 'publishing') && !isPiPlaceholder(auth[provider])) throw new Error(`Pi ${provider} entry changed after publication`);
      // Install and verify the managed item on every resume before publication,
      // including 'publishing': the item may have been lost or changed in the crash window.
      // A 'publishing' journal whose owner entry is already visible was published:
      // a valid managed item may have been refreshed since, so it is never overwritten.
      // A missing or invalid one is reinstalled from the baseline like any other resume.
      const publishedItemKept = journal.phase === 'publishing' && isPiQlbOwnerEntry(currentOwner[provider]) && usableManaged(provider, deps);
      if (!phaseAtLeast(journal.phase, 'published') && !publishedItemKept) {
        let source: unknown = provider === 'openrouter' ? baseline : (isPiPlaceholder(auth[provider]) || auth[provider] === undefined ? baseline : auth[provider]);
        if (provider !== 'openrouter' && source !== baseline) { try { keychainPayload(provider, source); } catch { source = baseline; } }
        const payload = keychainPayload(provider, source);
        if (provider !== 'openrouter' && source !== baseline) { refresh(); writeJson(baselineFile, source); baseline = source; }
        refresh(); deps.keychain.setSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT, payload); refresh();
        const verified = deps.keychain.getSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT); if (verified !== payload) throw new Error('managed credential verification failed');
        if (!phaseAtLeast(journal.phase, 'credential-saved')) { updatePhase(paths, provider, 'credential-saved', refresh); journal = { ...journal, phase: 'credential-saved' }; deps.afterWrite?.('credential-saved'); }
        if (writesPiAuth(provider)) { auth[provider] = piPlaceholder(); refresh(); writePiAuth(paths.authJsonPath, auth); refresh(); deps.afterWrite?.('placeholder'); }
        if (!phaseAtLeast(journal.phase, 'publishing')) { updatePhase(paths, provider, 'publishing', refresh); journal = { ...journal, phase: 'publishing' }; deps.afterWrite?.('publishing'); }
      }
      refresh(); writePiOwnerEntry(paths.ownerPath, provider, true); deps.afterWrite?.('owner-entry'); updatePhase(paths, provider, 'published', refresh); journal = { ...journal, phase: 'published' }; state = 'migrated';
    }
    if (state !== 'migrated') return;
    if (writesPiAuth(provider)) assertPiReads(link, provider, isPiPlaceholder);
    const managed = deps.keychain.getSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT); const parsed = JSON.parse(managed) as { refresh?: string; access?: string }; const lineage = fingerprint(typeof parsed.refresh === 'string' && parsed.refresh ? parsed.refresh : String(parsed.access ?? ''));
    const store = deps.store;
    const sharedAccountId = ADAPTER_ACCOUNT_IDS[provider as PiSingleProvider];
    refresh(); store?.upsertAccount(sharedAccountId, provider, provider, 'active');
    if (store && store.getAccount(sharedAccountId)?.status === 'handed-back') {
      refresh(); store.setAccountStatus(sharedAccountId, 'active');
    }
    refresh(); deps.store?.recordLineage({ provider, accountId: 'default', toFp: lineage, cause: 'import', by: 'qlb-cli', evidence: 'import' });
    refresh(); deps.store?.setConfig(`single.${provider}.activeId`, 'default');
    refresh(); deps.store?.setConfig(`pi.${provider}.state`, 'migrated');
    refresh(); deps.store?.setConfig(`pi.${provider}.migratedAt`, String(Date.now()));
    deps.afterWrite?.('before-committed'); updatePhase(paths, provider, 'committed', refresh); refresh(); rmSync(journalPath(paths, provider), { force: true });
  });
  return { provider, state, resumed, wouldWrite };
}

function lstatPresent(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function rollbackAnthropic(paths: PiMigratePaths, link: string, deps: PiMigrateDeps, refresh: () => void): string[] {
  const store = deps.store!;
  const journal = readJournal(paths, 'anthropic');
  const state = store.getConfig('pi.anthropic.state');
  if (state !== 'migrated' && !journal || state === 'not-applicable') throw refusal('pi-not-migrated');
  if (!genericMigrationAtRest('anthropic', paths, deps, journal)) {
    throw refusal('owned-by-generic-migrate', 'generic pool migration owns anthropic; run qlb migrate rollback --provider anthropic first');
  }
  // A v1 claim for anthropic is generic ownership evidence; any other v1
  // document remains a conversion error and must stop before the first write.
  readPiOwnerProviders(paths.ownerPath);
  const livePoolPath = join(paths.extensionsDir, 'anthropic-pool');
  const disabledPoolPath = join(paths.disabledExtensionsDir, 'anthropic-pool');
  const livePoolPresent = lstatPresent(livePoolPath);
  const disabledPoolPresent = lstatPresent(disabledPoolPath);
  if (livePoolPresent && disabledPoolPresent) throw refusal('anthropic-pool-dir-ambiguous');

  const auth = readAuth(paths.authJsonPath);
  const current = auth.anthropic;
  const needsRestore = current === undefined || isPiPlaceholder(current);
  let restore: JsonObject | undefined;
  const warnings: string[] = [];
  if (!needsRestore) {
    if (!isValidEntry(current)) {
      throw refusal('unrecognised-anthropic-entry', 'fix or remove the Pi auth.json anthropic entry before rolling back');
    }
    try { parseOAuth(current, 'anthropic'); } catch {
      throw refusal('unrecognised-anthropic-entry', 'fix or remove the Pi auth.json anthropic entry before rolling back');
    }
  } else {
    const consumer = store.getConfig('pi.anthropic.baselineConsumedBy') ?? '';
    const consumerRecorded = !journal || phaseAtLeast(journal.phase, 'consumption-recorded');
    if (consumer && consumerRecorded) {
      const live = store.listAnthropicSlotLineageChains().some((slot) => slot.accountId === consumer);
      if (!live) {
        warnings.push(`consumer-slot-gone:anthropic:${consumer}`);
      } else {
        let raw: string | undefined;
        try { raw = deps.keychain.getSync(qlbKeychainService('anthropic', consumer), QLB_KEYCHAIN_ACCOUNT); } catch (error) {
          rethrowPinRefusal(error);
          if (isCredentialNotFound(error)) throw refusal('claude-slot-unreadable');
          throw refusal('claude-slot-unreadable');
        }
        const oauth = raw ? parseCredentialBlob(raw)?.oauth : null;
        if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken || typeof oauth.refreshToken !== 'string' || !oauth.refreshToken || typeof oauth.expiresAt !== 'number' || !Number.isFinite(oauth.expiresAt)) {
          throw refusal('claude-slot-unreadable');
        }
        const candidate = { type: 'oauth', access: oauth.accessToken, refresh: oauth.refreshToken, expires: oauth.expiresAt };
        if (!isValidEntry(candidate)) throw refusal('claude-slot-unreadable');
        restore = parseOAuth(candidate, 'anthropic');
      }
    }
    if (!restore) {
      const baselineCaptured = state === 'migrated' || !!journal && phaseAtLeast(journal.phase, 'baseline');
      if (baselineCaptured) {
        const file = baselinePath(paths, 'anthropic');
        if (!lstatPresent(file)) throw refusal('no-restore-source');
        try {
          const candidate = parseOAuth(JSON.parse(readFileSync(file, 'utf8')), 'anthropic');
          if (isValidEntry(candidate)) restore = candidate;
        } catch { throw refusal('baseline-unreadable'); }
      }
    }
    if (!restore) throw refusal('no-restore-source');
  }

  refresh(); writePiOwnerEntry(paths.ownerPath, 'anthropic', false); refresh(); deps.afterWrite?.('owner-entry');
  if (needsRestore && restore) {
    auth.anthropic = restore; refresh(); writePiAuth(paths.authJsonPath, auth); refresh();
    if (JSON.stringify(readAuth(paths.authJsonPath).anthropic) !== JSON.stringify(restore)) throw new Error('Pi credential rollback verification failed');
    deps.afterWrite?.('entry-restored');
  } else resyncPiAuth(paths);
  if (disabledPoolPresent && !livePoolPresent) {
    refresh(); mkdirSync(paths.extensionsDir, { recursive: true, mode: 0o700 }); renameSync(disabledPoolPath, livePoolPath); deps.afterWrite?.('pool-dir-restored');
  } else {
    deps.afterWrite?.('pool-dir-restored');
  }
  assertPiReads(link, 'anthropic', readsAs(needsRestore ? restore : current));
  // Preserve state as retry evidence until every other cleanup step has
  // landed. A retry after any earlier step can still complete rollback.
  refresh(); store.setConfig('pi.anthropic.migratedAt', ''); deps.afterWrite?.('migrated-at');
  refresh(); store.setConfig('pi.anthropic.baselineConsumedBy', ''); deps.afterWrite?.('baseline-consumed-by');
  refresh(); rmSync(journalPath(paths, 'anthropic'), { force: true }); deps.afterWrite?.('journal-cleared');
  refresh(); store.setConfig('pi.anthropic.state', ''); deps.afterWrite?.('state-cleared');
  return warnings;
}

/** S49 rollback for P7a's xai/kimi/openrouter subset. */
export function rollbackPiSingleProvider(provider: PiMigrateProvider, paths: PiMigratePaths = defaultPiMigratePaths(), deps: PiMigrateDeps): PiMigrateResult {
  assertPiMigrateProvider(provider);
  const enabled = deps.enabledProviders ?? ENABLED_PI_MIGRATE_PROVIDERS;
  assertEnabledProvider(provider, enabled);
  requireStore(provider, deps);
  assertRollbackProviderImplemented(provider);
  checkPaths(paths, deps, provider);
  let warnings: string[] | undefined;
  const link = paths.authJsonPath;
  underPiAuthLocks(provider, paths, deps, (refresh, paths) => {
    if (provider === 'anthropic') {
      warnings = rollbackAnthropic(paths, link, deps, refresh);
      return;
    }
    if (provider === 'openai-codex') {
      const journal = readJournal(paths, provider);
      const stateMigrated = deps.store?.getConfig('pi.openai-codex.state') === 'migrated';
      if (!stateMigrated && !journal) throw refusal('pi-not-migrated');
      if (!genericMigrationAtRest(provider, paths, deps, journal)) {
        throw refusal('owned-by-generic-migrate', 'generic migration pi-openai-codex owns the provider; run qlb migrate rollback --provider openai-codex first');
      }
      // Validate the canonical owner document before the first write, rather
      // than discovering a v1 or malformed file at owner-entry removal.
      readPiOwnerProviders(paths.ownerPath);
      const auth = readAuth(paths.authJsonPath);
      const current = auth[provider];
      const needsRestore = current === undefined || isPiPlaceholder(current);
      let restore: JsonObject | undefined;
      if (needsRestore) {
        // A journal below baseline did not capture this cycle's auth entry, so
        // an on-disk baseline can only be an earlier cycle's stale backup.
        const baselineCaptured = stateMigrated || !!journal && phaseAtLeast(journal.phase, 'baseline');
        if (!baselineCaptured) {
          if (isPiPlaceholder(current)) throw refusal('no-restore-source');
        } else {
          const file = baselinePath(paths, provider);
          if (!existsSync(file)) throw refusal('no-restore-source');
          try { restore = parseOAuth(JSON.parse(readFileSync(file, 'utf8')), provider); } catch { throw refusal('baseline-unreadable'); }
        }
      }
      refresh(); writePiOwnerEntry(paths.ownerPath, provider, false); refresh(); deps.afterWrite?.('owner-entry');
      if (needsRestore && restore) {
        auth[provider] = restore; refresh(); writePiAuth(paths.authJsonPath, auth); refresh();
        if (JSON.stringify(readAuth(paths.authJsonPath)[provider]) !== JSON.stringify(restore)) throw new Error('Pi credential rollback verification failed');
        deps.afterWrite?.('entry-restored');
      } else resyncPiAuth(paths);
      assertPiReads(link, provider, readsAs(needsRestore && restore ? restore : current));
      // Preserve state as retry evidence until every other cleanup step has
      // landed. A retry after either earlier step can still complete rollback.
      refresh(); deps.store?.setConfig('pi.openai-codex.migratedAt', ''); deps.afterWrite?.('migrated-at');
      refresh(); rmSync(journalPath(paths, provider), { force: true }); deps.afterWrite?.('journal-cleared');
      refresh(); deps.store?.setConfig('pi.openai-codex.state', '');
      return;
    }
    if (isPiSingleProvider(provider) && provider !== 'openrouter') {
      if (!deps.store) throw genericRollbackOwnershipUnreadableError(provider);
      const generic = deps.store.getMigration(`pi-${provider}`);
      let genericDetail: JsonObject | undefined;
      try {
        if (generic) genericDetail = asObject(JSON.parse(generic.detail_json), 'generic migration journal is malformed');
      } catch { /* unreadable: genericHoldsSharedItem holds it without the recorded-path probes */ }
      const pathFacts = genericMigrationPathFacts(provider, paths, genericDetail);
      if (genericHoldsSharedItem(provider, {
        state: generic?.state ?? null,
        detailJson: generic?.detail_json ?? null,
        ...pathFacts,
      })) {
        throw genericRollbackOwnedError(provider);
      }
    }
    const baselineFile = baselinePath(paths, provider); const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : undefined;
    const managed = provider === 'openrouter' ? undefined : managedValue(provider, deps);
    const auth = writesPiAuth(provider) ? readAuth(paths.authJsonPath) : undefined;
    const current = auth?.[provider]; const needsRestore = provider !== 'openrouter' && (current === undefined || isPiPlaceholder(current));
    let restore: unknown;
    if (needsRestore) {
      const usableManaged = managed !== undefined && (() => { try { keychainPayload(provider, managed); return true; } catch { return false; } })();
      const usableBaseline = baseline !== undefined && (() => { try { keychainPayload(provider, baseline); return true; } catch { return false; } })();
      restore = usableManaged ? managed : usableBaseline ? baseline : undefined;
      if (restore === undefined) throw new Error(`no managed or baseline ${provider} credential available for rollback`);
    }
    refresh(); writePiOwnerEntry(paths.ownerPath, provider, false); refresh(); deps.afterWrite?.('owner-entry');
    if (needsRestore && auth) {
      auth[provider] = restore; refresh(); writePiAuth(paths.authJsonPath, auth); refresh();
      if (JSON.stringify(readAuth(paths.authJsonPath)[provider]) !== JSON.stringify(restore)) throw new Error('Pi credential rollback verification failed');
    } else if (auth) resyncPiAuth(paths);
    // Always release QLB's managed item once Pi has either retained its own
    // non-placeholder credential or verified a restored one. This makes a
    // retry converge after a prior delete failure.
    // The stash checks the lock before its own writes; the delete gets a fresh check after it.
    stashKeptGenericCopy(provider, deps, () => readJournal(paths, provider), refresh);
    if (auth) assertPiReads(link, provider, readsAs(needsRestore ? restore : current));
    refresh();
    try { deps.keychain.deleteSync(managedService(provider), QLB_KEYCHAIN_ACCOUNT); } catch (error) {
      if (!isCredentialNotFound(error)) throw error;
    }
    refresh(); deps.store?.setConfig(`pi.${provider}.state`, ''); refresh(); deps.store?.setConfig(`pi.${provider}.migratedAt`, '');
    refresh(); rmSync(journalPath(paths, provider), { force: true });
  });
  return { provider, state: 'migrated', resumed: false, wouldWrite: [], ...(warnings?.length ? { warnings } : {}) };
}
