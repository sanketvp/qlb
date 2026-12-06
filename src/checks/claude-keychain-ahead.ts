import { claudeKeychainAhead, type ClaudeSpendOf, type ConfigRow } from '../cc-slots';
import { isCredentialNotFound } from '../credential-backends';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../keychain';
import { redactError } from '../redact';
import { openStoreConnection, type LineageTransitionRow, type SlotLineageRow } from '../store';
import { check, guardCheck } from './_check';
import { CLAUDE_RELOGIN, type HealthCheck } from './claude-slots';

export default check('claude:keychain-ahead');

const NAME = 'claude:keychain-ahead';

const SPEND_NOTE: Record<ClaudeSpendOf, string> = {
  rejected: 'Anthropic rejected its refresh token',
  held: 'its refresh token was sent with no known answer',
  unreadable: 'its spend record cannot be read',
  none: 'QLB has not sent its refresh token',
};

interface SlotRow extends SlotLineageRow {
  accountId: string;
}

/** Reads each live slot's item through `keychain`, which doctor shares with claude:login-expiry so no item is read twice. */
export function claudeKeychainAheadCheck(dbPath: string, keychain: Pick<KeychainBackend, 'getSync'>): HealthCheck {
  return guardCheck(NAME, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      const slots = db.prepare(`SELECT account_id AS accountId, fingerprint, prev_fingerprint FROM claude_slots
        WHERE dead = 0 AND archived_at IS NULL ORDER BY account_id`).all() as unknown as SlotRow[];
      const transitions = db.prepare(`SELECT from_fp, to_fp FROM lineage_log
        WHERE provider = 'anthropic' AND account_id = ? ORDER BY id ASC`);
      const lineage = {
        listLineageTransitions: (_provider: string, accountId: string) => transitions.all(accountId) as unknown as LineageTransitionRow[],
        getSlotLineage: (_provider: string, accountId: string) => slots.find((slot) => slot.accountId === accountId) ?? null,
      };
      const config = db.prepare('SELECT value FROM config WHERE key = ?');
      const ahead: Array<{ accountId: string; spend: ClaudeSpendOf }> = [];
      const unreadable: string[] = [];
      for (const slot of slots) {
        let item: string;
        try {
          item = keychain.getSync(qlbKeychainService('anthropic', slot.accountId), QLB_KEYCHAIN_ACCOUNT);
        } catch (error) {
          if (!isCredentialNotFound(error)) unreadable.push(slot.accountId);
          continue;
        }
        if (item === '') {
          unreadable.push(slot.accountId);
          continue;
        }
        const spend = claudeKeychainAhead(lineage, slot, item, (key) => config.get(key) as ConfigRow);
        if (spend !== null) ahead.push({ accountId: slot.accountId, spend });
      }
      const message = [
        ahead.length > 0 && `Claude slot Keychain item is ahead of its database row, so QLB cannot mark the slot dead: ${ahead.map(({ accountId, spend }) => `${accountId} (${SPEND_NOTE[spend]})`).join(', ')}; ${CLAUDE_RELOGIN}`,
        unreadable.length > 0 && `Claude slot Keychain item unreadable, so it cannot be compared with its row: ${unreadable.join(', ')}`,
      ].filter((part): part is string => Boolean(part)).join('; ');
      if (message === '') return { name: NAME, level: 'PASS', message: 'no Claude slot Keychain item is ahead of its database row' };
      const level = ahead.some(({ spend }) => spend === 'rejected') ? 'FAIL' : 'WARN';
      return { name: NAME, level, message, ...(ahead.length > 0 ? { detail: ahead } : {}) };
    } finally {
      db.close();
    }
  }, (error) => ({
    name: NAME, level: 'WARN',
    message: `Claude slot Keychain items cannot be compared with their rows: ${redactError(error, [])}`,
  }));
}
