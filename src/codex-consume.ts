import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { brotliDecompress, gunzip, inflate, inflateRaw } from 'node:zlib';

import {
  ProperLockfileCompromised,
  type CodexAuthLockOptions,
  type HeldProperLockfile,
  withCodexAuthLock,
  withProperLockfile,
} from './cc-locks';
import {
  applyRefresh,
  buildRefreshRequest,
  classifyRefreshResponse,
  refreshReasonFor,
  type RefreshTrigger,
  type RequestDescription,
  type CodexAuthDocument as OAuthCodexAuthDocument,
} from './codex-oauth';
import { codexFingerprint, codexIdentity, isMalformedCodexSlot, lastRefreshAt, needsRefresh, type CodexAuthDocument } from './codex-auth';
import { CODEX_SWITCH_COMMAND_ENABLED } from './codex-flag';
import { isCredentialNotFound } from './credential-backends';
import type { CodexProcess } from './codex-sessions';
import type { CodexSlots, StashSync } from './codex-slots';
import { codexStopStoreOn, readBuildStamp, readCodexLatch, sweepCodexStops, type CodexStopContext } from './codex-stop';
import { phaseForConnection } from './lifecycle';
import { ROW_FLOOR_TS_SQL } from './row-floor';
import type { Store } from './store';

const PROVIDER = 'openai-codex';

/** Codex consume/switch locks survive a stalled synchronous authority write for five minutes. */
export const CODEX_SWITCH_LOCK_STALE_MS = 300_000;

export interface CodexLockPaths {
  consume: string;
  switch: string;
}

/** Shared C10/C6 lock locations. The consume lock must always precede switch. */
export function codexLockPaths(dbPath: string, id: string): CodexLockPaths {
  const locks = join(dirname(dbPath), 'locks');
  return {
    consume: join(locks, `consume-openai-codex-${encodeURIComponent(id)}.lock`),
    switch: join(locks, 'switch-openai-codex.lock'),
  };
}

export interface CodexSwitchLockOptions {
  timeoutMs?: number;
  /** Once aborted, no lock is taken: the wait ends with `LockWaitAborted`. */
  signal?: AbortSignal;
}

async function withCodexOwnerTokenLock<T>(
  lockPath: string,
  fn: (held: HeldProperLockfile) => Promise<T> | T,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  let compromised: ProperLockfileCompromised | undefined;
  const result = await withProperLockfile(lockPath, {
    timeoutMs,
    signal,
    stalenessMs: CODEX_SWITCH_LOCK_STALE_MS,
    onCompromised: (error) => { compromised ??= error; },
    takeOverDeadOwner: true,
  }, (properLock) => fn(properLock));
  if (compromised) throw compromised;
  return result;
}

/** Serialize all Codex switch/recovery work under its owner-token lock. */
export async function withCodexSwitchLock<T>(
  dbPath: string,
  fn: (held: HeldProperLockfile) => Promise<T> | T,
  { timeoutMs = 10_000, signal }: CodexSwitchLockOptions = {},
): Promise<T> {
  return withCodexOwnerTokenLock(codexLockPaths(dbPath, '').switch, fn, timeoutMs, signal);
}

/** Hold a Codex slot's consume lock, then the shared switch lock (I4). */
export async function withCodexConsumeThenSwitchLocks<T>(
  dbPath: string,
  id: string,
  fn: (heldConsume: HeldProperLockfile, heldSwitch: HeldProperLockfile) => Promise<T> | T,
  { timeoutMs = 10_000, signal }: CodexSwitchLockOptions = {},
): Promise<T> {
  const paths = codexLockPaths(dbPath, id);
  return withCodexOwnerTokenLock(paths.consume, (heldConsume) =>
    withCodexOwnerTokenLock(paths.switch, (heldSwitch) => fn(heldConsume, heldSwitch), timeoutMs, signal), timeoutMs, signal);
}

export async function withCodexSlotLocks<T>(
  dbPath: string,
  id: string,
  authLock: CodexAuthLockOptions,
  fn: (assertHeld: () => void) => Promise<T> | T,
  { timeoutMs, signal }: CodexSwitchLockOptions = {},
): Promise<T> {
  return withCodexConsumeThenSwitchLocks(dbPath, id, (heldConsume, heldSwitch) =>
    withCodexAuthLock({ ...authLock, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(signal === undefined ? {} : { signal }) }, (heldAuth) => fn(() => {
      heldConsume.assertNotCompromised();
      heldSwitch.assertNotCompromised();
      heldAuth.assertNotCompromised();
    })), { timeoutMs, signal });
}

type SqlStore = Pick<Store, 'dbPath'>;
type StashedSuccessor = { stashId: string; document: CodexAuthDocument; consumedFp: string };
type SlotStore = Pick<CodexSlots, 'readSlot' | 'writeSlot' | 'stashUnclaimed'> & Partial<Pick<CodexSlots, 'assertHelperUsable'>> & {
  readPrevious?: (accountId: string, options?: { fresh?: boolean }) => { fingerprint: string };
  stashUnclaimedDurably?: (stashId: string, document: CodexAuthDocument, consumedFp: string, accountId: string) => Promise<{ stashId: string; sync: StashSync }>;
  /** C6-3's append-only, body-first lock-loss preservation path. */
  stashSuccessorEmergency?: (accountId: string, successor: CodexAuthDocument, consumedFp: string, now: number) => Promise<{ stashId: string }>;
  findStashedSuccessor?: (accountId: string, consumedFp: string, current: CodexAuthDocument) => Promise<StashedSuccessor | null>;
  removeStashedSuccessor?: (stashId: string) => Promise<void>;
};

export type CodexConsumeStatus =
  | 'refreshed'
  | 'fresh'
  | 'held'
  | 'busy'
  | 'active-slot'
  | 'c9-unavailable'
  | 'dead'
  | 'superseded'
  | 'codex-won-inactive'
  | 'transient'
  | 'stashed'
  | 'stashed-lock-lost'
  | 'successor-unpersisted'
  | 'slot-removed'
  | 'slot-malformed'
  | 'slot-split'
  | 'switch-in-flight'
  /** The Codex stop latch is set or cannot be read, and no refresh request was sent (KTD7). */
  | 'stop-latched'
  | 'spend-held';

/** Why a consume returned `stop-latched`: a recorded stop, an unreadable stage log, or a check that failed to run. */
export type CodexLatchCheck = 'set' | 'unknown' | 'check-failed';

export interface CodexRefreshResponse {
  status: number;
  /** The raw provider response is consumed immediately and never persisted or emitted. */
  body: string;
}

export const CODEX_REFRESH_DEADLINE_MS = 60_000;

export class CodexRefreshNotSent extends Error {
  constructor() {
    super('Codex refresh request was not sent');
    this.name = 'CodexRefreshNotSent';
  }
}

const REFRESH_HEADERS = { accept: '*/*', 'accept-encoding': 'identity', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'user-agent': 'node' };

const MAX_DECODED_REFRESH_BYTES = 1024 * 1024;
const MAX_CONTENT_CODINGS = 4;

type Decode = (body: Buffer, options: { maxOutputLength: number; info: true }, callback: (error: Error | null, result: Buffer) => void) => void;

/** `deflate` is meant to be zlib-wrapped, but servers also send raw deflate, and a raw stream can open with bytes that read as a zlib header. */
const DECODERS = new Map<string, readonly Decode[]>([
  ['gzip', [gunzip]],
  ['x-gzip', [gunzip]],
  ['deflate', [inflate, inflateRaw]],
  ['br', [brotliDecompress]],
]);

/** zlib runs off the main thread; with `info` it returns the engine, whose `bytesWritten` is the input it consumed. */
function decodeWhole(decode: Decode, body: Buffer, maxOutputLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => decode(body, { maxOutputLength, info: true }, (error, result) => {
    if (error) return reject(error);
    const { buffer, engine } = result as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (engine.bytesWritten === body.length) resolve(buffer);
    else reject(new Error('Codex refresh response has bytes after its encoded body'));
  }));
}

async function decodeLayer(decoders: readonly Decode[], body: Buffer, maxOutputLength: number): Promise<Buffer> {
  let failure: unknown;
  for (const decode of decoders) {
    try {
      return await decodeWhole(decode, body, maxOutputLength);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * A server may compress despite `accept-encoding: identity`. Too many layers, an unknown coding, a corrupt or
 * trailing-byte stream, more than the size cap across all layers, or the deadline passing mid-decode throws, so the spend stays held.
 */
async function decodedBody(raw: Buffer, contentEncoding: string | undefined, signal: AbortSignal): Promise<string> {
  const codings = (contentEncoding ?? '').split(',').map((coding) => coding.trim().toLowerCase()).filter((coding) => coding !== '' && coding !== 'identity');
  if (codings.length > MAX_CONTENT_CODINGS) throw new Error('Codex refresh response has too many Content-Encoding layers');
  let body = raw;
  let budget = MAX_DECODED_REFRESH_BYTES;
  for (const coding of codings.reverse()) {
    const decoders = DECODERS.get(coding);
    if (!decoders) throw new Error('Codex refresh response has an unsupported Content-Encoding');
    body = await untilAborted(decodeLayer(decoders, body, budget), signal);
    budget -= body.length;
  }
  return new TextDecoder().decode(body);
}

function framed(headers: IncomingHttpHeaders): boolean {
  return headers['content-length'] !== undefined || headers['transfer-encoding']?.split(',').at(-1)?.trim().toLowerCase() === 'chunked';
}

function wholeJsonObject(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null;
  } catch {
    return false;
  }
}

/** An unframed body ends at the close, and Linux reports a reset there as a clean end, so only a body that delimits itself is proven whole. */
async function wholeBody(incoming: IncomingMessage, raw: Buffer, signal: AbortSignal): Promise<string> {
  const body = await decodedBody(raw, incoming.headers['content-encoding'], signal);
  if (!framed(incoming.headers) && !wholeJsonObject(body)) throw new Error('Codex refresh response ended at a close without a whole body');
  return body;
}

/**
 * POST one refresh. It ends at `deadlineMs`, or earlier when `cut` aborts. Ended before the connection opened, it throws
 * `CodexRefreshNotSent`; ended after, the token may be spent and the caller keeps its spend held.
 */
export async function sendCodexRefresh(request: RequestDescription, deadlineMs = CODEX_REFRESH_DEADLINE_MS, cut?: AbortSignal): Promise<CodexRefreshResponse> {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  return new Promise((resolve, reject) => {
    let connected = false;
    let response: IncomingMessage | undefined;
    const deadline = cut ? AbortSignal.any([AbortSignal.timeout(deadlineMs), cut]) : AbortSignal.timeout(deadlineMs);
    const outgoing = (secure ? httpsRequest : httpRequest)(url, {
      method: request.method,
      headers: { ...REFRESH_HEADERS, ...request.headers },
      agent: false,
      signal: deadline,
    }, (incoming) => {
      response = incoming;
      buffer(incoming).then((raw) => wholeBody(incoming, raw, deadline)).then((body) => ({ status: incoming.statusCode ?? 0, body })).then(resolve, reject);
    });
    const fail = (error: unknown) => { if (!response?.complete) reject(connected ? error : new CodexRefreshNotSent()); };
    outgoing.once('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => { connected = true; }));
    outgoing.on('error', fail);
    outgoing.once('close', () => fail(new Error('Codex refresh closed before a whole response')));
    outgoing.end(request.body);
  });
}

export interface CodexConsumeEvent {
  kind: 'post' | 'dead' | 'codex-won-inactive' | 'transient' | 'stash';
  accountId: string;
  fromFingerprint: string;
  toFingerprint?: string;
  reason?: string;
  /** S47 consumes the C9 receipt in the same metadata transaction as its POST. */
  c9?: boolean;
}

export interface CodexConsumeResult {
  status: CodexConsumeStatus;
  /** Consumer adapters attach the durable recovery explanation for operator output. */
  message?: string;
  document?: CodexAuthDocument;
  holders?: number[];
  stashId?: string;
  successorFailure?: { kind: 'successor-unpersisted'; stashFailure: string };
  /** Set with `stop-latched` only. */
  latchCheck?: CodexLatchCheck;
}

/** A caller's consume/switch owner token is no longer authoritative. */
export class CodexLockLost extends Error {
  constructor(message = 'Codex consume lock was lost') {
    super(message);
    this.name = 'CodexLockLost';
  }
}

export interface CodexConsumeOptions {
  accountId: string;
  /** Caller snapshot is used only for N8's already-refreshed comparison. */
  snapshot: CodexAuthDocument;
  trigger: RefreshTrigger;
  /** An explicit force suppresses N8 but not the normal holder rule. */
  force?: boolean;
  /** S47's narrowly scoped C9 receipt may bypass the holder rule. */
  allowHeld?: boolean;
  slots: SlotStore;
  now?: () => number;
  /** All network activity is injected. */
  transport: (request: RequestDescription) => Promise<CodexRefreshResponse>;
  /** All process inspection is injected; production callers provide S12 renewers. */
  holders?: (document: CodexAuthDocument) => Promise<readonly CodexProcess[]>;
  /** Metadata storage is optional for pure tests; production supplies the QLB store. */
  store?: SqlStore;
  /** Test seam for metadata observation, never receives credential values. */
  record?: (event: CodexConsumeEvent) => void;
  /** C6-3 authority fence supplied by the consume and switch lock holders. */
  assertHeld?: () => void;
  /** C6-12 recovery fence read under the shared switch lock by the caller. */
  inFlightSlots?: ReadonlySet<string> | '*';
  /** Who started this refresh, as recorded in lineage: qlb on its own (`qlb-auto`) or the owner (`qlb-cli`, the default). */
  by?: 'qlb-auto' | 'qlb-cli';
  /**
   * Stamps for a stop the latch check's sweep records. Omitted fields default to the
   * build stamp, `CODEX_SWITCH_COMMAND_ENABLED` and the open lifecycle row.
   */
  stopRules?: Partial<Pick<CodexStopContext, 'buildStamp' | 'flagEnabled' | 'lifecycleId' | 'autoLog'>>;
  /**
   * True once the caller's exit cut is due. After it no persistence step starts: an answer already received is dropped
   * and its spend stays held, so its token is never sent again. A step under way (the slot transaction) finishes.
   */
  exitDue?: () => boolean;
}

interface CurrentSlot {
  document: CodexAuthDocument;
  fingerprint: string;
  contentFingerprint?: string;
}

function accessToken(document: CodexAuthDocument): string {
  const value = document.tokens.access_token;
  return typeof value === 'string' ? value : '';
}

function holderPids(holders: readonly CodexProcess[]): number[] {
  return holders.map(({ pid }) => pid).sort((a, b) => a - b);
}

function isReuse(reason: string): boolean {
  return reason === 'refresh_token_reused' || reason === 'refresh_token_invalidated';
}

function fullFingerprint(document: CodexAuthDocument): string {
  return `sha256-full:${createHash('sha256').update(JSON.stringify(document), 'utf8').digest('hex')}`;
}

/** Collision-free across processes; never derived from a clock value alone. */
export function defaultCodexStashId(now: number): string {
  return `${new Date(now).toISOString().replace(/:/g, '-')}-${process.pid}-${randomBytes(12).toString('hex')}`;
}

function openDatabase(store: SqlStore): { db: DatabaseSync; close: boolean } {
  if (store.dbPath === ':memory:') {
    return { db: (store as unknown as { db?: DatabaseSync }).db ?? new DatabaseSync(':memory:'), close: false };
  }
  const db = new DatabaseSync(store.dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  return { db, close: true };
}

function closeDatabase(connection: { db: DatabaseSync; close: boolean }): void {
  if (connection.close) connection.db.close();
}

/** Metadata-only outcomes that do not publish a new slot document. */
function assertHeld(options: CodexConsumeOptions): void {
  try {
    options.assertHeld?.();
  } catch (error) {
    if (error instanceof CodexLockLost) throw error;
    throw new CodexLockLost(error instanceof Error ? error.message : undefined);
  }
}

function recordInStore(options: CodexConsumeOptions, store: SqlStore, event: CodexConsumeEvent, now: number): boolean {
  const connection = openDatabase(store);
  const { db } = connection;
  try {
    assertHeld(options);
    db.exec('BEGIN IMMEDIATE');
    try {
      let changed = true;
      if (event.kind === 'stash') {
        assertHeld(options);
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, ?, ?, ?, ?, 'stash', 'qlb-cli', 'post')`)
          .run(now, PROVIDER, event.accountId, event.fromFingerprint, event.toFingerprint ?? null);
      } else if (event.kind === 'codex-won-inactive') {
        assertHeld(options);
        const result = db.prepare('UPDATE codex_slots SET pending_adopt = 1 WHERE account_id = ? AND fingerprint = ?')
          .run(event.accountId, event.fromFingerprint);
        changed = Number(result.changes) === 1;
      } else if (event.kind === 'dead') {
        assertHeld(options);
        const result = db.prepare(`UPDATE codex_slots SET dead = 1, dead_reason = ?, dead_at = ?
          WHERE account_id = ? AND fingerprint = ?`).run(event.reason ?? null, now, event.accountId, event.fromFingerprint);
        changed = Number(result.changes) === 1;
        if (changed) {
          assertHeld(options);
          db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence)
            VALUES (${ROW_FLOOR_TS_SQL}, ?, ?, 'dead', NULL, 'dead')`).run(now, PROVIDER, event.accountId);
        }
      }
      db.exec('COMMIT');
      return changed;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
  } finally {
    closeDatabase(connection);
  }
}

function codexSpendKey(accountId: string, fingerprint: string): string {
  return `codex.spend.${accountId}.${fingerprint}`;
}

export function codexSpendHeld(readConfig: (key: string) => unknown, accountId: string, fingerprint: string): boolean {
  return readConfig(codexSpendKey(accountId, fingerprint)) != null;
}

type CodexSpendStart = 'recorded' | 'held';

function beginSpend(options: CodexConsumeOptions, fingerprint: string, now: number): CodexSpendStart {
  if (!options.store) return 'recorded';
  const connection = openDatabase(options.store);
  try {
    const inserted = connection.db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
      .run(codexSpendKey(options.accountId, fingerprint), String(now)).changes;
    return Number(inserted) === 1 ? 'recorded' : 'held';
  } finally {
    closeDatabase(connection);
  }
}

function releaseSpend(options: CodexConsumeOptions, fingerprint: string): void {
  if (!options.store) return;
  try {
    const connection = openDatabase(options.store);
    try {
      connection.db.prepare('DELETE FROM config WHERE key = ?').run(codexSpendKey(options.accountId, fingerprint));
    } finally {
      closeDatabase(connection);
    }
  } catch {}
}

/**
 * SAN-309. A spend row is resolved once a transition from its token committed.
 * A kept token's row goes when the answer was issued no earlier than the send
 * the row records (a later send is still unanswered); a rotated token's row
 * goes once it is neither the slot's token nor the one it replaced. An
 * unresolved spend, or a row whose send time cannot be read, keeps its row.
 */
function pruneResolvedSpends(db: DatabaseSync, accountId: string, successor: CodexAuthDocument, head: string, predecessor: string): void {
  const answeredAt = lastRefreshAt(successor);
  if (head === predecessor && answeredAt !== null) {
    db.prepare(`DELETE FROM config WHERE key = ? AND value <> '' AND value NOT GLOB '*[^0-9]*'
      AND CAST(value AS INTEGER) <= ?`).run(codexSpendKey(accountId, head), answeredAt);
  }
  db.prepare(`DELETE FROM config WHERE key IN (
    SELECT 'codex.spend.' || account_id || '.' || from_fp FROM lineage_log
    WHERE provider = ? AND account_id = ? AND cause IN ('post', 'stash-adopt')
      AND from_fp IS NOT NULL AND to_fp <> from_fp AND from_fp NOT IN (?, ?))`).run(PROVIDER, accountId, head, predecessor);
}

function refusedUnspent(status: number): boolean {
  return status >= 400 && status < 500 && status !== 421;
}

export function codexSpendHeldSlots(db: DatabaseSync): string[] {
  const slots = db.prepare(`SELECT account_id AS accountId, fingerprint FROM codex_slots
    WHERE dead = 0 AND archived_at IS NULL AND fingerprint IS NOT NULL ORDER BY account_id`).all() as Array<{ accountId: string; fingerprint: string }>;
  const spent = db.prepare('SELECT 1 FROM config WHERE key = ?');
  return slots.filter(({ accountId, fingerprint }) => codexSpendHeld((key) => spent.get(key), accountId, fingerprint))
    .map(({ accountId }) => accountId);
}

function emit(options: CodexConsumeOptions, event: CodexConsumeEvent, now: number): boolean {
  options.record?.(event);
  return options.store ? recordInStore(options, options.store, event, now) : true;
}

export type CodexSlotReadFailure = 'slot-removed' | 'slot-malformed' | 'transient';

export function codexSlotReadFailure(error: unknown): CodexSlotReadFailure {
  if (isCredentialNotFound(error)) return 'slot-removed';
  return isMalformedCodexSlot(error) ? 'slot-malformed' : 'transient';
}

/**
 * Repairs only a provable Keychain-ahead record. An unrelated document is a
 * split brain, not a refresh candidate: issuing another successor would spend
 * a grant while the metadata cannot prove which lineage it belongs to.
 */
function repairDrift(options: CodexConsumeOptions, current: CurrentSlot, now: number): 'ok' | 'slot-split' | 'transient' {
  if (!options.store) return 'ok';
  const connection = openDatabase(options.store);
  const { db } = connection;
  try {
    try {
      assertHeld(options);
      db.exec('BEGIN IMMEDIATE');
      const row = db.prepare('SELECT fingerprint, prev_fingerprint FROM codex_slots WHERE account_id = ?').get(options.accountId) as
        | { fingerprint: string | null; prev_fingerprint: string | null }
        | undefined;
      if (!row?.fingerprint) {
        db.exec('ROLLBACK');
        return 'slot-split';
      }
      if (row.fingerprint === current.fingerprint) {
        db.exec('COMMIT');
        return 'ok';
      }
      let previousMatches = false;
      try { previousMatches = options.slots.readPrevious?.(options.accountId, { fresh: true }).fingerprint === row.fingerprint; } catch { /* not a predecessor proof */ }
      const knownEdge = db.prepare(`SELECT 1 AS found FROM lineage_log
        WHERE provider = ? AND account_id = ? AND from_fp = ? AND to_fp = ? LIMIT 1`)
        .get(PROVIDER, options.accountId, row.fingerprint, current.fingerprint) as { found?: number } | undefined;
      if (!previousMatches && !knownEdge) {
        db.exec('ROLLBACK');
        return 'slot-split';
      }
      assertHeld(options);
      const repaired = db.prepare(`UPDATE codex_slots SET fingerprint = ?, prev_fingerprint = ?, last_refresh = ?
        WHERE account_id = ? AND fingerprint = ?`).run(
        current.fingerprint, previousMatches ? row.fingerprint : row.prev_fingerprint, current.document.last_refresh ?? null,
        options.accountId, row.fingerprint,
      );
      if (Number(repaired.changes) !== 1) {
        db.exec('ROLLBACK');
        return 'slot-split';
      }
      if (!knownEdge) {
        assertHeld(options);
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, ?, ?, ?, ?, 'repair', 'qlb-cli', 'lineage')`)
          .run(now, PROVIDER, options.accountId, row.fingerprint, current.fingerprint);
      }
      db.exec('COMMIT');
      return 'ok';
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve typed transient */ }
      if (error instanceof CodexLockLost) throw error;
      return 'transient';
    }
  } finally {
    closeDatabase(connection);
  }
}

/** An unsynced stash is on disk, but a crash may lose it, so it never replaces the slot's copy. */
type StashKept = StashSync | 'unpersisted';
type StashResult = { kept: StashSync; stashId: string } | { kept: 'unpersisted'; stashId: string; stashFailure: string };

async function persistStash(
  options: CodexConsumeOptions,
  successor: CodexAuthDocument,
  consumedFp: string,
  now: number,
): Promise<StashResult> {
  const stashId = defaultCodexStashId(now);
  try {
    if (options.slots.stashUnclaimedDurably) {
      const { sync } = await options.slots.stashUnclaimedDurably(stashId, successor, consumedFp, options.accountId);
      return { kept: sync, stashId };
    }
    options.slots.stashUnclaimed(stashId, successor, consumedFp);
    return { kept: 'synced', stashId };
  } catch (error) {
    return { kept: 'unpersisted', stashId, stashFailure: error instanceof Error ? error.message : 'unable to persist unclaimed credential' };
  }
}

function reportStash(options: CodexConsumeOptions, consumedFp: string, successorFp: string, now: number, reason: string): void {
  try { emit(options, { kind: 'stash', accountId: options.accountId, fromFingerprint: consumedFp, toFingerprint: successorFp, reason }, now); } catch { /* retryable audit gap */ }
}

async function stashSuccessor(
  options: CodexConsumeOptions,
  successor: CodexAuthDocument,
  consumedFp: string,
  successorFp: string,
  now: number,
  reason: string,
): Promise<CodexConsumeResult> {
  const stash = await persistStash(options, successor, consumedFp, now);
  if (stash.kept === 'unpersisted') {
    return {
      status: 'successor-unpersisted', document: successor, stashId: stash.stashId,
      successorFailure: { kind: 'successor-unpersisted', stashFailure: stash.stashFailure },
    };
  }
  reportStash(options, consumedFp, successorFp, now, reason);
  return { status: 'stashed', document: successor, stashId: stash.stashId };
}

function holdsAttempt(current: CurrentSlot, attempt: CodexAuthDocument): boolean {
  return current.fingerprint === codexFingerprint(attempt)
    && (current.contentFingerprint ?? fullFingerprint(current.document)) === fullFingerprint(attempt);
}

/** Restore only when the slot still holds this attempt's successor. */
function compensateSlot(options: CodexConsumeOptions, kept: StashKept, predecessor: CodexAuthDocument, successor: CodexAuthDocument): void {
  if (kept !== 'synced') return;
  // A synced stash already holds the successor, so a lost lock skips the
  // restore rather than writing a second (emergency) copy.
  try { assertHeld(options); } catch { return; }
  try {
    const latest = options.slots.readSlot(options.accountId, { fresh: true });
    if (holdsAttempt(latest, successor)) options.slots.writeSlot(options.accountId, predecessor, successor);
  } catch { /* a racing or unavailable Keychain is never overwritten blindly */ }
}

function retainSuccessorInSlot(options: CodexConsumeOptions, predecessor: CodexAuthDocument, successor: CodexAuthDocument): void {
  assertHeld(options);
  try {
    const latest = options.slots.readSlot(options.accountId, { fresh: true });
    if (holdsAttempt(latest, predecessor)) options.slots.writeSlot(options.accountId, successor, predecessor);
  } catch { /* an unavailable or raced slot cannot be overwritten blindly */ }
}

type PersistResult = 'committed' | StashKept;

/**
 * The single C10 write order: DB CAS check, Keychain write, metadata + lineage
 * update (and C9 receipt), then COMMIT. On every post-write error the issued
 * successor is durably stashed before conditional compensation.
 */
async function persistTransition(
  options: CodexConsumeOptions,
  current: CurrentSlot,
  successor: CodexAuthDocument,
  now: number,
  cause: 'post' | 'stash-adopt',
  c9: boolean,
  successorAlreadyStashed: boolean,
): Promise<PersistResult> {
  const successorFp = codexFingerprint(successor);
  if (!options.store) {
    try {
      assertHeld(options);
      options.slots.writeSlot(options.accountId, successor, current.document);
      options.record?.({ kind: 'post', accountId: options.accountId, fromFingerprint: current.fingerprint, toFingerprint: successorFp, c9 });
      return 'committed';
    } catch (error) {
      if (error instanceof CodexLockLost) throw error;
      const kept = successorAlreadyStashed ? 'synced' : (await persistStash(options, successor, current.fingerprint, now)).kept;
      compensateSlot(options, kept, current.document, successor);
      return kept;
    }
  }

  let connection: { db: DatabaseSync; close: boolean } | undefined;
  let wroteSlot = false;
  try {
    connection = openDatabase(options.store);
    const { db } = connection;
    assertHeld(options);
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(options.accountId) as { fingerprint: string | null } | undefined;
    if (!row || row.fingerprint !== current.fingerprint) {
      db.exec('ROLLBACK');
      if (successorAlreadyStashed) return 'synced';
      const { kept } = await persistStash(options, successor, current.fingerprint, now);
      if (kept !== 'unpersisted') reportStash(options, current.fingerprint, successorFp, now, 'consume-gate-metadata-cas-conflict');
      return kept;
    }

    assertHeld(options);
    options.slots.writeSlot(options.accountId, successor, current.document);
    wroteSlot = true;
    const update = db.prepare(`UPDATE codex_slots SET fingerprint = ?, prev_fingerprint = ?, last_refresh = ?,
      dead = 0, dead_reason = NULL, dead_at = NULL, pending_adopt = 0
      WHERE account_id = ? AND fingerprint = ?`).run(
      successorFp, current.fingerprint, successor.last_refresh ?? new Date(now).toISOString(), options.accountId, current.fingerprint,
    );
    if (Number(update.changes) !== 1) throw new Error('codex slot metadata CAS lost');
    db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'post')`)
      .run(now, PROVIDER, options.accountId, current.fingerprint, successorFp, cause, options.by ?? 'qlb-cli');
    pruneResolvedSpends(db, options.accountId, successor, successorFp, current.fingerprint);
    if (c9) {
      const receipt = db.prepare(`INSERT INTO config (key, value) VALUES ('codex.l13.aForcedRefresh', 'ok')
        ON CONFLICT(key) DO NOTHING`).run();
      if (Number(receipt.changes) !== 1) throw new Error('C9 receipt is no longer available');
      db.prepare(`INSERT INTO config (key, value) VALUES ('codex.l13.aForcedRefreshAt', ?)
        ON CONFLICT(key) DO NOTHING`).run(String(now));
      db.prepare(`INSERT INTO config (key, value) VALUES ('codex.l13.aForcedRefreshSlot', ?)
        ON CONFLICT(key) DO NOTHING`).run(options.accountId);
    }
    // The Keychain write above can block; re-check authority before COMMIT.
    assertHeld(options);
    db.exec('COMMIT');
    options.record?.({ kind: 'post', accountId: options.accountId, fromFingerprint: current.fingerprint, toFingerprint: successorFp, c9 });
    return 'committed';
  } catch (error) {
    if (error instanceof CodexLockLost) {
      try { connection?.db.exec('ROLLBACK'); } catch { /* preserve lock-loss */ }
      throw error;
    }
    // This await deliberately remains before ROLLBACK: the SQLite writer lock
    // prevents a metadata observer from advancing while the recovery copy is
    // being made.
    const kept = successorAlreadyStashed ? 'synced' : (await persistStash(options, successor, current.fingerprint, now)).kept;
    if (wroteSlot) compensateSlot(options, kept, current.document, successor);
    if (kept !== 'synced' && !wroteSlot) retainSuccessorInSlot(options, current.document, successor);
    try { connection?.db.exec('ROLLBACK'); } catch { /* preserve the typed recovery result */ }
    if (kept !== 'unpersisted' && !successorAlreadyStashed) {
      reportStash(options, current.fingerprint, successorFp, now, 'consume-gate-persist-failed');
    }
    return kept;
  } finally {
    try { if (connection) closeDatabase(connection); } catch { /* preserve the typed recovery result */ }
  }
}

async function adoptSuccessor(options: CodexConsumeOptions, current: CurrentSlot, now: number): Promise<CodexConsumeResult | null> {
  if (!options.slots.findStashedSuccessor) return null;
  let stashed: StashedSuccessor | null;
  try { stashed = await options.slots.findStashedSuccessor(options.accountId, current.fingerprint, current.document); } catch { return { status: 'transient' }; }
  if (!stashed) return null;
  const persisted = await persistTransition(options, current, stashed.document, now, 'stash-adopt', false, true);
  if (persisted !== 'committed') return { status: 'stashed', document: stashed.document, stashId: stashed.stashId };
  try { await options.slots.removeStashedSuccessor?.(stashed.stashId); } catch {
    console.warn(`qlb: adopted Codex stash ${stashed.stashId} could not be removed; it stays in the unclaimed stash`);
    return { status: 'fresh', document: stashed.document, stashId: stashed.stashId };
  }
  return { status: 'fresh', document: stashed.document };
}

/** The open lifecycle row, for stamping only: a failed read stamps null rather than refusing. */
function openLifecycleId(db: DatabaseSync): number | null {
  try { return phaseForConnection(db).id || null; } catch { return null; }
}

/**
 * KTD7: with a store, record any stop not yet recorded, then read the latch.
 * Null admits the refresh. Fail-closed: a latch that cannot be read, or a sweep
 * or read that throws, refuses. Without a store (pure tests) there is no latch
 * to read; every production caller passes one (`test/codex-consume-latch.test.ts`
 * checks the call sites).
 */
function latchRefusal(options: CodexConsumeOptions): CodexLatchCheck | null {
  if (!options.store) return null;
  let connection: { db: DatabaseSync; close: boolean } | undefined;
  try {
    connection = openDatabase(options.store);
    const db = connection.db;
    const store = codexStopStoreOn(db, options.store.dbPath);
    const stamps = options.stopRules ?? {};
    sweepCodexStops({
      store,
      now: () => options.now?.() ?? Date.now(),
      buildStamp: stamps.buildStamp === undefined ? readBuildStamp() : stamps.buildStamp,
      flagEnabled: stamps.flagEnabled ?? CODEX_SWITCH_COMMAND_ENABLED,
      lifecycleId: stamps.lifecycleId === undefined ? openLifecycleId(db) : stamps.lifecycleId,
      autoLog: stamps.autoLog,
    });
    const latch = readCodexLatch(store).state;
    return latch === 'clear' ? null : latch === 'set' ? 'set' : 'unknown';
  } catch {
    return 'check-failed';
  } finally {
    if (connection?.close) connection.db.close();
  }
}

/** C10's inactive-slot consume gate. The caller holds the provider locks. */
async function consumeCodexSlotLocked(options: CodexConsumeOptions): Promise<CodexConsumeResult> {
  if (options.inFlightSlots === '*' || options.inFlightSlots?.has(options.accountId)) {
    return { status: 'switch-in-flight' };
  }
  const now = options.now?.() ?? Date.now();
  let issuedSuccessor: CodexAuthDocument | undefined;
  let current!: CurrentSlot;
  try {
  try { current = options.slots.readSlot(options.accountId, { fresh: true }); } catch (error) {
    return { status: codexSlotReadFailure(error) };
  }

  const repaired = repairDrift(options, current, now);
  if (repaired !== 'ok') return { status: repaired };

  const adopted = await adoptSuccessor(options, current, now);
  if (adopted) return adopted;

  const holders = await options.holders?.(current.document) ?? [];
  if (!options.allowHeld && holders.length > 0) return { status: 'held', holders: holderPids(holders) };

  if (!options.force && accessToken(current.document) !== accessToken(options.snapshot) && !needsRefresh(current.document, now)) {
    return { status: 'fresh', document: current.document };
  }

  const refreshToken = current.document.tokens.refresh_token;
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    emit(options, { kind: 'dead', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: 'no_refresh_token' }, now);
    return { status: 'dead' };
  }

  // KTD7: the one check every refresh request passes; adoption above never sends one.
  const latchCheck = latchRefusal(options);
  if (latchCheck) return { status: 'stop-latched', latchCheck };
  assertHeld(options);
  try { options.slots.assertHelperUsable?.(); } catch {
    emit(options, { kind: 'transient', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: 'helper-unusable' }, now);
    return { status: 'transient' };
  }

  let start: CodexSpendStart;
  try { start = beginSpend(options, current.fingerprint, now); } catch {
    emit(options, { kind: 'transient', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: 'spend-record-failed' }, now);
    return { status: 'transient' };
  }
  if (start === 'held') return { status: 'spend-held' };

  let response: CodexRefreshResponse;
  try {
    response = await options.transport(buildRefreshRequest(refreshToken, refreshReasonFor(options.trigger)));
  } catch (error) {
    if (!(error instanceof CodexRefreshNotSent)) return { status: 'spend-held' };
    releaseSpend(options, current.fingerprint);
    emit(options, { kind: 'transient', accountId: options.accountId, fromFingerprint: current.fingerprint }, now);
    return { status: 'transient' };
  }
  // An answer that comes once the exit cut is due, a refusal included, is dropped with nothing written: its spend stays held.
  if (options.exitDue?.()) return { status: 'spend-held' };
  const classified = classifyRefreshResponse(response.status, response.body);
  if (classified.kind !== 'ok') {
    // Only a 4xx refusal proves the token unspent: a 303, a 5xx (a gateway timeout among them) or an unusable 2xx may follow a rotation.
    if (!refusedUnspent(response.status)) return { status: 'spend-held' };
    releaseSpend(options, current.fingerprint);
  }
  if (classified.kind === 'transient') {
    emit(options, { kind: 'transient', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: classified.reason }, now);
    return { status: 'transient' };
  }
  if (classified.kind === 'dead') {
    let latest: CurrentSlot;
    try { latest = options.slots.readSlot(options.accountId, { fresh: true }); } catch (error) {
      return { status: codexSlotReadFailure(error) };
    }
    if (latest.fingerprint !== current.fingerprint || !holdsAttempt(latest, current.document)) return { status: 'superseded', document: latest.document };
    if (!options.allowHeld && isReuse(classified.reason)) {
      const after = await options.holders?.(current.document) ?? [];
      if (after.length > 0) {
        const marked = emit(options, { kind: 'codex-won-inactive', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: classified.reason }, now);
        return marked ? { status: 'codex-won-inactive', holders: holderPids(after) } : { status: 'superseded', document: latest.document };
      }
    }
    const marked = emit(options, { kind: 'dead', accountId: options.accountId, fromFingerprint: current.fingerprint, reason: classified.reason }, now);
    return marked ? { status: 'dead' } : { status: 'superseded', document: latest.document };
  }

  const successor = applyRefresh(current.document as OAuthCodexAuthDocument, classified.tokens, now) as CodexAuthDocument;
  issuedSuccessor = successor;
  const successorFp = codexFingerprint(successor);
  if (successorFp === current.fingerprint) releaseSpend(options, current.fingerprint);
  // The fresh read can block past the exit cut, so it is checked again after it. A token the answer kept is not held.
  const droppedAtExit = (): CodexConsumeResult | undefined => options.exitDue?.()
    ? { status: successorFp === current.fingerprint ? 'transient' : 'spend-held' }
    : undefined;
  let latest: CurrentSlot;
  try { latest = options.slots.readSlot(options.accountId, { fresh: true }); } catch (error) {
    return droppedAtExit() ?? stashSuccessor(options, successor, current.fingerprint, successorFp, now,
      isCredentialNotFound(error) ? 'consume-gate-slot-removed' : 'consume-gate-store-unreadable');
  }
  const dropped = droppedAtExit();
  if (dropped) return dropped;
  if (!holdsAttempt(latest, current.document)) {
    return stashSuccessor(options, successor, current.fingerprint, successorFp, now, 'consume-gate-cas-conflict');
  }

  const persisted = await persistTransition(options, current, successor, now, 'post', options.allowHeld === true, false);
  if (persisted === 'committed') return { status: 'refreshed', document: successor };
  if (persisted === 'unpersisted') {
    return {
      status: 'successor-unpersisted', document: successor,
      successorFailure: { kind: 'successor-unpersisted', stashFailure: 'unable to persist unclaimed credential' },
    };
  }
  return { status: 'stashed', document: successor };
  } catch (error) {
    if (!(error instanceof CodexLockLost)) throw error;
    if (!issuedSuccessor) return { status: 'transient' };
    try {
      if (!options.slots.stashSuccessorEmergency) throw new Error('emergency successor stash is unavailable');
      const { stashId } = await options.slots.stashSuccessorEmergency(
        options.accountId, issuedSuccessor, current.fingerprint, now,
      );
      return { status: 'stashed-lock-lost', document: issuedSuccessor, stashId };
    } catch (stashError) {
      return {
        status: 'successor-unpersisted', document: issuedSuccessor,
        successorFailure: {
          kind: 'successor-unpersisted',
          stashFailure: stashError instanceof Error ? stashError.message : 'unable to preserve issued successor',
        },
      };
    }
  }
}

const consumeQueues = new Map<string, Promise<void>>();

/** Serializes same-process consumers; command adapters add the cross-process C6 locks. */
export async function consumeCodexSlot(options: CodexConsumeOptions): Promise<CodexConsumeResult> {
  const predecessor = consumeQueues.get(options.accountId) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  consumeQueues.set(options.accountId, turn);
  await predecessor;
  try { return await consumeCodexSlotLocked(options); } finally {
    release();
    if (consumeQueues.get(options.accountId) === turn) consumeQueues.delete(options.accountId);
  }
}

/** Conservative guard shared by command adapters before they construct refresh work. */
export function hasCodexSlotIdentity(document: CodexAuthDocument, accountId: string): boolean {
  return codexIdentity(document) === accountId;
}
