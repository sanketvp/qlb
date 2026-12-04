import { codexSpendHeldSlots } from '../codex-consume';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

export default check('codex:refresh-hold');

const NAME = 'codex:refresh-hold';
const APPLICABLE_PHASES = new Set(['cutting-over', 'cutover', 'retired']);

export function codexRefreshHoldCheck(dbPath: string, phase: string): HealthCheck {
  return guardCheck(NAME, () => {
    if (phase === 'unknown') {
      return { name: NAME, level: 'WARN', message: 'lifecycle phase unavailable; Codex refresh holds cannot be evaluated' };
    }
    if (!APPLICABLE_PHASES.has(phase)) return { name: NAME, level: 'N/A', message: `not applicable in phase=${phase}` };
    const db = openStoreConnection(dbPath, true);
    try {
      const held = codexSpendHeldSlots(db);
      if (held.length === 0) return { name: NAME, level: 'PASS', message: 'no Codex refresh token is held' };
      return {
        name: NAME, level: 'WARN',
        message: `Codex refresh held: ${held.join(', ')}; each stored refresh token was already sent and may be spent, so QLB will not send it again; qlb codex refresh <id> --force adopts a stored successor if one is waiting, otherwise log in to the account again with qlb codex add --replace <id>`,
      };
    } finally {
      db.close();
    }
  });
}
