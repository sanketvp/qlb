import { ClaudeSlots } from '../cc-slots';
import { check } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState } from './lifecycle-phase';

export default check('claude:unclaimed');

const APPLICABLE_PHASES = new Set(['cutover', 'retired']);
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Read-only visibility for retained Claude successor stashes. The index holds
 * metadata only; this check never opens a Keychain item or fallback body. An
 * unavailable or malformed index deliberately blocks S64 retirement.
 */
export async function claudeUnclaimedCheck(
  stashDir: string,
  phase: string,
  now = Date.now(),
  deadLineageByAccount: ReadonlyMap<string, string | null> = new Map(),
  slotHeads: ReadonlyMap<string, string | null> | null = null,
): Promise<HealthCheck> {
  if (phase === 'unknown') {
    return { name: 'claude:unclaimed', level: 'WARN', message: 'lifecycle phase unavailable; unclaimed Claude stashes cannot be evaluated' };
  }
  if (!isLifecycleState(phase)) {
    return { name: 'claude:unclaimed', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  }
  if (!APPLICABLE_PHASES.has(phase)) {
    return { name: 'claude:unclaimed', level: 'N/A', message: `not applicable in phase=${phase}` };
  }

  let entries: Awaited<ReturnType<typeof ClaudeSlots.listUnclaimedStashIndex>>;
  try {
    entries = await ClaudeSlots.listUnclaimedStashIndex(stashDir);
  } catch (error) {
    const message = error instanceof Error && error.message === 'unclaimed index entry is malformed'
      ? 'unclaimed stash index contains malformed metadata'
      : 'unclaimed stash index unavailable';
    return { name: 'claude:unclaimed', level: 'FAIL', message };
  }

  const forDeadSlot = entries.filter((entry) => entry.accountId !== null && deadLineageByAccount.has(entry.accountId)
    && (entry.consumedFp === '' || entry.consumedFp === deadLineageByAccount.get(entry.accountId)));
  // The index has no fingerprint of a stash's own token, so doctor cannot tell whether a discard proof holds.
  // An old stash that restore does not fit is kept without a warning rather than named for a discard that may refuse.
  const kept = (entry: (typeof entries)[number]): boolean => {
    const head = entry.accountId === null ? undefined : slotHeads?.get(entry.accountId);
    return head !== undefined && !forDeadSlot.includes(entry) && !(entry.consumedFp !== '' && entry.consumedFp === head);
  };
  const stale = entries.filter((entry) => entry.createdAt < now - STALE_AFTER_MS);
  const staleToRestore = stale.filter((entry) => !kept(entry));
  const staleKept = stale.filter(kept);
  const restoreCommands = (stashes: typeof entries): string => stashes.map((entry) =>
    `qlb claude restore-unclaimed ${entry.stashId} ${entry.accountId ?? '<slot>'}`).join('; ');
  const warnings: string[] = [];
  if (forDeadSlot.length > 0) warnings.push(`${forDeadSlot.length} unclaimed Claude stash(es) for a dead slot, to restore only while Claude Code is not logged in as that account: ${restoreCommands(forDeadSlot)}`);
  if (staleToRestore.length > 0) warnings.push(`${staleToRestore.length} unclaimed Claude stash(es) older than 30 days: ${restoreCommands(staleToRestore)}`);
  const notes: string[] = [];
  if (staleKept.length > 0) {
    notes.push(`${staleKept.length} unclaimed Claude stash(es) older than 30 days kept, no action needed `
      + `(qlb claude discard-unclaimed <stash> <slot> deletes one only if QLB can prove it obsolete): ${staleKept.map((entry) => `${entry.stashId} ${entry.accountId}`).join(', ')}`);
  }
  if (warnings.length > 0) return { name: 'claude:unclaimed', level: 'WARN', message: [...warnings, ...notes].join('; ') };
  const young = entries.length - stale.length;
  if (young > 0) notes.push(`${young} unclaimed Claude stash(es) younger than 30 days`);
  if (notes.length > 0) return { name: 'claude:unclaimed', level: 'INFO', message: notes.join('; ') };
  return { name: 'claude:unclaimed', level: 'PASS', message: 'no unclaimed Claude stashes' };
}
