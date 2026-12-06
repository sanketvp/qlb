import { openStoreConnection } from '../store';
import { CLAUDE_RELOGIN_FALLBACK } from '../claude-login-expiry';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState } from './lifecycle-phase';

export default check('claude:outgoing-lineage');

const APPLICABLE_PHASES = new Set(['cutting-over', 'cutover', 'retired']);

export function outgoingRefusalCheck(
  name: string,
  phase: string,
  dbPath: string,
  row: { outcome: 'refused' | 'failed'; reason: string },
  messages: { pass: string; warn: (accounts: string[]) => string },
): HealthCheck {
  if (phase === 'unknown') {
    return { name, level: 'WARN', message: 'lifecycle phase unavailable; Claude switch refusals cannot be evaluated' };
  }
  if (!isLifecycleState(phase)) return { name, level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  if (!APPLICABLE_PHASES.has(phase)) return { name, level: 'N/A', message: `not applicable in phase=${phase}` };

  return guardCheck(name, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      const stuck = (db.prepare(`SELECT DISTINCT refused.from_account AS accountId FROM switch_log refused
        JOIN claude_slots slot ON slot.account_id = refused.from_account AND slot.dead = 0 AND slot.archived_at IS NULL
        WHERE refused.provider = 'anthropic' AND refused.outcome = ?
          AND refused.detail IN (?, ?)
          AND (slot.healed_at IS NULL OR slot.healed_at <= refused.ts)
          AND NOT EXISTS (SELECT 1 FROM switch_log later WHERE later.provider = 'anthropic'
            AND later.from_account = refused.from_account AND later.outcome = 'ok' AND later.id > refused.id)
          AND NOT EXISTS (SELECT 1 FROM lineage_log WHERE provider = 'anthropic'
            AND account_id = refused.from_account AND ts > refused.ts AND cause <> 'stash-discard')
        ORDER BY refused.from_account`).all(row.outcome, row.reason, `republish:${row.reason}`) as unknown as { accountId: string }[]).map(({ accountId }) => accountId);
      return stuck.length === 0
        ? { name, level: 'PASS', message: messages.pass }
        : { name, level: 'WARN', message: messages.warn(stuck) };
    } finally {
      db.close();
    }
  });
}

export function replaceCommands(accounts: string[]): string {
  return `${accounts.map((id) => `qlb claude add --replace ${id}`).join('; ')}; ${CLAUDE_RELOGIN_FALLBACK}`;
}

export function claudeOutgoingLineageCheck(dbPath: string, phase: string): HealthCheck {
  return outgoingRefusalCheck('claude:outgoing-lineage', phase, dbPath, { outcome: 'refused', reason: 'outgoing-lineage-unknown' }, {
    pass: 'no Claude account is held by a refused switch with unknown lineage',
    warn: (stuck) => `Claude switch away refused, no recorded lineage orders the slot against the live login: ${stuck.join(', ')}; QLB changes neither until one is recorded; for each, use Claude Code once so it renews its login, logging in again if it asks, then switch again or run ${replaceCommands(stuck)}`,
  });
}
