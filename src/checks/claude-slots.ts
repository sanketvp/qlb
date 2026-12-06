import { CLAUDE_RELOGIN_FALLBACK } from '../claude-login-expiry';
import { openStoreConnection } from '../store';
import { isLifecycleState, LIFECYCLE_STATES } from './lifecycle-phase';
import { check, guardCheck } from './_check';

export default check('claude:slots');

export type HealthCheckLevel = 'PASS' | 'WARN' | 'FAIL' | 'INFO' | 'N/A';
export interface HealthCheck {
  name: string;
  level: HealthCheckLevel;
  message: string;
  /** A stable name for this WARN or FAIL outcome, for allow-lists that must not match on message text. */
  code?: string;
  detail?: unknown;
}

const SLOT_APPLICABLE_PHASES = new Set<string>(LIFECYCLE_STATES.filter((phase) => (
  phase === 'cutting-over' || phase === 'cutover' || phase === 'retired'
)));

export const CLAUDE_RELOGIN = `log in to Claude Code as each account and run qlb claude add --replace <id>; ${CLAUDE_RELOGIN_FALLBACK}`;

export interface DeadClaudeSlot {
  accountId: string;
  reason: string | null;
  fingerprint: string | null;
}

export function deadClaudeSlots(dbPath: string): DeadClaudeSlot[] {
  const db = openStoreConnection(dbPath, true);
  try {
    return (db.prepare(`
      SELECT account_id AS accountId, dead_reason AS reason, fingerprint
      FROM claude_slots WHERE dead = 1 AND archived_at IS NULL ORDER BY account_id
    `).all() as unknown as DeadClaudeSlot[]);
  } finally {
    db.close();
  }
}

export function claudeSlotHeads(dbPath: string): Map<string, string | null> {
  const db = openStoreConnection(dbPath, true);
  try {
    const rows = db.prepare('SELECT account_id AS accountId, fingerprint FROM claude_slots WHERE archived_at IS NULL')
      .all() as unknown as Array<{ accountId: string; fingerprint: string | null }>;
    return new Map(rows.map(({ accountId, fingerprint }) => [accountId, fingerprint]));
  } finally {
    db.close();
  }
}

function phaseGatedRow(phase: string): HealthCheck | undefined {
  if (!isLifecycleState(phase)) return { name: 'claude:slots', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  if (SLOT_APPLICABLE_PHASES.has(phase)) return undefined;
  return { name: 'claude:slots', level: 'N/A', message: `not applicable in phase=${phase}` };
}

export function claudeSlotsCheck(dbPath: string, phase: string): HealthCheck {
  if (phase === 'unknown') {
    return { name: 'claude:slots', level: 'WARN', message: 'lifecycle phase unavailable; Claude slots cannot be evaluated' };
  }
  const gated = phaseGatedRow(phase);
  // A dead slot needs the owner in every phase, so it fails before the phase gate;
  // a store too old to answer keeps the row the gate gave before.
  return guardCheck('claude:slots', () => {
    const dead = deadClaudeSlots(dbPath).map(({ accountId, reason }) => ({ accountId, reason }));
    if (dead.length > 0) {
      const ids = dead.map(({ accountId }) => accountId).join(', ');
      return { name: 'claude:slots', level: 'FAIL', message: `${dead.length} dead Claude slot(s) require re-login: ${ids}; ${CLAUDE_RELOGIN}`, detail: dead };
    }
    return gated ?? { name: 'claude:slots', level: 'PASS', message: 'no dead Claude slots' };
  }, () => gated);
}
