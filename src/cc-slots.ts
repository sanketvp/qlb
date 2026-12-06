/*
 * Ported from claude-swap 0.28.0.
 * Upstream file(s): src/claude_swap/credentials.py:152,352,417,456-485,1101-1213,1262-1405.
 * License: MIT.
 * Modified for QLB. See NOTICE.
 */

// Claude-slot credential storage (§3.1, S17, S36, S42, S46).
// Credential bytes are accepted only through injected backends and are never
// included in errors, return metadata, or filesystem names.

import { createHash } from 'node:crypto';
import { link, lstat, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { LINEAGE_MARKS_SINCE_KEY, openStoreConnection, persistUsageObservation, type Store } from './store';
import { isSuccessor } from './lineage-log';
import { assertAdmittedInConnection } from './lifecycle';
import { buildRefreshRequest, credentialFingerprint, parseCredentialBlob } from './anthropic-oauth';
import { ClaudeSwitchLockLost, assertSwitchLockStillHeld, withClaudeSwitchLock } from './cc-locks';
import { recordRelogin } from './relogin';
import { ROW_FLOOR_TS_SQL } from './row-floor';
import { isCredentialNotFound } from './credential-backends';
import { errno } from './fsutil';
import { KeychainReadBackoff, platformKeychain, qlbKeychainService, QLB_KEYCHAIN_ACCOUNT } from './keychain';
import {
  isCodexEmergencyStashId, listStashes, recordStash, recoverStashTemps, removeStash, stashWriterFinished, updateStash, writeStashBody,
  type LiveStashWriters, type StashFileOps, type StashFileOptions, type UnclaimedIndexEntry, type UnclaimedIndexWriteOptions,
} from './unclaimed-index';
import { reloginDetailFingerprint } from './relogin-fields';

const DISPLAY_CACHE_TTL_MS = 60_000;
const ANTHROPIC_PROVIDER = 'anthropic';

export interface ClaudeSlotBackend {
  readonly kind?: string;
  get(service: string, account: string): Promise<string>;
  set(service: string, account: string, value: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
  assertHelperUsable?(): void;
}

export interface ClaudeSlot {
  accountId: string;
  slotNum?: number | null;
  email?: string | null;
  alias?: string | null;
  orgUuid?: string | null;
  configJson?: string;
  fingerprint: string | null;
  prevFingerprint: string | null;
  threshold?: number | null;
  dead?: boolean;
  deadReason?: string | null;
  deadAt?: number | null;
  healedAt?: number | null;
  addedAt: number;
  lastActiveAt?: number | null;
  source?: string | null;
  archivedAt?: number | null;
}

export interface CreateClaudeSlotInput {
  accountId: string;
  credential: string;
  slotNum?: number | null;
  email?: string | null;
  alias?: string | null;
  orgUuid?: string | null;
  configJson?: string;
  threshold?: number | null;
  source: string;
}

export interface LineageAppend {
  ts: number;
  provider: 'anthropic';
  accountId: string;
  fromFp: string | null;
  toFp: string;
  cause: string;
  by: string;
  evidence?: 'post' | 'oracle' | 'lineage' | 'holder' | 'auth-time' | 'identity' | 'import' | 'undo' | null;
}

/** The one-transaction §4.13 metadata effect after the slot credential is durable. */
export interface ClaudeAddEffectsInput {
  accountId: string;
  fingerprint: string;
  email: string | null;
  alias: string | null;
  orgUuid: string | null;
  configJson: string;
  now: number;
  mode: 'add' | 'replace';
  /** True only when the Keychain predecessor was saved or the lineage advanced. */
  advancePrevious: boolean;
  /** Byte-identical current credential: report success without a Keychain rewrite. */
  credentialUnchanged: boolean;
}

export interface ClaudeAddEffectsResult {
  kind: 'added' | 'replaced' | 'already-current';
  slotNum: number;
}

/** A lifecycle refusal observed by the transaction-owning repository connection. */
export class ClaudeAddAdmissionRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ClaudeAddAdmissionRefused';
  }
}

/** Persistence boundary: tests use the in-memory implementation; production uses SQLite. */
type RollbackHook = () => Promise<void> | void;
type RegisterRollback = (hook: RollbackHook) => void;

export interface ImportRunRecord {
  runId: string;
  startedAt: number;
  committedAt: number | null;
}

/** K10's single-transaction destination write; credential effects stay outside SQLite. */
export interface CswapImportCommit {
  runId: string;
  startedAt: number;
  committedAt: number;
  slots: Array<{ slot: ClaudeSlot; lineageFrom: string | null }>;
  activeAccountId: string | null;
  /** Imported read-only C-swap measurements; no synthetic usage rows. */
  snapshots?: Array<{ accountId: string; bucket: string; usedPct: number; fetchedAt: number }>;
  config?: Record<string, string>;
}

export interface ClaudeSlotStrike {
  reason: 'invalid_grant' | 'no_refresh_token';
  struckFp: string;
  ts: number;
}

export interface ClaudeSpendRecord {
  fp: string;
  at: number;
  rejected?: true;
}

export type ClaudeSpendStart = { kind: 'recorded' } | { kind: 'held'; at: number } | { kind: 'rejected' } | { kind: 'unreadable' };

type ClaudeSpendState = { kind: 'absent' } | ({ kind: 'sent' } & ClaudeSpendRecord) | { kind: 'unreadable' };

export type ConfigRow = { value: unknown } | undefined;

function claudeSpendKey(accountId: string): string {
  return `claude.spend.${accountId}`;
}

const SPENT_LINEAGE = /^sha256:[0-9a-f]{64}$/;
const LATEST_DATE_MS = 8.64e15;

function readClaudeSpend(row: ConfigRow): ClaudeSpendState {
  if (row === undefined) return { kind: 'absent' };
  let parsed: unknown;
  try { parsed = typeof row.value === 'string' ? JSON.parse(row.value) : null; } catch { return { kind: 'unreadable' }; }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'unreadable' };
  const keys = Object.keys(parsed).sort().join();
  const { fp, at, rejected } = parsed as Record<string, unknown>;
  if (keys !== 'at,fp' && !(keys === 'at,fp,rejected' && rejected === true)) return { kind: 'unreadable' };
  return typeof fp === 'string' && SPENT_LINEAGE.test(fp) && typeof at === 'number' && Number.isInteger(at) && at >= 0 && at <= LATEST_DATE_MS
    ? { kind: 'sent', fp, at, ...(rejected === true ? { rejected } : {}) }
    : { kind: 'unreadable' };
}

export function spendHoldWarning(accountId: string, start: Exclude<ClaudeSpendStart, { kind: 'recorded' }>): string {
  if (start.kind === 'held') return `Claude refresh held for account ${accountId}: its refresh token was sent at ${new Date(start.at).toISOString()} with no known answer, so it is not sent again`;
  if (start.kind === 'rejected') return `Claude refresh held for account ${accountId}: Anthropic rejected its refresh token, so it is not sent again`;
  return `Claude refresh held for account ${accountId}: its spend record cannot be read, so no refresh token is sent until the account is logged in again`;
}

export type ClaudeSpendHold = 'none' | 'held' | 'unreadable';
export type ClaudeSpendOf = ClaudeSpendHold | 'rejected';

/** What the account's spend record says about sending the refresh token of `fingerprint`. */
export function claudeSpendOf(accountId: string, fingerprint: string | null, readConfigRow: (key: string) => ConfigRow): ClaudeSpendOf {
  const spend = readClaudeSpend(readConfigRow(claudeSpendKey(accountId)));
  if (spend.kind === 'unreadable') return 'unreadable';
  if (spend.kind !== 'sent' || spend.fp !== fingerprint) return 'none';
  return spend.rejected ? 'rejected' : 'held';
}

export function claudeSpendHold(slot: Pick<ClaudeSlot, 'accountId' | 'fingerprint'>, readConfigRow: (key: string) => ConfigRow): ClaudeSpendHold {
  const spend = claudeSpendOf(slot.accountId, slot.fingerprint, readConfigRow);
  return spend === 'rejected' ? 'held' : spend;
}

/**
 * A slot write sets the Keychain item before its row commits, so an item lineage that is neither the row head
 * nor a recorded ancestor of it was written by a write whose commit a crash lost. The consume gate spends the
 * item's lineage while `strikeDead` binds to the row head, so such a slot cannot be marked dead. Returns null
 * when the item is not ahead, else what the spend record says about the item's lineage.
 */
export function claudeKeychainAhead(
  lineage: Pick<Store, 'listLineageTransitions' | 'getSlotLineage'>,
  slot: Pick<ClaudeSlot, 'accountId' | 'fingerprint'>,
  item: string,
  readConfigRow: (key: string) => ConfigRow,
): ClaudeSpendOf | null {
  const itemFp = credentialFingerprint(item);
  if (slot.fingerprint === null || itemFp === null || itemFp === slot.fingerprint) return null;
  if (isSuccessor(lineage, ANTHROPIC_PROVIDER, slot.accountId, itemFp, slot.fingerprint)) return null;
  return claudeSpendOf(slot.accountId, itemFp, readConfigRow);
}

export type LineageMark = 'stash-discard' | 'keychain-ahead';

export interface ClaudeSlotRepository {
  getSlot(accountId: string): ClaudeSlot | null;
  beginSpend(accountId: string, record: ClaudeSpendRecord): ClaudeSpendStart;
  clearSpend(accountId: string, fp: string): boolean;
  rejectSpend(accountId: string, fp: string): boolean;
  spendUnreadable(accountId: string): boolean;
  lineageNamed(accountId: string, fingerprint: string): boolean;
  dropSpend(accountId: string): void;
  /** Atomically bind a dead mark to the lineage rejected by the OAuth server. */
  strikeDead(accountId: string, strike: ClaudeSlotStrike): 'struck' | 'already-dead' | 'lineage-moved';
  listSlots(): ClaudeSlot[];
  /** Evidence `lineage` proves nothing here: `writeSlot` records it when its caller gave none. */
  lineageUsed(accountId: string, fingerprint: string): boolean;
  lineageProven(accountId: string, fingerprint: string): boolean;
  lineageExchanged(fingerprint: string): boolean;
  lineageRejected(accountId: string, fingerprint: string): boolean;
  markLineage(accountId: string, fingerprint: string, mark: LineageMark, ts: number): void;
  identityAdopted(accountId: string, fingerprint: string): boolean;
  /** When the owner last gave this account its login, or 0. A later one may belong to another organization. */
  lastOwnerLoginAt(accountId: string): number;
  createSlot(slot: ClaudeSlot): void;
  /** Holds SQLite's write lock across the credential and metadata effects. */
  withWriteTransaction<T>(fn: (onRollback: RegisterRollback) => Promise<T>): Promise<T>;
  /** Called first inside the write transaction, on its own database connection. */
  assertAddAdmitted(): void;
  /** Each method is one SQLite transaction in production. */
  createSlotWithLineage(slot: ClaudeSlot, lineage: LineageAppend): void;
  updateCredentialWithLineage(accountId: string, expectedFingerprint: string | null, fingerprint: string, prevFingerprint: string | null, lineage: LineageAppend | null): void;
  removeSlotWithGeneration(accountId: string): void;
  /** K10: commits import_runs, slot metadata, accounts, active_login, snapshots, and lineage together. */
  commitCswapImport(input: CswapImportCommit): void;
  /** S62's committed-side crash-recovery authority. */
  getImportRun(runId: string): ImportRunRecord | null;
  /** Must run inside `withWriteTransaction`; writes slots, lineage, account, active login, and relogin atomically. */
  applyAddEffects(input: ClaudeAddEffectsInput): ClaudeAddEffectsResult;
  currentGeneration(): number;
}

function cloneSlot(slot: ClaudeSlot): ClaudeSlot {
  return { ...slot };
}

/** Test repository with no filesystem or SQLite effects. */
export class InMemoryClaudeSlotRepository implements ClaudeSlotRepository {
  private readonly slots = new Map<string, ClaudeSlot>();
  readonly transitions: LineageAppend[] = [];
  readonly importCommits: CswapImportCommit[] = [];
  private readonly importRuns = new Map<string, ImportRunRecord>();
  readonly accounts: Array<{ id: string; provider: string; label: string; status: string }> = [];
  readonly relogins: Array<{ provider: string; accountId: string; kind: string; detail?: string | null; evidence?: string | null }> = [];
  private readonly replacedAt = new Map<string, number>();
  activeLogin: { provider: string; accountId: string; setBy: string } | null = null;
  generation = 0;
  private readonly spends = new Map<string, ClaudeSpendRecord>();

  getSlot(accountId: string): ClaudeSlot | null {
    const slot = this.slots.get(accountId);
    return slot ? cloneSlot(slot) : null;
  }

  beginSpend(accountId: string, record: ClaudeSpendRecord): ClaudeSpendStart {
    const sent = this.spends.get(accountId);
    if (sent?.fp === record.fp) return sent.rejected ? { kind: 'rejected' } : { kind: 'held', at: sent.at };
    this.spends.set(accountId, { ...record });
    return { kind: 'recorded' };
  }

  clearSpend(accountId: string, fp: string): boolean {
    return this.spends.get(accountId)?.fp === fp && this.spends.delete(accountId);
  }

  rejectSpend(accountId: string, fp: string): boolean {
    const sent = this.spends.get(accountId);
    if (sent?.fp !== fp) return false;
    this.spends.set(accountId, { ...sent, rejected: true });
    return true;
  }

  spendUnreadable(): boolean { return false; }

  lineageNamed(accountId: string, fingerprint: string): boolean {
    const slot = this.slots.get(accountId);
    return slot != null && (slot.fingerprint === fingerprint || slot.prevFingerprint === fingerprint);
  }

  dropSpend(accountId: string): void {
    this.spends.delete(accountId);
  }

  listSlots(): ClaudeSlot[] {
    return [...this.slots.values()].map(cloneSlot);
  }

  lineageUsed(accountId: string, fingerprint: string): boolean {
    return [...this.slots.values()].some((slot) => slot.fingerprint === fingerprint)
      || this.transitions.some((row) => row.fromFp === fingerprint
        && (row.cause === 'post' || row.cause === 'stash-adopt'
          || (row.accountId === accountId && (row.evidence === 'post' || row.evidence === 'oracle' || row.evidence === 'identity'))));
  }

  lineageProven(accountId: string, fingerprint: string): boolean {
    return this.transitions.some((row) => row.accountId === accountId && row.toFp === fingerprint
      && (row.cause === 'stash-adopt' || row.evidence === 'post' || row.evidence === 'oracle' || row.evidence === 'identity' || row.evidence === 'import'));
  }

  lineageExchanged(fingerprint: string): boolean {
    return this.transitions.some((row) => row.fromFp === fingerprint && row.toFp !== fingerprint && (row.cause === 'post' || row.cause === 'stash-adopt'))
      && !this.transitions.some((row) => row.fromFp === fingerprint && row.cause === 'keychain-ahead');
  }

  lineageRejected(accountId: string, fingerprint: string): boolean {
    const spend = this.spends.get(accountId);
    return (spend?.fp === fingerprint && spend.rejected === true)
      || this.relogins.some((row) => row.accountId === accountId && row.kind === 'dead' && row.detail === reloginDetailFingerprint(fingerprint));
  }

  markLineage(accountId: string, fingerprint: string, mark: LineageMark, ts: number): void {
    if (this.transitions.some((row) => row.accountId === accountId && row.toFp === fingerprint && row.cause === mark)) return;
    this.transitions.push({ ts, provider: ANTHROPIC_PROVIDER, accountId, fromFp: fingerprint, toFp: fingerprint, cause: mark, by: 'qlb-cli', evidence: null });
  }

  identityAdopted(accountId: string, fingerprint: string): boolean {
    return this.transitions.some((row) => row.accountId === accountId && row.toFp === fingerprint
      && row.cause === 'stash-adopt' && row.evidence === 'identity');
  }

  lastOwnerLoginAt(accountId: string): number {
    return Math.max(this.replacedAt.get(accountId) ?? 0,
      ...this.transitions.filter((row) => row.accountId === accountId && row.cause === 'add').map((row) => row.ts));
  }

  async withWriteTransaction<T>(fn: (onRollback: RegisterRollback) => Promise<T>): Promise<T> {
    const rollbackHooks: RollbackHook[] = [];
    try {
      return await fn((hook) => rollbackHooks.push(hook));
    } catch (error) {
      for (const hook of rollbackHooks.reverse()) {
        try { await hook(); } catch { /* preserve original failure */ }
      }
      throw error;
    }
  }

  assertAddAdmitted(): void {
    // In-memory repositories have no lifecycle database; command integration
    // tests exercise the SQLite implementation below.
  }

  createSlot(slot: ClaudeSlot): void {
    if (this.slots.has(slot.accountId)) throw new Error('Claude slot already exists');
    this.slots.set(slot.accountId, cloneSlot(slot));
  }

  createSlotWithLineage(slot: ClaudeSlot, lineage: LineageAppend): void {
    if (this.slots.has(slot.accountId)) throw new Error('Claude slot already exists');
    this.slots.set(slot.accountId, cloneSlot(slot));
    this.transitions.push({ ...lineage });
    this.generation += 1;
  }

  strikeDead(accountId: string, strike: ClaudeSlotStrike): 'struck' | 'already-dead' | 'lineage-moved' {
    const slot = this.slots.get(accountId);
    if (!slot || slot.fingerprint !== strike.struckFp) return 'lineage-moved';
    if (slot.dead) return 'already-dead';
    slot.dead = true;
    slot.deadReason = strike.reason;
    slot.deadAt = strike.ts;
    recordRelogin({
      recordRelogin: (row) => {
        this.relogins.push({
          provider: row.provider, accountId: row.accountId ?? '', kind: row.kind,
          detail: row.detail ?? null, evidence: row.evidence ?? null,
        });
        return this.relogins.length;
      },
    }, {
      ts: strike.ts, provider: ANTHROPIC_PROVIDER, accountId, kind: 'dead', detail: strike.struckFp, evidence: 'dead',
    });
    this.generation += 1;
    return 'struck';
  }

  updateCredentialWithLineage(accountId: string, expectedFingerprint: string | null, fingerprint: string, prevFingerprint: string | null, lineage: LineageAppend | null): void {
    const slot = this.slots.get(accountId);
    if (!slot) throw new Error('Claude slot not found');
    if (slot.fingerprint !== expectedFingerprint) throw new Error('Claude slot changed concurrently');
    const heals = Boolean(slot.dead && lineage && fingerprint !== expectedFingerprint);
    slot.fingerprint = fingerprint;
    slot.prevFingerprint = prevFingerprint;
    if (heals) {
      slot.dead = false;
      slot.deadReason = null;
      slot.healedAt = lineage!.ts;
      recordRelogin({
        recordRelogin: (row) => {
          this.relogins.push({
            provider: row.provider, accountId: row.accountId ?? '', kind: row.kind,
            detail: row.detail ?? null, evidence: row.evidence ?? null,
          });
          return this.relogins.length;
        },
      }, {
        ts: lineage!.ts, provider: ANTHROPIC_PROVIDER, accountId, kind: 'healed', detail: fingerprint,
      });
    }
    if (lineage) this.transitions.push({ ...lineage });
    this.generation += 1;
  }

  removeSlotWithGeneration(accountId: string): void {
    this.slots.delete(accountId);
    this.generation += 1;
  }

  commitCswapImport(input: CswapImportCommit): void {
    if (this.importRuns.has(input.runId)) throw new Error('import run already exists');
    for (const { slot, lineageFrom } of input.slots) {
      this.slots.set(slot.accountId, cloneSlot(slot));
      this.transitions.push({
        ts: input.committedAt, provider: ANTHROPIC_PROVIDER, accountId: slot.accountId,
        fromFp: lineageFrom, toFp: slot.fingerprint!, cause: 'import', by: 'qlb-cli', evidence: 'import',
      });
    }
    this.importRuns.set(input.runId, { runId: input.runId, startedAt: input.startedAt, committedAt: input.committedAt });
    this.importCommits.push({ ...input, slots: input.slots.map(({ slot, lineageFrom }) => ({ slot: cloneSlot(slot), lineageFrom })) });
    this.generation += 1;
  }

  getImportRun(runId: string): ImportRunRecord | null {
    const row = this.importRuns.get(runId);
    return row ? { ...row } : null;
  }

  applyAddEffects(input: ClaudeAddEffectsInput): ClaudeAddEffectsResult {
    const existing = this.slots.get(input.accountId);
    if (input.mode === 'add') {
      if (existing && existing.archivedAt == null) throw new Error('Claude slot already exists');
      const slotNum = existing?.slotNum ?? Math.max(0, ...[...this.slots.values()].map((slot) => slot.slotNum ?? 0)) + 1;
      this.slots.set(input.accountId, {
        accountId: input.accountId, slotNum, email: input.email, alias: input.alias,
        orgUuid: input.orgUuid, configJson: input.configJson, fingerprint: input.fingerprint,
        prevFingerprint: null, dead: false, addedAt: input.now, lastActiveAt: null,
        source: 'qlb-add', archivedAt: null,
      });
      this.transitions.push({ ts: input.now, provider: ANTHROPIC_PROVIDER, accountId: input.accountId,
        fromFp: null, toFp: input.fingerprint, cause: 'add', by: 'qlb-cli', evidence: 'identity' });
      this.upsertAddAccount(input.accountId, input.email);
      if (!this.activeLogin || this.activeLogin.accountId !== input.accountId) {
        this.activeLogin = { provider: ANTHROPIC_PROVIDER, accountId: input.accountId, setBy: 'adopt' };
      }
      this.generation += 1;
      return { kind: 'added', slotNum };
    }
    if (!existing) throw new Error('Claude replace slot not found');
    const previousFingerprint = existing.fingerprint;
    existing.email = input.email;
    existing.alias = input.alias ?? existing.alias ?? null;
    existing.orgUuid = input.orgUuid;
    existing.configJson = input.configJson;
    existing.prevFingerprint = input.advancePrevious ? previousFingerprint : existing.prevFingerprint;
    existing.fingerprint = input.fingerprint;
    existing.dead = false;
    existing.deadReason = null;
    existing.deadAt = null;
    existing.healedAt = input.now;
    existing.archivedAt = null;
    if (previousFingerprint !== input.fingerprint) {
      this.transitions.push({ ts: input.now, provider: ANTHROPIC_PROVIDER, accountId: input.accountId,
        fromFp: previousFingerprint, toFp: input.fingerprint, cause: 'replace', by: 'qlb-cli', evidence: 'identity' });
    }
    this.upsertAddAccount(input.accountId, input.email);
    if (!this.activeLogin || this.activeLogin.accountId !== input.accountId) {
      this.activeLogin = { provider: ANTHROPIC_PROVIDER, accountId: input.accountId, setBy: 'adopt' };
    }
    this.relogins.push({ provider: ANTHROPIC_PROVIDER, accountId: input.accountId, kind: 'identity-replaced' });
    this.replacedAt.set(input.accountId, input.now);
    this.generation += 1;
    return { kind: input.credentialUnchanged ? 'already-current' : 'replaced', slotNum: existing.slotNum ?? 0 };
  }

  /** Test-only setup for an A7 dead-slot fixture. */
  markDead(accountId: string): void {
    const slot = this.slots.get(accountId);
    if (!slot) throw new Error('Claude slot not found');
    slot.dead = true;
    slot.deadReason = 'fixture';
    slot.deadAt = 1;
  }

  private upsertAddAccount(id: string, email: string | null): void {
    const existing = this.accounts.find((account) => account.id === id);
    const row = { id, provider: ANTHROPIC_PROVIDER, label: email ?? id, status: 'active' };
    if (existing) Object.assign(existing, row);
    else this.accounts.push(row);
  }

  currentGeneration(): number {
    return this.generation;
  }
}

function toSlot(row: Record<string, unknown>): ClaudeSlot {
  return {
    accountId: String(row.account_id), slotNum: row.slot_num as number | null,
    email: row.email as string | null, alias: row.alias as string | null,
    orgUuid: row.org_uuid as string | null, configJson: String(row.config_json),
    fingerprint: row.fingerprint as string | null, prevFingerprint: row.prev_fingerprint as string | null,
    threshold: row.threshold as number | null, dead: Number(row.dead) !== 0,
    deadReason: row.dead_reason as string | null, deadAt: row.dead_at as number | null,
    healedAt: row.healed_at as number | null, addedAt: Number(row.added_at),
    lastActiveAt: row.last_active_at as number | null, source: row.source as string | null,
    archivedAt: row.archived_at as number | null,
  };
}

export function readClaudeSlots(db: ReturnType<typeof openStoreConnection>): ClaudeSlot[] {
  return (db.prepare(`SELECT account_id, slot_num, email, alias, org_uuid, config_json,
    fingerprint, prev_fingerprint, threshold, dead, dead_reason, dead_at, healed_at,
    added_at, last_active_at, source, archived_at FROM claude_slots ORDER BY slot_num, account_id`).all() as Record<string, unknown>[]).map(toSlot);
}

/** SQLite adapter for the v5 `claude_slots`, `lineage_log`, and config tables. */
export class SqliteClaudeSlotRepository implements ClaudeSlotRepository {
  private static readonly writeQueues = new Map<string, Promise<void>>();
  private static nextConnectionId = 0;
  private writeTransactionActive = false;

  constructor(
    private readonly db: ReturnType<typeof openStoreConnection>,
    private readonly writeQueueKey = `connection-${SqliteClaudeSlotRepository.nextConnectionId++}`,
  ) {}

  static open(dbPath: string): SqliteClaudeSlotRepository {
    return new SqliteClaudeSlotRepository(openStoreConnection(dbPath), dbPath);
  }

  close(): void {
    this.db.close();
  }

  assertAddAdmitted(): void {
    if (!this.writeTransactionActive) throw new Error('Claude add admission requires a write transaction');
    const admission = assertAdmittedInConnection(this.db, 'claude-add');
    if (!admission.ok) throw new ClaudeAddAdmissionRefused(admission.code ?? 'lifecycle-refused');
  }

  getSlot(accountId: string): ClaudeSlot | null {
    const row = this.db.prepare(`SELECT account_id, slot_num, email, alias, org_uuid, config_json,
      fingerprint, prev_fingerprint, threshold, dead, dead_reason, dead_at, healed_at,
      added_at, last_active_at, source, archived_at FROM claude_slots WHERE account_id = ?`).get(accountId) as Record<string, unknown> | undefined;
    return row ? toSlot(row) : null;
  }

  private spendState(accountId: string): ClaudeSpendState {
    return readClaudeSpend(this.db.prepare('SELECT value FROM config WHERE key = ?').get(claudeSpendKey(accountId)) as ConfigRow);
  }

  beginSpend(accountId: string, record: ClaudeSpendRecord): ClaudeSpendStart {
    let start: ClaudeSpendStart = { kind: 'recorded' };
    this.transaction(() => {
      const current = this.spendState(accountId);
      if (current.kind === 'unreadable') {
        start = current;
        return;
      }
      if (current.kind === 'sent' && current.fp === record.fp) {
        start = current.rejected ? { kind: 'rejected' } : { kind: 'held', at: current.at };
        return;
      }
      this.db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(claudeSpendKey(accountId), JSON.stringify(record));
    });
    return start;
  }

  clearSpend(accountId: string, fp: string): boolean {
    let cleared = false;
    this.transaction(() => {
      const current = this.spendState(accountId);
      if (current.kind !== 'sent' || current.fp !== fp) return;
      this.db.prepare('DELETE FROM config WHERE key = ?').run(claudeSpendKey(accountId));
      cleared = true;
    });
    return cleared;
  }

  rejectSpend(accountId: string, fp: string): boolean {
    let marked = false;
    this.transaction(() => {
      const current = this.spendState(accountId);
      if (current.kind !== 'sent' || current.fp !== fp) return;
      const record: ClaudeSpendRecord = { fp, at: current.at, rejected: true };
      this.db.prepare('UPDATE config SET value = ? WHERE key = ?').run(JSON.stringify(record), claudeSpendKey(accountId));
      marked = true;
    });
    return marked;
  }

  spendUnreadable(accountId: string): boolean {
    return this.spendState(accountId).kind === 'unreadable';
  }

  lineageNamed(accountId: string, fingerprint: string): boolean {
    return this.db.prepare(`SELECT 1 FROM claude_slots WHERE account_id = ? AND ? IN (fingerprint, prev_fingerprint)
      UNION ALL SELECT 1 FROM lineage_log WHERE provider = ? AND account_id = ? AND ? IN (from_fp, to_fp)
      UNION ALL SELECT 1 FROM pi_export_targets WHERE provider = ? AND slot_account_id = ? AND lineage_fp = ? LIMIT 1`)
      .get(accountId, fingerprint, ANTHROPIC_PROVIDER, accountId, fingerprint, ANTHROPIC_PROVIDER, accountId, fingerprint) !== undefined;
  }

  dropSpend(accountId: string): void {
    this.db.prepare('DELETE FROM config WHERE key = ?').run(claudeSpendKey(accountId));
  }

  lineageUsed(accountId: string, fingerprint: string): boolean {
    return this.db.prepare(`SELECT 1 FROM claude_slots WHERE fingerprint = ?
      UNION ALL SELECT 1 FROM lineage_log WHERE provider = ? AND from_fp = ?
        AND (cause IN ('post', 'stash-adopt') OR (account_id = ? AND evidence IN ('post', 'oracle', 'identity'))) LIMIT 1`)
      .get(fingerprint, ANTHROPIC_PROVIDER, fingerprint, accountId) !== undefined;
  }

  lineageProven(accountId: string, fingerprint: string): boolean {
    return this.db.prepare(`SELECT 1 FROM lineage_log WHERE provider = ? AND account_id = ? AND to_fp = ?
      AND (cause = 'stash-adopt' OR evidence IN ('post', 'oracle', 'identity', 'import')) LIMIT 1`)
      .get(ANTHROPIC_PROVIDER, accountId, fingerprint) !== undefined;
  }

  /** Rows older than the marker came from builds that never marked an unsent head, so they prove nothing. */
  lineageExchanged(fingerprint: string): boolean {
    const marked = this.db.prepare('SELECT value FROM config WHERE key = ?').get(LINEAGE_MARKS_SINCE_KEY) as { value: unknown } | undefined;
    if (typeof marked?.value !== 'string' || !/^[1-9][0-9]{0,14}$/.test(marked.value)) return false;
    return this.db.prepare(`SELECT 1 FROM lineage_log WHERE provider = ? AND from_fp = ? AND to_fp <> from_fp AND cause IN ('post', 'stash-adopt') AND id >= ?
      AND NOT EXISTS (SELECT 1 FROM lineage_log WHERE provider = ? AND from_fp = ? AND cause = 'keychain-ahead') LIMIT 1`)
      .get(ANTHROPIC_PROVIDER, fingerprint, Number(marked.value), ANTHROPIC_PROVIDER, fingerprint) !== undefined;
  }

  lineageRejected(accountId: string, fingerprint: string): boolean {
    const spend = this.spendState(accountId);
    return (spend.kind === 'sent' && spend.fp === fingerprint && spend.rejected === true)
      || this.db.prepare(`SELECT 1 FROM relogin_events WHERE provider = ? AND account_id = ? AND kind = 'dead' AND detail = ? LIMIT 1`)
        .get(ANTHROPIC_PROVIDER, accountId, reloginDetailFingerprint(fingerprint)) !== undefined;
  }

  markLineage(accountId: string, fingerprint: string, mark: LineageMark, ts: number): void {
    this.db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
      SELECT ?, ?, ?, ?, ?, ?, 'qlb-cli', NULL
      WHERE NOT EXISTS (SELECT 1 FROM lineage_log WHERE provider = ? AND account_id = ? AND to_fp = ? AND cause = ?)`)
      .run(ts, ANTHROPIC_PROVIDER, accountId, fingerprint, fingerprint, mark, ANTHROPIC_PROVIDER, accountId, fingerprint, mark);
  }

  identityAdopted(accountId: string, fingerprint: string): boolean {
    return this.db.prepare(`SELECT 1 FROM lineage_log WHERE provider = ? AND account_id = ? AND to_fp = ?
      AND cause = 'stash-adopt' AND evidence = 'identity' LIMIT 1`)
      .get(ANTHROPIC_PROVIDER, accountId, fingerprint) !== undefined;
  }

  lastOwnerLoginAt(accountId: string): number {
    const row = this.db.prepare(`SELECT MAX(ts) AS ts FROM (
      SELECT ts FROM lineage_log WHERE provider = ? AND account_id = ? AND cause = 'add'
      UNION ALL SELECT ts FROM relogin_events WHERE provider = ? AND account_id = ? AND kind = 'identity-replaced')`)
      .get(ANTHROPIC_PROVIDER, accountId, ANTHROPIC_PROVIDER, accountId) as { ts: number | null };
    return row.ts ?? 0;
  }

  listSlots(): ClaudeSlot[] {
    return readClaudeSlots(this.db);
  }

  async withWriteTransaction<T>(fn: (onRollback: RegisterRollback) => Promise<T>): Promise<T> {
    const previous = SqliteClaudeSlotRepository.writeQueues.get(this.writeQueueKey) ?? Promise.resolve();
    let release!: () => void;
    const own = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => own);
    SqliteClaudeSlotRepository.writeQueues.set(this.writeQueueKey, queued);
    await previous;
    let began = false;
    const rollbackHooks: RollbackHook[] = [];
    try {
      this.db.exec('BEGIN IMMEDIATE');
      began = true;
      this.writeTransactionActive = true;
      const result = await fn((hook) => rollbackHooks.push(hook));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (began) {
        try { this.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
      }
      for (const hook of rollbackHooks.reverse()) {
        try { await hook(); } catch { /* preserve original failure */ }
      }
      throw error;
    } finally {
      this.writeTransactionActive = false;
      release();
      if (SqliteClaudeSlotRepository.writeQueues.get(this.writeQueueKey) === queued) {
        SqliteClaudeSlotRepository.writeQueues.delete(this.writeQueueKey);
      }
    }
  }

  createSlot(slot: ClaudeSlot): void {
    this.db.prepare(`INSERT INTO claude_slots (account_id, slot_num, email, alias, org_uuid, config_json,
      fingerprint, prev_fingerprint, threshold, dead, dead_reason, dead_at, healed_at,
      added_at, last_active_at, source, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(slot.accountId, slot.slotNum ?? null, slot.email ?? null, slot.alias ?? null, slot.orgUuid ?? null,
        slot.configJson ?? '{}', slot.fingerprint, slot.prevFingerprint, slot.threshold ?? null,
        slot.dead ? 1 : 0, slot.deadReason ?? null, slot.deadAt ?? null, slot.healedAt ?? null,
        slot.addedAt, slot.lastActiveAt ?? null, slot.source ?? null, slot.archivedAt ?? null);
  }

  createSlotWithLineage(slot: ClaudeSlot, lineage: LineageAppend): void {
    this.transaction(() => {
      this.createSlot(slot);
      this.appendLineage(lineage);
      this.bumpGenerationInTransaction();
    });
  }

  strikeDead(accountId: string, strike: ClaudeSlotStrike): 'struck' | 'already-dead' | 'lineage-moved' {
    let outcome: 'struck' | 'already-dead' | 'lineage-moved' = 'lineage-moved';
    this.transaction(() => {
      const slot = this.db.prepare('SELECT fingerprint, dead FROM claude_slots WHERE account_id = ?').get(accountId) as {
        fingerprint: string | null; dead: number;
      } | undefined;
      if (!slot || slot.fingerprint !== strike.struckFp) return;
      if (Number(slot.dead) !== 0) {
        outcome = 'already-dead';
        return;
      }
      this.db.prepare(`UPDATE claude_slots SET dead = 1, dead_reason = ?, dead_at = ?
        WHERE account_id = ? AND fingerprint IS ? AND dead = 0`).run(strike.reason, strike.ts, accountId, strike.struckFp);
      this.appendRelogin({
        ts: strike.ts, provider: ANTHROPIC_PROVIDER, accountId, kind: 'dead', detail: strike.struckFp, evidence: 'dead',
      });
      this.bumpGenerationInTransaction();
      outcome = 'struck';
    });
    return outcome;
  }

  updateCredentialWithLineage(accountId: string, expectedFingerprint: string | null, fingerprint: string, prevFingerprint: string | null, lineage: LineageAppend | null): void {
    this.transaction(() => {
      const existing = this.db.prepare('SELECT dead FROM claude_slots WHERE account_id = ? AND fingerprint IS ?').get(
        accountId, expectedFingerprint,
      ) as { dead: number } | undefined;
      if (!existing) throw new Error('Claude slot changed concurrently');
      const heals = Number(existing.dead) !== 0 && lineage != null && fingerprint !== expectedFingerprint;
      const result = this.db.prepare(`UPDATE claude_slots
        SET fingerprint = ?, prev_fingerprint = ?,
          dead = CASE WHEN ? THEN 0 ELSE dead END,
          dead_reason = CASE WHEN ? THEN NULL ELSE dead_reason END,
          healed_at = CASE WHEN ? THEN ? ELSE healed_at END
        WHERE account_id = ? AND fingerprint IS ?`).run(
        fingerprint, prevFingerprint, heals ? 1 : 0, heals ? 1 : 0, heals ? 1 : 0,
        heals ? lineage!.ts : null, accountId, expectedFingerprint,
      );
      if (Number(result.changes) !== 1) throw new Error('Claude slot changed concurrently');
      if (lineage) this.appendLineage(lineage);
      if (heals) this.appendRelogin({
        ts: lineage!.ts, provider: ANTHROPIC_PROVIDER, accountId, kind: 'healed', detail: fingerprint,
      });
      this.bumpGenerationInTransaction();
    });
  }

  removeSlotWithGeneration(accountId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM claude_slots WHERE account_id = ?').run(accountId);
      this.bumpGenerationInTransaction();
    });
  }

  // K10 additions: deliberately self-contained so concurrent slices can merge this block intact.
  commitCswapImport(input: CswapImportCommit): void {
    this.transaction(() => {
      for (const { slot, lineageFrom } of input.slots) {
        this.db.prepare(`INSERT INTO claude_slots (account_id, slot_num, email, alias, org_uuid, config_json,
          fingerprint, prev_fingerprint, threshold, dead, dead_reason, dead_at, healed_at,
          added_at, last_active_at, source, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, 'cswap-import', NULL)
          ON CONFLICT(account_id) DO UPDATE SET slot_num = excluded.slot_num, email = excluded.email,
          alias = excluded.alias, org_uuid = excluded.org_uuid, config_json = excluded.config_json,
          fingerprint = excluded.fingerprint, prev_fingerprint = excluded.prev_fingerprint,
          threshold = excluded.threshold, dead = 0, dead_reason = NULL, dead_at = NULL,
          source = excluded.source, archived_at = NULL`).run(
          slot.accountId, slot.slotNum ?? null, slot.email ?? null, slot.alias ?? null, slot.orgUuid ?? null,
          slot.configJson ?? '{}', slot.fingerprint, slot.prevFingerprint, slot.threshold ?? null,
          slot.addedAt, slot.lastActiveAt ?? null,
        );
        this.db.prepare(`INSERT INTO accounts (id, provider, label, status, created_at)
          VALUES (?, 'anthropic', ?, 'active', ?)
          ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, label = excluded.label, status = excluded.status`)
          .run(slot.accountId, slot.email ?? slot.accountId, input.committedAt);
        this.appendLineage({
          ts: input.committedAt, provider: ANTHROPIC_PROVIDER, accountId: slot.accountId,
          fromFp: lineageFrom, toFp: slot.fingerprint!, cause: 'import', by: 'qlb-cli', evidence: 'import',
        });
      }
      for (const snapshot of input.snapshots ?? []) {
        persistUsageObservation(this.db, snapshot.accountId, snapshot.bucket, {
          usedPct: snapshot.usedPct,
          fetchedAt: snapshot.fetchedAt,
          source: 'external-cache',
          confidence: 'unknown',
        });
      }
      if (input.activeAccountId) {
        this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('anthropic', ?, ?, 'import')
          ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
          .run(input.activeAccountId, input.committedAt);
      }
      for (const [key, value] of Object.entries(input.config ?? {})) {
        this.db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
      }
      this.db.prepare('INSERT INTO import_runs (run_id, started_at, committed_at) VALUES (?, ?, ?)')
        .run(input.runId, input.startedAt, input.committedAt);
      this.bumpGenerationInTransaction();
    });
  }

  getImportRun(runId: string): ImportRunRecord | null {
    const row = this.db.prepare('SELECT run_id, started_at, committed_at FROM import_runs WHERE run_id = ?').get(runId) as {
      run_id: string; started_at: number; committed_at: number | null;
    } | undefined;
    return row ? { runId: row.run_id, startedAt: row.started_at, committedAt: row.committed_at } : null;
  }

  applyAddEffects(input: ClaudeAddEffectsInput): ClaudeAddEffectsResult {
    if (!this.writeTransactionActive) throw new Error('Claude add effects require a write transaction');
    const existing = this.getSlot(input.accountId);
    let result: ClaudeAddEffectsResult;
    if (input.mode === 'add') {
      if (existing && existing.archivedAt == null) throw new Error('Claude slot already exists');
      const slotNum = existing?.slotNum ?? Number((this.db.prepare(
        'SELECT COALESCE(MAX(slot_num), 0) + 1 AS slot_num FROM claude_slots',
      ).get() as { slot_num: number }).slot_num);
      if (existing) {
        this.db.prepare(`UPDATE claude_slots SET slot_num = ?, email = ?, alias = ?, org_uuid = ?, config_json = ?,
          fingerprint = ?, prev_fingerprint = NULL, dead = 0, dead_reason = NULL, dead_at = NULL,
          healed_at = NULL, added_at = ?, last_active_at = NULL, source = 'qlb-add', archived_at = NULL
          WHERE account_id = ?`).run(
          slotNum, input.email, input.alias, input.orgUuid, input.configJson, input.fingerprint, input.now, input.accountId,
        );
      } else {
        this.createSlot({
          accountId: input.accountId, slotNum, email: input.email, alias: input.alias, orgUuid: input.orgUuid,
          configJson: input.configJson, fingerprint: input.fingerprint, prevFingerprint: null, dead: false,
          addedAt: input.now, lastActiveAt: null, source: 'qlb-add', archivedAt: null,
        });
      }
      this.appendLineage({ ts: input.now, provider: ANTHROPIC_PROVIDER, accountId: input.accountId,
        fromFp: null, toFp: input.fingerprint, cause: 'add', by: 'qlb-cli', evidence: 'identity' });
      result = { kind: 'added', slotNum };
    } else {
      if (!existing) throw new Error('Claude replace slot not found');
      this.db.prepare(`UPDATE claude_slots SET email = ?, alias = COALESCE(?, alias), org_uuid = ?, config_json = ?,
        fingerprint = ?, prev_fingerprint = ?, dead = 0, dead_reason = NULL, dead_at = NULL, healed_at = ?,
        archived_at = NULL WHERE account_id = ?`).run(
        input.email, input.alias, input.orgUuid, input.configJson, input.fingerprint,
        input.advancePrevious ? existing.fingerprint : existing.prevFingerprint, input.now, input.accountId,
      );
      if (existing.fingerprint !== input.fingerprint) {
        this.appendLineage({ ts: input.now, provider: ANTHROPIC_PROVIDER, accountId: input.accountId,
          fromFp: existing.fingerprint, toFp: input.fingerprint, cause: 'replace', by: 'qlb-cli', evidence: 'identity' });
      }
      this.db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence, user_denied_at)
        VALUES (${ROW_FLOOR_TS_SQL}, ?, ?, 'identity-replaced', NULL, 'identity', NULL)`).run(input.now, ANTHROPIC_PROVIDER, input.accountId);
      result = { kind: input.credentialUnchanged ? 'already-current' : 'replaced', slotNum: existing.slotNum ?? 0 };
    }
    this.db.prepare(`INSERT INTO accounts (id, provider, label, status, created_at) VALUES (?, ?, ?, 'active', ?)
      ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, label = excluded.label`).run(
      input.accountId, ANTHROPIC_PROVIDER, input.email ?? input.accountId, input.now,
    );
    const active = this.db.prepare('SELECT account_id FROM active_login WHERE provider = ?').get(ANTHROPIC_PROVIDER) as { account_id?: string } | undefined;
    if (!active || active.account_id !== input.accountId) {
      this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES (?, ?, ?, 'adopt')
        ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
        .run(ANTHROPIC_PROVIDER, input.accountId, input.now);
    }
    this.bumpGenerationInTransaction();
    return result;
  }

  currentGeneration(): number {
    const row = this.db.prepare("SELECT value FROM config WHERE key = 'slots.generation'").get() as { value?: string } | undefined;
    const value = Number(row?.value ?? '0');
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  private transaction(fn: () => void): void {
    if (this.writeTransactionActive) {
      fn();
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.writeTransactionActive = true;
    try { fn(); this.db.exec('COMMIT'); } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    } finally {
      this.writeTransactionActive = false;
    }
  }

  private bumpGenerationInTransaction(): void {
    const next = this.currentGeneration() + 1;
    this.db.prepare(`INSERT INTO config (key, value) VALUES ('slots.generation', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(next));
  }

  private appendRelogin(event: Parameters<typeof recordRelogin>[1]): void {
    recordRelogin({
      recordRelogin: (row) => {
        const result = this.db.prepare(`INSERT INTO relogin_events
          (ts, provider, account_id, kind, detail, evidence, user_denied_at) VALUES (${ROW_FLOOR_TS_SQL}, ?, ?, ?, ?, ?, ?)`)
          .run(row.ts ?? Date.now(), row.provider, row.accountId ?? null, row.kind,
            row.detail ?? null, row.evidence ?? null, row.userDeniedAt ?? null);
        return Number(result.lastInsertRowid);
      },
    }, event);
  }

  private appendLineage(row: LineageAppend): void {
    this.db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.ts, row.provider, row.accountId, row.fromFp, row.toFp, row.cause, row.by, row.evidence ?? null,
    );
  }
}

export interface UnclaimedRecord {
  credential: string;
  consumedFp?: string;
  accountId?: string;
}

export type DiscardUnclaimedProof = 'spent' | 'rejected' | 'held' | 'body-gone';

export interface RestoreUnclaimedResult {
  cleanupPending: boolean;
}

export interface ClaudeSlotFileOps extends StashFileOps {
  lstat(path: string): Promise<unknown>;
}

const defaultFileOps: ClaudeSlotFileOps = {
  open, link, lstat, readFile, readdir, rm,
};

export interface ClaudeSlotsOptions {
  backend?: ClaudeSlotBackend;
  repository: ClaudeSlotRepository;
  stashDir: string;
  now?: () => number;
  readBackoff?: KeychainReadBackoff;
  files?: ClaudeSlotFileOps;
  /** Injectable for Windows directory-sync behavior tests. */
  platform?: NodeJS.Platform;
  /** Injectable directory sync; non-Windows failures are preserved. */
  directorySync?: (path: string) => Promise<void>;
  /** Non-secret warning sink for retained conflicting fallback files. */
  warn?: (message: string) => void;
  /** Test seam: false only when a pending stash writer is known to be dead. */
  isPendingWriterAlive?: (pid: number) => boolean;
  /** Test seam invoked after the durable index reservation, before body storage. */
  afterStashReservation?: () => void | Promise<void>;
  /** Serializes externally-visible slot writers with the consume gate. */
  withSwitchLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  onDeadStrike?: (accountId: string, reason: ClaudeSlotStrike['reason']) => void;
}

export interface ReadSlotOptions {
  /** Display reads only; correctness reads are fresh by default. */
  cached?: boolean;
  /** @deprecated Fresh is the default; retained for call-site compatibility. */
  fresh?: boolean;
}

export interface ReadClaudeSlot {
  credential: string;
  /** Refresh-token lineage identity; never use this as a byte-level CAS. */
  fingerprint: string;
  /** SHA-256 over the complete stored credential bytes, for CAS only. */
  contentFingerprint: string;
}

type CachedSlot = ReadClaudeSlot & { expiresAt: number; generation: number };

function missingItem(error: unknown): boolean {
  return isCredentialNotFound(error);
}

export class InvalidUnclaimedStashIdError extends Error {
  constructor(kind: string) {
    super(`invalid ${kind}`);
    this.name = 'InvalidUnclaimedStashIdError';
  }
}

function assertNewId(value: string, kind: string): void {
  if (!value || /[\x00-\x1F\x7F\\/:*?"<>|]|[. ]$/.test(value)) {
    throw new InvalidUnclaimedStashIdError(kind);
  }
}

/** Existing stash ids predate the Windows-safe write rule. */
export function isReadableUnclaimedStashId(value: string): boolean {
  return Boolean(value) && value !== '..' && !/[\0/\\]/.test(value);
}

function assertExistingId(value: string, kind: string): void {
  if (!isReadableUnclaimedStashId(value)) throw new InvalidUnclaimedStashIdError(kind);
}

function assertSlotId(value: string): void {
  // `:prev` and `unclaimed:` are storage namespaces, never slot identifiers.
  if (!value || /[\0/\\:]/.test(value)) throw new Error('invalid slot id');
}

function credentialContentFingerprint(credential: string): string {
  return `sha256-full:${createHash('sha256').update(credential, 'utf8').digest('hex')}`;
}

type StashCopy = { kind: 'record'; record: UnclaimedRecord } | { kind: 'unreadable' };

function parseUnclaimed(text: string): UnclaimedRecord {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('unclaimed stash is malformed'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unclaimed stash is malformed');
  const record = value as Record<string, unknown>;
  if (typeof record.credential !== 'string' || !record.credential) throw new Error('unclaimed stash is malformed');
  if (record.consumedFp != null && typeof record.consumedFp !== 'string') throw new Error('unclaimed stash is malformed');
  if (record.accountId != null && (typeof record.accountId !== 'string' || /[\0/\\:]/.test(record.accountId))) throw new Error('unclaimed stash is malformed');
  return {
    credential: record.credential,
    ...(record.consumedFp ? { consumedFp: record.consumedFp } : {}),
    ...(record.accountId ? { accountId: record.accountId } : {}),
  };
}

function parseUnclaimedOrNull(text: string): UnclaimedRecord | null {
  try { return parseUnclaimed(text); } catch { return null; }
}

function credentialExpiry(credential: string): number | null {
  const expiresAt = parseCredentialBlob(credential)?.oauth?.expiresAt;
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null;
}

export function sameTokenCopyIsNewer(copy: string, current: string): boolean {
  const copyExpiry = credentialExpiry(copy);
  const currentExpiry = credentialExpiry(current);
  return copyExpiry != null && (currentExpiry == null || copyExpiry > currentExpiry);
}

function missingFile(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The ClaudeSlots methods that write and may run under a caller's switch lock.
 * clearSpend and rejectSpend are left out: they release a spend hold on a
 * definite answer under the per-account consume lock, and refusing them would
 * hold the account's refresh until the owner logs in again.
 */
export const CLAUDE_SLOT_WRITES = [
  'createSlot', 'writeSlot', 'deleteSlot', 'strikeDead', 'beginSpend',
  'stashUnclaimed', 'sweepUnclaimed', 'adoptStashedSuccessor', 'adoptIdentityStash',
] as const satisfies readonly (keyof ClaudeSlots)[];

const deadSlotAcceptsIdentity = async (slot: ClaudeSlot): Promise<boolean> => slot.dead === true;

/** restore-unclaimed refusing a stash it could read; any other error is a failed read. */
class StashRestoreRefused extends Error {}

/**
 * Slot/keychain coordinator. Every effect is injectable: tests use an
 * in-memory credential backend, in-memory repository, clock, and temp files.
 */
export class ClaudeSlots {
  private readonly backend: ClaudeSlotBackend;
  private readonly now: () => number;
  private readonly backoff: KeychainReadBackoff;
  private readonly files: ClaudeSlotFileOps;
  private readonly platform: NodeJS.Platform;
  private readonly directorySync: ((path: string) => Promise<void>) | undefined;
  private readonly warn: (message: string) => void;
  private readonly switchLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly cache = new Map<string, CachedSlot>();
  private readonly slotWrites = new Map<string, Promise<void>>();
  private cacheEpoch = 0;

  constructor(private readonly options: ClaudeSlotsOptions) {
    this.backend = options.backend ?? platformKeychain;
    this.now = options.now ?? Date.now;
    this.backoff = options.readBackoff ?? new KeychainReadBackoff({ now: this.now });
    this.files = options.files ?? defaultFileOps;
    this.platform = options.platform ?? process.platform;
    this.directorySync = options.directorySync;
    this.warn = options.warn ?? console.warn;
    this.switchLock = options.withSwitchLock ?? ((fn) => withClaudeSwitchLock(fn));
  }

  /** Read only non-secret Anthropic stash metadata from the durable index. */
  static async listUnclaimedStashIndex(stashDir: string): Promise<UnclaimedIndexEntry[]> {
    return listStashes(stashDir, ANTHROPIC_PROVIDER);
  }

  listSlots(): ClaudeSlot[] {
    return this.options.repository.listSlots();
  }

  assertHelperUsable(): void {
    this.backend.assertHelperUsable?.();
  }

  getSlot(accountId: string): ClaudeSlot | null {
    assertSlotId(accountId);
    return this.options.repository.getSlot(accountId);
  }

  lineageProven(accountId: string, fingerprint: string): boolean {
    return this.options.repository.lineageProven(accountId, fingerprint);
  }

  identityAdopted(accountId: string, fingerprint: string): boolean {
    return this.options.repository.identityAdopted(accountId, fingerprint);
  }

  async strikeDead(accountId: string, strike: ClaudeSlotStrike): Promise<'struck' | 'already-dead' | 'lineage-moved'> {
    assertSlotId(accountId);
    const outcome = await this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(async () =>
      this.options.repository.strikeDead(accountId, strike),
    ));
    if (outcome === 'struck') {
      try { this.options.onDeadStrike?.(accountId, strike.reason); } catch { /* the strike is already durable */ }
    }
    return outcome;
  }

  async beginSpend(accountId: string, fp: string, at: number): Promise<ClaudeSpendStart> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(async () =>
      this.options.repository.beginSpend(accountId, { fp, at }),
    ));
  }

  async clearSpend(accountId: string, fp: string): Promise<boolean> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(async () =>
      this.options.repository.clearSpend(accountId, fp),
    ));
  }

  async rejectSpend(accountId: string, fp: string): Promise<boolean> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(async () =>
      this.options.repository.rejectSpend(accountId, fp),
    ));
  }

  async createSlot(input: CreateClaudeSlotInput): Promise<ClaudeSlot> {
    assertSlotId(input.accountId);
    return this.withSlotWrite(input.accountId, () => this.options.repository.withWriteTransaction(async (onRollback) => {
      const fingerprint = this.fingerprint(input.credential);
      const existing = this.options.repository.getSlot(input.accountId);
      if (existing) throw new Error('Claude slot already exists');
      this.assertLineageAvailable(input.accountId, fingerprint);
      const previous = await this.readExistingCredential(input.accountId);
      if (previous != null) throw new Error('Claude slot credential already exists');
      const slot: ClaudeSlot = {
        accountId: input.accountId, slotNum: input.slotNum ?? null, email: input.email ?? null,
        alias: input.alias ?? null, orgUuid: input.orgUuid ?? null, configJson: input.configJson ?? '{}',
        fingerprint, prevFingerprint: null, threshold: input.threshold ?? null, dead: false,
        addedAt: this.now(), lastActiveAt: null, source: input.source, archivedAt: null,
      };
      this.invalidateCache();
      // The hook covers failures from the outer COMMIT as well as errors from
      // the nested repository operation.
      onRollback(() => this.restoreServiceIfUnchanged(this.slotService(input.accountId), input.credential, null));
      await this.backend.set(this.slotService(input.accountId), QLB_KEYCHAIN_ACCOUNT, input.credential);
      this.options.repository.createSlotWithLineage(slot, {
        ts: slot.addedAt, provider: ANTHROPIC_PROVIDER, accountId: input.accountId, fromFp: null,
        toFp: fingerprint, cause: input.source === 'cswap-import' ? 'import' : 'add', by: 'qlb-cli',
        evidence: input.source === 'cswap-import' ? 'import' : 'identity',
      });
      this.invalidateCache();
      return slot;
    }));
  }

  /** Fresh correctness read by default; only display callers opt into the cache. */
  async readSlot(accountId: string, options: ReadSlotOptions = {}): Promise<ReadClaudeSlot> {
    assertSlotId(accountId);
    const cachedRead = options.cached === true && options.fresh !== true;
    const now = this.now();
    const generation = this.options.repository.currentGeneration();
    const cached = this.cache.get(accountId);
    if (cachedRead && cached && cached.expiresAt > now && cached.generation === generation) {
      return { credential: cached.credential, fingerprint: cached.fingerprint, contentFingerprint: cached.contentFingerprint };
    }

    const epoch = this.cacheEpoch;
    const credential = await this.readWithBackoff(
      () => this.backend.get(this.slotService(accountId), QLB_KEYCHAIN_ACCOUNT),
      !cachedRead,
    );
    const result: ReadClaudeSlot = {
      credential, fingerprint: this.fingerprint(credential), contentFingerprint: credentialContentFingerprint(credential),
    };
    if (cachedRead && epoch === this.cacheEpoch && generation === this.options.repository.currentGeneration()) {
      this.cache.set(accountId, { ...result, expiresAt: now + DISPLAY_CACHE_TTL_MS, generation });
    }
    return result;
  }

  async writeSlot(accountId: string, credential: string, transition: { cause: string; by?: string; evidence?: LineageAppend['evidence'] }, cas?: { ifCurrent: string | null }): Promise<void> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(
      (onRollback) => this.writeSlotUnlocked(accountId, credential, transition, onRollback, cas),
    ));
  }

  private async writeSlotUnlocked(accountId: string, credential: string, transition: { cause: string; by?: string; evidence?: LineageAppend['evidence'] }, onRollback: RegisterRollback, cas?: { ifCurrent: string | null }): Promise<void> {
    const slot = this.options.repository.getSlot(accountId);
    if (!slot) throw new Error('Claude slot not found');
    const nextFingerprint = this.fingerprint(credential);
    const existing = await this.readExistingCredential(accountId);
    if (cas && existing !== cas.ifCurrent) throw new Error('Claude slot Keychain copy changed since it was read');
    // Fingerprints identify credential lineage, but refreshes may retain the
    // refresh token while changing access-token or expiry bytes. Only a full
    // byte-for-byte match is an idempotent write.
    if (slot.fingerprint === nextFingerprint && existing === credential) return;
    const previous = await this.readPreviousCredential(accountId);
    const saveExistingAsPrevious = existing != null && existing !== credential;
    // The DB record is the CAS and restore-lineage authority. A Keychain-only
    // crash-window successor must never become a self-edge on retry.
    const lineage = slot.fingerprint === nextFingerprint ? null : {
      ts: this.now(), provider: ANTHROPIC_PROVIDER, accountId, fromFp: slot.fingerprint,
      toFp: nextFingerprint, cause: transition.cause, by: transition.by ?? 'qlb-cli', evidence: transition.evidence === undefined ? 'lineage' : transition.evidence,
    } satisfies LineageAppend;
    // Exchange writers send the Keychain copy's lineage (a stash restore sends the row head),
    // so a Keychain lineage other than the head means the head may never have been sent.
    const existingFingerprint = existing == null ? null : credentialFingerprint(existing);
    const unsentHead = lineage && existingFingerprint && existingFingerprint !== slot.fingerprint ? lineage.fromFp : null;
    const prevFingerprint = lineage || saveExistingAsPrevious ? slot.fingerprint : slot.prevFingerprint;
    // The Keychain reads above can block; a switch-lock holder reclaimed meanwhile stops here.
    assertSwitchLockStillHeld();
    this.invalidateCache();
    // Register before the first mutation so a backend error after a partial
    // write and a failed outer COMMIT both restore the observed pre-image.
    onRollback(() => this.restoreCredentialPair(
      accountId, existing, previous, credential, saveExistingAsPrevious ? existing : previous,
    ));
    if (saveExistingAsPrevious) await this.backend.set(this.previousService(accountId), QLB_KEYCHAIN_ACCOUNT, existing);
    await this.backend.set(this.slotService(accountId), QLB_KEYCHAIN_ACCOUNT, credential);
    await this.releaseUnreadableSpendForLineageHeldNowhere(accountId, nextFingerprint, [existing, previous]);
    assertSwitchLockStillHeld();
    // Even without a lineage edge, a changed credential blob must invalidate
    // display readers in other processes via slots.generation.
    this.options.repository.updateCredentialWithLineage(accountId, slot.fingerprint, nextFingerprint, prevFingerprint, lineage);
    if (unsentHead) this.options.repository.markLineage(accountId, unsentHead, 'keychain-ahead', this.now());
    this.invalidateCache();
  }

  private async releaseUnreadableSpendForLineageHeldNowhere(accountId: string, fingerprint: string, keychain: (string | null)[]): Promise<void> {
    const repository = this.options.repository;
    if (!repository.spendUnreadable(accountId)) return;
    if (keychain.some((copy) => copy != null && this.fingerprint(copy) === fingerprint)) return;
    if (repository.lineageNamed(accountId, fingerprint)) return;
    if (await this.stashMayHoldLineage(fingerprint)) return;
    repository.dropSpend(accountId);
  }

  private async stashMayHoldLineage(fingerprint: string): Promise<boolean> {
    try {
      for (const entry of await this.recoverUnclaimedEntries()) {
        const copies = await this.unclaimedCopies(entry.stashId);
        if (copies.length === 0 || copies.some((copy) => copy.kind === 'unreadable'
          || copy.record.consumedFp === fingerprint || this.fingerprint(copy.record.credential) === fingerprint)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** §4.13: persist a current Claude login without touching the live store. */
  async applyAdd(input: {
    accountId: string;
    credential: string;
    email: string | null;
    alias: string | null;
    orgUuid: string | null;
    configJson: string;
    replace: boolean;
  }): Promise<ClaudeAddEffectsResult> {
    assertSlotId(input.accountId);
    return this.switchLock(() => this.withSlotWrite(input.accountId, () => this.options.repository.withWriteTransaction(async (onRollback) => {
      this.options.repository.assertAddAdmitted();
      const existing = this.options.repository.getSlot(input.accountId);
      if (input.replace ? !existing : Boolean(existing && existing.archivedAt == null)) {
        throw new Error(input.replace ? 'Claude replace slot not found' : 'Claude slot already exists');
      }
      const fingerprint = this.fingerprint(input.credential);
      // A slot that already holds this lineage may keep it, even in a legacy store that duplicates it.
      if (existing?.fingerprint !== fingerprint) this.assertLineageAvailable(input.accountId, fingerprint);
      const oldCurrent = await this.readExistingCredential(input.accountId);
      // Add must preserve createSlot's crash-window orphan guard, including
      // when an archived row is being reactivated.
      if (!input.replace && oldCurrent != null) throw new Error('Claude slot credential already exists');
      const oldPrevious = await this.readPreviousCredential(input.accountId);
      const savePrevious = input.replace && oldCurrent != null && oldCurrent !== input.credential;
      const clearArchivedPrevious = !input.replace && existing?.archivedAt != null && oldPrevious != null;
      const credentialUnchanged = input.replace && existing?.fingerprint === fingerprint && oldCurrent === input.credential;
      const advancePrevious = Boolean(existing && (savePrevious || existing.fingerprint !== fingerprint));
      if (!credentialUnchanged) {
        this.invalidateCache();
        onRollback(() => this.restoreCredentialPair(
          input.accountId, oldCurrent, oldPrevious, input.credential,
          savePrevious ? oldCurrent : clearArchivedPrevious ? null : oldPrevious,
        ));
        assertSwitchLockStillHeld();
        if (savePrevious) await this.backend.set(this.previousService(input.accountId), QLB_KEYCHAIN_ACCOUNT, oldCurrent!);
        else if (clearArchivedPrevious) await this.deleteIfPresent(this.previousService(input.accountId));
        assertSwitchLockStillHeld();
        await this.backend.set(this.slotService(input.accountId), QLB_KEYCHAIN_ACCOUNT, input.credential);
      }
      await this.releaseUnreadableSpendForLineageHeldNowhere(input.accountId, fingerprint, [oldCurrent, oldPrevious]);
      // Also covers dropSpend above: both SQLite writes commit with this transaction.
      assertSwitchLockStillHeld();
      const result = this.options.repository.applyAddEffects({
        accountId: input.accountId, fingerprint, email: input.email, alias: input.alias, orgUuid: input.orgUuid,
        configJson: input.configJson, now: this.now(), mode: input.replace ? 'replace' : 'add',
        advancePrevious, credentialUnchanged,
      });
      this.invalidateCache();
      return result;
    })));
  }

  async deleteSlot(accountId: string): Promise<void> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, () => this.options.repository.withWriteTransaction(async (onRollback) => {
      if (!this.options.repository.getSlot(accountId)) throw new Error('Claude slot not found');
      const current = await this.readExistingCredential(accountId);
      const previous = await this.readPreviousCredential(accountId);
      this.invalidateCache();
      onRollback(() => this.restoreCredentialPair(accountId, current, previous, null, null));
      await this.deleteIfPresent(this.slotService(accountId));
      await this.deleteIfPresent(this.previousService(accountId));
      this.options.repository.removeSlotWithGeneration(accountId);
      this.invalidateCache();
    }));
  }

  async stashUnclaimed(
    timestamp: string,
    credential: string,
    consumedFp?: string,
    accountId?: string,
  ): Promise<{ location: 'keychain' | 'file'; path?: string }> {
    this.assertTimestamp(timestamp);
    if (accountId != null) assertSlotId(accountId);
    const record = JSON.stringify({
      credential, ...(consumedFp ? { consumedFp } : {}), ...(accountId ? { accountId } : {}),
    });
    const index: UnclaimedIndexEntry = {
      provider: ANTHROPIC_PROVIDER, accountId: accountId ?? null, stashId: timestamp, consumedFp: consumedFp ?? '',
      location: 'keychain', createdAt: this.now(), pending: process.pid,
    };
    const { pending: _pending, ...completedIndex } = index;
    let reserved = false;
    try {
      await recordStash(this.indexRoot(), index, this.indexOptions());
      reserved = true;
    } catch (error: unknown) {
      if (errno(error) === 'EEXIST') throw new Error('unclaimed credential already exists');
    }
    if (reserved) {
      await this.options.afterStashReservation?.();
      try {
        await this.assertUnclaimedFileAbsent(timestamp);
      } catch {
        await this.discardReservation(index);
        throw new Error('unclaimed credential already exists');
      }
      let keychainUsable = true;
      try {
        await this.assertUnclaimedAbsent(timestamp);
      } catch (error) {
        if (error instanceof Error && /already exists/.test(error.message)) {
          await this.discardReservation(index);
          throw error;
        }
        keychainUsable = false;
      }
      if (keychainUsable) {
        try {
          await this.backend.set(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT, record);
          try { await updateStash(this.indexRoot(), completedIndex, this.indexOptions()); } catch {}
          return { location: 'keychain' };
        } catch {}
      }
    }
    try { await updateStash(this.indexRoot(), { ...index, location: 'file' }, this.indexOptions()); } catch {}
    try {
      await writeStashBody(this.options.stashDir, timestamp, record, this.stashFileOptions());
    } catch (error: unknown) {
      if (errno(error) === 'EEXIST') throw new Error('unclaimed credential already exists');
      throw new Error('unable to persist unclaimed credential');
    }
    try { await updateStash(this.indexRoot(), { ...completedIndex, location: 'file' }, this.indexOptions()); } catch {}
    return { location: 'file', path: this.filePath(timestamp) };
  }

  /** Moves any surviving S36 fallback files into Keychain without exposing their contents. */
  async sweepUnclaimed(): Promise<{ swept: number; retained: number }> {
    let names: string[];
    try { names = await this.files.readdir(this.options.stashDir); } catch { return { swept: 0, retained: 0 }; }
    let swept = 0;
    let retained = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const timestamp = name.slice(0, -'.json'.length);
      try {
        this.assertExistingTimestamp(timestamp);
        const text = await this.files.readFile(join(this.options.stashDir, name), 'utf8');
        const parsed = parseUnclaimed(text);
        // Validate index availability before making a second durable copy.
        const existing = (await listStashes(this.indexRoot(), ANTHROPIC_PROVIDER)).find((entry) => entry.stashId === timestamp);
        let keychainText: string | null = null;
        try {
          keychainText = await this.backend.get(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT);
        } catch (error) {
          if (!missingItem(error)) throw new Error('unable to check unclaimed credential');
        }
        if (keychainText != null && keychainText !== text) {
          this.warn(`unclaimed fallback conflicts with Keychain entry for ${timestamp}`);
          retained += 1;
          continue;
        }
        if (keychainText == null) await this.backend.set(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT, text);
        const updated = {
          provider: ANTHROPIC_PROVIDER, accountId: existing?.accountId ?? parsed.accountId ?? null,
          stashId: timestamp, consumedFp: parsed.consumedFp ?? '', location: 'keychain' as const,
          createdAt: existing?.createdAt ?? this.now(),
        };
        if (existing) await updateStash(this.indexRoot(), updated, this.indexOptions());
        else await recordStash(this.indexRoot(), updated, this.indexOptions());
        await this.files.rm(join(this.options.stashDir, name), { force: true });
        swept += 1;
      } catch {
        retained += 1;
      }
    }
    return { swept, retained };
  }

  /**
   * Adopt a stashed successor only for the account that issued it. Discovery is
   * intentionally fail-closed: an unavailable index cannot safely prove that
   * no successor exists.
   */
  async adoptStashedSuccessor(accountId: string): Promise<ReadClaudeSlot | null> {
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, async () => {
      let adopted: ReadClaudeSlot | null = null;
      let adoptedEntry: UnclaimedIndexEntry | null = null;
      await this.options.repository.withWriteTransaction(async (onRollback) => {
        if (!this.options.repository.getSlot(accountId)) return;
        const current = await this.readExistingCredential(accountId);
        if (current == null) return;
        const currentFingerprint = this.fingerprint(current);
        for (const entry of await this.recoverUnclaimedEntries()) {
          if (entry.accountId != null && entry.accountId !== accountId) continue;
          let record: UnclaimedRecord;
          try {
            record = await this.readUnclaimed(entry.stashId);
          } catch (error) {
            if (error instanceof Error && error.message === 'unclaimed credential not found') {
              // A row created before its body is written is a live reservation,
              // not evidence of loss. Only a known-dead writer may be cleared.
              if (entry.pending != null && this.pendingWriterMayBeAlive(entry.pending)) continue;
              await removeStash(this.indexRoot(), entry, this.indexOptions());
              this.warn(`stash-lost ${entry.stashId} credential-and-file-not-found`);
              continue;
            }
            throw new Error('unclaimed credential unavailable');
          }
          if (record.accountId != null && record.accountId !== accountId) continue;
          // consumedFp is the spent refresh-token lineage. The content hash is
          // strictly the post-POST CAS guard and never an adoption key.
          if (record.consumedFp !== currentFingerprint) continue;
          // A new refresh token proves the current one is spent, so expiry cannot rank this successor.
          const rotated = this.fingerprint(record.credential) !== currentFingerprint;
          if (!rotated && !sameTokenCopyIsNewer(record.credential, current)) {
            await this.deleteUnclaimed(entry.stashId);
            await removeStash(this.indexRoot(), entry, this.indexOptions());
            this.warn(`stash-obsolete ${entry.stashId} not-newer-than-primary`);
            continue;
          }
          await this.writeSlotUnlocked(accountId, record.credential, { cause: 'stash-adopt', evidence: 'lineage' }, onRollback);
          adopted = {
            credential: record.credential,
            fingerprint: this.fingerprint(record.credential),
            contentFingerprint: credentialContentFingerprint(record.credential),
          };
          adoptedEntry = entry;
          break;
        }
      });
      const cleanupEntry = adoptedEntry as UnclaimedIndexEntry | null;
      if (cleanupEntry) {
        try {
          await this.deleteUnclaimed(cleanupEntry.stashId);
          await removeStash(this.indexRoot(), cleanupEntry, this.indexOptions());
        } catch {
          // The durable slot write won; retain the safety copy for a later sweep.
        }
      }
      return adopted;
    });
  }

  /** Restores an S36 record issued from the destination account's lineage, or an unused one proven to be its own once the slot is dead. */
  async restoreUnclaimed(timestamp: string, accountId: string): Promise<RestoreUnclaimedResult> {
    return this.switchLock(() => this.restoreStash(timestamp, accountId, deadSlotAcceptsIdentity));
  }

  /** Read-only: the newest indexed stash that restoreUnclaimed would accept for this account now, or null when none is proven. */
  async restorableUnclaimedStash(accountId: string): Promise<string | null> {
    try {
      assertSlotId(accountId);
      const entries = (await listStashes(this.indexRoot(), ANTHROPIC_PROVIDER))
        .filter((entry) => (entry.accountId == null || entry.accountId === accountId) && isReadableUnclaimedStashId(entry.stashId))
        .sort((a, b) => b.createdAt - a.createdAt || b.stashId.localeCompare(a.stashId));
      for (const entry of entries) {
        try {
          await this.restoreEvidence(entry, await this.readUnclaimed(entry.stashId), accountId, deadSlotAcceptsIdentity);
          return entry.stashId;
        } catch (error) {
          if (!(error instanceof StashRestoreRefused)) throw error;
        }
      }
    } catch { /* a failed read leaves the newest login unknown */ }
    return null;
  }

  async discardUnclaimed(stashId: string, accountId: string): Promise<{ proof: DiscardUnclaimedProof }> {
    this.assertExistingTimestamp(stashId);
    assertSlotId(accountId);
    return this.switchLock(() => this.withSlotWrite(accountId, async () => {
      const proof = await this.options.repository.withWriteTransaction(async () => {
        const obsolete = await this.proveStashObsolete(stashId, accountId);
        // Before commit, so a lost lock rolls back proveStashObsolete's lineage marks.
        assertSwitchLockStillHeld();
        return obsolete;
      });
      try {
        assertSwitchLockStillHeld();
        await this.deleteUnclaimed(stashId);
        assertSwitchLockStillHeld();
        await removeStash(this.indexRoot(), { provider: ANTHROPIC_PROVIDER, stashId }, this.indexOptions());
      } catch (error) {
        // The proof above has committed, so a lost lock here leaves a partial discard.
        throw error instanceof ClaudeSwitchLockLost ? new ClaudeSwitchLockLost(error, true) : error;
      }
      return { proof };
    }));
  }

  private async proveStashObsolete(stashId: string, accountId: string): Promise<DiscardUnclaimedProof> {
    const entry = (await this.recoverUnclaimedEntries()).find((candidate) => candidate.stashId === stashId);
    if (!entry) throw new Error('unclaimed stash not found');
    if (entry.accountId != null && entry.accountId !== accountId) throw new Error('unclaimed stash belongs to a different account');
    const copies = await this.unclaimedCopies(stashId);
    if (copies.length === 0) {
      if (entry.pending != null && this.pendingWriterMayBeAlive(entry.pending)) throw new Error('unclaimed stash is still being written');
      return 'body-gone';
    }
    const records = copies.map((copy) => {
      if (copy.kind === 'unreadable') throw new Error('unclaimed credential unavailable');
      if (copy.record.accountId != null && copy.record.accountId !== accountId) throw new Error('unclaimed stash belongs to a different account');
      return copy.record;
    });
    const slot = this.options.repository.getSlot(accountId);
    if (!slot) throw new Error('Claude slot not found');
    const proofs: DiscardUnclaimedProof[] = [];
    for (const record of records) proofs.push(await this.stashObsolescence(record, entry.createdAt, slot));
    for (const record of records) this.options.repository.markLineage(accountId, this.fingerprint(record.credential), 'stash-discard', this.now());
    return proofs[0]!;
  }

  private async stashObsolescence(record: UnclaimedRecord, createdAt: number, slot: ClaudeSlot): Promise<DiscardUnclaimedProof> {
    if (record.consumedFp && record.consumedFp === slot.fingerprint) {
      throw new Error('unclaimed stash may be the live successor of this slot; use qlb claude restore-unclaimed');
    }
    const fingerprint = this.fingerprint(record.credential);
    if (this.options.repository.lineageExchanged(fingerprint)) return 'spent';
    if (this.options.repository.lineageRejected(slot.accountId, fingerprint)) return 'rejected';
    if (slot.fingerprint === fingerprint) {
      const current = await this.readExistingCredential(slot.accountId);
      if (current != null && this.fingerprint(current) === fingerprint) return 'held';
    }
    if (this.unusedIdentityStash(record, createdAt, slot.accountId)) {
      throw new Error('unclaimed stash may be a working login of this slot; nothing was deleted, and qlb claude restore-unclaimed accepts it once the slot is dead');
    }
    throw new Error('QLB cannot prove this unclaimed stash obsolete; nothing was deleted');
  }

  async newestUnusedIdentityStash(accountId: string): Promise<{ stashId: string; credential: string } | null> {
    assertSlotId(accountId);
    for (const entry of (await this.recoverUnclaimedEntries()).reverse()) {
      if (entry.accountId != null && entry.accountId !== accountId) continue;
      let record: UnclaimedRecord;
      try {
        record = await this.readUnclaimed(entry.stashId);
      } catch (error) {
        if (error instanceof Error && error.message === 'unclaimed credential not found') continue;
        throw new Error('unclaimed credential unavailable');
      }
      if (this.unusedIdentityStash(record, entry.createdAt, accountId)) return { stashId: entry.stashId, credential: record.credential };
    }
    return null;
  }

  /** The caller holds the consume and switch locks. */
  async adoptIdentityStash(stashId: string, accountId: string, deadFp: string): Promise<void> {
    await this.restoreStash(stashId, accountId, async () => {
      const current = await this.readExistingCredential(accountId);
      return current != null && this.fingerprint(current) === deadFp;
    });
  }

  /** Only a switch that proved the owner by profile tags an account without a consumed lineage. */
  private unusedIdentityStash(record: UnclaimedRecord, createdAt: number, accountId: string): boolean {
    return record.accountId === accountId && !record.consumedFp
      && createdAt >= this.options.repository.lastOwnerLoginAt(accountId)
      && buildRefreshRequest(record.credential).kind === 'request'
      && !this.options.repository.lineageUsed(accountId, this.fingerprint(record.credential));
  }

  private async restoreStash(
    timestamp: string,
    accountId: string,
    acceptsIdentity: (slot: ClaudeSlot) => Promise<boolean>,
  ): Promise<RestoreUnclaimedResult> {
    this.assertExistingTimestamp(timestamp);
    assertSlotId(accountId);
    return this.withSlotWrite(accountId, async () => {
      await this.options.repository.withWriteTransaction(async (onRollback) => {
        const entry = (await this.recoverUnclaimedEntries()).find((candidate) => candidate.stashId === timestamp);
        const record = await this.readUnclaimed(timestamp);
        const evidence = await this.restoreEvidence(entry, record, accountId, acceptsIdentity);
        await this.writeSlotUnlocked(accountId, record.credential, { cause: 'stash-adopt', evidence }, onRollback);
      });
      try {
        // The safety copy is only disposable after its slot metadata commit.
        assertSwitchLockStillHeld();
        await this.deleteUnclaimed(timestamp);
        assertSwitchLockStillHeld();
        await removeStash(this.indexRoot(), { provider: ANTHROPIC_PROVIDER, stashId: timestamp }, this.indexOptions());
        return { cleanupPending: false };
      } catch {
        // The restore is durable, but callers must disclose the retained copy.
        return { cleanupPending: true };
      }
    });
  }

  /** The evidence a restore of this stash into this account rests on; throws the refusal otherwise. */
  private async restoreEvidence(
    entry: UnclaimedIndexEntry | undefined,
    record: UnclaimedRecord,
    accountId: string,
    acceptsIdentity: (slot: ClaudeSlot) => Promise<boolean>,
  ): Promise<'lineage' | 'identity'> {
    if (record.accountId != null && record.accountId !== accountId) {
      throw new StashRestoreRefused('unclaimed stash belongs to a different account');
    }
    if (entry?.accountId != null && entry.accountId !== accountId) {
      throw new StashRestoreRefused('unclaimed stash belongs to a different account');
    }
    const slot = this.options.repository.getSlot(accountId);
    if (!slot) throw new StashRestoreRefused('Claude slot not found');
    if (record.consumedFp && record.consumedFp === slot.fingerprint) return 'lineage';
    if (entry && this.unusedIdentityStash(record, entry.createdAt, accountId) && await acceptsIdentity(slot)) return 'identity';
    throw new StashRestoreRefused('unclaimed lineage mismatch');
  }

  private async recoverUnclaimedEntries(): Promise<UnclaimedIndexEntry[]> {
    const entries = new Map<string, UnclaimedIndexEntry>();
    let indexed: UnclaimedIndexEntry[];
    let unlinked: LiveStashWriters;
    try {
      indexed = await listStashes(this.indexRoot(), ANTHROPIC_PROVIDER);
      unlinked = await recoverStashTemps(this.options.stashDir, {
        ...this.stashFileOptions(),
        ownerFinished: (pid) => !this.pendingWriterMayBeAlive(pid),
        isComplete: (text) => parseUnclaimedOrNull(text) !== null,
      });
    } catch {
      throw new Error('unclaimed credential unavailable');
    }
    for (const entry of indexed) entries.set(entry.stashId, entry);
    for (const [stashId, pid] of unlinked) {
      if (!entries.has(stashId)) {
        entries.set(stashId, {
          provider: ANTHROPIC_PROVIDER, accountId: null, stashId, consumedFp: '', location: 'file', createdAt: 0, pending: pid,
        });
      }
    }
    // Only a row-less fallback file that is neither Codex-indexed nor a Codex
    // emergency body is legacy and potentially belongs to any account. A row
    // for another account must never make that account read it.
    let names: string[] = [];
    try { names = await this.files.readdir(this.options.stashDir); } catch (error) {
      if (!missingFile(error)) throw new Error('unclaimed credential unavailable');
    }
    const legacyCandidates: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const stashId = name.slice(0, -'.json'.length);
      try { this.assertExistingTimestamp(stashId); } catch { continue; }
      if (!entries.has(stashId) && !isCodexEmergencyStashId(stashId)) legacyCandidates.push(stashId);
    }
    let codexStashIds = new Set<string>();
    if (legacyCandidates.length > 0) {
      try {
        // Only a Codex row that points at a file here claims that file.
        codexStashIds = new Set((await listStashes(this.indexRoot(), 'openai-codex'))
          .filter((entry) => entry.location === 'file')
          .map((entry) => entry.stashId));
      } catch {
        throw new Error('unclaimed credential unavailable');
      }
    }
    for (const stashId of legacyCandidates) {
      if (!codexStashIds.has(stashId)) {
        entries.set(stashId, {
          provider: ANTHROPIC_PROVIDER, accountId: null, stashId, consumedFp: '', location: 'file', createdAt: 0,
        });
      }
    }
    return [...entries.values()].sort((a, b) => a.createdAt - b.createdAt || a.stashId.localeCompare(b.stashId));
  }

  private pendingWriterMayBeAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    return this.options.isPendingWriterAlive?.(pid) ?? !stashWriterFinished(pid);
  }

  private async discardReservation(index: UnclaimedIndexEntry): Promise<void> {
    try {
      await removeStash(this.indexRoot(), index, this.indexOptions());
    } catch {
      this.warn(`unclaimed stash reservation cleanup failed for ${index.provider} ${index.stashId}`);
    }
  }

  private async assertUnclaimedFileAbsent(timestamp: string): Promise<void> {
    try {
      await this.files.lstat(this.filePath(timestamp));
    } catch (error: unknown) {
      if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('unclaimed credential already exists');
    }
    throw new Error('unclaimed credential already exists');
  }

  private async assertUnclaimedAbsent(timestamp: string): Promise<void> {
    try {
      await this.backend.get(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT);
    } catch (error) {
      if (missingItem(error)) return;
      throw new Error('unable to check unclaimed credential');
    }
    throw new Error('unclaimed credential already exists');
  }

  private indexRoot(): string {
    return this.options.stashDir;
  }

  private indexOptions(): UnclaimedIndexWriteOptions {
    return { platform: this.platform, directorySync: this.directorySync };
  }

  private stashFileOptions(): StashFileOptions {
    return { files: this.files, platform: this.platform, directorySync: this.directorySync };
  }

  private async readExistingCredential(accountId: string): Promise<string | null> {
    try {
      return await this.readWithBackoff(
        () => this.backend.get(this.slotService(accountId), QLB_KEYCHAIN_ACCOUNT),
        true,
      );
    } catch (error) {
      if (missingItem(error)) return null;
      throw error;
    }
  }

  private async readPreviousCredential(accountId: string): Promise<string | null> {
    try { return await this.backend.get(this.previousService(accountId), QLB_KEYCHAIN_ACCOUNT); } catch (error) {
      if (missingItem(error)) return null;
      throw error;
    }
  }

  private async readUnclaimed(timestamp: string): Promise<UnclaimedRecord> {
    let found = false;
    for (const read of this.unclaimedStores(timestamp)) {
      const copy = await read();
      if (copy?.kind === 'record') return copy.record;
      found ||= copy !== null;
    }
    throw new Error(found ? 'unclaimed credential unavailable' : 'unclaimed credential not found');
  }

  private async unclaimedCopies(timestamp: string): Promise<StashCopy[]> {
    const copies: StashCopy[] = [];
    for (const read of this.unclaimedStores(timestamp)) {
      const copy = await read();
      if (copy) copies.push(copy);
    }
    return copies;
  }

  private unclaimedStores(timestamp: string): (() => Promise<StashCopy | null>)[] {
    const store = (read: () => Promise<string>, absent: (error: unknown) => boolean) => async (): Promise<StashCopy | null> => {
      let text: string;
      try { text = await read(); } catch (error) {
        return absent(error) ? null : { kind: 'unreadable' };
      }
      const record = parseUnclaimedOrNull(text);
      return record ? { kind: 'record', record } : { kind: 'unreadable' };
    };
    return [
      store(() => this.backend.get(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT), missingItem),
      store(() => this.files.readFile(this.filePath(timestamp), 'utf8'), missingFile),
    ];
  }

  private async deleteUnclaimed(timestamp: string): Promise<void> {
    try { await this.backend.delete(this.unclaimedService(timestamp), QLB_KEYCHAIN_ACCOUNT); } catch (error) {
      if (!missingItem(error)) throw new Error('unable to remove unclaimed credential');
    }
    await this.files.rm(this.filePath(timestamp), { force: true });
  }

  private async readWithBackoff(read: () => Promise<string>, fresh: boolean): Promise<string> {
    // KeychainReadBackoff is synchronous, while CredentialBackend is async.
    // Probe its state first, then arm it explicitly for a rejected read.
    this.backoff.read(() => undefined, { fresh });
    try {
      return await read();
    } catch (error) {
      // rc 44 is an ordinary absent item, never a disabled Keychain.
      if (!missingItem(error)) {
        try { this.backoff.read(() => { throw error; }, { fresh: true }); } catch { /* rethrow original below */ }
      }
      throw error;
    }
  }

  private async deleteIfPresent(service: string): Promise<void> {
    try { await this.backend.delete(service, QLB_KEYCHAIN_ACCOUNT); } catch (error) {
      if (!missingItem(error)) throw error;
    }
  }

  private async restoreCredentialPair(
    accountId: string,
    current: string | null,
    previous: string | null,
    expectedCurrent: string | null,
    expectedPrevious: string | null,
  ): Promise<void> {
    try {
      // Do not put stale pre-images over a concurrent writer's values. A
      // writer that respects the SQLite lock cannot interleave; this is a
      // second, conservative guard for failed CAS or backend edge cases.
      await this.restoreServiceIfUnchanged(this.slotService(accountId), expectedCurrent, current);
      await this.restoreServiceIfUnchanged(this.previousService(accountId), expectedPrevious, previous);
    } catch { /* Best-effort compensation; preserve the original persistence error. */ }
  }

  private async restoreServiceIfUnchanged(service: string, expected: string | null, replacement: string | null): Promise<void> {
    let actual: string | null;
    try {
      actual = await this.backend.get(service, QLB_KEYCHAIN_ACCOUNT);
    } catch (error) {
      if (!missingItem(error)) throw error;
      actual = null;
    }
    if (actual !== expected) return;
    if (replacement == null) await this.deleteIfPresent(service);
    else await this.backend.set(service, QLB_KEYCHAIN_ACCOUNT, replacement);
  }

  private async withSlotWrite<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.slotWrites.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const own = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => own);
    this.slotWrites.set(accountId, queued);
    await previous;
    try { return await fn(); } finally {
      release();
      if (this.slotWrites.get(accountId) === queued) this.slotWrites.delete(accountId);
    }
  }

  private assertLineageAvailable(accountId: string, fingerprint: string): void {
    const existing = this.options.repository.listSlots().find((slot) =>
      slot.accountId !== accountId && slot.archivedAt == null && slot.fingerprint === fingerprint,
    );
    if (existing) throw new Error(`Claude credential already belongs to slot ${existing.accountId}`);
  }

  private fingerprint(credential: string): string {
    const fingerprint = credentialFingerprint(credential);
    if (!fingerprint) throw new Error('invalid Claude credential');
    return fingerprint;
  }

  private invalidateCache(): void {
    this.cacheEpoch += 1;
    this.cache.clear();
  }

  private slotService(accountId: string): string {
    return qlbKeychainService(ANTHROPIC_PROVIDER, accountId);
  }

  private previousService(accountId: string): string {
    return qlbKeychainService(ANTHROPIC_PROVIDER, `${accountId}:prev`);
  }

  private unclaimedService(timestamp: string): string {
    return qlbKeychainService(ANTHROPIC_PROVIDER, `unclaimed:${timestamp}`);
  }

  private filePath(timestamp: string): string {
    return join(this.options.stashDir, `${timestamp}.json`);
  }

  private assertTimestamp(timestamp: string): void {
    assertNewId(timestamp, 'unclaimed timestamp');
  }

  private assertExistingTimestamp(timestamp: string): void {
    assertExistingId(timestamp, 'unclaimed timestamp');
  }
}
