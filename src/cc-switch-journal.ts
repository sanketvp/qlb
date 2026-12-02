import { closeSync, fsyncSync, linkSync, lstatSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type JsonObject } from './anthropic-oauth';
import { type AutoswitchSwitchDecision } from './autoswitch';
import { type ClaudeCredentialClassificationKind } from './cc-classify';
import { type ClaudeSlot, type ClaudeSlotBackend } from './cc-slots';
import { isCredentialNotFound } from './credential-backends';
import { errno } from './fsutil';
import { QLB_KEYCHAIN_ACCOUNT } from './keychain';
import { assertNotSymlink, switchJournalStore, type HeldSwitchJournalOwner, type SwitchJournalOptions, type SwitchJournalRead } from './switch-journal';

const JOURNAL_FILE = 'switch-anthropic.json';
const OWNER_LOCK_STALENESS_MS = 300_000;
const OWNER_LOCK_TIMEOUT_MS = 10_000;
const STAGED_PREFIX = 'qlb:anthropic:staged-rollback:';
const JOURNAL_DECISION_TRIGGER_ALLOWLIST: Record<AutoswitchSwitchDecision['leftTrigger'], true> = {
  proactive: true, 'at-limit': true, failover: true, 'consume-first': true, parked: true,
};
const JOURNAL_TRIGGER_ALLOWLIST = new Set(['manual', ...Object.keys(JOURNAL_DECISION_TRIGGER_ALLOWLIST)]);
const OUTGOING_KIND_ALLOWLIST: Record<ClaudeCredentialClassificationKind, true> = {
  'own-bytes': true, 'own-family': true, 'own-rotated': true, foreign: true, 'foreign-synced': true,
  wiped: true, alien: true, 'known-foreign': true, unresolved: true,
};
const MAX_ATTEMPT_ID_LENGTH = 4 * 1024;
const MAX_BINDING_JSON_BYTES = 16 * 1024;

export type ClaudeSwitchDecision = {
  leftHeadroom: number | null;
  leftRecoveryAt: number | null;
  leftTrigger: string | null;
};

export interface ClaudeSwitchJournal {
  v: 1;
  provider: 'anthropic';
  attemptId: string;
  from: string;
  to: string;
  trigger: string;
  by: string;
  republish: boolean;
  injected: boolean;
  detail: string | null;
  decision: ClaudeSwitchDecision;
  outgoingKind: string | null;
  bindingJson: string | null;
  step: 6 | 7 | 8;
  stagedBlobService: string;
  stagedAccount: 'qlb';
  stagedWritten: boolean;
  keychainService: string;
  configPath: string;
  configText: string | null;
  configWrittenHash: string | null;
  fromOauthAccount: JsonObject | null;
  credentialsWrittenHash: string | null;
  credentialsWriteStarted: boolean;
  credentialsWritten: boolean;
  configWriteStarted: boolean;
  configWritten: boolean;
  closed: 'rolled-back' | 'stage-failed' | null;
  publishedAt?: number;
  committed?: number;
  startedAt: number;
  owner: { pid: number; lstart: string };
}

export type ClaudeSwitchJournalRead = SwitchJournalRead<ClaudeSwitchJournal>;

export interface ClaudeSwitchJournalExpected {
  configPath: string;
  keychainService: string;
}

/** Validate recovery identities against the complete persisted Claude-slot inventory. */
export function validateClaudeSwitchJournalIdentity(
  journal: Pick<ClaudeSwitchJournal, 'from' | 'to' | 'trigger'>,
  slots: Iterable<Pick<ClaudeSlot, 'accountId'>>,
): boolean {
  if (!JOURNAL_TRIGGER_ALLOWLIST.has(journal.trigger)) return false;
  const accountIds = new Set<string>();
  for (const slot of slots) accountIds.add(slot.accountId);
  return accountIds.has(journal.from) && accountIds.has(journal.to);
}

export type ClaudeSwitchJournalPathOptions = Pick<SwitchJournalOptions, 'journalDir' | 'home' | 'env'>;

export interface ClaudeSwitchJournalOptions extends SwitchJournalOptions, ClaudeSwitchJournalExpected {
  /** Test seam run after the temporary journal is durable but before its exclusive link. */
  beforeCreatePublish?: () => void;
}

export type HeldClaudeSwitchJournalOwner = HeldSwitchJournalOwner<'anthropic'>;

export class ClaudeSwitchJournalPresent extends Error {
  constructor() {
    super('Claude switch journal is already present');
    this.name = 'ClaudeSwitchJournalPresent';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isString(value: unknown): value is string { return typeof value === 'string'; }
function finiteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function nullableString(value: unknown): value is string | null { return value === null || isString(value); }
function nullableFiniteNumber(value: unknown): value is number | null { return value === null || finiteNumber(value); }
function isJsonObject(value: unknown): value is JsonObject { return isRecord(value); }
function isOutgoingKind(value: unknown): value is ClaudeCredentialClassificationKind {
  return isString(value) && Object.hasOwn(OUTGOING_KIND_ALLOWLIST, value);
}
function parsedDecision(value: unknown): ClaudeSwitchDecision | null {
  if (!isRecord(value) || !nullableFiniteNumber(value.leftHeadroom)
    || !nullableFiniteNumber(value.leftRecoveryAt)
    || (value.leftTrigger !== null && (!isString(value.leftTrigger) || !Object.hasOwn(JOURNAL_DECISION_TRIGGER_ALLOWLIST, value.leftTrigger)))) return null;
  return {
    leftHeadroom: value.leftHeadroom,
    leftRecoveryAt: value.leftRecoveryAt,
    leftTrigger: value.leftTrigger,
  };
}

function validBindingJson(value: string | null): boolean {
  if (value === null) return true;
  if (Buffer.byteLength(value, 'utf8') > MAX_BINDING_JSON_BYTES) return false;
  try { return isRecord(JSON.parse(value)); } catch { return false; }
}

/** Parse only the credential-free, allowlisted v1 journal shape. */
export function parseClaudeSwitchJournal(value: unknown, expected: ClaudeSwitchJournalExpected): ClaudeSwitchJournal | null {
  if (!isRecord(value) || value.v !== 1 || value.provider !== 'anthropic'
    || !isString(value.attemptId) || value.attemptId.length === 0 || value.attemptId.length > MAX_ATTEMPT_ID_LENGTH
    || !isString(value.from) || !isString(value.to) || !isString(value.trigger)
    || !isString(value.by) || typeof value.republish !== 'boolean' || typeof value.injected !== 'boolean'
    || !nullableString(value.detail) || (value.outgoingKind !== null && !isOutgoingKind(value.outgoingKind))
    || !nullableString(value.bindingJson) || !validBindingJson(value.bindingJson)
    || !isString(value.stagedBlobService) || !value.stagedBlobService.startsWith(STAGED_PREFIX)
    || value.stagedAccount !== QLB_KEYCHAIN_ACCOUNT || value.configPath !== expected.configPath
    || value.keychainService !== expected.keychainService || !nullableString(value.configText)
    || !nullableString(value.configWrittenHash) || !nullableString(value.credentialsWrittenHash)
    || typeof value.stagedWritten !== 'boolean' || typeof value.credentialsWriteStarted !== 'boolean'
    || typeof value.credentialsWritten !== 'boolean' || typeof value.configWriteStarted !== 'boolean'
    || typeof value.configWritten !== 'boolean' || !finiteNumber(value.startedAt)
    || !isRecord(value.owner) || !Number.isSafeInteger(value.owner.pid) || (value.owner.pid as number) <= 0 || !isString(value.owner.lstart)
    || (value.step !== 6 && value.step !== 7 && value.step !== 8)
    || (value.closed !== null && value.closed !== 'rolled-back' && value.closed !== 'stage-failed')) return null;
  const decision = parsedDecision(value.decision);
  const ownerPid = value.owner.pid as number;
  if (decision === null || (value.fromOauthAccount !== null && !isJsonObject(value.fromOauthAccount))) return null;
  if (value.publishedAt !== undefined && !finiteNumber(value.publishedAt)) return null;
  if (value.committed !== undefined && !finiteNumber(value.committed)) return null;
  return {
    v: 1, provider: 'anthropic', attemptId: value.attemptId, from: value.from, to: value.to,
    trigger: value.trigger, by: value.by, republish: value.republish, injected: value.injected,
    detail: value.detail, decision, outgoingKind: value.outgoingKind, bindingJson: value.bindingJson,
    step: value.step, stagedBlobService: value.stagedBlobService, stagedAccount: 'qlb',
    stagedWritten: value.stagedWritten, keychainService: value.keychainService, configPath: value.configPath,
    configText: value.configText, configWrittenHash: value.configWrittenHash,
    fromOauthAccount: value.fromOauthAccount === null ? null : { ...value.fromOauthAccount },
    credentialsWrittenHash: value.credentialsWrittenHash, credentialsWriteStarted: value.credentialsWriteStarted,
    credentialsWritten: value.credentialsWritten, configWriteStarted: value.configWriteStarted,
    configWritten: value.configWritten, closed: value.closed,
    ...(value.publishedAt === undefined ? {} : { publishedAt: value.publishedAt }),
    ...(value.committed === undefined ? {} : { committed: value.committed }),
    startedAt: value.startedAt, owner: { pid: ownerPid, lstart: value.owner.lstart },
  };
}

const store = switchJournalStore<'anthropic', ClaudeSwitchJournal, ClaudeSwitchJournalOptions>({
  provider: 'anthropic', file: JOURNAL_FILE, label: 'Claude switch journal', parse: parseClaudeSwitchJournal,
  ownerLock: { timeoutMs: OWNER_LOCK_TIMEOUT_MS, stalenessMs: OWNER_LOCK_STALENESS_MS },
});

export const claudeSwitchJournalDir = store.dir;
export const claudeSwitchJournalPath = store.path;
export const claudeSwitchJournalOwnerLockPath = store.ownerLockPath;

/** Create a new journal without ever replacing an existing entry. */
export function createClaudeSwitchJournal(journal: ClaudeSwitchJournal, options: ClaudeSwitchJournalOptions): void {
  const parsed = parseClaudeSwitchJournal(journal, options);
  if (parsed === null) throw new Error('Invalid Claude switch journal');
  const dir = store.ensureDir(options);
  const path = claudeSwitchJournalPath({ ...options, journalDir: dir });
  assertNotSymlink(path, 'Claude switch journal path');
  const temporary = join(dir, `.${JOURNAL_FILE}.${process.pid}.${randomUUID()}.tmp`);
  const bytes = Buffer.from(`${JSON.stringify(parsed)}\n`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    options.beforeCreatePublish?.();
    linkSync(temporary, path);
  } catch (error) {
    if (errno(error) === 'EEXIST') throw new ClaudeSwitchJournalPresent();
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (errno(error) !== 'ENOENT') throw error; }
  }
  store.fsync({ ...options, journalDir: dir });
}

export function readClaudeSwitchJournal(options: ClaudeSwitchJournalOptions): ClaudeSwitchJournalRead {
  return store.read(options);
}

type ClaudeSwitchJournalPatch = Partial<Pick<ClaudeSwitchJournal,
  'step' | 'stagedWritten' | 'credentialsWriteStarted' | 'credentialsWritten' | 'configWriteStarted' | 'configWritten'
  | 'configText' | 'configWrittenHash' | 'fromOauthAccount' | 'credentialsWrittenHash' | 'publishedAt' | 'committed' | 'closed'>>;

const PATCH_KEYS = new Set<string>([
  'step', 'stagedWritten', 'credentialsWriteStarted', 'credentialsWritten', 'configWriteStarted', 'configWritten',
  'configText', 'configWrittenHash', 'fromOauthAccount', 'credentialsWrittenHash', 'publishedAt', 'committed', 'closed',
]);

/** Read-modify-write only the progress fields while holding the owner capability. */
export function updateClaudeSwitchJournal(
  held: HeldClaudeSwitchJournalOwner,
  patch: ClaudeSwitchJournalPatch,
  options: ClaudeSwitchJournalOptions,
): ClaudeSwitchJournal {
  store.assertOwner(held, options);
  if (!isRecord(patch) || Object.keys(patch).some((key) => !PATCH_KEYS.has(key))) {
    throw new Error('Claude switch journal patch contains immutable fields');
  }
  const current = readClaudeSwitchJournal(options);
  if (current.state !== 'ok') throw new Error('Claude switch journal is missing or malformed');
  if (Object.prototype.hasOwnProperty.call(patch, 'fromOauthAccount')
    && (!Object.prototype.hasOwnProperty.call(patch, 'configText') || patch.configText === null)) {
    throw new Error('fromOauthAccount requires non-null configText in the same journal update');
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'closed') && current.journal.closed !== null
    && patch.closed !== current.journal.closed) throw new Error('Claude switch journal closed marker cannot be cleared or changed');
  if (Object.prototype.hasOwnProperty.call(patch, 'committed') && current.journal.committed !== undefined
    && patch.committed !== current.journal.committed) throw new Error('Claude switch journal committed marker cannot be cleared or changed');
  const next = parseClaudeSwitchJournal({ ...current.journal, ...patch }, options);
  if (next === null) throw new Error('Invalid Claude switch journal update');
  store.assertOwner(held, options);
  store.persist(next, options);
  return next;
}

/** Delete is safe to retry and requires the same owner capability as an update. */
export function deleteClaudeSwitchJournal(held: HeldClaudeSwitchJournalOwner, options: ClaudeSwitchJournalOptions): void {
  store.assertOwner(held, options);
  if (store.unlink(options)) {
    try { store.fsync(options); } catch { /* best-effort durability */ }
  }
}

export async function withClaudeSwitchJournalOwner<T>(
  options: ClaudeSwitchJournalOptions,
  fn: (held: HeldClaudeSwitchJournalOwner) => Promise<T> | T,
): Promise<T> {
  return store.withOwner(options, fn);
}

/** Observe an owner lock without acquiring or removing it. */
export function probeClaudeSwitchJournalOwner(options: ClaudeSwitchJournalPathOptions = {}): 'held' | 'free' {
  try {
    store.assertDir(options);
    const stat = lstatSync(claudeSwitchJournalOwnerLockPath(options));
    return stat.isDirectory() && Date.now() - stat.mtimeMs < OWNER_LOCK_STALENESS_MS ? 'held' : 'free';
  } catch {
    return 'free';
  }
}

export function stagedRollbackService(timestamp: string): string {
  return `${STAGED_PREFIX}${timestamp}`;
}

export async function writeStagedRollback(backend: ClaudeSlotBackend, service: string, blob: string): Promise<void> {
  await backend.set(service, QLB_KEYCHAIN_ACCOUNT, blob);
}
export async function readStagedRollback(backend: ClaudeSlotBackend, service: string): Promise<string | null> {
  try { return await backend.get(service, QLB_KEYCHAIN_ACCOUNT); } catch (error) { if (isCredentialNotFound(error)) return null; throw error; }
}
export async function deleteStagedRollback(backend: ClaudeSlotBackend, service: string): Promise<void> {
  try { await backend.delete(service, QLB_KEYCHAIN_ACCOUNT); } catch (error) { if (!isCredentialNotFound(error)) throw error; }
}
