// C-swap hand-back planning and execution. Credential bytes stay inside injected
// readers/writers; plans and results expose only non-secret identities.

import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

import { credentialFingerprint, parseCredentialBlob } from './anthropic-oauth';
import { assertSwitchLockStillHeld } from './cc-locks';
import type { ClaudeSlotBackend } from './cc-slots';
import { isCredentialNotFound } from './credential-backends';
import { openStoreConnection, readOnlySchemaRefusal } from './store';

const FINGERPRINT_PREFIX_LENGTH = 'sha256:'.length + 12;

export interface HandBackSlot {
  accountId: string;
  slotNum: number | null;
  email: string | null;
  fingerprint: string | null;
  source: string | null;
  dead: number;
  configJson: string;
  addedAt: number;
}

export type HandBackDestinationState = 'match' | 'rotated' | 'missing' | 'malformed';

interface HandBackSlotFields {
  accountId: string;
  accountNumber: number;
  email: string;
  item: string;
  destinationState: HandBackDestinationState;
  fingerprint: string;
}

export interface ImportedSlotPlan extends HandBackSlotFields {
  source?: never;
  action: 'update' | 'noop';
}

export type QlbAddArtifact = 'keychain' | 'config' | 'member';

export interface CswapSequenceMember {
  email: string;
  uuid: string;
  organizationUuid: string;
  organizationName: string;
  added: string;
  alias?: string;
}

export interface QlbAddSlotPlan extends HandBackSlotFields {
  source: 'qlb-add';
  action: 'create' | 'noop';
  writes: QlbAddArtifact[];
  oauthAccount: Record<string, unknown>;
  member: CswapSequenceMember;
}

export type QlbAddTarget = Pick<QlbAddSlotPlan, 'accountId' | 'accountNumber' | 'email' | 'item' | 'oauthAccount' | 'member'>;

export type HandBackSlotPlan = ImportedSlotPlan | QlbAddSlotPlan;

export interface SkippedDeadSlot {
  accountId: string;
  accountNumber: number | null;
  email: string | null;
}

export interface HandBackPlan {
  slots: HandBackSlotPlan[];
  deleteEnc: string[];
  skippedDead: SkippedDeadSlot[];
  activeAccountNumber: number | null;
}

export interface PlanHandBackDependencies {
  slots: () => HandBackSlot[];
  activeAccountId: () => string | null;
  migratedPiProviders: () => string[];
  backupDir: string;
  keychain: Pick<ClaudeSlotBackend, 'get'>;
  /** Fresh QLB slot read. Its lineage, not the SQLite cache, is authoritative. */
  readSlotCredential?: (accountId: string) => Promise<string>;
  listCredentials?: (path: string) => string[];
  qlbAddArtifacts: Pick<QlbAddArtifacts, 'configState' | 'memberState'>;
}

/** Fresh readonly lifecycle state shared by undo admission and doctor checks. */
export function readPlanState(dbPath: string, missingIsEmpty = false): Pick<PlanHandBackDependencies, 'slots' | 'activeAccountId' | 'migratedPiProviders'> {
  if (missingIsEmpty && !existsSync(dbPath)) {
    return { slots: () => [], activeAccountId: () => null, migratedPiProviders: () => [] };
  }
  const read = <T>(fn: (db: ReturnType<typeof openStoreConnection>) => T): T => {
    const db = openStoreConnection(dbPath, true);
    try {
      const schemaRefusal = readOnlySchemaRefusal(db);
      if (schemaRefusal) throw new Error(schemaRefusal);
      return fn(db);
    } finally { db.close(); }
  };
  return {
    slots: () => read((db) => db.prepare(`SELECT account_id AS accountId, slot_num AS slotNum, email, fingerprint, source, dead,
      config_json AS configJson, added_at AS addedAt
      FROM claude_slots WHERE archived_at IS NULL ORDER BY slot_num, account_id`).all() as unknown as ReturnType<PlanHandBackDependencies['slots']>),
    activeAccountId: () => read((db) => {
      const active = db.prepare("SELECT account_id AS accountId FROM active_login WHERE provider = 'anthropic'").get() as { accountId: string | null } | undefined;
      return active?.accountId ?? null;
    }),
    migratedPiProviders: () => read((db) => {
      const migrated = db.prepare("SELECT key FROM config WHERE key LIKE 'pi.%.state' AND value = 'migrated' ORDER BY key").all() as Array<{ key: string }>;
      return migrated.map(({ key }) => key.slice('pi.'.length, -'.state'.length));
    }),
  };
}

export interface CswapUndoRefusalSlot {
  accountNumber: number;
  email: string;
}

export class CswapUndoRefusalError extends Error {
  constructor(
    readonly code: 'pi-migrated' | 'active-slot-missing' | 'qlb-add-dead-active' | 'qlb-add-email-missing'
      | 'qlb-add-identity-mismatch' | 'qlb-add-duplicate-account' | 'qlb-add-config-conflict' | 'sequence-member-conflict',
    readonly provider?: string,
    readonly slots: CswapUndoRefusalSlot[] = [],
  ) {
    super(code);
    this.name = 'CswapUndoRefusalError';
  }
}

export class CswapUndoDrainError extends Error {
  constructor(readonly pids: number[], readonly locks: string[]) {
    super('undo drain timed out');
    this.name = 'CswapUndoDrainError';
  }
}

export class CswapUndoActiveLoginError extends Error {
  readonly reason = 'active-login-unattributed';

  constructor(readonly accountNumber: number) {
    super('active login could not be attributed');
    this.name = 'CswapUndoActiveLoginError';
  }
}

export class CswapUndoVerificationError extends Error {
  constructor(readonly accountNumber: number) {
    super('undo read-back mismatch');
    this.name = 'CswapUndoVerificationError';
  }
}

export class CswapUndoPendingStashError extends Error {
  constructor(readonly stash: string) {
    super('pending Claude stash');
    this.name = 'CswapUndoPendingStashError';
  }
}

export class CswapUndoSequenceError extends Error {
  constructor(readonly reason: 'missing' | 'malformed') {
    super(`C-swap sequence is ${reason}`);
    this.name = 'CswapUndoSequenceError';
  }
}

const UNSAFE_EMAIL = /[\x00-\x1f\x7f\\/:]/;

function requireSlotNumber(slot: HandBackSlot): number {
  if (!Number.isSafeInteger(slot.slotNum) || slot.slotNum == null || slot.slotNum < 1) {
    throw new Error('Claude hand-back slot coordinates are invalid');
  }
  return slot.slotNum;
}

function requireSlotCoordinate(slot: HandBackSlot): { accountNumber: number; email: string } {
  const accountNumber = requireSlotNumber(slot);
  if (!slot.email || UNSAFE_EMAIL.test(slot.email)) throw new Error('Claude hand-back slot coordinates are invalid');
  return { accountNumber, email: slot.email };
}

function printableEmail(email: string | null): string | null {
  return email && !UNSAFE_EMAIL.test(email) ? email : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function storedOauthAccount(slot: HandBackSlot): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(slot.configJson);
    return isRecord(parsed) && isRecord(parsed.oauthAccount) ? parsed.oauthAccount : null;
  } catch { return null; }
}

function stringField(record: Record<string, unknown> | null, key: string): string {
  const value = record?.[key];
  return typeof value === 'string' ? value : '';
}

/** C-swap's `get_timestamp()` format, `%Y-%m-%dT%H:%M:%SZ`. */
function cswapTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function qlbAddTarget(slot: HandBackSlot): QlbAddTarget {
  const accountNumber = requireSlotNumber(slot);
  const oauthAccount = storedOauthAccount(slot);
  const email = slot.email || stringField(oauthAccount, 'emailAddress');
  if (!email) throw new CswapUndoRefusalError('qlb-add-email-missing', undefined, [{ accountNumber, email: '' }]);
  if (UNSAFE_EMAIL.test(email)) throw new Error('Claude hand-back slot coordinates are invalid');
  if (!oauthAccount || oauthAccount.accountUuid !== slot.accountId || oauthAccount.emailAddress !== email) {
    throw new CswapUndoRefusalError('qlb-add-identity-mismatch', undefined, [{ accountNumber, email }]);
  }
  return {
    accountId: slot.accountId,
    accountNumber,
    email,
    item: `account-${accountNumber}-${email}`,
    oauthAccount,
    member: {
      email,
      uuid: slot.accountId,
      organizationUuid: stringField(oauthAccount, 'organizationUuid'),
      organizationName: stringField(oauthAccount, 'organizationName'),
      added: cswapTimestamp(slot.addedAt),
    },
  };
}

type CswapAccountFields = { email?: unknown; uuid?: unknown; organizationUuid?: unknown };

/** C-swap names an account by (email, organization). */
function sameEmailAndOrganization(record: CswapAccountFields, member: CswapSequenceMember): boolean {
  return record.email === member.email && (record.organizationUuid ?? '') === member.organizationUuid;
}

export function sameCswapAccount(record: CswapAccountFields, member: CswapSequenceMember): boolean {
  return record.uuid === member.uuid || sameEmailAndOrganization(record, member);
}

function bySlotNumber<T extends { slotNum: number | null }>(slots: T[]): T[] {
  return [...slots].sort((left, right) => (left.slotNum ?? Number.MAX_SAFE_INTEGER) - (right.slotNum ?? Number.MAX_SAFE_INTEGER));
}

function credentialLineage(credential: string, accountNumber: number): string {
  const value = credentialFingerprint(credential);
  if (!value) throw new Error(`Claude hand-back credential is invalid for slot ${accountNumber}`);
  return value;
}

function fingerprintPrefix(value: string): string {
  return value.slice(0, FINGERPRINT_PREFIX_LENGTH);
}

async function optionalCswapCredential(
  keychain: Pick<ClaudeSlotBackend, 'get'>,
  item: string,
): Promise<string | null> {
  try {
    return await keychain.get('claude-swap', item);
  } catch (error) {
    if (isCredentialNotFound(error)) return null;
    throw error;
  }
}

/**
 * C-swap opens a fallback by number and email. An imported slot's number is its
 * own C-swap number, so every fallback there is its own. A qlb-add slot owns only
 * the path C-swap opens for it, which a case-insensitive volume resolves to a case
 * variant too; another account's fallback at that number stays.
 */
function encryptedCredentials(
  listCredentials: (path: string) => string[],
  backupDir: string,
  accountNumber: number,
  qlbAddEmail: string | null,
): string[] {
  const directory = join(backupDir, 'credentials');
  if (qlbAddEmail !== null) {
    const path = join(directory, `.creds-${accountNumber}-${qlbAddEmail}.enc`);
    return existsSync(path) ? [path] : [];
  }
  let names: string[];
  try {
    names = listCredentials(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const prefix = `.creds-${accountNumber}-`;
  return names
    .filter((name) => {
      // Names from a directory are untrusted input. Do not turn a terminal
      // escape/control character into either output or a deletion path.
      if (/[\x00-\x1f\x7f]/.test(name)) throw new Error('C-swap encrypted credential name is invalid');
      return name.startsWith(prefix) && name.endsWith('.enc');
    })
    .sort()
    .map((name) => join(directory, name));
}

async function sourceCredential(deps: PlanHandBackDependencies, accountId: string): Promise<string> {
  if (deps.readSlotCredential) return deps.readSlotCredential(accountId);
  return deps.keychain.get(`qlb:anthropic:${accountId}`, 'qlb');
}

export function validateHandBackStructure(deps: Pick<PlanHandBackDependencies, 'slots' | 'activeAccountId' | 'migratedPiProviders'>): void {
  const allSlots = deps.slots();
  const activeAccountId = deps.activeAccountId();
  const active = activeAccountId === null ? null : allSlots.find((slot) => slot.accountId === activeAccountId);
  if (active?.source === 'qlb-add' && active.dead) {
    throw new CswapUndoRefusalError('qlb-add-dead-active', undefined, [{ accountNumber: requireSlotNumber(active), email: printableEmail(active.email) ?? '' }]);
  }
  const live = bySlotNumber(allSlots.filter((slot) => !slot.dead));
  const targets = live.filter((slot) => slot.source === 'qlb-add').map(qlbAddTarget);
  for (const [index, target] of targets.entries()) {
    const twin = targets.slice(index + 1).find((other) => sameCswapAccount(other.member, target.member));
    if (twin) {
      throw new CswapUndoRefusalError('qlb-add-duplicate-account', undefined, [target, twin]
        .map(({ accountNumber, email }) => ({ accountNumber, email })));
    }
  }

  const migrated = deps.migratedPiProviders().sort();
  if (migrated.length > 0) throw new CswapUndoRefusalError('pi-migrated', migrated[0]);

  if ((live.length > 0 && activeAccountId === null) || (activeAccountId !== null && !active)) {
    throw new CswapUndoRefusalError('active-slot-missing');
  }

  for (const slot of live) if (slot.source !== 'qlb-add') requireSlotCoordinate(slot);
  if (active && active.source !== 'qlb-add') requireSlotCoordinate(active);
}

async function destinationStateOf(
  keychain: Pick<ClaudeSlotBackend, 'get'>,
  item: string,
  currentLineage: string,
  accountNumber: number,
): Promise<HandBackDestinationState> {
  const destination = await optionalCswapCredential(keychain, item);
  if (destination === null) return 'missing';
  // A corrupt fallback must not prevent recovery: the current credential
  // replaces it and the readable bytes are retained as .prev by writeSlot.
  if (parseCredentialBlob(destination) === null) return 'malformed';
  return credentialLineage(destination, accountNumber) === currentLineage ? 'match' : 'rotated';
}

type QlbAddClassification = { target: QlbAddTarget; config: CswapArtifactState; member: CswapArtifactState };

async function classifyOrRefuseQlbAddSlots(
  deps: Pick<PlanHandBackDependencies, 'slots' | 'qlbAddArtifacts'>,
): Promise<Map<string, QlbAddClassification>> {
  const classified = new Map<string, QlbAddClassification>();
  for (const slot of bySlotNumber(deps.slots().filter((candidate) => !candidate.dead && candidate.source === 'qlb-add'))) {
    const target = qlbAddTarget(slot);
    const config = refuseConflict(target, 'qlb-add-config-conflict', await deps.qlbAddArtifacts.configState(target));
    const member = refuseConflict(target, 'sequence-member-conflict', await deps.qlbAddArtifacts.memberState(target));
    classified.set(slot.accountId, { target, config, member });
  }
  return classified;
}

/**
 * Builds a fresh hand-back plan. The QLB Keychain slot is read for every
 * lineage comparison because `claude_slots.fingerprint` is metadata that can
 * lag an in-flight refresh successor.
 */
export async function planHandBack(deps: PlanHandBackDependencies): Promise<HandBackPlan> {
  validateHandBackStructure(deps);
  const allSlots = deps.slots();
  const live = bySlotNumber(allSlots.filter((slot) => !slot.dead));
  const activeAccountId = deps.activeAccountId();
  const active = activeAccountId === null ? null : allSlots.find((slot) => slot.accountId === activeAccountId);
  const listCredentials = deps.listCredentials ?? readdirSync;
  const qlbAdd = await classifyOrRefuseQlbAddSlots(deps);
  const plans: HandBackSlotPlan[] = [];
  const deleteEnc: string[] = [];
  for (const slot of live) {
    const added = qlbAdd.get(slot.accountId);
    const { accountNumber, email } = added?.target ?? requireSlotCoordinate(slot);
    const item = `account-${accountNumber}-${email}`;
    const currentLineage = credentialLineage(await sourceCredential(deps, slot.accountId), accountNumber);
    const destinationState = await destinationStateOf(deps.keychain, item, currentLineage, accountNumber);
    const fields = { accountId: slot.accountId, accountNumber, email, item, destinationState, fingerprint: fingerprintPrefix(currentLineage) };
    if (added) {
      const writes: QlbAddArtifact[] = [];
      if (destinationState !== 'match') writes.push('keychain');
      if (added.config === 'missing') writes.push('config');
      if (added.member === 'missing') writes.push('member');
      plans.push({
        ...fields, source: 'qlb-add', action: writes.length > 0 ? 'create' : 'noop', writes,
        oauthAccount: added.target.oauthAccount, member: added.target.member,
      });
    } else {
      plans.push({ ...fields, action: destinationState === 'match' ? 'noop' : 'update' });
    }
    deleteEnc.push(...encryptedCredentials(listCredentials, deps.backupDir, accountNumber, added ? email : null));
  }

  return {
    slots: plans,
    deleteEnc,
    skippedDead: bySlotNumber(allSlots.filter((slot) => slot.dead))
      .map((slot) => ({ accountId: slot.accountId, accountNumber: slot.slotNum, email: printableEmail(slot.email) })),
    activeAccountNumber: active == null ? null : requireSlotNumber(active),
  };
}

export interface HandBackDrainState {
  pids: number[];
  locks: string[];
}

export type CswapArtifactState = 'missing' | 'match' | 'conflict';

export interface QlbAddArtifacts {
  configState: (slot: QlbAddTarget) => Promise<CswapArtifactState>;
  memberState: (slot: QlbAddTarget) => Promise<CswapArtifactState>;
  writeMissingConfig: (slot: QlbAddTarget) => Promise<CswapArtifactState>;
  addMissingMember: (slot: QlbAddTarget) => Promise<CswapArtifactState>;
}

export interface ExecuteHandBackDependencies extends PlanHandBackDependencies {
  /** Test/composition seam; production leaves this unset and always plans fresh. */
  plan?: () => Promise<HandBackPlan>;
  transitionUndoing: () => boolean | Promise<boolean>;
  bootoutQlbAgent: () => { ok: boolean; code?: string } | Promise<{ ok: boolean; code?: string }>;
  drainState: () => HandBackDrainState | Promise<HandBackDrainState>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pendingStash: () => string | null | Promise<string | null>;
  keychain: Pick<ClaudeSlotBackend, 'get' | 'set'>;
  deleteEnc: (path: string) => void | Promise<void>;
  withUndoCapability: <T>(fn: () => Promise<T>) => Promise<T> | T;
  withActiveLocks: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Reads the live login while the active switch + credential locks are held. */
  readActiveCredential?: () => Promise<{ credential: string; accountId: string | null }>;
  /** Re-syncs the active slot after a verified, locked live read. */
  resyncActive?: (accountId: string, credential: string) => Promise<void>;
  /** C-swap 0.26.0 precedence reader (valid .enc first, then Keychain). */
  readBack?: (slot: HandBackSlotPlan) => Promise<string | null>;
  qlbAddArtifacts: QlbAddArtifacts;
  /** Refuses a missing or malformed C-swap sequence before any hand-back write. */
  validateActiveSequence?: (accountNumber: number | null, options?: { memberPlanned: boolean }) => Promise<void>;
  /**
   * Validates and atomically advances C-swap's activeAccountNumber. For a qlb-add
   * active slot, the member at that number must still be `expected`'s account.
   */
  setActiveAccountNumber?: (accountNumber: number | null, expected?: QlbAddTarget) => Promise<void>;
}

export interface HandBackResult {
  plan: HandBackPlan;
  skipped: number;
}

async function writeSlot(deps: ExecuteHandBackDependencies, slot: HandBackSlotPlan): Promise<boolean> {
  const current = await sourceCredential(deps, slot.accountId);
  const destination = await optionalCswapCredential(deps.keychain, slot.item);
  // C-swap's own add takes no lock, and an account it adds at this number with
  // this email takes every name below. Check again after the reads, before any write.
  if (slot.source === 'qlb-add') await refuseQlbAddConflict(deps, slot);
  let sameLineage = false;
  if (destination !== null) {
    try { sameLineage = credentialLineage(destination, slot.accountNumber) === credentialLineage(current, slot.accountNumber); } catch { /* replace malformed destination */ }
  }
  if (sameLineage) return false;
  if (destination !== null) await deps.keychain.set('claude-swap', `${slot.item}.prev`, destination);
  await deps.keychain.set('claude-swap', slot.item, current);
  return true;
}

export function refuseConflict(
  slot: Pick<QlbAddTarget, 'accountNumber' | 'email'>,
  code: 'qlb-add-config-conflict' | 'sequence-member-conflict',
  state: CswapArtifactState,
): CswapArtifactState {
  if (state === 'conflict') throw new CswapUndoRefusalError(code, undefined, [{ accountNumber: slot.accountNumber, email: slot.email }]);
  return state;
}

async function refuseQlbAddConflict(
  deps: ExecuteHandBackDependencies,
  slot: QlbAddSlotPlan,
): Promise<{ config: CswapArtifactState; member: CswapArtifactState }> {
  return {
    config: refuseConflict(slot, 'qlb-add-config-conflict', await deps.qlbAddArtifacts.configState(slot)),
    member: refuseConflict(slot, 'sequence-member-conflict', await deps.qlbAddArtifacts.memberState(slot)),
  };
}

async function refuseQlbAddConflicts(deps: ExecuteHandBackDependencies, plan: HandBackPlan): Promise<void> {
  for (const slot of plan.slots) if (slot.source === 'qlb-add') await refuseQlbAddConflict(deps, slot);
}

async function exportSlot(deps: ExecuteHandBackDependencies, slot: HandBackSlotPlan): Promise<boolean> {
  const wroteItem = await writeSlot(deps, slot);
  if (slot.source !== 'qlb-add') return wroteItem;
  const artifacts = deps.qlbAddArtifacts;
  const wroteConfig = slot.writes.includes('config')
    && refuseConflict(slot, 'qlb-add-config-conflict', await artifacts.writeMissingConfig(slot)) === 'missing';
  const wroteMember = slot.writes.includes('member')
    && refuseConflict(slot, 'sequence-member-conflict', await artifacts.addMissingMember(slot)) === 'missing';
  return wroteItem || wroteConfig || wroteMember;
}

async function requireQlbAddMatch(deps: ExecuteHandBackDependencies, slot: QlbAddSlotPlan): Promise<void> {
  const { config, member } = await refuseQlbAddConflict(deps, slot);
  if (config !== 'match' || member !== 'match') throw new CswapUndoVerificationError(slot.accountNumber);
}

async function verifyPlan(deps: ExecuteHandBackDependencies, plan: HandBackPlan): Promise<void> {
  for (const slot of plan.slots) {
    if (slot.source === 'qlb-add') await requireQlbAddMatch(deps, slot);
    const expected = await sourceCredential(deps, slot.accountId);
    const actual = deps.readBack
      ? await deps.readBack(slot)
      : await optionalCswapCredential(deps.keychain, slot.item);
    if (actual === null || credentialLineage(actual, slot.accountNumber) !== credentialLineage(expected, slot.accountNumber)) {
      throw new CswapUndoVerificationError(slot.accountNumber);
    }
    // C-swap's add takes no lock, so it can replace the slot during the read-back.
    if (slot.source === 'qlb-add') await requireQlbAddMatch(deps, slot);
  }
}

/** The plan's own active-sequence check, which a dry run must pass exactly as a real run does. */
export async function validatePlannedActiveSequence(
  validate: ExecuteHandBackDependencies['validateActiveSequence'],
  plan: HandBackPlan,
): Promise<void> {
  await validate?.(plan.activeAccountNumber, {
    memberPlanned: plan.slots.some((slot) => slot.source === 'qlb-add'
      && slot.accountNumber === plan.activeAccountNumber && slot.writes.includes('member')),
  });
}

async function waitForDrain(deps: ExecuteHandBackDependencies): Promise<void> {
  const deadline = deps.now() + 60_000;
  for (;;) {
    const state = await deps.drainState();
    if (state.pids.length === 0 && state.locks.length === 0) return;
    if (deps.now() >= deadline) throw new CswapUndoDrainError(state.pids, state.locks);
    await deps.sleep(1_000);
  }
}

/**
 * G17's ordered, resumable write half. It deliberately does not restart
 * C-swap or complete the lifecycle transition; G18 owns those effects.
 */
export async function executeHandBack(deps: ExecuteHandBackDependencies, resume = false): Promise<HandBackResult> {
  // Structural refusals are evaluated before fencing so ordinary recovery work
  // remains possible. The fresh plan below is still authoritative for writes.
  if (!resume) {
    validateHandBackStructure(deps);
    await classifyOrRefuseQlbAddSlots(deps);
    const active = deps.activeAccountId();
    if (active !== null) {
      const slot = deps.slots().find((candidate) => candidate.accountId === active);
      if (slot) {
        await deps.validateActiveSequence?.(requireSlotNumber(slot), { memberPlanned: slot.source === 'qlb-add' });
      }
    }
  }
  if (!resume && !await deps.transitionUndoing()) throw new Error('undo lifecycle fence refused');
  const stopped = await deps.bootoutQlbAgent();
  if (!stopped.ok) throw new Error(`QLB agent bootout failed${stopped.code ? `: ${stopped.code}` : ''}`);
  await waitForDrain(deps);
  // Resume repeats these checks only after the agent is stopped and the drain
  // has cleared; the plan always obtains fresh readonly state.
  const plan = await (deps.plan ?? (() => planHandBack(deps)))();
  await validatePlannedActiveSequence(deps.validateActiveSequence, plan);
  const stash = await deps.pendingStash();
  if (stash !== null) throw new CswapUndoPendingStashError(stash);
  await refuseQlbAddConflicts(deps, plan);
  let skipped = 0;
  const encFor = (slot: HandBackSlotPlan): string[] => plan.deleteEnc.filter((path) =>
    basename(path).startsWith(`.creds-${slot.accountNumber}-`));
  const inactive = plan.slots.filter((slot) => slot.accountNumber !== plan.activeAccountNumber);
  await deps.withUndoCapability(async () => {
    for (const slot of inactive) {
      if (!await exportSlot(deps, slot)) skipped += 1;
      for (const path of encFor(slot)) await deps.deleteEnc(path);
    }
  });

  const active = plan.slots.find((slot) => slot.accountNumber === plan.activeAccountNumber);
  if (active) {
    await deps.withActiveLocks(async () => deps.withUndoCapability(async () => {
      const live = await deps.readActiveCredential?.();
      if (live && live.accountId !== active.accountId) throw new Error('active Claude identity mismatch');
      // Attribute any locked live rotation before exporting. If it cannot be
      // attributed, resyncActive fails closed rather than handing back a spent slot.
      if (live) await deps.resyncActive?.(active.accountId, live.credential);
      // Each hand-back write under the switch lock stops once another QLB process owns it.
      assertSwitchLockStillHeld();
      if (!await exportSlot(deps, active)) skipped += 1;
      for (const path of encFor(active)) {
        assertSwitchLockStillHeld();
        await deps.deleteEnc(path);
      }
      assertSwitchLockStillHeld();
      await deps.setActiveAccountNumber?.(plan.activeAccountNumber, active.source === 'qlb-add' ? active : undefined);
    }));
  } else if (plan.activeAccountNumber !== null) {
    // A dead active slot has no export row, but C-swap must still receive its
    // authoritative active account number before the healthy-slot verification.
    await deps.setActiveAccountNumber?.(plan.activeAccountNumber);
  }
  await verifyPlan(deps, plan);
  return { plan, skipped };
}
