import type { DatabaseSync } from 'node:sqlite';
import { rethrowPinRefusal } from './credential-pin';

import { codexFingerprint, codexIdentity, parseCodexAuth, type CodexAuthStableResult } from './codex-auth';
import { codexSpendHeld } from './codex-consume';
import { isCredentialNotFound } from './credential-backends';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from './keychain';
import { openStoreConnection } from './store';

const PROVIDER = 'openai-codex';

export type CodexSlotItemState = 'no-slot' | 'missing' | 'malformed' | 'unreadable' | 'present' | 'diverged';

export type CodexSlotItemRead =
  | { kind: 'value'; text: string }
  | { kind: 'not-found' }
  | { kind: 'error' };

/** A `codex_slots` row that is not archived. */
export type CodexSlotRow = { fingerprint: string | null };

export type CodexRepairRefusal =
  | 'slot-not-found' | 'slot-present' | 'slot-diverged' | 'slot-unreadable' | 'live-not-slot' | 'live-superseded' | 'slot-changed';

export type CodexRepairResult = { ok: true } | { ok: false; refusal: CodexRepairRefusal };

export type CodexRepairCheckpoint = 'recheck' | 'commit' | 'set';

const STATE_REFUSALS: Record<Exclude<CodexSlotItemState, 'missing' | 'malformed'>, CodexRepairRefusal> = {
  'no-slot': 'slot-not-found',
  present: 'slot-present',
  diverged: 'slot-diverged',
  unreadable: 'slot-unreadable',
};

type SlotKeychain = Pick<KeychainBackend, 'getSync'>;

export function readCodexSlotItem(keychain: SlotKeychain, slotId: string): CodexSlotItemRead {
  try {
    return { kind: 'value', text: keychain.getSync(qlbKeychainService(PROVIDER, slotId), QLB_KEYCHAIN_ACCOUNT) };
  } catch (error) {
    rethrowPinRefusal(error);
    return isCredentialNotFound(error) ? { kind: 'not-found' } : { kind: 'error' };
  }
}

export function classifyCodexSlotItem(
  slotId: string,
  row: CodexSlotRow | undefined,
  read: CodexSlotItemRead,
): CodexSlotItemState {
  if (row === undefined) return 'no-slot';
  if (read.kind === 'not-found') return 'missing';
  if (read.kind === 'error') return 'unreadable';
  const parsed = parseCodexAuth(read.text);
  if (!parsed.ok || codexIdentity(parsed.doc) !== slotId) return 'malformed';
  return codexFingerprint(parsed.doc) === row.fingerprint ? 'present' : 'diverged';
}

export function readCodexSlotRow(db: DatabaseSync, slotId: string): CodexSlotRow | undefined {
  return db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ? AND archived_at IS NULL')
    .get(slotId) as CodexSlotRow | undefined;
}

/**
 * SAN-322. The store proves QLB moved past `fingerprint`, which is not the
 * head: this slot's lineage records it (every ancestor of the head, a spent
 * token or replaced head an earlier restore cut off from it), the row's
 * `:prev` names it, or its send is still held. A fresh `codex login` is never
 * recorded, so it is not superseded.
 */
export function codexLoginSuperseded(db: DatabaseSync, slotId: string, fingerprint: string): boolean {
  const recorded = db.prepare(`SELECT 1 FROM lineage_log WHERE provider = ? AND account_id = ? AND ? IN (from_fp, to_fp)
    UNION ALL SELECT 1 FROM codex_slots WHERE account_id = ? AND prev_fingerprint = ? AND archived_at IS NULL
    LIMIT 1`).get(PROVIDER, slotId, fingerprint, slotId, fingerprint);
  if (recorded !== undefined) return true;
  const spend = db.prepare('SELECT 1 FROM config WHERE key = ?');
  return codexSpendHeld((key) => spend.get(key), slotId, fingerprint);
}

export function codexRepairHint(slotId: string, state: 'missing' | 'malformed'): string {
  return `managed slot ${slotId} Keychain item is ${state}; run qlb codex repair ${slotId} while Codex is logged in as that account`;
}

function isRepairableCodexSlotItem(state: CodexSlotItemState): state is 'missing' | 'malformed' {
  return state === 'missing' || state === 'malformed';
}

export function codexSlotRepairHint(db: DatabaseSync, keychain: SlotKeychain, slotId: string): string | null {
  const state = classifyCodexSlotItem(slotId, readCodexSlotRow(db, slotId), readCodexSlotItem(keychain, slotId));
  return isRepairableCodexSlotItem(state) ? codexRepairHint(slotId, state) : null;
}

export interface CodexRepairDeps {
  dbPath: string;
  keychain: Pick<KeychainBackend, 'getSync' | 'setSync'>;
  readLive: () => Promise<CodexAuthStableResult>;
  withLocks: <T>(slotId: string, fn: (assertHeld: () => void) => Promise<T>) => Promise<T>;
  now: () => number;
  checkpoint?: (point: CodexRepairCheckpoint) => void;
}

function sameRead(a: CodexSlotItemRead, b: CodexSlotItemRead): boolean {
  if (a.kind === 'value' && b.kind === 'value') return a.text === b.text;
  return a.kind === 'not-found' && b.kind === 'not-found';
}

/**
 * Restores a missing or malformed managed-slot item from the native login of
 * the same account. The rows commit before the Keychain write, so any crash
 * leaves the item repairable or equal to the head (proofs/codex-slot-repair).
 */
export async function repairCodexSlot(slotId: string, deps: CodexRepairDeps): Promise<CodexRepairResult> {
  const refused = (refusal: CodexRepairRefusal): CodexRepairResult => ({ ok: false, refusal });
  return deps.withLocks(slotId, async (assertHeld) => {
    const live = await deps.readLive();
    const db = openStoreConnection(deps.dbPath);
    let restored: string;
    try {
      const row = readCodexSlotRow(db, slotId);
      const read = readCodexSlotItem(deps.keychain, slotId);
      const state = classifyCodexSlotItem(slotId, row, read);
      if (!isRepairableCodexSlotItem(state)) return refused(STATE_REFUSALS[state]);
      if (live.status !== 'ok' || codexIdentity(live.doc) !== slotId) return refused('live-not-slot');
      const head = row?.fingerprint;
      const liveFp = codexFingerprint(live.doc);
      restored = JSON.stringify(live.doc);

      deps.checkpoint?.('recheck');
      db.exec('BEGIN IMMEDIATE');
      try {
        if (readCodexSlotRow(db, slotId)?.fingerprint !== head
          || !sameRead(read, readCodexSlotItem(deps.keychain, slotId))) {
          db.exec('ROLLBACK');
          return refused('slot-changed');
        }
        if (liveFp !== head) {
          if (codexLoginSuperseded(db, slotId, liveFp)) {
            db.exec('ROLLBACK');
            return refused('live-superseded');
          }
          db.prepare(`UPDATE codex_slots SET fingerprint = ?, prev_fingerprint = NULL, last_refresh = ?,
            dead = 0, dead_reason = NULL, dead_at = NULL, healed_at = NULL, pending_adopt = 0 WHERE account_id = ?`)
            .run(liveFp, live.doc.last_refresh ?? null, slotId);
        }
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, ?, ?, NULL, ?, 'slot-restore', 'qlb-cli', 'repair')`).run(deps.now(), PROVIDER, slotId, liveFp);
        deps.checkpoint?.('commit');
        assertHeld();
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } finally {
      db.close();
    }
    deps.checkpoint?.('set');
    assertHeld();
    deps.keychain.setSync(qlbKeychainService(PROVIDER, slotId), QLB_KEYCHAIN_ACCOUNT, restored);
    return { ok: true };
  });
}
