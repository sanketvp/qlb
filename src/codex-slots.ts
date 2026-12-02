import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { link, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { codexFingerprint, codexIdentity, parseCodexAuth, type CodexAuthDocument } from './codex-auth';
import { isCredentialNotFound } from './credential-backends';
import {
  KeychainReadBackoff,
  QLB_KEYCHAIN_ACCOUNT,
  qlbKeychainService,
  type KeychainBackend,
} from './keychain';
import { backupBeforeMigrateSync, type CodexSlotRecord, type Store } from './store';
import { qlbHomeDir } from './home';
import { CodexAdmissionRefused, codexAdmission, ensureCodexSlotAccount, rekeyCodexAccounts, type RekeySummary } from './codex-rekey';
import { defaultCodexStashId } from './codex-consume';
import { recordRestoreBaseline } from './codex-restore-baseline';
import {
  durablePrivateDirectory, fsyncDirectory, listStashes, recordStash, recoverStashTemps, removeStash, stashWriterFinished,
  UnsyncedIndexRowError, withStashTemp, type LiveStashWriters, type UnclaimedIndexEntry,
} from './unclaimed-index';

const PROVIDER = 'openai-codex';
const BASELINE_CONSUMED_BY_KEY = 'pi.openai-codex.baselineConsumedBy';

type SqlStore = Pick<Store, 'dbPath'>;
type Keychain = Pick<KeychainBackend, 'getSync' | 'setSync'>;
type SlotKeychain = Keychain & Pick<KeychainBackend, 'deleteSync' | 'assertHelperUsable'>;
type JsonObject = Record<string, unknown>;

const DISPLAY_CACHE_TTL_MS = 60_000;

export interface ReadCodexSlot {
  document: CodexAuthDocument;
  fingerprint: string;
  /** SHA-256 of the complete stored credential bytes; CAS only. */
  contentFingerprint?: string;
}

export interface ReadUnclaimedCodexSlot extends ReadCodexSlot {
  consumedFp?: string;
}

export class CodexStashNotFound extends Error {
  constructor() {
    super('unclaimed credential not found');
    this.name = 'CodexStashNotFound';
  }
}

export class CodexStashUnavailable extends Error {
  constructor() {
    super('unclaimed credential unavailable');
    this.name = 'CodexStashUnavailable';
  }
}

export class CodexStashUnverifiable extends Error {
  constructor() {
    super('unclaimed credential unverifiable');
    this.name = 'CodexStashUnverifiable';
  }
}

interface DurableUnclaimedCodexSlot extends ReadUnclaimedCodexSlot {
  location: UnclaimedIndexEntry['location'];
}

interface UnclaimedRecord {
  credential: CodexAuthDocument;
  consumedFp?: string;
}

export interface ReadCodexSlotOptions {
  /** Correctness reads (consume/switch/resync/import/add/undo) bypass cache and backoff. */
  fresh?: boolean;
}

export interface CodexSlotsOptions {
  keychain: SlotKeychain;
  now?: () => number;
  readBackoff?: KeychainReadBackoff;
  /** Private S36 fallback and durable non-secret index root. */
  stashDir?: string;
  /** Test-only barrier after an emergency body is durable and before its index. */
  emergencyStashAfterBody?: (stashId: string) => void | Promise<void>;
}

type CachedSlot = ReadCodexSlot & { expiresAt: number };

const MALFORMED_SLOT_MESSAGE = 'stored Codex document is malformed';

/** Whether a slot read failed because the stored Keychain document is malformed (not because Keychain failed). */
export function isMalformedCodexSlot(error: unknown): boolean {
  return error instanceof Error && error.message === MALFORMED_SLOT_MESSAGE;
}

/**
 * Keychain boundary for native Codex documents. Cached reads are exclusively
 * for display paths; every correctness boundary must use `{ fresh: true }`.
 */
export class CodexSlots {
  private readonly now: () => number;
  private readonly backoff: KeychainReadBackoff;
  private readonly cache = new Map<string, CachedSlot>();

  constructor(private readonly options: CodexSlotsOptions) {
    this.now = options.now ?? Date.now;
    this.backoff = options.readBackoff ?? new KeychainReadBackoff({ now: this.now });
  }

  assertHelperUsable(): void {
    this.options.keychain.assertHelperUsable?.();
  }

  readSlot(accountId: string, options: ReadCodexSlotOptions = {}): ReadCodexSlot {
    const fresh = options.fresh === true;
    const cached = this.cache.get(accountId);
    const now = this.now();
    if (!fresh && cached && cached.expiresAt > now) return this.copy(cached);

    const result = this.readService(this.slotService(accountId), fresh);
    if (!fresh) {
      const cachedResult = this.copy(result);
      this.cache.set(accountId, { ...cachedResult, expiresAt: now + DISPLAY_CACHE_TTL_MS });
      return this.copy(cachedResult);
    }
    return result;
  }

  /** Reads the explicit S46 predecessor without changing the current slot. */
  readPrevious(accountId: string, options: ReadCodexSlotOptions = {}): ReadCodexSlot {
    return this.readService(this.previousService(accountId), options.fresh === true);
  }

  /** S36-shaped safety copy for a native document that cannot be attributed to a managed slot. */
  stashUnclaimed(timestamp: string, document: CodexAuthDocument, consumedFp: string): string {
    if (!consumedFp) throw new Error('unclaimed consumed lineage is required');
    this.options.keychain.setSync(
      this.unclaimedService(timestamp),
      QLB_KEYCHAIN_ACCOUNT,
      JSON.stringify({ credential: document, consumedFp }),
    );
    return timestamp;
  }

  readUnclaimed(timestamp: string, options: ReadCodexSlotOptions = {}): ReadUnclaimedCodexSlot {
    const record = parseUnclaimed(this.readText(this.unclaimedService(timestamp), options.fresh === true));
    return { document: record.credential, fingerprint: codexFingerprint(record.credential), consumedFp: record.consumedFp };
  }

  /**
   * Persists a new managed lineage before the caller records its metadata.
   * The predecessor copy is deliberately written first so a returned refresh
   * successor is never the only recoverable copy after a later DB failure.
   */
  writeSlot(accountId: string, document: CodexAuthDocument, previous?: CodexAuthDocument): void {
    const service = this.slotService(accountId);
    const prior = previous ?? this.readSlot(accountId, { fresh: true }).document;
    this.options.keychain.setSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(prior));
    this.options.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
    this.cache.delete(accountId);
  }

  /**
   * Restores an S36 stash only through the caller's slot transaction and only
   * if it was consumed from that slot's current lineage.
   */
  restoreUnclaimed(
    timestamp: string,
    currentFingerprint: string,
    restore: (document: CodexAuthDocument) => void,
  ): ReadUnclaimedCodexSlot {
    const unclaimed = this.readUnclaimed(timestamp, { fresh: true });
    if (!unclaimed.consumedFp || unclaimed.consumedFp !== currentFingerprint) {
      throw new Error('unclaimed lineage mismatch');
    }
    restore(unclaimed.document);
    this.options.keychain.deleteSync(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT);
    this.cache.clear();
    return unclaimed;
  }

  async stashUnclaimedDurably(
    stashId: string,
    document: CodexAuthDocument,
    consumedFp: string,
    accountId: string,
  ): Promise<{ stashId: string; location: 'keychain' | 'file' }> {
    if (!consumedFp || !accountId) throw new Error('unclaimed consumed lineage is required');
    const entry: UnclaimedIndexEntry = {
      provider: PROVIDER, accountId, stashId, consumedFp, location: 'keychain', createdAt: this.now(),
    };
    let reserved = false;
    try {
      await recordStash(this.stashRoot(), entry);
      reserved = true;
    } catch (error: unknown) {
      if (isAlreadyExists(error)) throw new Error('unclaimed credential already exists');
    }

    const text = JSON.stringify({ credential: document, consumedFp });
    if (reserved) {
      try {
        try {
          this.options.keychain.getSync(this.unclaimedService(stashId), QLB_KEYCHAIN_ACCOUNT);
          throw new Error('unclaimed credential already exists');
        } catch (error) {
          if (error instanceof Error && error.message === 'unclaimed credential already exists') throw error;
          if (!isCredentialNotFound(error)) throw error;
        }
        this.options.keychain.setSync(this.unclaimedService(stashId), QLB_KEYCHAIN_ACCOUNT, text);
        return { stashId, location: 'keychain' };
      } catch {}
    }
    await this.writeFileBody(entry, text);
    return { stashId, location: 'file' };
  }

  async findUnclaimedByFingerprint(fingerprint: string): Promise<UnclaimedIndexEntry | null> {
    let entries: UnclaimedIndexEntry[];
    try { entries = await listStashes(this.stashRoot(), PROVIDER); } catch {
      throw new CodexStashUnavailable();
    }
    return entries.find((entry) => entry.consumedFp === fingerprint) ?? null;
  }

  async ensureUnclaimedStash(
    document: CodexAuthDocument,
    now: number,
  ): Promise<{ stashId: string; created: boolean }> {
    const fingerprint = codexFingerprint(document);
    const identity = codexIdentity(document);
    let entry: UnclaimedIndexEntry | null;
    try {
      await this.recoverBodyTemps();
      entry = await this.findUnclaimedByFingerprint(fingerprint);
    } catch (error) {
      if (error instanceof CodexStashUnavailable) throw new CodexStashUnverifiable();
      throw error;
    }
    if (entry) {
      let stashed: DurableUnclaimedCodexSlot;
      try {
        stashed = await this.readUnclaimedDurable(entry.stashId);
      } catch (error) {
        if (error instanceof CodexStashNotFound) {
          // Complete only this login's own unknown-login reservation: a
          // successor or -lost- row, or one keyed to another account, is not ours.
          if (!identity || entry.accountId !== identity || !isUnknownLoginStashId(entry.stashId)) {
            throw new CodexStashUnverifiable();
          }
          await this.writeUnclaimedBody(entry, document, fingerprint);
          return { stashId: entry.stashId, created: true };
        }
        throw new CodexStashUnverifiable();
      }
      if (
        isUnknownLoginStashId(entry.stashId)
        && codexIdentity(stashed.document) === identity
        && stashed.fingerprint === fingerprint
      ) {
        if (stashed.location === 'file') await this.resyncPublishedBody(entry.stashId);
        return { stashId: entry.stashId, created: false };
      }
      throw new CodexStashUnverifiable();
    }
    if (!identity) throw new CodexStashUnverifiable();
    const { stashId } = await this.stashUnclaimedDurably(
      `${defaultCodexStashId(now)}${UNKNOWN_LOGIN_SUFFIX}`, document, fingerprint, identity,
    );
    return { stashId, created: true };
  }

  /**
   * Lock-loss preservation writes its secret body before its non-secret index.
   * The file name is unique, and a concurrent orphan adopter can safely win
   * the index race without either writer touching the Keychain.
   */
  async stashSuccessorEmergency(
    accountId: string,
    successor: CodexAuthDocument,
    consumedFp: string,
    now: number,
  ): Promise<{ stashId: string }> {
    if (!accountId || !consumedFp) throw new Error('unclaimed consumed lineage is required');
    const stashId = `${defaultCodexStashId(now)}-lost-${randomBytes(4).toString('hex')}`;
    await this.writeBodyDurably(stashId, JSON.stringify({ credential: successor, consumedFp }));
    await this.options.emergencyStashAfterBody?.(stashId);
    const entry: UnclaimedIndexEntry = {
      provider: PROVIDER, accountId, stashId, consumedFp, location: 'file', createdAt: now,
    };
    try {
      await recordStash(this.stashRoot(), entry);
    } catch (error: unknown) {
      if (!isAlreadyExists(error)) console.warn(`qlb: emergency stash ${stashId} is stored, but its index row could not be written`);
    }
    return { stashId };
  }

  /**
   * Finds, but deliberately does not delete, a successor whose predecessor is
   * the supplied current lineage. The C10 metadata transaction owns the slot
   * write; only its successful commit may make this recovery body disposable.
   */
  async findStashedSuccessor(
    accountId: string,
    consumedFp: string,
  ): Promise<{ stashId: string; document: CodexAuthDocument; consumedFp: string } | null> {
    if ((await this.recoverBodyTemps()).size > 0) throw new CodexStashUnavailable();
    await this.adoptEmergencyOrphans(accountId, consumedFp);
    let entries: UnclaimedIndexEntry[];
    try { entries = await listStashes(this.stashRoot(), PROVIDER, accountId); } catch {
      throw new Error('unclaimed credential unavailable');
    }
    for (const entry of entries) {
      if (entry.consumedFp !== consumedFp) continue;
      // An unknown-login stash (C6-7) is a safety copy of a document, never a
      // successor; the refresh fingerprint alone cannot tell them apart.
      if (isUnknownLoginStashId(entry.stashId)) continue;
      let stashed: DurableUnclaimedCodexSlot;
      try {
        stashed = await this.readUnclaimedDurable(entry.stashId);
      } catch (error) {
        // An index reservation with no Keychain or fallback body cannot be
        // adopted. Drop only that non-secret row so a later refresh can mark
        // the spent predecessor dead instead of reporting transient forever.
        if (error instanceof CodexStashNotFound) {
          // Emergency files are body-first, so a -lost- reservation must never
          // be treated as the legacy bodyless reservation cleanup case.
          if (!isEmergencyStashId(entry.stashId)) {
            try { await removeStash(this.stashRoot(), entry); } catch { /* retry cleanup later */ }
          }
          continue;
        }
        throw error;
      }
      if (!stashed.consumedFp || stashed.consumedFp !== consumedFp) continue;
      if (stashed.location === 'file') await this.resyncPublishedBody(entry.stashId);
      return { stashId: entry.stashId, document: stashed.document, consumedFp: stashed.consumedFp };
    }
    return null;
  }

  /** Delete a recovery body and its non-secret index only after DB commit. */
  async removeStashedSuccessor(stashId: string): Promise<void> {
    try {
      this.options.keychain.deleteSync(this.unclaimedService(stashId), QLB_KEYCHAIN_ACCOUNT);
    } catch (error) {
      if (!isCredentialNotFound(error)) throw new Error('unable to remove unclaimed credential');
    }
    await rm(this.unclaimedFile(stashId), { force: true });
    await removeStash(this.stashRoot(), { provider: PROVIDER, stashId });
    this.cache.clear();
  }

  /** Legacy helper retained for pure callers; C10 consume uses find/remove. */
  async adoptStashedSuccessor(
    accountId: string,
    restore: (document: CodexAuthDocument) => void | Promise<void>,
  ): Promise<boolean> {
    const current = this.readSlot(accountId, { fresh: true });
    const stashed = await this.findStashedSuccessor(accountId, current.fingerprint);
    if (!stashed) return false;
    await restore(stashed.document);
    await this.removeStashedSuccessor(stashed.stashId);
    return true;
  }

  private readService(service: string, fresh: boolean): ReadCodexSlot {
    const text = this.readText(service, fresh);
    const parsed = parseCodexAuth(text);
    if (!parsed.ok) throw new Error(MALFORMED_SLOT_MESSAGE);
    return {
      document: parsed.doc,
      fingerprint: codexFingerprint(parsed.doc),
      contentFingerprint: `sha256-full:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
    };
  }

  private readText(service: string, fresh: boolean): string {
    this.backoff.read(() => undefined, { fresh });
    try {
      return this.options.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT);
    } catch (error) {
      // A missing optional :prev/stash is an ordinary absence, not a Keychain outage.
      if (!isCredentialNotFound(error)) {
        try { this.backoff.read(() => { throw error; }, { fresh: true }); } catch { /* rethrow original below */ }
      }
      throw error;
    }
  }

  private copy(slot: ReadCodexSlot): ReadCodexSlot {
    // The returned document may be inspected by callers; never hand out the
    // mutable object held in the display cache.
    return {
      document: JSON.parse(JSON.stringify(slot.document)) as CodexAuthDocument,
      fingerprint: slot.fingerprint,
      contentFingerprint: slot.contentFingerprint,
    };
  }

  private async adoptEmergencyOrphans(accountId: string, consumedFp: string): Promise<void> {
    let indexed: UnclaimedIndexEntry[];
    try { indexed = await listStashes(this.stashRoot(), PROVIDER); } catch {
      throw new Error('unclaimed credential unavailable');
    }
    const indexedIds = new Set(indexed.map((entry) => entry.stashId));
    let names: string[];
    try { names = await readdir(this.stashRoot()); } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
      throw new Error('unclaimed credential unavailable');
    }
    for (const name of names) {
      if (!isEmergencyStashFilename(name)) continue;
      const stashId = name.slice(0, -'.json'.length);
      if (indexedIds.has(stashId)) continue;
      let text: string;
      try { text = await readFile(this.unclaimedFile(stashId), 'utf8'); } catch (error: unknown) {
        // A concurrent adopter may have consumed and removed it; any other
        // read failure must not look like "no successor" (fail closed).
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
        throw new Error('unclaimed credential unavailable');
      }
      let record: UnclaimedRecord;
      try { record = parseUnclaimed(text); } catch { continue; }
      if (codexIdentity(record.credential) !== accountId || record.consumedFp !== consumedFp) continue;
      const entry: UnclaimedIndexEntry = {
        provider: PROVIDER, accountId, stashId, consumedFp, location: 'file', createdAt: this.now(),
      };
      try {
        await recordStash(this.stashRoot(), entry);
      } catch (error: unknown) {
        if (!isAlreadyExists(error) && !(error instanceof UnsyncedIndexRowError)) throw new Error('unclaimed credential unavailable');
      }
      indexedIds.add(stashId);
    }
  }

  private async writeBodyDurably(stashId: string, contents: string): Promise<void> {
    const root = this.stashRoot();
    await durablePrivateDirectory(root);
    const path = this.unclaimedFile(stashId);
    const bodyFailure = await withStashTemp('hidden', stashId, async (name) => {
      const temporary = join(root, name);
      const handle = await open(temporary, 'wx', 0o600);
      let bodyWritten = false;
      let failure: { error: unknown } | undefined;
      try {
        try {
          await handle.writeFile(contents, 'utf8');
          bodyWritten = true;
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (error: unknown) {
        if (!bodyWritten) throw error;
        failure = { error };
      }
      // Node's rename replaces an existing destination on POSIX. link(2) is
      // the no-replace publication primitive that preserves wx semantics.
      await link(temporary, path);
      await rm(temporary, { force: true });
      return failure;
    });
    if (bodyFailure) throw bodyFailure.error;
    await this.syncStashDirectoryAndParent();
  }

  private async recoverBodyTemps(): Promise<LiveStashWriters> {
    try {
      const filed = new Set((await listStashes(this.stashRoot(), PROVIDER))
        .filter((entry) => entry.location === 'file')
        .map((entry) => entry.stashId));
      return await recoverStashTemps(this.stashRoot(), {
        tempShape: 'hidden',
        ownerFinished: stashWriterFinished,
        isComplete: (text) => {
          try { parseUnclaimed(text); return true; } catch { return false; }
        },
        mayPublish: (stashId) => filed.has(stashId) || isEmergencyStashId(stashId),
      });
    } catch {
      throw new CodexStashUnavailable();
    }
  }

  private async resyncPublishedBody(stashId: string): Promise<void> {
    try {
      // Windows refuses to flush a read-only handle.
      const handle = await open(this.unclaimedFile(stashId), 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      await this.syncStashDirectoryAndParent();
    } catch {
      throw new Error('unable to persist unclaimed credential');
    }
  }

  private async syncStashDirectoryAndParent(): Promise<void> {
    const root = this.stashRoot();
    await fsyncDirectory(root);
    await fsyncDirectory(dirname(root));
  }

  private slotService(accountId: string): string {
    return qlbKeychainService(PROVIDER, accountId);
  }

  private previousService(accountId: string): string {
    return `${this.slotService(accountId)}:prev`;
  }

  private unclaimedService(timestamp: string): string {
    return qlbKeychainService(PROVIDER, `unclaimed:${timestamp}`);
  }

  private stashRoot(): string {
    return this.options.stashDir ?? join(qlbHomeDir(), '.qlb', 'unclaimed');
  }

  private unclaimedFile(stashId: string): string {
    if (!stashId || /[\0/\\/]/.test(stashId)) throw new Error('invalid unclaimed stash id');
    return join(this.stashRoot(), `${stashId}.json`);
  }

  async readUnclaimedDurable(stashId: string): Promise<DurableUnclaimedCodexSlot> {
    try { return { ...this.readUnclaimed(stashId, { fresh: true }), location: 'keychain' }; } catch (keychainError) {
      try {
        const record = parseUnclaimed(await readFile(this.unclaimedFile(stashId), 'utf8'));
        return {
          document: record.credential, fingerprint: codexFingerprint(record.credential), consumedFp: record.consumedFp,
          location: 'file',
        };
      } catch (fileError) {
        if (isCredentialNotFound(keychainError) && (fileError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          throw new CodexStashNotFound();
        }
        throw new CodexStashUnavailable();
      }
    }
  }

  /** Writes only the secret body for an existing index reservation. */
  private async writeUnclaimedBody(
    entry: UnclaimedIndexEntry,
    document: CodexAuthDocument,
    consumedFp: string,
  ): Promise<void> {
    const text = JSON.stringify({ credential: document, consumedFp });
    try {
      this.options.keychain.setSync(this.unclaimedService(entry.stashId), QLB_KEYCHAIN_ACCOUNT, text);
    } catch {
      await this.writeFileBody(entry, text);
    }
  }

  private async writeFileBody(entry: UnclaimedIndexEntry, text: string): Promise<void> {
    try {
      await recordStash(this.stashRoot(), { ...entry, location: 'file' }, { replace: true });
    } catch (error) {
      if (!(error instanceof UnsyncedIndexRowError)) throw new Error('unable to persist unclaimed credential');
    }
    try {
      await this.writeBodyDurably(entry.stashId, text);
    } catch {
      throw new Error('unable to persist unclaimed credential');
    }
  }
}

export interface CodexImportPlan {
  chatgptUserId: string;
  accountId: string;
  slotId: string;
}

export interface ImportActiveCodexDeps {
  store: SqlStore;
  keychain: Keychain;
  /** Called after a successful rekey commit; used by the command report path. */
  onRekey?: (summary: RekeySummary) => void;
  /** The Pi entry observed before openai-codex migration, if it is available. */
  piBaseline?: unknown;
  now?: () => number;
  /** Test seam for the SQLite transaction; production opens a short-lived connection. */
  withDb?: <T>(store: SqlStore, fn: (db: DatabaseSync) => T) => T;
  /** Test seam for the verified pre-migration backup. */
  backup?: (dbPath: string, source: DatabaseSync) => string;
}

interface ExistingSlot {
  fingerprint: string | null;
  prev_fingerprint: string | null;
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

const UNKNOWN_LOGIN_SUFFIX = '-unknown';

function isUnknownLoginStashId(stashId: string): boolean {
  return stashId.endsWith(UNKNOWN_LOGIN_SUFFIX);
}

function isEmergencyStashId(stashId: string): boolean {
  return stashId.includes('-lost-');
}

function isEmergencyStashFilename(name: string): boolean {
  return name.endsWith('.json') && isEmergencyStashId(name.slice(0, -'.json'.length));
}

function parseUnclaimed(text: string): UnclaimedRecord {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('unclaimed stash is malformed'); }
  const record = object(value);
  // Pre-S36 stashes were the document itself. They remain readable only so
  // restoreUnclaimed can reject them for their absent lineage rather than
  // mistaking an upgrade for Keychain corruption.
  const credential = record?.credential ?? value;
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new Error('unclaimed stash is malformed');
  }
  const parsed = parseCodexAuth(JSON.stringify(credential));
  if (!parsed.ok) throw new Error('unclaimed stash is malformed');
  if (record?.consumedFp != null && typeof record.consumedFp !== 'string') {
    throw new Error('unclaimed stash is malformed');
  }
  return record?.consumedFp
    ? { credential: parsed.doc, consumedFp: record.consumedFp }
    : { credential: parsed.doc };
}

function object(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

type CodexAccountTokens = { id_token?: unknown; account_id?: unknown };

function idTokenAuthClaims(doc: { tokens: CodexAccountTokens }): JsonObject | null {
  try {
    if (typeof doc.tokens.id_token !== 'string') return null;
    const payload = doc.tokens.id_token.split('.')[1];
    if (!payload) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    const claims = object(decoded)?.['https://api.openai.com/auth'];
    return object(claims);
  } catch {
    return null;
  }
}

/** Resolves the bare ChatGPT account identity for the Codex upstream header. */
export function codexHeaderAccountId(
  lookup: ((id: string) => CodexSlotRecord | null | undefined) | null,
  id: string,
): string | undefined {
  if (id === 'codex-default') return undefined;
  const slot = lookup?.(id);
  if (nonEmpty(slot?.chatgptAccountId)) return slot.chatgptAccountId;
  const separator = id.indexOf(':');
  return separator === -1 ? id : id.slice(separator + 1);
}

/** Bare account row identity shared by the Codex adapter and import-active. */
export function codexBareAccountId(doc: { tokens: CodexAccountTokens }): string | undefined {
  const accountId = doc.tokens.account_id;
  if (typeof accountId === 'string' && accountId.length > 0) return accountId;
  const claim = idTokenAuthClaims(doc)?.chatgpt_account_id;
  return typeof claim === 'string' && claim.length > 0 ? claim : undefined;
}

/** Extracts the S29 identity fields without retaining any token values. */
export function planImportActiveCodex(doc: CodexAuthDocument): CodexImportPlan {
  const claims = idTokenAuthClaims(doc);
  const chatgptUserId = claims?.chatgpt_user_id;
  const accountId = codexBareAccountId(doc);
  const slotId = codexIdentity(doc);
  if (!nonEmpty(chatgptUserId) || !nonEmpty(accountId) || !slotId) {
    throw new Error('Codex auth.json has no S29 identity');
  }
  const expected = `${chatgptUserId}:${accountId}`;
  if (slotId !== expected) throw new Error('Codex auth.json has an invalid S29 identity');
  return { chatgptUserId, accountId, slotId };
}

function withDatabase<T>(store: SqlStore, fn: (db: DatabaseSync) => T): T {
  // A Store intentionally owns its in-memory connection. File-backed stores
  // use a short-lived connection so this module does not reach into Store.
  if (store.dbPath === ':memory:') return fn((store as unknown as { db: DatabaseSync }).db);
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

function piBaselineMatches(doc: CodexAuthDocument, baseline: unknown): boolean {
  const entry = object(baseline);
  return nonEmpty(entry?.refresh) && entry.refresh === doc.tokens.refresh_token;
}

function existingSlot(db: DatabaseSync, slotId: string): ExistingSlot | undefined {
  return db.prepare('SELECT fingerprint, prev_fingerprint FROM codex_slots WHERE account_id = ?')
    .get(slotId) as ExistingSlot | undefined;
}

function currentDocumentMatches(document: string, fingerprint: string): boolean {
  const parsed = parseCodexAuth(document);
  return parsed.ok && codexFingerprint(parsed.doc) === fingerprint;
}

/**
 * S29/S46 import primitive. The database write lock spans both Keychain
 * writes and metadata, so concurrent imports cannot interleave credentials
 * and lineage. A failed commit is made retry-safe by copying `:prev` only
 * when the current item still matches the recorded predecessor fingerprint.
 */
export function importActiveCodexSlot(doc: CodexAuthDocument, deps: ImportActiveCodexDeps): CodexImportPlan {
  const plan = planImportActiveCodex(doc);
  const now = deps.now ?? Date.now;
  const fingerprint = codexFingerprint(doc);
  const storeDb = deps.withDb ?? withDatabase;
  const service = qlbKeychainService(PROVIDER, plan.slotId);
  const timestamp = now();
  let summary: RekeySummary | undefined;

  storeDb(deps.store, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = existingSlot(db, plan.slotId);
      const refusal = codexAdmission(db, { slotId: plan.slotId, bareAccountId: plan.accountId });
      if (refusal) throw new CodexAdmissionRefused(refusal.code, refusal.message);
      summary = rekeyCodexAccounts(db, {
        dbPath: deps.store.dbPath,
        now: timestamp,
        prospective: { accountId: plan.slotId, chatgptAccountId: plan.accountId },
        backup: deps.backup ?? backupBeforeMigrateSync,
      });
      const previousFingerprint = previous?.fingerprint && previous.fingerprint !== fingerprint
        ? previous.fingerprint
        : previous?.prev_fingerprint ?? null;

      // A prior managed slot gets an explicit predecessor copy before its
      // current document changes. After an uncommitted attempt, the current
      // item is already the successor, so never overwrite the real :prev.
      if (previous?.fingerprint && previous.fingerprint !== fingerprint) {
        const oldDocument = deps.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT);
        if (currentDocumentMatches(oldDocument, previous.fingerprint)) {
          deps.keychain.setSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT, oldDocument);
        }
      }
      deps.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(doc));

      db.prepare(`INSERT INTO codex_slots (
        account_id, chatgpt_user_id, chatgpt_account_id, fingerprint, prev_fingerprint,
        last_refresh, dead, pending_adopt, added_at, last_active_at, source
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'import-active')
      ON CONFLICT(account_id) DO UPDATE SET
        chatgpt_user_id = excluded.chatgpt_user_id,
        chatgpt_account_id = excluded.chatgpt_account_id,
        fingerprint = excluded.fingerprint,
        prev_fingerprint = excluded.prev_fingerprint,
        last_refresh = excluded.last_refresh,
        dead = CASE WHEN codex_slots.fingerprint IS NOT excluded.fingerprint THEN 0 ELSE codex_slots.dead END,
        dead_reason = CASE WHEN codex_slots.fingerprint IS NOT excluded.fingerprint THEN NULL ELSE codex_slots.dead_reason END,
        dead_at = CASE WHEN codex_slots.fingerprint IS NOT excluded.fingerprint THEN NULL ELSE codex_slots.dead_at END,
        healed_at = CASE WHEN codex_slots.fingerprint IS NOT excluded.fingerprint THEN NULL ELSE codex_slots.healed_at END,
        pending_adopt = 0, archived_at = NULL, last_active_at = excluded.last_active_at,
        source = COALESCE(codex_slots.source, excluded.source)`).run(
        plan.slotId, plan.chatgptUserId, plan.accountId, fingerprint, previousFingerprint,
        doc.last_refresh ?? null, timestamp, timestamp,
      );
      ensureCodexSlotAccount(db, plan.slotId, timestamp);
      db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES (?, ?, ?, 'import')
        ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
        .run(PROVIDER, plan.slotId, timestamp);
      if (!previous || previous.fingerprint !== fingerprint) {
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, ?, ?, ?, ?, 'import', 'qlb-cli', 'import')`)
          .run(timestamp, PROVIDER, plan.slotId, previous?.fingerprint ?? null, fingerprint);
      }
      if (piBaselineMatches(doc, deps.piBaseline)) {
        db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(BASELINE_CONSUMED_BY_KEY, plan.slotId);
      }
      if (summary.backupTaken) {
        recordRestoreBaseline(db, {
          saveKind: 'import-new',
          backupPath: summary.backupTaken,
          keychain: deps.keychain as KeychainBackend,
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  });
  if (summary) deps.onRekey?.(summary);
  return plan;
}
