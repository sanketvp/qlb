import { randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { link, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { chmodBestEffort, errno, warnNotDurable } from './fsutil';

/**
 * Exact name of a Codex lock-loss emergency stash: defaultCodexStashId(now)
 * plus `-lost-<8 hex>` (C6-2b). Shared so the Anthropic scan and the Codex
 * writer cannot drift apart.
 */
const CODEX_EMERGENCY_STASH_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d+-[0-9a-f]{24}-lost-[0-9a-f]{8}$/;

export function isCodexEmergencyStashId(stashId: string): boolean {
  return CODEX_EMERGENCY_STASH_ID.test(stashId);
}

export interface UnclaimedIndexEntry {
  provider: string;
  /** null means a legacy file with no known account; it may match any account by lineage. */
  accountId: string | null;
  stashId: string;
  consumedFp: string;
  location: 'keychain' | 'file';
  createdAt: number;
  /** Present only while the creating process has not durably stored the body. */
  pending?: number;
}

/** The row is written and readable, but a crash may still lose it. */
export class UnsyncedIndexRowError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'unclaimed index row not synced', { cause });
    this.name = 'UnsyncedIndexRowError';
  }
}

export class InvalidUnclaimedIndexComponentError extends Error {
  constructor(name: string) {
    super(`invalid unclaimed index ${name}`);
    this.name = 'InvalidUnclaimedIndexComponentError';
  }
}

function assertNewComponent(value: string, name: string): void {
  if (!value || /[\x00-\x1F\x7F\\/:*?"<>|]|[. ]$/.test(value)) {
    throw new InvalidUnclaimedIndexComponentError(name);
  }
}

/** Legacy rows may contain ISO-8601 stash ids; never use this for new paths. */
function assertExistingComponent(value: string, name: string): void {
  if (!value || value === '..' || /[\0/\\]/.test(value)) {
    throw new InvalidUnclaimedIndexComponentError(name);
  }
}

function indexDir(root: string, provider: string): string {
  assertNewComponent(provider, 'provider');
  return join(root, 'index', provider);
}

function indexPath(root: string, entry: UnclaimedIndexEntry, existing = false): string {
  (existing ? assertExistingComponent : assertNewComponent)(entry.stashId, 'stash id');
  return join(indexDir(root, entry.provider), `${entry.stashId}.json`);
}

function parseEntry(text: string): UnclaimedIndexEntry {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('unclaimed index entry is malformed'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unclaimed index entry is malformed');
  const entry = value as Record<string, unknown>;
  if (typeof entry.provider !== 'string' || (entry.accountId !== null && typeof entry.accountId !== 'string') ||
    typeof entry.stashId !== 'string' || typeof entry.consumedFp !== 'string' ||
    (entry.location !== 'keychain' && entry.location !== 'file') ||
    typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt) ||
    (entry.pending != null && (typeof entry.pending !== 'number' || !Number.isFinite(entry.pending)))) {
    throw new Error('unclaimed index entry is malformed');
  }
  try {
    assertExistingComponent(entry.provider, 'provider');
    assertExistingComponent(entry.stashId, 'stash id');
  } catch {
    throw new Error('unclaimed index entry is malformed');
  }
  return {
    provider: entry.provider, accountId: entry.accountId, stashId: entry.stashId,
    consumedFp: entry.consumedFp, location: entry.location, createdAt: entry.createdAt,
    ...(typeof entry.pending === 'number' ? { pending: entry.pending } : {}),
  };
}

export interface UnclaimedIndexWriteOptions {
  replace?: boolean;
  /** Injectable for Windows behavior tests; defaults to the host platform. */
  platform?: NodeJS.Platform;
  /** Injectable directory sync for tests. */
  directorySync?: (path: string) => Promise<void> | void;
}

type DirectorySyncOptions = Pick<UnclaimedIndexWriteOptions, 'platform' | 'directorySync'>;

export async function fsyncDirectory(path: string, options: DirectorySyncOptions = {}): Promise<void> {
  // Node cannot fsync a directory handle on Windows. Its durability contract
  // is unavailable there, while other platforms must still surface failures.
  if ((options.platform ?? process.platform) === 'win32') return;
  if (options.directorySync) {
    await options.directorySync(path);
    return;
  }
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function syncOrWarn(path: string, options: DirectorySyncOptions): Promise<void> {
  try {
    await fsyncDirectory(path, options);
  } catch (error) {
    warnNotDurable(path, error);
  }
}

async function syncDirectoryAndParentOrWarn(dir: string, options: DirectorySyncOptions): Promise<void> {
  await syncOrWarn(dir, options);
  await syncOrWarn(dirname(dir), options);
}

export async function durablePrivateDirectory(path: string, options: DirectorySyncOptions = {}): Promise<void> {
  const created = await mkdir(path, { recursive: true, mode: 0o700 });
  chmodBestEffort(path, 0o700);
  if (created === undefined) return;
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    await syncOrWarn(parent, options);
    if (parent === dirname(created) || parent === dirname(parent)) return;
  }
}

async function syncRowDirectories(dir: string, options: UnclaimedIndexWriteOptions): Promise<void> {
  await fsyncDirectory(dir, options);
  await syncOrWarn(dirname(dir), options);
}

/**
 * Atomically write a non-secret index row. Initial creation uses link(2) so a
 * contender cannot overwrite another process's stash reservation; updates use
 * rename only after the original row has reserved that stash id.
 */
async function writeEntry(path: string, contents: string, options: UnclaimedIndexWriteOptions): Promise<void> {
  const dir = join(path, '..');
  await durablePrivateDirectory(dir, options);
  const temporary = `${path}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (options.replace) await rename(temporary, path);
    else await link(temporary, path);
  } catch (error) {
    if (errno(error) === 'EEXIST') await syncDirectoryAndParentOrWarn(dir, options);
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  chmodBestEffort(path, 0o600);
  try {
    await syncRowDirectories(dir, options);
  } catch (error) {
    throw new UnsyncedIndexRowError(error);
  }
}

/**
 * Reserve and durably record a stash before storing its secret bytes. Passing
 * `replace: true` is only for changing a previously reserved row from the
 * intended Keychain location to its S36 file fallback.
 */
export async function recordStash(
  root: string,
  entry: UnclaimedIndexEntry,
  options: UnclaimedIndexWriteOptions = {},
): Promise<string> {
  assertNewComponent(entry.provider, 'provider');
  assertNewComponent(entry.stashId, 'stash id');
  const path = indexPath(root, entry);
  await writeEntry(path, `${JSON.stringify(entry)}\n`, options);
  return path;
}

/** Update an already-reserved row, including a legacy ISO-8601 stash id. */
export async function updateStash(
  root: string,
  entry: UnclaimedIndexEntry,
  options: UnclaimedIndexWriteOptions = {},
): Promise<string> {
  assertNewComponent(entry.provider, 'provider');
  assertExistingComponent(entry.stashId, 'stash id');
  const path = indexPath(root, entry, true);
  await writeEntry(path, `${JSON.stringify(entry)}\n`, { ...options, replace: true });
  return path;
}

/** List only non-secret rows for one provider, optionally scoped to one account. */
export async function listStashes(root: string, provider: string, accountId?: string): Promise<UnclaimedIndexEntry[]> {
  const dir = indexDir(root, provider);
  let names: string[];
  try { names = await readdir(dir); } catch (error: unknown) {
    if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('unclaimed index unavailable');
  }
  const entries: UnclaimedIndexEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let text: string;
    try {
      const handle = await open(join(dir, name), 'r');
      try { text = await handle.readFile({ encoding: 'utf8' }); } finally { await handle.close(); }
    } catch { throw new Error('unclaimed index unavailable'); }
    const entry = parseEntry(text);
    if (entry.provider !== provider) throw new Error('unclaimed index entry is malformed');
    if (accountId == null || entry.accountId === null || entry.accountId === accountId) entries.push(entry);
  }
  return entries.sort((a, b) => a.createdAt - b.createdAt || a.stashId.localeCompare(b.stashId));
}

/** Remove a stash reservation only after its credential bytes have been removed. */
export async function removeStash(
  root: string,
  entry: Pick<UnclaimedIndexEntry, 'provider' | 'stashId'>,
  options: UnclaimedIndexWriteOptions = {},
): Promise<void> {
  const path = indexPath(root, entry as UnclaimedIndexEntry, true);
  try {
    await rm(path);
    await fsyncDirectory(indexDir(root, entry.provider), options);
  } catch (error: unknown) {
    if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('unable to remove unclaimed index entry');
  }
}

export interface StashFileOps {
  open(path: string, flags: string, mode?: number): Promise<{
    writeFile(data: string, encoding: 'utf8'): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
  }>;
  link(existingPath: string, newPath: string): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readdir(path: string): Promise<string[]>;
  rm(path: string, options: { force: boolean }): Promise<void>;
}

export interface StashFileOptions extends DirectorySyncOptions {
  files?: StashFileOps;
}

export type StashTempShape = 'visible' | 'hidden';

/** Stash id to the pid of a writer that may still link its temp. */
export type LiveStashWriters = Map<string, number>;

const STASH_TEMP: Record<StashTempShape, RegExp> = {
  visible: /^([^.].*)\.json\.tmp\.([1-9]\d*)\.[0-9a-f]+$/,
  hidden: /^\.(.+)\.tmp\.([1-9]\d*)\.[0-9a-f]+$/,
};

const tempsBeingWritten = new Set<string>();

/** Writers hold the consume lock, which goes stale after this long. */
const STASH_WRITE_STALE_MS = 60_000;

async function writtenLongAgo(temporary: string): Promise<boolean> {
  try {
    return Date.now() - (await lstat(temporary)).mtimeMs > STASH_WRITE_STALE_MS;
  } catch {
    return false;
  }
}

export async function withStashTemp<T>(shape: StashTempShape, stashId: string, write: (name: string) => Promise<T>): Promise<T> {
  const suffix = `tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
  const name = shape === 'hidden' ? `.${stashId}.${suffix}` : `${stashId}.json.${suffix}`;
  tempsBeingWritten.add(name);
  try {
    return await write(name);
  } finally {
    tempsBeingWritten.delete(name);
  }
}

function stashBodyPath(dir: string, stashId: string): string {
  return join(dir, `${stashId}.json`);
}

/** Only ESRCH proves a writer is gone; every other answer keeps its temp. */
export function stashWriterFinished(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errno(error) === 'ESRCH';
  }
}

export async function writeStashBody(dir: string, stashId: string, text: string, options: StashFileOptions = {}): Promise<void> {
  const files = options.files ?? fsPromises;
  await durablePrivateDirectory(dir, options);
  const path = stashBodyPath(dir, stashId);
  const unsynced = await withStashTemp('visible', stashId, async (name) => {
    const temporary = join(dir, name);
    const dropTemp = () => files.rm(temporary, { force: true }).catch(() => {});
    const handle = await files.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
    } catch (error) {
      await handle.close().catch(() => {});
      await dropTemp();
      throw error;
    }
    let failure: { error: unknown } | undefined;
    try { await handle.sync(); } catch (error) { failure = { error }; }
    try { await handle.close(); } catch (error) { failure ??= { error }; }
    try {
      await files.link(temporary, path);
    } catch (error) {
      if (errno(error) === 'EEXIST') await dropTemp();
      throw error;
    }
    await dropTemp();
    return failure;
  });
  await syncDirectoryAndParentOrWarn(dir, options);
  if (unsynced) throw unsynced.error;
}

export interface StashTempRecoveryOptions extends StashFileOptions {
  tempShape?: StashTempShape;
  ownerFinished(pid: number): boolean;
  isComplete(text: string): boolean;
  mayPublish?(stashId: string): boolean;
}

export async function recoverStashTemps(dir: string, options: StashTempRecoveryOptions): Promise<LiveStashWriters> {
  const files = options.files ?? fsPromises;
  let names: string[];
  try {
    names = await files.readdir(dir);
  } catch (error) {
    if (errno(error) === 'ENOENT') return new Map();
    throw error;
  }
  const running: LiveStashWriters = new Map();
  let recovered = false;
  const pattern = STASH_TEMP[options.tempShape ?? 'visible'];
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const stashId = match[1]!;
    const pid = Number(match[2]);
    const temporary = join(dir, name);
    const finished = pid === process.pid
      ? !tempsBeingWritten.has(name)
      : options.ownerFinished(pid) || await writtenLongAgo(temporary);
    if (!finished) {
      running.set(stashId, pid);
      continue;
    }
    if (options.mayPublish && !options.mayPublish(stashId)) continue;
    let text: string;
    try {
      text = await files.readFile(temporary, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') continue;
      throw error;
    }
    if (options.isComplete(text) && !await publishRecoveredBody(files, temporary, stashBodyPath(dir, stashId), text)) continue;
    await files.rm(temporary, { force: true }).catch(() => {});
    recovered = true;
  }
  if (recovered) await syncOrWarn(dir, options);
  return running;
}

/** False when a different body already holds the id, so the temp stays as the only copy. */
async function publishRecoveredBody(files: StashFileOps, temporary: string, path: string, text: string): Promise<boolean> {
  try {
    await files.link(temporary, path);
  } catch (error) {
    if (publishedByAnotherReader(error)) return true;
    if (errno(error) !== 'EEXIST') throw error;
    return await files.readFile(path, 'utf8') === text;
  }
  return true;
}

function publishedByAnotherReader(linkError: unknown): boolean {
  return errno(linkError) === 'ENOENT';
}
