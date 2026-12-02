import { claudeSpendHold, type ClaudeSpendHold, type ConfigRow } from '../cc-slots';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState } from './lifecycle-phase';

export default check('claude:refresh-hold');

const NAME = 'claude:refresh-hold';
const APPLICABLE_PHASES = new Set(['cutting-over', 'cutover', 'retired']);

export function claudeRefreshHoldCheck(dbPath: string, phase: string): HealthCheck {
  if (phase === 'unknown') {
    return { name: NAME, level: 'WARN', message: 'lifecycle phase unavailable; Claude refresh holds cannot be evaluated' };
  }
  if (!isLifecycleState(phase)) return { name: NAME, level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  if (!APPLICABLE_PHASES.has(phase)) return { name: NAME, level: 'N/A', message: `not applicable in phase=${phase}` };

  return guardCheck(NAME, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      const slots = db.prepare(`SELECT account_id AS accountId, fingerprint FROM claude_slots
        WHERE dead = 0 AND archived_at IS NULL ORDER BY account_id`).all() as unknown as { accountId: string; fingerprint: string | null }[];
      const row = db.prepare('SELECT value FROM config WHERE key = ?');
      const holds = slots.map((slot) => ({ accountId: slot.accountId, hold: claudeSpendHold(slot, (key) => row.get(key) as ConfigRow) }));
      const named = (hold: ClaudeSpendHold): string[] => holds.filter((entry) => entry.hold === hold).map(({ accountId }) => accountId);
      const unreadable = named('unreadable');
      const held = named('held');
      if (unreadable.length > 0) {
        const alsoHeld = held.length > 0 ? `; also held: ${held.join(', ')}` : '';
        return {
          name: NAME, level: 'FAIL',
          message: `Claude refresh spend record unreadable: ${unreadable.join(', ')}; QLB sends no refresh token for these accounts; log in to each again and run qlb claude add --replace <id>${alsoHeld}`,
        };
      }
      if (held.length === 0) return { name: NAME, level: 'PASS', message: 'no Claude refresh token is held' };
      return {
        name: NAME, level: 'WARN',
        message: `Claude refresh held: ${held.join(', ')}; each stored refresh token was sent with no known answer, so QLB will not send it again; log in to the account again, or wait for a stored successor`,
      };
    } finally {
      db.close();
    }
  });
}
