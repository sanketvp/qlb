// Durable unclaimed-successor storage for the single-account OAuth providers.
// Credential bytes are stored only in the injected Keychain or a private file.

import { createHash, randomBytes } from 'node:crypto';
import { rethrowPinRefusal } from './credential-pin';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { isCredentialNotFound } from './credential-backends';
import { errno } from './fsutil';
import { qlbHomeDir } from './home';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from './keychain';
import {
  InvalidUnclaimedIndexComponentError,
  listStashes,
  recordStash,
  recoverStashTemps,
  removeStash,
  stashWriterFinished,
  updateStash,
  UnsyncedIndexRowError,
  writeStashBody,
  type UnclaimedIndexEntry,
} from './unclaimed-index';

export type SingleStashProvider = 'xai' | 'kimi-coding';

/** The refresh modules supply known expiries; a recovered legacy stash may not. */
export interface OAuthCredential {
  type?: string;
  access: string;
  refresh: string;
  expires?: number;
}

/** Typed failures contain no credential bytes. */
export class SingleStashFailure extends Error {
  constructor(readonly code: 'stash-unreadable' | 'successor-unpersisted') {
    super(code);
    this.name = 'SingleStashFailure';
  }
}

/** All three synchronous operations are required so cleanup follows the read location. */
export type SingleStashKeychain = Pick<KeychainBackend, 'getSync' | 'setSync' | 'deleteSync'>;

export interface SingleStashDeps {
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /**
   * Optional owner-controlled primary install; it runs before stash cleanup,
   * returns the credential it wrote, and reports its own refusals.
   */
  installPrimary?: (credential: OAuthCredential) => OAuthCredential;
  /** Receives only non-secret stash identifiers and fixed reason text. */
  warn?: (message: string) => void;
  /** Injectable directory durability sync for tests. */
  directorySync?: (path: string) => Promise<void> | void;
}

/** Resolve QLB state from the process environment, never a caller's provider environment. */
export function resolveQlbHome(home?: string): string {
  const resolvedHome = home ?? qlbHomeDir();
  if (process.env.NODE_TEST_CONTEXT && resolvedHome === qlbHomeDir({})) {
    throw new Error('an explicit home is required under node:test when QLB_HOME is unset');
  }
  return resolvedHome;
}

export function stashRootFor(home: string): string {
  return join(home, '.qlb', 'unclaimed');
}

export function stashRoot(deps: Pick<SingleStashDeps, 'home'>): string {
  return stashRootFor(resolveQlbHome(deps.home));
}

function stashService(provider: SingleStashProvider, stashId: string): string {
  return qlbKeychainService(provider, `unclaimed:${stashId}`);
}

function stashFileDirectory(root: string, provider: SingleStashProvider): string {
  return join(root, provider);
}

function stashFilePath(root: string, provider: SingleStashProvider, stashId: string): string {
  return join(stashFileDirectory(root, provider), `${stashId}.json`);
}

function primaryService(provider: SingleStashProvider): string {
  return qlbKeychainService(provider, 'default');
}

function newStashId(now: number): string {
  return `${now}-${process.pid}-${randomBytes(12).toString('hex')}`;
}

/** Refresh-token identity is adoption lineage only, never a byte-level CAS. */
export function credentialLineage(credential: Pick<OAuthCredential, 'access' | 'refresh'>): string {
  return `sha256:${createHash('sha256').update(credential.refresh || credential.access, 'utf8').digest('hex')}`;
}

export function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function warn(deps: Pick<SingleStashDeps, 'warn'>, message: string): void {
  try { deps.warn?.(message); } catch { /* Diagnostics cannot affect credential safety. */ }
}

/**
 * The caller must hold this provider's consume lock. P13-2 owns that lock, so
 * adoption cannot remove this reservation while its body is being written.
 */
export async function persistStash(
  provider: SingleStashProvider,
  credential: OAuthCredential,
  consumedFp: string,
  keychain: SingleStashKeychain,
  deps: Pick<SingleStashDeps, 'home' | 'env' | 'now' | 'directorySync'>,
): Promise<void> {
  const root = stashRoot(deps);
  const now = deps.now ?? Date.now;
  const record = JSON.stringify({ credential, consumedFp });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stashId = newStashId(now());
    const entry: UnclaimedIndexEntry = {
      provider, accountId: 'default', stashId, consumedFp, location: 'keychain', createdAt: now(),
    };
    let reserved = false;
    try {
      await recordStash(root, entry);
      reserved = true;
    } catch (error: unknown) {
      if (errno(error) === 'EEXIST') continue;
    }

    if (reserved) {
      try {
        keychain.setSync(stashService(provider, stashId), QLB_KEYCHAIN_ACCOUNT, record);
        return;
      } catch {
        // The body is an issued successor's only copy, so a failed write, a pin refusal included, falls back to the file.
      }
    }

    try { await updateStash(root, { ...entry, location: 'file' }); } catch {}
    try {
      await writeStashBody(stashFileDirectory(root, provider), stashId, record, { directorySync: deps.directorySync });
    } catch {
      // Keep this non-secret reservation for the both-absent recovery rule.
      break;
    }
    return;
  }
  throw new SingleStashFailure('successor-unpersisted');
}

function parseCredential(value: unknown): OAuthCredential | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const credential = value as Record<string, unknown>;
  if (typeof credential.access !== 'string' || !credential.access ||
    typeof credential.refresh !== 'string' || !credential.refresh ||
    (credential.expires !== undefined && (typeof credential.expires !== 'number' || !Number.isFinite(credential.expires)))) {
    return null;
  }
  return credential as unknown as OAuthCredential;
}

interface ParsedStash {
  credential: OAuthCredential;
  consumedFp: string;
}

export function parseStash(text: string): ParsedStash | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { credential?: unknown; consumedFp?: unknown };
  if (typeof record.consumedFp !== 'string') return null;
  const credential = parseCredential(record.credential);
  return credential ? { credential, consumedFp: record.consumedFp } : null;
}

type ReadLocation = 'keychain' | 'file';
type StashBodyRead = { text: string; readFrom: ReadLocation } | 'absent' | 'unreadable';

async function readStashBody(
  provider: SingleStashProvider,
  entry: UnclaimedIndexEntry,
  keychain: SingleStashKeychain,
  root: string,
): Promise<StashBodyRead> {
  let keychainError: unknown;
  try {
    return { text: keychain.getSync(stashService(provider, entry.stashId), QLB_KEYCHAIN_ACCOUNT), readFrom: 'keychain' };
  } catch (error) {
    rethrowPinRefusal(error);
    keychainError = error;
  }
  try {
    return { text: await readFile(stashFilePath(root, provider, entry.stashId), 'utf8'), readFrom: 'file' };
  } catch (fileError) {
    return isCredentialNotFound(keychainError) && isMissingFile(fileError) ? 'absent' : 'unreadable';
  }
}

async function cleanupReadBody(
  provider: SingleStashProvider,
  entry: UnclaimedIndexEntry,
  readFrom: ReadLocation,
  keychain: SingleStashKeychain,
  root: string,
): Promise<void> {
  if (readFrom === 'keychain') {
    keychain.deleteSync(stashService(provider, entry.stashId), QLB_KEYCHAIN_ACCOUNT);
  } else {
    await rm(stashFilePath(root, provider, entry.stashId));
  }
  await removeStash(root, entry);
}

async function recoverStashFiles(root: string, provider: SingleStashProvider): Promise<void> {
  const directory = stashFileDirectory(root, provider);
  const running = await recoverStashTemps(directory, {
    ownerFinished: stashWriterFinished, isComplete: (text) => parseStash(text) !== null,
  });
  if (running.size > 0) throw new SingleStashFailure('stash-unreadable');
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
  const indexed = new Set((await listStashes(root, provider)).map((entry) => entry.stashId));
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const stashId = name.slice(0, -'.json'.length);
    if (indexed.has(stashId)) continue;
    const record = parseStash(await readFile(join(directory, name), 'utf8'));
    if (!record) continue;
    try {
      await recordStash(root, {
        provider, accountId: 'default', stashId, consumedFp: record.consumedFp, location: 'file', createdAt: Date.now(),
      });
    } catch (error) {
      const harmless = error instanceof InvalidUnclaimedIndexComponentError || error instanceof UnsyncedIndexRowError || errno(error) === 'EEXIST';
      if (!harmless) throw error;
    }
  }
}

/** Claude's `sameTokenCopyIsNewer` (src/cc-slots.ts): a copy with no expiry is never newer. */
function sameTokenCopyIsNewer(copy: OAuthCredential, current: OAuthCredential): boolean {
  return copy.expires != null && (current.expires == null || copy.expires > current.expires);
}

/**
 * Adopt a matching successor before another refresh POST. Reads intentionally
 * probe Keychain first regardless of the index hint, then remove only the body
 * that was actually read. An ambiguous Keychain failure is fail-closed. The
 * caller must hold this provider's consume lock; P13-2 takes that lock.
 */
export async function adoptStashedSuccessor(
  provider: SingleStashProvider,
  current: OAuthCredential,
  keychain: SingleStashKeychain,
  deps: Pick<SingleStashDeps, 'home' | 'env' | 'warn' | 'installPrimary'>,
): Promise<OAuthCredential | null> {
  const root = stashRoot(deps);
  let entries: UnclaimedIndexEntry[];
  try {
    await recoverStashFiles(root, provider);
    entries = await listStashes(root, provider, 'default');
  } catch {
    throw new SingleStashFailure('stash-unreadable');
  }

  const currentFp = credentialLineage(current);
  let installed = current;
  let adopted: OAuthCredential | null = null;
  for (const entry of entries) {
    const matching = entry.consumedFp === currentFp;
    const body = await readStashBody(provider, entry, keychain, root);
    if (body === 'absent') {
      try {
        await removeStash(root, entry);
      } catch {
        if (matching && !adopted) throw new SingleStashFailure('stash-unreadable');
        warn(deps, 'stash-unreadable');
        continue;
      }
      warn(deps, `stash-lost ${entry.stashId} credential-and-file-not-found`);
      continue;
    }
    if (body === 'unreadable') {
      if (matching && !adopted) throw new SingleStashFailure('stash-unreadable');
      warn(deps, 'stash-unreadable');
      continue;
    }

    const record = parseStash(body.text);
    if (!record) {
      if (matching && !adopted) throw new SingleStashFailure('stash-unreadable');
      warn(deps, 'stash-unreadable');
      continue;
    }
    if (matching && record.consumedFp !== currentFp) {
      if (!adopted) throw new SingleStashFailure('stash-unreadable');
      warn(deps, 'stash-unreadable');
      continue;
    }
    // A new refresh token proves the current one is spent, so expiry cannot rank this successor.
    const rotatedSuccessor = matching && credentialLineage(record.credential) !== currentFp;
    if (!rotatedSuccessor && !sameTokenCopyIsNewer(record.credential, installed)) {
      // No expiry proves the copy neither newer nor obsolete, so it is kept, not installed.
      if (record.credential.expires == null) {
        warn(deps, `stash-unranked ${entry.stashId} no-expiry`);
        continue;
      }
      try {
        await cleanupReadBody(provider, entry, body.readFrom, keychain, root);
        warn(deps, `stash-obsolete ${entry.stashId} not-newer-than-primary`);
      } catch {
        warn(deps, 'stash-cleanup-pending');
      }
      continue;
    }
    if (!matching || adopted) continue;

    if (deps.installPrimary) {
      installed = deps.installPrimary(record.credential);
    } else {
      try {
        keychain.setSync(primaryService(provider), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(record.credential));
      } catch (error) {
        rethrowPinRefusal(error);
        throw new SingleStashFailure('stash-unreadable');
      }
      installed = record.credential;
    }
    adopted = installed;
    try {
      await cleanupReadBody(provider, entry, body.readFrom, keychain, root);
    } catch {
      // The primary is durable. Every later pass evaluates every row against
      // the installed primary, so a retained body is removed, never reinstalled.
      warn(deps, `stash-cleanup-pending ${entry.stashId}`);
    }
  }
  return adopted;
}
