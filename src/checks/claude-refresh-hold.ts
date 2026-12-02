import { claudeSpendKey, parseClaudeSpendRecord } from '../cc-slots';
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
        WHERE dead = 0 AND archived_at IS NULL`).all() as unknown as { accountId: string; fingerprint: string | null }[];
      const spend = db.prepare('SELECT value FROM config WHERE key = ?');
      const held = slots.filter(({ accountId, fingerprint }) => fingerprint !== null
        && parseClaudeSpendRecord((spend.get(claudeSpendKey(accountId)) as { value?: unknown } | undefined)?.value)?.fp === fingerprint)
        .map(({ accountId }) => accountId)
        .sort();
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
