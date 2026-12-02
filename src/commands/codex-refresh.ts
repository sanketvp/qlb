import { DatabaseSync } from 'node:sqlite';
import {
  consumeCodexSlot,
  withCodexConsumeThenSwitchLocks,
  hasCodexSlotIdentity,
  type CodexConsumeResult,
  type CodexRefreshResponse,
} from '../codex-consume';
import { codexIdentity, type CodexAuthDocument } from '../codex-auth';
import { codexRepairHint, readCodexSlotRow } from '../codex-repair';
import { isCredentialNotFound } from '../credential-backends';
import { codexL13ReceiptAt } from '../codex-l13-receipt';
import { codexIdentityParts, list, readCodexSwitchHistory, renewers } from '../codex-sessions';
import { CodexSlots, isMalformedCodexSlot } from '../codex-slots';
import { codexRecoveryFenceState } from '../codex-switch';
import { codexSwitchJournalDir } from '../codex-switch-journal';
import { ClaudeCodeLockTimeout } from '../cc-locks';
import { platformKeychain } from '../keychain';
import { openStore, openStoreConnection, type Store } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

interface Parsed {
  accountId: string;
  force: boolean;
  c9: boolean;
  json: boolean;
}

interface CommandConsumeInput {
  accountId: string;
  force: boolean;
  allowHeld: boolean;
  c9: boolean;
}

export interface CodexRefreshCommandDeps {
  getConfig: (key: string) => string | null;
  consume: (input: CommandConsumeInput) => Promise<CodexConsumeResult>;
  /** Test seam for the active-login guard; production reads it under the locks. */
  isActive?: (accountId: string) => boolean;
  write?: (line: string) => void;
  error?: (line: string) => void;
}

function parse(args: string[]): Parsed | null {
  if (args.length < 2 || args.length > 4) return null;
  const [accountId, ...flags] = args;
  if (!accountId || !flags.includes('--force') || new Set(flags).size !== flags.length
    || flags.some((flag) => flag !== '--force' && flag !== '--c9' && flag !== '--json')) return null;
  return { accountId, force: true, c9: flags.includes('--c9'), json: flags.includes('--json') };
}

/** S47 permits its holder bypass only for the outstanding, recorded C9 proof. */
function c9Allowed(
  getConfig: (key: string) => string | null,
  accountId: string,
  isActive: (accountId: string) => boolean,
): boolean {
  const aJwtExp = getConfig('codex.l13.aJwtExp');
  const messageAfterExpAt = getConfig('codex.l13.messageAfterExpAt');
  const aSlot = getConfig('codex.l13.aSlot');
  const piServedFp = getConfig('codex.l13.piServedFp');
  const bSlot = getConfig('codex.l13.bSlot');
  return aJwtExp !== null && aJwtExp.length > 0
    && codexL13ReceiptAt(getConfig('codex.l13VerifiedAt')) === null
    && getConfig('codex.l13.aForcedRefresh') === null
    && aSlot === accountId
    && messageAfterExpAt !== null && Number(messageAfterExpAt) > Number(aJwtExp)
    && piServedFp !== null && piServedFp.length > 0
    && bSlot !== null && bSlot.length > 0 && isActive(bSlot);
}

/** Testable command boundary; output deliberately contains no credential material. */
export async function runCodexRefreshCommand(args: string[], deps: CodexRefreshCommandDeps): Promise<number> {
  const parsed = parse(args);
  const write = deps.write ?? console.log;
  const error = deps.error ?? console.error;
  if (!parsed) {
    error('usage: qlb codex refresh <slot-id> --force [--c9] [--json]');
    return 2;
  }
  if (deps.isActive?.(parsed.accountId)) {
    error('codex refresh refused: active-slot');
    return 3;
  }
  if (parsed.c9 && !c9Allowed(deps.getConfig, parsed.accountId, deps.isActive ?? (() => false))) {
    error('codex refresh refused: c9-unavailable');
    return 3;
  }

  const result = await deps.consume({
    accountId: parsed.accountId,
    force: parsed.force,
    allowHeld: parsed.c9,
    c9: parsed.c9,
  });
  const output = { accountId: parsed.accountId, status: result.status };
  write(parsed.json ? JSON.stringify(output) : `${parsed.accountId}: ${result.status}`);
  if (result.status === 'switch-in-flight') {
    error(result.message ?? 'codex refresh refused: switch-in-flight');
    return 3;
  }
  if (result.status === 'slot-removed' && result.message) {
    error(result.message);
    return 3;
  }
  if (result.status === 'stop-latched') {
    // No request was sent. Not retried: only an owner clear lifts the latch.
    const why = result.latchCheck === 'unknown' ? ' (latch state unknown)' : result.latchCheck === 'check-failed' ? ' (latch check failed; retry)' : '';
    error(`codex refresh refused: codex-stop-latched${why}; see qlb codex stage report`);
    return 3;
  }
  if (result.stashId) error(`codex refresh successor stash: ${result.stashId}`);
  if (result.status === 'successor-unpersisted') {
    error('codex refresh failed: successor-unpersisted');
  }
  if (result.status === 'c9-unavailable' || result.status === 'active-slot') return 3;
  // S47's receipt exists only after the forced POST committed with its metadata.
  if (parsed.c9) return result.status === 'refreshed' ? 0 : 1;
  return result.status === 'refreshed' || result.status === 'fresh' || result.status === 'codex-won-inactive' ? 0 : 1;
}


async function sendRefresh(request: { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }): Promise<CodexRefreshResponse> {
  const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body });
  return { status: response.status, body: await response.text() };
}

function activeCodexSlot(store: Store): string | null {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare("SELECT account_id FROM active_login WHERE provider = 'openai-codex'").get() as { account_id?: string | null } | undefined;
    return typeof row?.account_id === 'string' ? row.account_id : null;
  } finally {
    db.close();
  }
}

function slotRecorded(dbPath: string, accountId: string): boolean {
  const db = openStoreConnection(dbPath, true);
  try {
    return readCodexSlotRow(db, accountId) !== undefined;
  } finally {
    db.close();
  }
}

export function readRefreshSnapshot(
  slots: Pick<CodexSlots, 'readSlot'>,
  accountId: string,
  recorded: boolean,
): { ok: true; document: CodexAuthDocument } | { ok: false; result: CodexConsumeResult } {
  const removed = (state: 'missing' | 'malformed') => ({ ok: false as const,
    result: recorded ? { status: 'slot-removed' as const, message: codexRepairHint(accountId, state) } : { status: 'slot-removed' as const } });
  let document: CodexAuthDocument;
  try {
    document = slots.readSlot(accountId, { fresh: true }).document;
  } catch (error) {
    if (isCredentialNotFound(error)) return removed('missing');
    if (isMalformedCodexSlot(error)) return removed('malformed');
    return { ok: false, result: { status: 'transient' } };
  }
  return hasCodexSlotIdentity(document, accountId) ? { ok: true, document } : removed('malformed');
}

async function execute(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parse(args);
  if (!parsed) return runCodexRefreshCommand(args, {
    getConfig: () => null,
    consume: async () => ({ status: 'transient' }),
    write: ctx.stdout,
    error: ctx.stderr,
  });

  const store = openStore(ctx.config.dbPath);
  try {
    const slots = new CodexSlots({ keychain: platformKeychain });
    // Await here: `finally` closes the store, and the locked consume below still uses it.
    return await runCodexRefreshCommand(args, {
      getConfig: store.getConfig.bind(store),
      isActive: (accountId) => activeCodexSlot(store) === accountId,
      write: ctx.stdout,
      error: ctx.stderr,
      consume: async ({ accountId, force, allowHeld, c9 }) => {
        return consumeUnderCodexLocks(store.dbPath, accountId, async (assertHeld) => {
          // Re-check every mutable receipt and active state after lock acquisition.
          if (activeCodexSlot(store) === accountId) return { status: 'active-slot' as const };
          if (c9 && !c9Allowed(store.getConfig.bind(store), accountId, (id) => activeCodexSlot(store) === id)) {
            return { status: 'c9-unavailable' as const };
          }
          const recoveryFence = codexRecoveryFenceState(codexSwitchJournalDir({ env: ctx.env }), store);
          const read = readRefreshSnapshot(slots, accountId, slotRecorded(store.dbPath, accountId));
          if (!read.ok) return read.result;
          const snapshot = read.document;
          const result = await consumeCodexSlot({
            accountId, snapshot, trigger: 'force', force, allowHeld, slots, store, transport: sendRefresh,
            inFlightSlots: recoveryFence.state === 'fenced' ? recoveryFence.accounts : undefined,
            assertHeld,
            holders: async (document) => {
              const identity = codexIdentity(document);
              if (!identity) throw new Error('Codex slot identity is invalid');
              const prior = readCodexSwitchHistory(store.dbPath, {
                journalDir: codexSwitchJournalDir({ env: ctx.env }),
              });
              return renewers(
                codexIdentityParts(identity),
                await list(), prior.rows, prior.observations,
              );
            },
          });
          return result.status === 'switch-in-flight' && recoveryFence.state === 'fenced'
            ? { ...result, message: recoveryFence.message }
            : result;
        });
      },
    });
  } finally {
    store.close();
  }
}

/**
 * C6 and C10 share the switch lock for every read/CAS/write; the consume lock
 * additionally ensures only one process can spend a slot. `run` receives the
 * C6-3 authority fence over both owner tokens.
 */
export async function consumeUnderCodexLocks<T extends { status: string }>(
  dbPath: string,
  accountId: string,
  run: (assertHeld: () => void) => Promise<T>,
): Promise<T | { status: 'busy' }> {
  let outcome: T | undefined;
  try {
    return await withCodexConsumeThenSwitchLocks(dbPath, accountId, async (heldConsume, heldSwitch) => {
      outcome = await run(() => { heldConsume.assertNotCompromised(); heldSwitch.assertNotCompromised(); });
      return outcome;
    });
  } catch (error) {
    // `busy` means no consume work ran. Do not hide a post-POST
    // persistence failure behind lock contention.
    if (error instanceof ClaudeCodeLockTimeout) return { status: 'busy' };
    // The lock wrapper rethrows its compromise after the callback. An issued
    // successor's fate (its emergency stash, or its loss) must still reach the
    // operator instead of a generic "retry".
    if (outcome?.status === 'stashed-lock-lost' || outcome?.status === 'successor-unpersisted') return outcome;
    throw error;
  }
}

const command: CommandDefinition = { name: 'codex refresh', execute };
export default command;
