/*
 * Ported from claude-swap 0.28.0.
 * Upstream file(s): src/claude_swap/claude_locks.py:46-70,75-93,94-127,129-197,198-228.
 * License: MIT.
 * Modified for QLB. See NOTICE.
 */

// Gate lock order is consume → switch; the switch lock is not reentrant.
// Never acquire a consume lock while holding the switch lock.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { basename, dirname, join } from 'node:path';
import { checkedWrites } from './checked-writes';
import { qlbHomeDir } from './home';
import { sightProcess } from './process-sighting';

/** Claude Code's `proper-lockfile` stale interval for OAuth-refresh locks. */
export const CREDENTIALS_STALENESS_MS = 60_000;
/** Claude Code's older default stale interval for its global config lock. */
export const CONFIG_STALENESS_MS = 10_000;
/** Refresh lock directory mtime more often than Claude Code's five-second cadence. */
export const TOUCH_INTERVAL_MS = 3_000;
/** Maximum time spent waiting for each individual lock directory. */
export const DEFAULT_TIMEOUT_MS = 9_000;
export const CLAUDE_LOCKED_POST_TIMEOUT_MS = 6_000;
const RETRY_MIN_MS = 250;
const RETRY_JITTER_MS = 250;
/** Sibling directory suffix used to serialize stale-lock takeovers. */
export const TAKEOVER_SUFFIX = '.takeover';
/** A stale takeover directory is abandoned after this long. */
export const TAKEOVER_STALENESS_MS = 5_000;
/**
 * Codex publishes after synchronous Keychain/SQLite work, which can block the
 * Node mtime toucher. Give an interactive holder substantially longer than the
 * ordinary credential lease before another QLB process may take it over.
 */
export const CODEX_AUTH_STALENESS_MS = 5 * CREDENTIALS_STALENESS_MS;

export class ClaudeCodeLockTimeout extends Error {
  constructor(lockDir: string) {
    super(`Could not acquire ${basename(lockDir)} — Claude Code appears to be refreshing credentials. Retry in a few seconds.`);
    this.name = 'ClaudeCodeLockTimeout';
  }
}

/** The caller gave up its wait for a lock: its `signal` was aborted. It holds nothing. */
export class LockWaitAborted extends ClaudeCodeLockTimeout {
  constructor(lockDir: string) {
    super(lockDir);
    this.message = `Stopped waiting for ${basename(lockDir)}.`;
    this.name = 'LockWaitAborted';
  }
}

const credentialLocksHandle = Symbol('credential-locks-handle');
const configLockHandle = Symbol('config-lock-handle');

/** Opaque capability, valid only while withClaudeCredentialLocks invokes its callback. */
export interface HeldClaudeCredentialLocks {
  readonly [credentialLocksHandle]: true;
}
/** Opaque capability, valid only while withClaudeConfigLock invokes its callback. */
export interface HeldClaudeConfigLock {
  readonly [configLockHandle]: true;
}

const activeCredentialLockHandles = new WeakSet<HeldClaudeCredentialLocks>();
const activeConfigLockHandles = new WeakSet<HeldClaudeConfigLock>();
const activeCredentialLockPaths = new WeakMap<HeldClaudeCredentialLocks, ClaudeLockPaths>();
const activeConfigLockPaths = new WeakMap<HeldClaudeConfigLock, ClaudeLockPaths>();

export class ClaudeCredentialLocksRequired extends Error {
  constructor() {
    super('Claude credential locks must be held by the caller');
    this.name = 'ClaudeCredentialLocksRequired';
  }
}

export class ClaudeConfigLockRequired extends Error {
  constructor() {
    super('Claude config lock must be held by the caller');
    this.name = 'ClaudeConfigLockRequired';
  }
}

/** Fail fast unless this callback's active credential-lock capability was supplied. */
export function assertClaudeCredentialLocksHeld(
  handle: HeldClaudeCredentialLocks | undefined,
  options: ClaudeLockOptions = {},
): asserts handle is HeldClaudeCredentialLocks {
  const expected = claudeLockPaths(options);
  const heldPaths = handle && activeCredentialLockPaths.get(handle);
  if (!handle || !activeCredentialLockHandles.has(handle) ||
    heldPaths?.oauthRefreshLockDir !== expected.oauthRefreshLockDir ||
    heldPaths?.credentialsLockDir !== expected.credentialsLockDir) {
    throw new ClaudeCredentialLocksRequired();
  }
}

/** Fail fast unless this callback's active config-lock capability was supplied. */
export function assertClaudeConfigLockHeld(
  handle: HeldClaudeConfigLock | undefined,
  options: ClaudeLockOptions = {},
): asserts handle is HeldClaudeConfigLock {
  const expected = claudeLockPaths(options);
  const heldPaths = handle && activeConfigLockPaths.get(handle);
  if (!handle || !activeConfigLockHandles.has(handle) || heldPaths?.configLockDir !== expected.configLockDir) {
    throw new ClaudeConfigLockRequired();
  }
}

/**
 * Location inputs deliberately make all lock operations testable without using a real home.
 * `configDir` takes precedence over `env.CLAUDE_CONFIG_DIR`, as an explicit test/caller input.
 * `configPath` pins the config lock to an already-resolved config file, without
 * re-running the legacy selection heuristic.
 */
export interface ClaudeLockOptions {
  /** Called once when this holder discovers its lock directory was replaced. */
  onCompromised?: (error: ProperLockfileCompromised) => void;
  home?: string;
  configDir?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stalenessMs?: number;
  touchIntervalMs?: number;
  retryMinMs?: number;
  retryJitterMs?: number;
  /** The clock a lock waits by; tests pass one that counts only requested sleeps. */
  clock?: LockClock;
  /** Once aborted, the lock is not taken: the wait ends with `LockWaitAborted`. */
  signal?: AbortSignal;
  /**
   * With `onCompromised`: the holder records its start time in its owner token, and a lock whose every owner is gone
   * (no such pid, or that pid started at another time) is taken at once rather than once it is stale.
   */
  takeOverDeadOwner?: boolean;
}

/** Times a lock's wait budget (`now`, monotonic milliseconds) and makes its retry sleeps. */
export interface LockClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface ClaudeLockPaths {
  configHome: string;
  oauthRefreshLockDir: string;
  credentialsLockDir: string;
  configLockDir: string;
}

/** QLB's provider-level locks; independent from Claude Code's own lock paths. */
export interface ClaudeGateLockOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stalenessMs?: number;
}

function gateLockHome(options: ClaudeGateLockOptions): string {
  if (options.home) return options.home;
  return qlbHomeDir(options.env ?? process.env);
}

function assertGateLockAccountId(accountId: string): void {
  if (!accountId || /[\0/\\/:]/.test(accountId)) throw new Error('invalid Claude consume-lock account id');
}

/** Serialize refresh-token consumption for one QLB Claude slot. */
export async function withClaudeConsumeLock<T>(
  accountId: string,
  fn: () => Promise<T> | T,
  options: ClaudeGateLockOptions = {},
): Promise<T> {
  assertGateLockAccountId(accountId);
  return withProperLockfile(join(gateLockHome(options), '.qlb', 'locks', `consume-anthropic-${accountId}.lock`), {
    ...options,
    timeoutMs: options.timeoutMs ?? 10_000,
    stalenessMs: options.stalenessMs ?? CREDENTIALS_STALENESS_MS,
  }, fn);
}

export class ClaudeSwitchLockLost extends Error {
  readonly code = 'claude-switch-lock-lost';

  /** `wrote` is true when this holder had already landed a durable write. */
  constructor(cause?: unknown, readonly wrote = false) {
    super('Another QLB process took over the Claude switch lock (switch-anthropic.lock), so this one stopped before its next write.', { cause });
    this.name = 'ClaudeSwitchLockLost';
  }
}

/** Capability valid only during a withClaudeSwitchLock callback. */
export interface HeldClaudeSwitchLock {
  /** Throws ClaudeSwitchLockLost unless this process still owns the lock directory it created. */
  assertHeld(): void;
}

/**
 * One switch-lock holding's write fence. `beforeWrite` checks ownership,
 * remembers the first loss and counts the writes it let through. A holding
 * with no capability (a test's injected lock) is never refused.
 */
export class ClaudeSwitchWriteFence {
  lost: ClaudeSwitchLockLost | undefined;
  writes = 0;

  constructor(private readonly held: HeldClaudeSwitchLock | undefined) {}

  readonly beforeWrite = (): void => {
    if (this.lost) throw this.lost;
    try {
      this.held?.assertHeld();
    } catch (error) {
      this.lost = error instanceof ClaudeSwitchLockLost ? error : new ClaudeSwitchLockLost(error);
      throw this.lost;
    }
    this.writes += 1;
  };

  wrap<T extends object>(target: T, writes: readonly (keyof T & string)[]): T {
    return this.held ? checkedWrites(target, writes, this.beforeWrite) : target;
  }
}

const switchLockHolding = new AsyncLocalStorage<HeldClaudeSwitchLock>();

/**
 * Inside a withClaudeSwitchLock callback, throws ClaudeSwitchLockLost once
 * another process owns the lock; elsewhere a no-op. For writes that follow a
 * blocking read inside one call, such as a slot write's Keychain reads.
 */
export function assertSwitchLockStillHeld(): void {
  switchLockHolding.getStore()?.assertHeld();
}

/**
 * Serialize slot CAS/adoption with Claude switch operations. The callback must
 * call `held.assertHeld()` (or a ClaudeSwitchWriteFence) immediately before
 * each durable write: a holder suspended past the stale interval is reclaimed.
 */
export async function withClaudeSwitchLock<T>(
  fn: (held: HeldClaudeSwitchLock) => Promise<T> | T,
  options: ClaudeGateLockOptions = {},
): Promise<T> {
  return withProperLockfile(join(gateLockHome(options), '.qlb', 'locks', 'switch-anthropic.lock'), {
    ...options,
    timeoutMs: options.timeoutMs ?? 10_000,
    stalenessMs: options.stalenessMs ?? CREDENTIALS_STALENESS_MS,
    // Opt into an owner token; assertHeld reports the loss to the holder.
    onCompromised: () => {},
  }, (proper) => {
    const held: HeldClaudeSwitchLock = {
      assertHeld: () => {
        try {
          proper.assertNotCompromised();
        } catch (error) {
          throw new ClaudeSwitchLockLost(error);
        }
      },
    };
    return switchLockHolding.run(held, () => fn(held));
  });
}

/** Options for QLB's lock around a live Codex auth.json attribution/publish flow. */
export interface CodexAuthLockOptions {
  /** QLB home; the lock is deliberately never placed below CODEX_HOME. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stalenessMs?: number;
  touchIntervalMs?: number;
  retryMinMs?: number;
  retryJitterMs?: number;
  /** Once aborted, the lock is not taken: the wait ends with `LockWaitAborted`. */
  signal?: AbortSignal;
}

/** QLB-owned, inter-process lock location for the one live Codex credential. */
export function codexAuthLockDir(options: CodexAuthLockOptions = {}): string {
  const home = options.home ?? qlbHomeDir(options.env);
  return join(home, '.qlb', 'locks', 'codex-auth.lock');
}

function resolvedEnv({ env = process.env }: ClaudeLockOptions): NodeJS.ProcessEnv {
  return env;
}

function resolvedHome(options: ClaudeLockOptions): string {
  if (options.home) return options.home;
  const env = resolvedEnv(options);
  if (env.QLB_TEST_MODE === '1') return qlbHomeDir(env);
  const fromEnv = env.HOME;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : qlbHomeDir(env);
}

function resolvedConfigHome(options: ClaudeLockOptions): string {
  const fromEnv = resolvedEnv(options).CLAUDE_CONFIG_DIR;
  return options.configDir ?? (typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(resolvedHome(options), '.claude'));
}

/**
 * Resolve C-swap/Claude Code lock paths, choosing legacy `<config-home>/.config.json`
 * only when Claude Code's `_pick_global_config` rule would select it.
 */
export function claudeLockPaths(options: ClaudeLockOptions = {}): ClaudeLockPaths {
  const configHome = resolvedConfigHome(options);
  const legacyGlobalConfig = join(configHome, '.config.json');
  const globalConfig = options.configPath ?? join((options.configDir ?? resolvedEnv(options).CLAUDE_CONFIG_DIR) || resolvedHome(options), '.claude.json');
  let pickedGlobalConfig = globalConfig;
  if (!options.configPath) {
    try {
      const legacy = statSync(legacyGlobalConfig);
      if (legacy.isFile() && (legacy.size > 0 || ((legacy.mode & 0o222) !== 0 && !existsSync(globalConfig)))) {
        pickedGlobalConfig = legacyGlobalConfig;
      }
    } catch {
      // A missing, inaccessible, or otherwise invalid legacy path makes the global file win.
    }
  }
  return {
    configHome,
    oauthRefreshLockDir: join(configHome, '.oauth_refresh.lock'),
    credentialsLockDir: join(configHome, '..', `${basename(configHome)}.lock`),
    configLockDir: `${pickedGlobalConfig}.lock`,
  };
}

const monotonicClock: LockClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class ProperLockfileCompromised extends Error {
  readonly code = 'proper-lockfile-compromised';
  readonly retryable = true;

  constructor(lockDir: string) {
    super(`Lock ownership was lost: ${lockDir}. Retry the operation.`);
    this.name = 'ProperLockfileCompromised';
  }
}

/** Capability passed to holders that opt into compromise detection. */
export interface HeldProperLockfile {
  /** Throws a typed retryable error unless this invocation still owns the directory. */
  assertNotCompromised(): void;
}

interface LockIdentity {
  dev: number;
  ino: number;
}

function lockIdentity(lockDir: string): LockIdentity {
  const held = statSync(lockDir);
  return { dev: held.dev, ino: held.ino };
}

function sameLockIdentity(left: LockIdentity, right: LockIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

const QLB_OWNER_TOKEN = /^\.qlb-owner-(\d+)-[0-9a-f]+$/;

function newOwnerToken(): string {
  return `.qlb-owner-${process.pid}-${randomBytes(16).toString('hex')}`;
}

let ownStart: Promise<string> | undefined;

/**
 * This process's `ps` start time, read once. '' when `ps` cannot tell: its tokens then name it by pid alone, and are
 * taken over only once that pid is gone.
 */
function ownStartTime(): Promise<string> {
  ownStart ??= sightProcess(process.pid).then((sighting) => sighting.state === 'running' ? sighting.lstart : '');
  return ownStart;
}

/**
 * The owner tokens of `lockDir` when it holds nothing else and each names a process that is gone: `ps` shows no such
 * pid (or a zombie), or shows that pid started at another time than the token records. Null otherwise, including when
 * `ps` cannot tell or a token records no start time while its pid runs.
 */
async function goneOwnerTokens(lockDir: string): Promise<string[] | null> {
  let entries: string[];
  try { entries = await readdir(lockDir); } catch { return null; }
  if (entries.length === 0) return null;
  for (const entry of entries) {
    const pid = Number(QLB_OWNER_TOKEN.exec(entry)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    let recorded: string;
    try { recorded = (await readFile(join(lockDir, entry), 'utf8')).trim().replace(/\s+/g, ' '); } catch { return null; }
    const sighting = await sightProcess(pid);
    const gone = sighting.state === 'exited' || (sighting.state === 'running' && recorded !== '' && sighting.lstart !== recorded);
    if (!gone) return null;
  }
  return entries;
}

/** Remove only QLB ownership tokens; any other entry leaves the directory intact. */
async function removeQlBOwnerTokens(lockDir: string): Promise<boolean> {
  const entries = await readdir(lockDir);
  if (!entries.every((entry) => QLB_OWNER_TOKEN.test(entry))) return false;
  await Promise.all(entries.map((entry) => unlink(join(lockDir, entry))));
  return true;
}

async function bestEffortRelease(lockDir: string): Promise<void> {
  try {
    if (!await removeQlBOwnerTokens(lockDir)) return;
    await rmdir(lockDir);
  } catch {
    // Match the ignored cleanup failure in claude_locks.py:121-125.
  }
}

async function releaseHeldLock(lockDir: string, ownerToken?: string): Promise<void> {
  try {
    if (ownerToken) await unlink(join(lockDir, ownerToken));
    await rmdir(lockDir);
  } catch (error: unknown) {
    // Match claude_locks.py:188-195: release failures must not replace the callback result.
    if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.warn(`Lock ${lockDir} vanished while held (taken over as stale?)`);
    } else {
      console.warn(`Failed to release lock ${lockDir}: ${String(error)}`);
    }
  }
}

/**
 * Remove a stale lock only while holding its sibling takeover directory. The re-check prevents
 * a second stale contender from removing a first contender's freshly recreated lock.
 *
 * Like upstream claude_locks.py:94-125, this sidecar coordinates only ported/C-swap contenders;
 * Claude Code's native proper-lockfile does not consult it, so the native-lock takeover race
 * remains an intentional upstream limitation.
 */
async function removeIfStillStale(lockDir: string, stalenessMs: number): Promise<boolean> {
  return underTakeover(lockDir, async () => {
    const held = await stat(lockDir);
    if (Date.now() - held.mtimeMs <= stalenessMs) return false;
    if (!await removeQlBOwnerTokens(lockDir)) return false;
    await rmdir(lockDir);
    return true;
  });
}

/**
 * Remove a lock whose owners are gone, under the same takeover directory, re-checking there. Only the tokens judged
 * gone are removed, so a lock another contender took over and recreated in the meantime is left alone.
 */
async function removeIfOwnersGone(lockDir: string): Promise<boolean> {
  return underTakeover(lockDir, async () => {
    const gone = await goneOwnerTokens(lockDir);
    if (gone === null) return false;
    for (const token of gone) await unlink(join(lockDir, token));
    await rmdir(lockDir);
    return true;
  });
}

/** Run `claim` while holding `lockDir`'s takeover directory; false when another contender holds it or `claim` throws. */
async function underTakeover(lockDir: string, claim: () => Promise<boolean>): Promise<boolean> {
  const takeoverDir = `${lockDir}${TAKEOVER_SUFFIX}`;
  try {
    await mkdir(takeoverDir);
  } catch (error: unknown) {
    if (!error || typeof error !== 'object' || (error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    try {
      const heldTakeover = await stat(takeoverDir);
      if (Date.now() - heldTakeover.mtimeMs > TAKEOVER_STALENESS_MS) await bestEffortRelease(takeoverDir);
    } catch {
      // Another contender released or retook the takeover directory; retry the lock protocol.
    }
    return false;
  }

  try {
    return await claim();
  } catch {
    return false;
  } finally {
    await bestEffortRelease(takeoverDir);
  }
}

/**
 * Acquire a proper-lockfile-compatible directory lock, execute `fn`, then release it.
 *
 * `mkdir` is the atomic acquisition operation. Existing locks are taken over only when their
 * mtime is older than `stalenessMs`; live holders touch mtime periodically.
 *
 * Known upstream-shared limitations:
 * - Native Claude Code's `proper-lockfile` does not consult the takeover sidecar
 *   (`claude_locks.py:94-125`).
 * - A holder that loses its lease still touches by pathname (`claude_locks.py:174-179`).
 *   It releases only the directory it created: same dev:ino, and its owner token
 *   when it wrote one. Claude Code's own lock paths get no token, because
 *   proper-lockfile cannot remove a non-empty directory, so Linux inode reuse
 *   can still fool their release.
 * - Stale-sidecar reclaim is check-then-delete, so a crashed holder plus three or more contenders
 *   in the same instant can let one contender remove a fresh sidecar (`claude_locks.py:100-123`).
 *
 * Advisory: this mtime toucher runs on the Node event loop (`setInterval`), whereas upstream uses
 * a daemon thread; a blocked Node holder can therefore let its lock go stale.
 */
export async function withProperLockfile<T>(
  lockDir: string,
  options: ClaudeLockOptions = {},
  fn: (held: HeldProperLockfile) => Promise<T> | T,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stalenessMs = options.stalenessMs ?? CONFIG_STALENESS_MS;
  const touchIntervalMs = options.touchIntervalMs ?? TOUCH_INTERVAL_MS;
  const retryMinMs = options.retryMinMs ?? RETRY_MIN_MS;
  const retryJitterMs = options.retryJitterMs ?? RETRY_JITTER_MS;
  const clock = options.clock ?? monotonicClock;
  const started = clock.now();
  let acquiredOwnerToken: string | undefined;
  const takeOverDeadOwner = options.takeOverDeadOwner === true && options.onCompromised !== undefined;
  const ownerRecord = takeOverDeadOwner ? await ownStartTime() : '';

  await mkdir(join(lockDir, '..'), { recursive: true });
  for (;;) {
    if (options.signal?.aborted) throw new LockWaitAborted(lockDir);
    try {
      await mkdir(lockDir);
    } catch (error: unknown) {
      if (!error || typeof error !== 'object' || (error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      // The normal contention/stale-lock path below owns EEXIST retries.
      if (clock.now() - started > timeoutMs) throw new ClaudeCodeLockTimeout(lockDir);

      try {
        const held = await stat(lockDir);
        if (Date.now() - held.mtimeMs > stalenessMs) {
          if (!await removeIfStillStale(lockDir, stalenessMs)) {
            // Match C-swap's tiny backoff after a failed stale-lock removal/takeover.
            await clock.sleep(50);
          }
          continue;
        }
        if (takeOverDeadOwner && await goneOwnerTokens(lockDir) !== null) {
          if (!await removeIfOwnersGone(lockDir)) await clock.sleep(50);
          continue;
        }
      } catch (statError: unknown) {
        if (statError && typeof statError === 'object' && (statError as NodeJS.ErrnoException).code === 'ENOENT') {
          continue; // Holder released between mkdir and stat; retry immediately.
        }
        throw statError;
      }
      await clock.sleep(retryMinMs + Math.random() * retryJitterMs);
      continue;
    }

    if (options.onCompromised) {
      const ownerToken = newOwnerToken();
      try {
        await writeFile(join(lockDir, ownerToken), ownerRecord, { flag: 'wx', mode: 0o600 });
        const entries = await readdir(lockDir);
        if (entries.some((entry) => QLB_OWNER_TOKEN.test(entry) && entry !== ownerToken)) {
          // mkdir can be taken over before a stalled holder writes its token. Do
          // not enter the callback from a directory that already has an owner.
          // This holder may remove only the token it just wrote.
          try { await unlink(join(lockDir, ownerToken)); } catch { /* retry without claiming this directory */ }
          continue;
        }
      } catch (error) {
        // Never use broad stale-lock cleanup here: this directory may now belong
        // to another contender. At most remove the token generated above.
        try { await unlink(join(lockDir, ownerToken)); } catch { /* nothing owned remains */ }
        throw error;
      }
      acquiredOwnerToken = ownerToken;
    }
    break;
  }

  const acquiredIdentity = lockIdentity(lockDir);
  let compromised: ProperLockfileCompromised | undefined;
  const markCompromised = (): ProperLockfileCompromised => {
    if (!compromised) {
      compromised = new ProperLockfileCompromised(lockDir);
      try { options.onCompromised?.(compromised); } catch { /* the holder still fails closed */ }
    }
    return compromised;
  };
  // Still the directory this holder created: the same dev:ino and, because Linux
  // may immediately recycle a removed directory's dev/ino pair, its owner token
  // and no other opt-in owner's token when it wrote one.
  const ownsLockDir = (): boolean => {
    try {
      if (!sameLockIdentity(acquiredIdentity, lockIdentity(lockDir))) return false;
      if (!acquiredOwnerToken) return true;
      const entries = readdirSync(lockDir);
      return entries.includes(acquiredOwnerToken)
        && !entries.some((entry) => QLB_OWNER_TOKEN.test(entry) && entry !== acquiredOwnerToken);
    } catch {
      return false;
    }
  };
  const held: HeldProperLockfile = {
    assertNotCompromised: () => {
      if (compromised) throw compromised;
      if (!ownsLockDir()) throw markCompromised();
    },
  };

  let touchInFlight: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (touchInFlight) return;
    touchInFlight = utimes(lockDir, new Date(), new Date()).catch(() => {
      // Match claude_locks.py:174-179: a removed/stolen lock ends this touch loop permanently.
      markCompromised();
      clearInterval(timer);
    }).finally(() => { touchInFlight = undefined; });
  }, touchIntervalMs);
  timer.unref();

  try {
    return await fn(held);
  } finally {
    clearInterval(timer);
    await touchInFlight;
    // Release only the directory this holder created, even after a failed
    // touch stopped its writes; a successor's stays.
    if (ownsLockDir()) {
      await releaseHeldLock(lockDir, acquiredOwnerToken);
    } else {
      markCompromised();
      console.warn(`Lock ${lockDir} was removed or taken over while held; left it in place`);
    }
  }
}

export class CodexAuthLockCompromised extends Error {
  readonly code = 'codex-auth-lock-compromised';
  readonly retryable = true;

  constructor() {
    super('Codex auth lock ownership was lost. Retry the operation.');
    this.name = 'CodexAuthLockCompromised';
  }
}

/** Capability valid only during a withCodexAuthLock callback. */
export interface HeldCodexAuthLock {
  /** Check immediately before a Codex auth publication or related slot write. */
  assertNotCompromised(): void;
}

/**
 * Serialize QLB's entire live-Codex read/decide/write flow.
 *
 * This lock is deliberately non-reentrant: callers must acquire it at the
 * command boundary and pass it through all read/decision/publication work,
 * rather than acquiring it again in writeCodexAuthAtomic(). It lives in QLB
 * state, never alongside Codex's own auth.json, and uses the same bounded
 * proper-lockfile protocol as the Claude locks. Lock order is Codex auth lock
 * → any SQLite transaction / Keychain rotation; it is non-reentrant.
 */
export async function withCodexAuthLock<T>(
  options: CodexAuthLockOptions = {},
  fn: (held: HeldCodexAuthLock) => Promise<T> | T,
): Promise<T> {
  let compromised: CodexAuthLockCompromised | undefined;
  const failClosed = (): CodexAuthLockCompromised => {
    compromised ??= new CodexAuthLockCompromised();
    return compromised;
  };
  const result = await withProperLockfile(codexAuthLockDir(options), {
    timeoutMs: options.timeoutMs,
    stalenessMs: options.stalenessMs ?? CODEX_AUTH_STALENESS_MS,
    touchIntervalMs: options.touchIntervalMs,
    retryMinMs: options.retryMinMs,
    retryJitterMs: options.retryJitterMs,
    signal: options.signal,
    onCompromised: () => { failClosed(); },
    takeOverDeadOwner: true,
  }, (properLock) => fn({
    assertNotCompromised: () => {
      if (compromised) throw compromised;
      try {
        properLock.assertNotCompromised();
      } catch {
        throw failClosed();
      }
    },
  }));
  // withProperLockfile detects a takeover while it finalizes, after the
  // callback has returned. A Codex writer must never report that callback
  // result as success: its final mutation may have raced the successor.
  if (compromised) throw compromised;
  return result;
}

/**
 * Hold Claude Code's refresh locks in its required order: primary OAuth lock, then legacy lock.
 * Each lock receives its own nine-second waiting budget and 60-second stale threshold.
 */
export async function withClaudeCredentialLocks<T>(
  options: ClaudeLockOptions = {},
  fn: (held: HeldClaudeCredentialLocks) => Promise<T> | T,
): Promise<T> {
  const paths = claudeLockPaths(options);
  const credentialOptions = { ...options, stalenessMs: CREDENTIALS_STALENESS_MS };
  return withProperLockfile(paths.oauthRefreshLockDir, credentialOptions, async () =>
    withProperLockfile(paths.credentialsLockDir, credentialOptions, async () => {
      const held = { [credentialLocksHandle]: true } as HeldClaudeCredentialLocks;
      activeCredentialLockHandles.add(held);
      activeCredentialLockPaths.set(held, paths);
      try {
        return await fn(held);
      } finally {
        activeCredentialLockHandles.delete(held);
        activeCredentialLockPaths.delete(held);
      }
    }));
}

/**
 * Hold the proper-lockfile for an already resolved Claude global-config path.
 *
 * Callers that read a path chosen by claudePaths() must use this overload rather
 * than resolving again: legacy `.config.json` selection is filesystem-dependent.
 */
export async function withClaudeConfigPathLock<T>(
  configPath: string,
  options: ClaudeLockOptions = {},
  fn: (held: HeldClaudeConfigLock) => Promise<T> | T,
): Promise<T> {
  const paths = { ...claudeLockPaths(options), configLockDir: `${configPath}.lock` };
  return withProperLockfile(paths.configLockDir, {
    ...options,
    stalenessMs: CONFIG_STALENESS_MS,
  }, async () => {
    const held = { [configLockHandle]: true } as HeldClaudeConfigLock;
    activeConfigLockHandles.add(held);
    activeConfigLockPaths.set(held, paths);
    try {
      return await fn(held);
    } finally {
      activeConfigLockHandles.delete(held);
      activeConfigLockPaths.delete(held);
    }
  });
}

/** Hold Claude Code's global-config proper-lockfile directory for a local read-modify-write. */
export async function withClaudeConfigLock<T>(
  options: ClaudeLockOptions = {},
  fn: (held: HeldClaudeConfigLock) => Promise<T> | T,
): Promise<T> {
  const paths = claudeLockPaths(options);
  return withProperLockfile(paths.configLockDir, {
    ...options,
    stalenessMs: CONFIG_STALENESS_MS,
  }, async () => {
    const held = { [configLockHandle]: true } as HeldClaudeConfigLock;
    activeConfigLockHandles.add(held);
    activeConfigLockPaths.set(held, paths);
    try {
      return await fn(held);
    } finally {
      activeConfigLockHandles.delete(held);
      activeConfigLockPaths.delete(held);
    }
  });
}

/** A concurrent C-swap import must fail closed instead of racing Keychain/SQLite effects. */
export class CswapImportInProgress extends Error {
  constructor() {
    super('C-swap import already in progress');
    this.name = 'CswapImportInProgress';
  }
}

/**
 * A non-waiting, process-wide import lock. Unlike Claude Code's refresh locks,
 * a second importer is an operator refusal, not work that may safely queue.
 */
export async function withCswapImportLock<T>(lockDir: string, fn: () => Promise<T> | T): Promise<T> {
  await mkdir(dirname(lockDir), { recursive: true });
  try {
    await mkdir(lockDir);
  } catch (error: unknown) {
    if (!error || typeof error !== 'object' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // A live peer is refused immediately. A crashed peer leaves a directory,
    // which follows the same guarded stale-takeover protocol as Claude locks.
    let removed = false;
    try {
      const held = await stat(lockDir);
      if (Date.now() - held.mtimeMs > CREDENTIALS_STALENESS_MS) {
        removed = await removeIfStillStale(lockDir, CREDENTIALS_STALENESS_MS);
      }
    } catch { /* a racing release is still an in-progress refusal */ }
    if (!removed) throw new CswapImportInProgress();
    try {
      await mkdir(lockDir);
    } catch (retryError: unknown) {
      if (retryError && typeof retryError === 'object' && (retryError as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CswapImportInProgress();
      }
      throw retryError;
    }
  }
  let touchInFlight: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (touchInFlight) return;
    touchInFlight = utimes(lockDir, new Date(), new Date()).catch(() => {
      clearInterval(timer);
    }).finally(() => { touchInFlight = undefined; });
  }, TOUCH_INTERVAL_MS);
  timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    await touchInFlight;
    await bestEffortRelease(lockDir);
  }
}
