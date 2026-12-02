import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState } from './lifecycle-phase';

export default check('claude:outgoing-lineage');

const NAME = 'claude:outgoing-lineage';
const APPLICABLE_PHASES = new Set(['cutting-over', 'cutover', 'retired']);

export function claudeOutgoingLineageCheck(dbPath: string, phase: string): HealthCheck {
  if (phase === 'unknown') {
    return { name: NAME, level: 'WARN', message: 'lifecycle phase unavailable; Claude switch refusals cannot be evaluated' };
  }
  if (!isLifecycleState(phase)) return { name: NAME, level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  if (!APPLICABLE_PHASES.has(phase)) return { name: NAME, level: 'N/A', message: `not applicable in phase=${phase}` };

  return guardCheck(NAME, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      const stuck = (db.prepare(`SELECT DISTINCT refused.from_account AS accountId FROM switch_log refused
        JOIN claude_slots slot ON slot.account_id = refused.from_account AND slot.dead = 0 AND slot.archived_at IS NULL
        WHERE refused.provider = 'anthropic' AND refused.outcome = 'refused'
          AND refused.detail IN ('outgoing-lineage-unknown', 'republish:outgoing-lineage-unknown')
          AND (slot.healed_at IS NULL OR slot.healed_at <= refused.ts)
          AND NOT EXISTS (SELECT 1 FROM switch_log later WHERE later.provider = 'anthropic'
            AND later.from_account = refused.from_account AND later.outcome = 'ok' AND later.id > refused.id)
          AND NOT EXISTS (SELECT 1 FROM lineage_log WHERE provider = 'anthropic'
            AND account_id = refused.from_account AND ts > refused.ts)
        ORDER BY refused.from_account`).all() as unknown as { accountId: string }[]).map(({ accountId }) => accountId);
      if (stuck.length === 0) return { name: NAME, level: 'PASS', message: 'no Claude account is held by a refused switch with unknown lineage' };
      return {
        name: NAME, level: 'WARN',
        message: `Claude switch away refused, no recorded lineage orders the slot against the live login: ${stuck.join(', ')}; QLB changes neither until one is recorded; for each, use Claude Code once so it renews its login, logging in again if it asks, then switch again or run ${stuck.map((id) => `qlb claude add --replace ${id}`).join('; ')}`,
      };
    } finally {
      db.close();
    }
  });
}
