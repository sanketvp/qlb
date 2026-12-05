import { SqliteClaudeSlotRepository, type ClaudeSlot } from '../src/cc-slots';
import type { Store } from '../src/store';

/**
 * Two live Claude slots, `active` and `next`, with readings fresh at `now`, so `qlb auto drill-begin`'s failover
 * forecast passes: an injected failover reaches `next` and the breaker drill reaches `breaker`.
 */
export function seedDrillFailoverReady(store: Store, now: number): void {
  store.setActiveLogin('anthropic', 'active', 'fixture', now);
  const repository = SqliteClaudeSlotRepository.open(store.dbPath);
  try {
    for (const [accountId, slotNum] of [['active', 1], ['next', 2]] as const) {
      repository.createSlot({ accountId, slotNum, email: null, alias: null, orgUuid: null,
        configJson: JSON.stringify({ oauthAccount: { accountUuid: accountId } }), fingerprint: null,
        prevFingerprint: null, threshold: null, dead: false, deadReason: null, deadAt: null, healedAt: null,
        addedAt: now, lastActiveAt: null, source: 'fixture', archivedAt: null } satisfies ClaudeSlot);
    }
  } finally { repository.close(); }
  freshDrillReadings(store, now);
}

/**
 * Readings a second old at `now`, as the agent's polls would leave them: the agent compares in whole seconds, and each
 * poll plans the next one, so no account is due and an injected tick polls only the active account.
 */
export function freshDrillReadings(store: Store, now: number): void {
  for (const [accountId, usedPct] of [['active', 20], ['next', 10]] as const) {
    store.upsertSnapshot(accountId, '5h', { usedPct, fetchedAt: now - 1_000, source: 'provider-poll', confidence: 'authoritative' });
    store.writeUsagePollPlans('anthropic', { [accountId]: { nextDueAt: Math.floor(now / 1000) + 600, pollIntervalS: 600 } });
  }
}
