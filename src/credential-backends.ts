// Platform credential backends for QLB-owned secrets.
//
// macOS uses the `security` CLI (Keychain). Linux uses an AES-256-GCM file,
// reached only through the credential pin check (plan r3, C3).
// Windows stores DPAPI-encrypted blobs via PowerShell.
//
// These classes do NOT enforce the service-name allowlist; the facade in
// `keychain.ts` does. Callers that need unscoped native reads
// (OpenRouter's `pi-openrouter` item) go through that facade, not these
// classes directly.

import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteBytes, atomicWriteText, chmodBestEffort, errno, fsyncDirIfSupported, fsyncDirOrWarn, isAtomicTempOf, mkdirDurable, processIsAlive } from './fsutil';
import { isSandboxedTestProcess, qlbHomeDir } from './home';
import { resolveConfig, stripConfigArgs } from './config';
import { comparePin, CredentialPinRefused, parseCredentialPin, readMachineId, readStoredPin } from './credential-pin';
import {
  inspectHelperSigning,
  verifyHelperIdentity,
  type HelperIdentityVerification,
  type HelperSigningState,
} from './helper-signing';
import {
  isKeychainClientNotStarted,
  isKeychainStillWaiting,
  KeychainClientDisabledInTests,
  keychainClientExec,
  type KeychainKind,
} from './keychain-client';

export interface CredentialBackend {
  readonly kind?: CredentialBackendKind;
  set(service: string, account: string, jsonValue: string): Promise<void>;
  get(service: string, account: string): Promise<string>;
  delete(service: string, account: string): Promise<void>;
  /** Sync variants for use inside a SQLite BEGIN IMMEDIATE (§4.8.2 step 5). */
  setSync(service: string, account: string, jsonValue: string): void;
  getSync(service: string, account: string): string;
  deleteSync(service: string, account: string): void;
  /** Refuses an unusable Keychain helper without sending credential bytes. */
  assertHelperUsable?(): void;
}

/** The CredentialBackend methods that write. */
export const CREDENTIAL_BACKEND_WRITES = ['set', 'delete', 'setSync', 'deleteSync'] as const satisfies readonly (keyof CredentialBackend)[];

export type CredentialBackendKind =
  | 'macos-keychain'
  | 'linux-libsecret'
  | 'linux-file'
  | 'windows-dpapi'
  | 'test-memory';

/** Raised before test mode can construct or invoke the real macOS backend. */
export class NativeKeychainDisabled extends Error {
  readonly code = 'NATIVE_KEYCHAIN_DISABLED';

  constructor() {
    super('native macOS Keychain access is disabled while QLB_TEST_MODE=1');
    this.name = 'NativeKeychainDisabled';
  }
}

export function isQlbTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.QLB_TEST_MODE === '1';
}

export function execFileUtf8(
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptions = {},
): string {
  if (KEYCHAIN_CLIS.includes(file) && (isQlbTestMode() || isSandboxedTestProcess())) throw new NativeKeychainDisabled();
  return execFileSync(file, [...args], { ...options, encoding: 'utf8' }) as string;
}

export type ExecFileSyncFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileSyncOptions & { keychainKind?: KeychainKind },
) => string;

const FAKE_EXECUTOR = Symbol('qlbFakeExecutor');

/** `security add-generic-password` exit status for an already-existing item. */
export const MACOS_SECURITY_DUPLICATE_ITEM_EXIT_STATUS = 45;

type FakeExecutor = ExecFileSyncFn & { [FAKE_EXECUTOR]?: true };

/** Brand an injected executor as a test double permitted in QLB test mode. */
export function markFakeExecutor<T extends ExecFileSyncFn>(exec: T): T {
  Object.defineProperty(exec, FAKE_EXECUTOR, { value: true });
  return exec;
}

export function isFakeExecutor(exec: ExecFileSyncFn): boolean {
  return (exec as FakeExecutor)[FAKE_EXECUTOR] === true;
}

export interface CredentialBackendHost {
  platform: NodeJS.Platform;
  homedir: () => string;
  execFileSync: ExecFileSyncFn;
}

export function defaultCredentialBackendHost(): CredentialBackendHost {
  return {
    platform: process.platform,
    homedir: qlbHomeDir,
    execFileSync: execFileUtf8,
  };
}

/** Adapts the restricted Keychain runner to the legacy backend executor seam. */
export const keychainClientExecFileSync: ExecFileSyncFn = (file, args, options) => String(keychainClientExec(file, args, {
  keychainKind: options?.keychainKind as KeychainKind,
  timeout: options?.timeout as number,
  maxBuffer: options?.maxBuffer,
  encoding: 'utf8',
}));

/** Production macOS uses the no-kill client; marked fakes retain their test seam. */
export function macosKeychainExec(host: CredentialBackendHost): ExecFileSyncFn {
  return isFakeExecutor(host.execFileSync) ? host.execFileSync : keychainClientExecFileSync;
}

export function wrapCredentialError(
  op: string,
  service: string,
  account: string,
  err: unknown,
): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const prefix = `keychain ${op} failed for service=${service} account=${account}: `;
  if (msg.startsWith(prefix) && err instanceof Error) return err;
  const wrapped = new Error(msg.startsWith(prefix) ? msg : `${prefix}${msg}`);
  if (err && typeof err === 'object') {
    const { status, code, reason, writeOutcome } = err as {
      status?: unknown; code?: unknown; reason?: unknown; writeOutcome?: unknown;
    };
    if (status !== undefined) Object.assign(wrapped, { status });
    // Keep `code` so callers such as qlb doctor still recognise a timeout (ETIMEDOUT).
    if (code !== undefined) Object.assign(wrapped, { code });
    if (reason !== undefined) Object.assign(wrapped, { reason });
    if (writeOutcome !== undefined) Object.assign(wrapped, { writeOutcome });
    Object.assign(wrapped, { cause: err });
  }
  return wrapped;
}

/** Whether a credential backend error definitively reports an absent item. */
export function isCredentialNotFound(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const { status, message, cause } = current as { status?: unknown; message?: unknown; cause?: unknown };
    if (status === 44) return true;
    if (typeof message === 'string' && (/\bitem could not be found\b/i.test(message) || /item not found\s*$/i.test(message))) return true;
    current = cause;
  }
  return false;
}

export function credentialItemKey(service: string, account: string): string {
  return `${service}\0${account}`;
}

export function ensurePrivateDir(dir: string): void {
  mkdirDurable(dir, 0o700, fsyncDirOrWarn, 'created-levels');
  chmodBestEffort(dir, 0o700);
}

function atomicWritePrivate(path: string, contents: string): void {
  ensurePrivateDir(dirname(path));
  atomicWriteText(path, contents, {
    mode: 0o600, followSymlinks: false, chmod: 'best-effort', reportEveryFailure: true, syncDirectory: fsyncDirOrWarn,
  });
}

abstract class SyncCredentialBackend implements CredentialBackend {
  abstract readonly kind: CredentialBackendKind;
  abstract setSync(service: string, account: string, jsonValue: string): void;
  abstract getSync(service: string, account: string): string;
  abstract deleteSync(service: string, account: string): void;

  async set(service: string, account: string, jsonValue: string): Promise<void> {
    this.setSync(service, account, jsonValue);
  }

  async get(service: string, account: string): Promise<string> {
    return this.getSync(service, account);
  }

  async delete(service: string, account: string): Promise<void> {
    this.deleteSync(service, account);
  }
}

// --- macOS Keychain (`security` CLI) ---------------------------------------

export const MACOS_SECURITY_BIN = '/usr/bin/security';
const KEYCHAIN_CLIS: readonly string[] = [MACOS_SECURITY_BIN];
/** Bound every macOS Keychain spawn so a locked Keychain cannot hang the CLI. */
export const MACOS_SECURITY_TIMEOUT_MS = 5_000;
/** Location of the signed helper in both source and compiled executions. */
export function defaultKeychainHelperPath(): string {
  // dist/ is directly under the repository root; test compilation uses
  // dist-test/src/. Select by layout rather than whether a binary happens to
  // exist, so a missing build cannot accidentally resolve to a sibling checkout.
  const repositoryRoot = basename(dirname(__dirname)) === 'dist-test'
    ? resolve(__dirname, '..', '..')
    : resolve(__dirname, '..');
  return join(repositoryRoot, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
}

/** A missing helper is an operator-actionable failure, not a generic Keychain error. */
export class KeychainHelperMissingError extends Error {
  readonly code = 'HELPER_MISSING';
  readonly exitCode = 3;

  constructor(readonly path: string) {
    super(`helper-missing: ${path}; run npm run build:helper`);
    this.name = 'KeychainHelperMissingError';
  }
}

function assertHelperPresent(path: string): void {
  if (!existsSync(path)) throw new KeychainHelperMissingError(path);
}

/** Raised before credentials can reach a helper whose current signature is not trusted. */
export class KeychainHelperUntrustedError extends Error {
  readonly code = 'HELPER_UNTRUSTED';
  readonly exitCode = 3;

  constructor(reason: string, remedy = 'npm run build:helper or qlb keychain check-launchd') {
    super(`helper-untrusted: ${reason}; run ${remedy}`);
    this.name = 'KeychainHelperUntrustedError';
  }
}

export type HelperConfigReader = (key: string) => string | null;
type HelperIdentityVerifier = (path: string, pin: string) => HelperIdentityVerification;
type HelperSigningInspector = (path: string) => HelperSigningState | null;

/**
 * Returns null only when no pin can have been recorded (no database yet, or no
 * config table). Any other read failure refuses, so a damaged or unreadable
 * database never downgrades a pinned host to the pinless check.
 */
export function defaultHelperConfigReader(key: string): string | null {
  const dbPath = resolveConfig().dbPath;
  if (!existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value?: unknown } | undefined;
      return typeof row?.value === 'string' ? row.value : null;
    } finally {
      db.close();
    }
  } catch (error) {
    if (/no such table: config\b/.test((error as Error | undefined)?.message ?? '')) return null;
    throw new KeychainHelperUntrustedError('could not read the recorded helper pin from the QLB database');
  }
}

function assertTrustedHelper(
  path: string,
  configReader: HelperConfigReader,
  verifier: HelperIdentityVerifier,
  inspect: HelperSigningInspector,
): void {
  assertHelperPresent(path);
  const pin = configReader('keychain.helperCheckIdentityHash');
  if (!pin) {
    // First-run hosts have no matrix pin yet. Match release installation's
    // pinless gate: codesign --verify --strict plus the exact helper authority.
    const signing = inspect(path);
    if (!signing) throw new KeychainHelperUntrustedError('helper signature did not verify');
    if (signing.authority !== 'QLB Keychain Helper') {
      throw new KeychainHelperUntrustedError(
        `helper signed by ${signing.authority}, expected QLB Keychain Helper`,
      );
    }
    return;
  }
  const verification = verifier(path, pin);
  if (!verification.trusted) throw new KeychainHelperUntrustedError(verification.reason);
}

/** Raised only for cached display reads during the brief Keychain failure backoff. */
export class KeychainBackedOff extends Error {
  readonly code = 'KEYCHAIN_BACKED_OFF';

  constructor(readonly until: number) {
    super('Keychain reads are temporarily backed off after a prior failure');
    this.name = 'KeychainBackedOff';
  }
}

/**
 * Keeps transient Keychain faults from repeatedly blocking display paths.
 * Fresh correctness reads explicitly bypass this state (S42).
 */
export class KeychainReadBackoff {
  private disabledUntil = 0;
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  read<T>(read: () => T, options: { fresh?: boolean } = {}): T {
    const now = this.now();
    if (!options.fresh && now < this.disabledUntil) throw new KeychainBackedOff(this.disabledUntil);
    try {
      return read();
    } catch (err) {
      this.disabledUntil = now + 60_000;
      throw err;
    }
  }
}

export function isSecurityTimeout(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'ETIMEDOUT';
}

export function securityTimeoutError(command: string): Error {
  return Object.assign(
    new Error(`security ${command} timed out after ${MACOS_SECURITY_TIMEOUT_MS / 1_000}s`),
    { code: 'ETIMEDOUT' },
  );
}

export class MacosKeychainBackend extends SyncCredentialBackend {
  readonly kind = 'macos-keychain' as const;
  private readonly exec: ExecFileSyncFn;
  private readonly fakeExecutor: boolean;

  private readonly helperPath?: string;
  private readonly helperConfigReader?: HelperConfigReader;
  private readonly helperIdentityVerifier?: HelperIdentityVerifier;
  private readonly helperSigningInspector?: HelperSigningInspector;

  constructor(opts: {
    execFileSync?: ExecFileSyncFn;
    helperPath?: string;
    /** Injectable config lookup for the matrix-recorded leaf certificate pin. */
    helperConfigReader?: HelperConfigReader;
    /** Injectable only for hermetic codesign verification tests. */
    helperIdentityVerifier?: HelperIdentityVerifier;
    /** Injectable only for hermetic pinless helper-signing tests. */
    helperSigningInspector?: HelperSigningInspector;
  } = {}) {
    super();
    this.exec = opts.execFileSync ?? keychainClientExecFileSync;
    this.fakeExecutor = isFakeExecutor(this.exec);
    this.helperPath = opts.helperPath;
    this.helperConfigReader = opts.helperConfigReader;
    this.helperIdentityVerifier = opts.helperIdentityVerifier;
    this.helperSigningInspector = opts.helperSigningInspector;
    if (isQlbTestMode() && !this.fakeExecutor) throw new NativeKeychainDisabled();
  }

  setSync(service: string, account: string, jsonValue: string): void {
    this.assertNativeAccessEnabled();
    const helper = this.helperPath ?? defaultKeychainHelperPath();
    this.assertHelperUsable();
    const valueHex = Buffer.from(jsonValue, 'utf8').toString('hex');
    const options = {
      encoding: 'utf8' as const, stdio: 'ignore' as const, timeout: MACOS_SECURITY_TIMEOUT_MS,
      keychainKind: 'security' as const,
    };
    const fail = () => {
      // Child-process errors can include payload material, so never keep their message.
      throw new Error(`keychain set failed for service=${service} account=${account}`);
    };

    try {
      // Creation must grant both trusted applications; updates retain those permissions.
      this.exec(MACOS_SECURITY_BIN, [
        'add-generic-password', '-a', account, '-s', service, '-X', valueHex,
        '-T', helper, '-T', MACOS_SECURITY_BIN,
      ], options);
      return;
    } catch (err) {
      if (isKeychainStillWaiting(err) || isKeychainClientNotStarted(err) || err instanceof KeychainClientDisabledInTests) {
        throw Object.assign(err as object, { writeOutcome: 'not-started' });
      }
      if (isSecurityTimeout(err)) {
        throw Object.assign(securityTimeoutError('add-generic-password'), { writeOutcome: 'unknown' });
      }
      if (err && typeof err === 'object' && (err as { writeOutcome?: unknown }).writeOutcome === 'unknown') {
        throw Object.assign(new Error(`keychain set failed for service=${service} account=${account}`), {
          code: (err as { code?: unknown }).code,
          writeOutcome: 'unknown',
        });
      }
      if (!(err && typeof err === 'object'
        && (err as { status?: unknown }).status === MACOS_SECURITY_DUPLICATE_ITEM_EXIT_STATUS)) fail();
    }

    try {
      this.exec(MACOS_SECURITY_BIN, [
        'add-generic-password', '-U', '-a', account, '-s', service, '-X', valueHex,
      ], options);
    } catch (err) {
      if (isKeychainStillWaiting(err) || isKeychainClientNotStarted(err) || err instanceof KeychainClientDisabledInTests) {
        throw Object.assign(err as object, { writeOutcome: 'not-started' });
      }
      if (isSecurityTimeout(err)) {
        throw Object.assign(securityTimeoutError('add-generic-password'), { writeOutcome: 'unknown' });
      }
      if (err && typeof err === 'object' && (err as { writeOutcome?: unknown }).writeOutcome === 'unknown') {
        throw Object.assign(new Error(`keychain set failed for service=${service} account=${account}`), {
          code: (err as { code?: unknown }).code,
          writeOutcome: 'unknown',
        });
      }
      fail();
    }
  }

  getSync(service: string, account: string): string {
    this.assertNativeAccessEnabled();
    try {
      const stdout = this.exec(
        MACOS_SECURITY_BIN,
        ['find-generic-password', '-a', account, '-w', '-s', service],
        { encoding: 'utf8', timeout: MACOS_SECURITY_TIMEOUT_MS, keychainKind: 'security' },
      );
      return stdout.replace(/\n$/, '');
    } catch (err) {
      if (isKeychainStillWaiting(err) || isKeychainClientNotStarted(err)) {
        throw wrapCredentialError('get', service, account, err);
      }
      if (isSecurityTimeout(err)) {
        throw wrapCredentialError('get', service, account, securityTimeoutError('find-generic-password'));
      }
      throw wrapCredentialError('get', service, account, err);
    }
  }

  deleteSync(service: string, account: string): void {
    this.assertNativeAccessEnabled();
    const helper = this.helperPath ?? defaultKeychainHelperPath();
    this.assertHelperUsable();
    try {
      this.exec(helper, ['delete', service, account], {
        encoding: 'utf8', timeout: MACOS_SECURITY_TIMEOUT_MS, keychainKind: 'helper',
      });
    } catch (err) {
      if (err instanceof KeychainHelperMissingError) throw err;
      if (isKeychainStillWaiting(err) || isKeychainClientNotStarted(err)) {
        throw wrapCredentialError('delete', service, account, Object.assign(err as object, { writeOutcome: 'not-started' }));
      }
      if (isSecurityTimeout(err)) {
        throw wrapCredentialError('delete', service, account, Object.assign(
          securityTimeoutError('keychain helper delete'), { writeOutcome: 'unknown' },
        ));
      }
      throw wrapCredentialError('delete', service, account, err);
    }
  }

  /** Verifies helper trust without sending any credential bytes to it. */
  assertHelperUsable(): void {
    this.assertNativeAccessEnabled();
    const helper = this.helperPath ?? defaultKeychainHelperPath();
    // A plain fake executor cannot invoke a real helper. Tests opt into this
    // gate explicitly with either injected dependency, so production always
    // reads and verifies the pin immediately before the helper spawn.
    if (!this.fakeExecutor || this.helperConfigReader || this.helperIdentityVerifier || this.helperSigningInspector) {
      assertTrustedHelper(
        helper,
        this.helperConfigReader ?? defaultHelperConfigReader,
        this.helperIdentityVerifier ?? verifyHelperIdentity,
        this.helperSigningInspector ?? inspectHelperSigning,
      );
    }
  }

  private assertNativeAccessEnabled(): void {
    if (isQlbTestMode() && !this.fakeExecutor) throw new NativeKeychainDisabled();
  }
}

/** Ephemeral credential backend used whenever QLB_TEST_MODE=1. */
export class InMemoryCredentialBackend extends SyncCredentialBackend {
  readonly kind = 'test-memory' as const;
  private readonly items = new Map<string, string>();

  setSync(service: string, account: string, jsonValue: string): void {
    this.items.set(credentialItemKey(service, account), jsonValue);
  }

  getSync(service: string, account: string): string {
    const value = this.items.get(credentialItemKey(service, account));
    if (value === undefined) {
      throw new Error(`keychain get failed for service=${service} account=${account}: item not found`);
    }
    return value;
  }

  deleteSync(service: string, account: string): void {
    const key = credentialItemKey(service, account);
    if (!this.items.delete(key)) {
      throw new Error(`keychain delete failed for service=${service} account=${account}: item not found`);
    }
  }
}

// --- Linux encrypted file store -------------------------------------------
//
// TRADEOFF: encrypted at rest, NOT secured by an OS keychain. A random
// 32-byte AES-256-GCM key is stored in `~/.qlb/.credkey` (mode 0600).
// Anyone who can read both that key file and `~/.qlb/credentials-linux.json`
// (the same user, root, a copied home directory) can decrypt the secrets.
// There is no passphrase, TPM, or login-session binding.

export const LINUX_CREDENTIALS_FILENAME = 'credentials-linux.json';
export const LINUX_CRED_KEY_FILENAME = '.credkey';

interface EncryptedItem {
  iv: string;
  tag: string;
  data: string;
}

interface LinuxFileStore {
  version: 1;
  algo: 'aes-256-gcm';
  items: Record<string, EncryptedItem>;
}

let pinnedLinuxStore: (dir: string, key: Buffer) => LinuxEncryptedFileBackend;

export class LinuxEncryptedFileBackend extends SyncCredentialBackend {
  readonly kind = 'linux-file' as const;
  readonly filePath: string;
  readonly keyPath: string;
  private readonly dir: string;
  #pinnedKey: Buffer | null = null;

  static {
    pinnedLinuxStore = (dir, key) => {
      const store = new LinuxEncryptedFileBackend({ dir });
      store.#pinnedKey = key;
      return store;
    };
  }

  constructor(opts: { dir: string; filePath?: string; keyPath?: string }) {
    super();
    this.dir = opts.dir;
    this.filePath = opts.filePath ?? join(opts.dir, LINUX_CREDENTIALS_FILENAME);
    this.keyPath = opts.keyPath ?? join(opts.dir, LINUX_CRED_KEY_FILENAME);
  }

  setSync(service: string, account: string, jsonValue: string): void {
    const pinned = this.verifiedKey();
    try {
      this.locked(() => {
        if (pinned !== null) removeDeadKeyLeftovers(this.keyPath);
        const key = pinned ?? loadKeyUnderLock(this.keyPath, this.filePath);
        syncKeyDirectory(this.keyPath);
        const store = readLinuxStore(this.filePath);
        store.items[credentialItemKey(service, account)] = encryptAesGcm(key, jsonValue);
        this.writeStore(store);
      });
    } catch (err) {
      throw wrapCredentialError('set', service, account, err);
    }
  }

  getSync(service: string, account: string): string {
    const pinned = this.verifiedKey();
    try {
      ensurePrivateDir(this.dir);
      const key = pinned ?? this.loadOrCreateKey();
      const store = readLinuxStore(this.filePath);
      const item = store.items[credentialItemKey(service, account)];
      if (!item) {
        throw new Error(
          `keychain get failed for service=${service} account=${account}: item not found`,
        );
      }
      return decryptAesGcm(key, item);
    } catch (err) {
      throw wrapCredentialError('get', service, account, err);
    }
  }

  deleteSync(service: string, account: string): void {
    this.verifiedKey();
    try {
      this.locked(() => {
        const store = readLinuxStore(this.filePath);
        const k = credentialItemKey(service, account);
        if (!Object.prototype.hasOwnProperty.call(store.items, k)) {
          throw new Error(
            `keychain delete failed for service=${service} account=${account}: item not found`,
          );
        }
        delete store.items[k];
        this.writeStore(store);
      });
    } catch (err) {
      throw wrapCredentialError('delete', service, account, err);
    }
  }

  private verifiedKey(): Buffer | null {
    if (this.#pinnedKey !== null || isQlbTestMode()) return this.#pinnedKey;
    throw new CredentialPinRefused('credential-backend-unverified', `the credential store in ${this.dir} was opened without the credential pin check`);
  }

  private loadOrCreateKey(): Buffer {
    const key = readKeyFile(this.keyPath);
    if (key?.length === KEY_BYTES) return key;
    return this.locked(() => loadKeyUnderLock(this.keyPath, this.filePath));
  }

  private locked<T>(fn: () => T): T {
    ensurePrivateDir(this.dir);
    return withCredentialLock(this.keyPath, fn);
  }

  private writeStore(store: LinuxFileStore): void {
    atomicWritePrivate(this.filePath, `${JSON.stringify(store, null, 2)}\n`);
  }
}

export interface LinuxPinSite {
  dir: string;
  dbPaths: readonly [string, ...string[]];
  root: string;
}

type PinnedHost = { kind: 'linux-file'; machineId: string | null; keyId: string | null };

const PIN_REMEDY = 'these credentials were not made for this host and store; see docs/CREDENTIAL-SAFETY.md, "The Linux credential pin"';

export function openPinnedLinuxStore(site: LinuxPinSite): LinuxEncryptedFileBackend {
  const keyPath = join(site.dir, LINUX_CRED_KEY_FILENAME);
  const key = readUsableKey(keyPath);
  const host: PinnedHost = { kind: 'linux-file', machineId: readMachineId(site.root), keyId: key === null ? null : credentialKeyId(key) };
  for (const dbPath of site.dbPaths) refuseUnlessPinned(dbPath, host, keyPath);
  return pinnedLinuxStore(site.dir, key!);
}

function readUsableKey(keyPath: string): Buffer | null {
  try {
    const key = readKeyFile(keyPath);
    return key?.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

function refuseUnlessPinned(dbPath: string, host: PinnedHost, keyPath: string): void {
  const stored = readStoredPin(dbPath);
  if (stored.kind === 'absent') {
    throw new CredentialPinRefused('credential-backend-unpinned', `${dbPath} holds no credential pin; a new Linux host runs qlb lifecycle init-greenfield first`);
  }
  if (stored.kind === 'unreadable') {
    throw new CredentialPinRefused('credential-backend-unpinned', `the credential pin in ${dbPath} could not be read (${stored.reason})`);
  }
  const comparison = comparePin(typeof stored.value === 'string' ? parseCredentialPin(stored.value) : null, host);
  switch (comparison) {
    case 'match': return;
    case 'credential-backend-changed':
      throw new CredentialPinRefused(comparison, `the credential pin in ${dbPath} names a backend other than the Linux file store, or does not parse; ${PIN_REMEDY}`);
    case 'credential-host-changed':
      throw new CredentialPinRefused(comparison, `the credential pin in ${dbPath} was written on another host, or this host's machine id could not be read; ${PIN_REMEDY}`);
    case 'credential-key-foreign':
      throw new CredentialPinRefused(comparison, `${keyPath} is missing, unreadable, or not the key the credential pin in ${dbPath} names; ${PIN_REMEDY}`);
  }
}

const KEY_BYTES = 32;
const KEY_LOCK_WAIT_MS = 10_000;
const KEY_LOCK_RETRY_MS = 10;
const KEY_DIR_SYNC_ATTEMPTS = 3;
const OWNED_NAME = /^([1-9]\d*)\.[a-f0-9]{16}(?:\.tmp)?$/;
const OWNERLESS_STAGED_GRACE_MS = 60 * 60_000;

// One-way: the id names a key without revealing it (plan r3, C3 and C10).
const KEY_ID_LABEL = 'qlb credkey id v1';

function credentialKeyId(key: Buffer): string {
  return createHmac('sha256', key).update(KEY_ID_LABEL).digest().subarray(0, 16).toString('hex');
}

/** The id of the Linux file store's key in `dir`, read without creating it; null when there is no 32-byte key. */
export function readLinuxCredentialKeyId(dir: string): string | null {
  const key = readKeyFile(join(dir, LINUX_CRED_KEY_FILENAME));
  return key?.length === KEY_BYTES ? credentialKeyId(key) : null;
}

/**
 * Runs `fn` under the Linux file store's credential lock with the id of `dir`'s key, which it adopts or, when missing,
 * creates. A credential file in `dir` means the key may already protect credentials this run did not make, so `fn`
 * gets null and no key is read or written. The lock is held until `fn` returns.
 */
export function withPinnableLinuxKey<T>(dir: string, fn: (keyId: string | null) => T): T {
  ensurePrivateDir(dir);
  const keyPath = join(dir, LINUX_CRED_KEY_FILENAME);
  return withCredentialLock(keyPath, () => {
    if (readdirSync(dir).some((name) => name === LINUX_CREDENTIALS_FILENAME || isAtomicTempOf(name, LINUX_CREDENTIALS_FILENAME))) return fn(null);
    const key = loadKeyUnderLock(keyPath, join(dir, LINUX_CREDENTIALS_FILENAME));
    syncKeyDirectory(keyPath);
    return fn(credentialKeyId(key));
  });
}

function readKeyFile(keyPath: string): Buffer | null {
  try {
    return readFileSync(keyPath);
  } catch (err) {
    if (errno(err) === 'ENOENT') return null;
    throw err;
  }
}

function syncKeyDirectory(keyPath: string): void {
  let failure: unknown;
  for (let attempt = 0; attempt < KEY_DIR_SYNC_ATTEMPTS; attempt += 1) {
    try {
      fsyncDirIfSupported(dirname(keyPath));
      return;
    } catch (err) {
      failure = err;
    }
  }
  throw new Error(
    `credential key ${keyPath} is on disk, but its directory could not be synced after ${KEY_DIR_SYNC_ATTEMPTS} tries (${errno(failure) ?? 'unknown error'}), so the key may not survive a crash; the credential was not saved. `
    + `Keep ${keyPath}: a retry reuses it, and any credential already saved needs it. Retry once ${dirname(keyPath)} can be synced`,
    { cause: failure },
  );
}

function readLinuxStore(path: string): LinuxFileStore {
  if (!existsSync(path)) {
    return { version: 1, algo: 'aes-256-gcm', items: {} };
  }
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`credential file ${path} is not a JSON object`);
  }
  const obj = parsed as Partial<LinuxFileStore>;
  if (obj.version !== 1 || obj.algo !== 'aes-256-gcm' || !obj.items || typeof obj.items !== 'object') {
    throw new Error(`credential file ${path} has an unsupported format`);
  }
  return { version: 1, algo: 'aes-256-gcm', items: obj.items };
}

function storeIsProvenEmpty(storePath: string): boolean {
  try {
    return Object.keys(readLinuxStore(storePath).items).length === 0;
  } catch {
    return false;
  }
}

function loadKeyUnderLock(keyPath: string, storePath: string): Buffer {
  removeDeadKeyLeftovers(keyPath);
  const existing = readKeyFile(keyPath);
  if (existing?.length === KEY_BYTES) return existing;
  if (!storeIsProvenEmpty(storePath)) {
    throw new Error(
      `credential key file ${keyPath} ${existing ? `is not ${KEY_BYTES} bytes` : 'is missing'} but ${storePath} holds saved credentials or cannot be read; `
      + `restore ${keyPath} from a backup, or move ${storePath} aside to start over without those credentials`,
    );
  }
  const key = randomBytes(KEY_BYTES);
  atomicWriteBytes(keyPath, key, {
    mode: 0o600, followSymlinks: false, chmod: 'best-effort', reportEveryFailure: true, syncDirectory: fsyncDirOrWarn,
  });
  return key;
}

function ownerIsAlive(ownedName: string): boolean {
  const match = OWNED_NAME.exec(ownedName);
  return match === null || processIsAlive(Number(match[1]));
}

function readOrEmpty(read: () => string): string {
  try {
    return read();
  } catch {
    return '';
  }
}

function ownScope(): string {
  return [
    readOrEmpty(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()),
    readOrEmpty(() => readlinkSync('/proc/self/ns/pid')),
    readOrEmpty(() => readlinkSync('/proc/self/ns/time')),
  ].join(' ');
}

function processStartTime(pid: number): string {
  return readOrEmpty(() => {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  });
}

function ownIdentity(): string {
  const started = processStartTime(process.pid);
  return started === '' ? '' : `${ownScope()} ${started}`;
}

function holderIsLive(holderPath: string): boolean {
  let identity = '';
  try {
    identity = readFileSync(holderPath, 'utf8');
  } catch (err) {
    if (errno(err) === 'ENOENT') return false;
  }
  return identityIsLive(basename(holderPath), identity);
}

function identityIsLive(name: string, identity: string): boolean {
  const fields = identity.split(' ');
  if (fields.length !== 4) return ownerIsAlive(name);
  if (fields.slice(0, 3).join(' ') !== ownScope()) return true;
  if (!ownerIsAlive(name)) return false;
  const current = processStartTime(Number(OWNED_NAME.exec(name)?.[1]));
  return current === '' || current === fields[3];
}

function removeDeadKeyLeftovers(keyPath: string): void {
  const dir = dirname(keyPath);
  const prefixes = [`.qlb-${basename(keyPath)}.`, `${basename(keyPath)}.lock.`];
  for (const name of readdirSync(dir)) {
    const prefix = prefixes.find((candidate) => name.startsWith(candidate));
    if (prefix === undefined) continue;
    const owned = name.slice(prefix.length);
    if (ownerIsAlive(owned)) continue;
    const path = join(dir, name);
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch (err) {
      if (errno(err) === 'ENOENT') continue;
      throw err;
    }
    if (prefix === prefixes[1] && stagedLockIsLive(path, owned, stat.mtimeMs)) continue;
    if (stat.isDirectory()) chmodBestEffort(path, 0o700);
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      console.warn(`qlb: could not remove ${path} (${errno(err) ?? 'unknown error'}), a dead credential lock leftover; it does not block saves, so remove it by hand`);
    }
  }
}

function stagedLockIsLive(staged: string, owned: string, builtAtMs: number): boolean {
  let identity: string;
  try {
    identity = readFileSync(join(staged, owned), 'utf8');
  } catch {
    return Date.now() - builtAtMs < OWNERLESS_STAGED_GRACE_MS;
  }
  return identityIsLive(owned, identity);
}

function withCredentialLock<T>(keyPath: string, fn: () => T): T {
  const lock = `${keyPath}.lock`;
  const owner = `${process.pid}.${randomBytes(8).toString('hex')}`;
  const staged = `${lock}.${owner}`;
  mkdirSync(staged, { mode: 0o700 });
  try {
    chmodBestEffort(staged, 0o700);
    const building = join(staged, `${owner}.tmp`);
    writeFileSync(building, ownIdentity(), { mode: 0o600 });
    chmodBestEffort(building, 0o600);
    renameSync(building, join(staged, owner));
    acquireKeyLock(staged, lock);
  } catch (err) {
    rmSync(staged, { recursive: true, force: true });
    throw err;
  }
  try {
    return fn();
  } finally {
    renameSync(lock, staged);
    rmSync(staged, { recursive: true, force: true });
  }
}

function acquireKeyLock(staged: string, lock: string): void {
  const deadline = performance.now() + KEY_LOCK_WAIT_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      renameSync(staged, lock);
      return;
    } catch (err) {
      if (errno(err) !== 'ENOTEMPTY' && errno(err) !== 'EEXIST') throw err;
    }
    let holders: string[];
    try {
      holders = readdirSync(lock);
    } catch (err) {
      if (errno(err) === 'ENOENT') continue;
      throw err;
    }
    if (!holders.some((holder) => holderIsLive(join(lock, holder)))) {
      for (const holder of holders) rmSync(join(lock, holder), { force: true });
      continue;
    }
    if (performance.now() > deadline) {
      throw new Error(`credential key lock ${lock} is still held by ${holders.join(', ')}; if no QLB process is using ${dirname(lock)}, remove ${lock}`);
    }
    Atomics.wait(pause, 0, 0, KEY_LOCK_RETRY_MS);
  }
}

function encryptAesGcm(key: Buffer, plaintext: string): EncryptedItem {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptAesGcm(key: Buffer, item: EncryptedItem): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(item.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(item.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(item.data, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

// --- Windows DPAPI via PowerShell ------------------------------------------
//
// Encrypt: ConvertTo-SecureString -AsPlainText | ConvertFrom-SecureString
// (DPAPI, bound to the current Windows user). Decrypt reverses that.
// Plaintext is passed on stdin, never as a command-line argument.

export const WINDOWS_CREDENTIALS_FILENAME = 'credentials-windows.json';
export const WINDOWS_POWERSHELL_EXE = 'powershell.exe';
export const WINDOWS_POWERSHELL_BASE_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-Command',
] as const;

export const DPAPI_ENCRYPT_SCRIPT =
  "$ErrorActionPreference = 'Stop'\n" +
  '$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)\n' +
  '$plain = $in.ReadToEnd()\n' +
  '$in.Close()\n' +
  '$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force\n' +
  '$blob = ConvertFrom-SecureString $secure\n' +
  '[Console]::Out.Write($blob)\n';

export const DPAPI_DECRYPT_SCRIPT =
  "$ErrorActionPreference = 'Stop'\n" +
  '$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)\n' +
  '$blob = $in.ReadToEnd().Trim()\n' +
  '$in.Close()\n' +
  '$ss = ConvertTo-SecureString -String $blob\n' +
  '$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)\n' +
  'try {\n' +
  '  $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)\n' +
  '  [Console]::Out.Write($plain)\n' +
  '} finally {\n' +
  '  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)\n' +
  '}\n';

interface WindowsFileStore {
  version: 1;
  items: Record<string, string>;
}

export class WindowsDpapiBackend extends SyncCredentialBackend {
  readonly kind = 'windows-dpapi' as const;
  readonly filePath: string;
  private readonly exec: ExecFileSyncFn;
  private readonly powershell: string;

  constructor(opts: {
    filePath: string;
    execFileSync?: ExecFileSyncFn;
    powershellPath?: string;
  }) {
    super();
    this.filePath = opts.filePath;
    this.exec = opts.execFileSync ?? execFileUtf8;
    this.powershell = opts.powershellPath ?? WINDOWS_POWERSHELL_EXE;
  }

  setSync(service: string, account: string, jsonValue: string): void {
    try {
      const blob = this.dpapi('encrypt', jsonValue);
      const store = this.readStore();
      store.items[credentialItemKey(service, account)] = blob;
      this.writeStore(store);
    } catch (err) {
      throw wrapCredentialError('set', service, account, err);
    }
  }

  getSync(service: string, account: string): string {
    try {
      const store = this.readStore();
      const blob = store.items[credentialItemKey(service, account)];
      if (blob == null) {
        throw new Error(
          `keychain get failed for service=${service} account=${account}: item not found`,
        );
      }
      return this.dpapi('decrypt', blob).replace(/\n$/, '');
    } catch (err) {
      throw wrapCredentialError('get', service, account, err);
    }
  }

  deleteSync(service: string, account: string): void {
    try {
      const store = this.readStore();
      const k = credentialItemKey(service, account);
      if (!Object.prototype.hasOwnProperty.call(store.items, k)) {
        throw new Error(
          `keychain delete failed for service=${service} account=${account}: item not found`,
        );
      }
      delete store.items[k];
      this.writeStore(store);
    } catch (err) {
      throw wrapCredentialError('delete', service, account, err);
    }
  }

  private dpapi(op: 'encrypt' | 'decrypt', payload: string): string {
    const script = op === 'encrypt' ? DPAPI_ENCRYPT_SCRIPT : DPAPI_DECRYPT_SCRIPT;
    const stdout = this.exec(
      this.powershell,
      [...WINDOWS_POWERSHELL_BASE_ARGS, script],
      { encoding: 'utf8', input: payload },
    );
    return String(stdout).replace(/\r?\n$/, '');
  }

  private readStore(): WindowsFileStore {
    if (!existsSync(this.filePath)) {
      return { version: 1, items: {} };
    }
    const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`credential file ${this.filePath} is not a JSON object`);
    }
    const obj = parsed as Partial<WindowsFileStore>;
    if (obj.version !== 1 || !obj.items || typeof obj.items !== 'object') {
      throw new Error(`credential file ${this.filePath} has an unsupported format`);
    }
    return { version: 1, items: obj.items };
  }

  private writeStore(store: WindowsFileStore): void {
    atomicWritePrivate(this.filePath, `${JSON.stringify(store, null, 2)}\n`);
  }
}

// --- dispatch --------------------------------------------------------------

export function selectBackendKind(opts: { platform: NodeJS.Platform }): Exclude<CredentialBackendKind, 'linux-libsecret' | 'test-memory'> {
  switch (opts.platform) {
    case 'darwin':
      return 'macos-keychain';
    case 'win32':
      return 'windows-dpapi';
    default:
      return 'linux-file';
  }
}

class PinCheckedLinuxBackend extends SyncCredentialBackend {
  readonly kind = 'linux-file' as const;

  constructor(private readonly openPinned: () => LinuxEncryptedFileBackend) {
    super();
  }

  setSync(service: string, account: string, jsonValue: string): void {
    this.openPinned().setSync(service, account, jsonValue);
  }

  getSync(service: string, account: string): string {
    return this.openPinned().getSync(service, account);
  }

  deleteSync(service: string, account: string): void {
    this.openPinned().deleteSync(service, account);
  }
}

/**
 * The legacy commands whose `--db <path>` replaces the configured store (`withStore`, `runMigrate`, `runProxy` and the
 * audit reader in `src/app.ts`), by the leading words that reach their parser: `parseArgs` matches the first word, and
 * a registry name such as `codex gate` stands for its legacy words.
 */
export const DB_OVERRIDE_COMMANDS: readonly (readonly string[])[] = [
  ['migrate'], ['policy'], ['codex', 'gate'], ['proxy'], ['consume'], ['retire', '--native'], ['retire', 'native'],
  ['native-resync'], ['override'], ['accounts'], ['audit'],
];

/**
 * The stores a command opens, which the pin check reads. A command in `DB_OVERRIDE_COMMANDS` given `--db <path>` opens
 * that store and never the configured one. Any other command line may open the configured store, so it is checked
 * together with every store named after `--db`. Every `--db` is checked, since `migrate` reads the last and the others
 * the first.
 */
function pinCheckedStores(argv: readonly string[], configured: string): readonly [string, ...string[]] {
  const words = stripConfigArgs(['', '', ...argv]).slice(2);
  const named = words.flatMap((arg, i) => (arg === '--db' && i + 1 < words.length ? [words[i + 1]] : []));
  const replacesConfigured = DB_OVERRIDE_COMMANDS.some((command) => command.every((word, i) => words[i] === word));
  const [first, ...rest] = named;
  return replacesConfigured && first !== undefined ? [first, ...rest] : [configured, ...named];
}

export interface CreateCredentialBackendOptions {
  /** Injectable only for backend-dispatch tests; production uses process.env. */
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  root?: string;
}

export function createRawCredentialBackend(
  host: CredentialBackendHost = defaultCredentialBackendHost(),
  options: CreateCredentialBackendOptions = {},
): CredentialBackend {
  if (isQlbTestMode(options.env)) return new InMemoryCredentialBackend();
  const { homedir: homeDir } = host;
  const qlbDir = join(homeDir(), '.qlb');
  switch (selectBackendKind({ platform: host.platform })) {
    case 'macos-keychain':
      return new MacosKeychainBackend({ execFileSync: macosKeychainExec(host) });
    case 'linux-file': {
      const argv = options.argv ?? process.argv.slice(2);
      const configured = resolveConfig({ argv, env: options.env, home: homeDir(), warn: () => {} }).dbPath;
      const site: LinuxPinSite = { dir: qlbDir, dbPaths: pinCheckedStores(argv, configured), root: options.root ?? '/' };
      return new PinCheckedLinuxBackend(() => openPinnedLinuxStore(site));
    }
    case 'windows-dpapi':
      return new WindowsDpapiBackend({
        filePath: join(qlbDir, WINDOWS_CREDENTIALS_FILENAME),
        execFileSync: host.execFileSync,
      });
  }
}
