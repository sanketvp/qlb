import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { productionTryAcquireLock } from './cswap-agent';
import {
  CswapUndoSequenceError,
  refuseConflict,
  sameCswapAccount,
  type CswapArtifactState,
  type ExecuteHandBackDependencies,
  type QlbAddArtifacts,
  type QlbAddTarget,
} from './cswap-undo';
import { atomicWriteText } from './fsutil';

type CswapSequence = Record<string, unknown> & { accounts: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSequence(sequencePath: string): CswapSequence {
  if (!existsSync(sequencePath)) throw new CswapUndoSequenceError('missing');
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(sequencePath, 'utf8')); } catch { throw new CswapUndoSequenceError('malformed'); }
  if (!isRecord(parsed) || !isRecord(parsed.accounts)) throw new CswapUndoSequenceError('malformed');
  return parsed as CswapSequence;
}

function requireAccount(sequence: CswapSequence, accountNumber: number): void {
  if (!(String(accountNumber) in sequence.accounts)) throw new CswapUndoSequenceError('malformed');
}

/** C-swap's own add indexes `sequence` and sorts it as integers, so a member write needs exactly that. */
function memberNumbers(sequence: CswapSequence): number[] {
  const numbers = sequence.sequence;
  if (!Array.isArray(numbers) || !numbers.every(Number.isSafeInteger)) throw new CswapUndoSequenceError('malformed');
  return numbers as number[];
}

async function updateSequence(sequencePath: string, update: (current: CswapSequence) => CswapSequence | null): Promise<void> {
  const release = await productionTryAcquireLock(join(dirname(sequencePath), '.lock'));
  if (release === null) throw new Error('C-swap sequence lock is held');
  try {
    const next = update(readSequence(sequencePath));
    if (next !== null) atomicWriteText(sequencePath, `${JSON.stringify(next)}\n`);
  } finally { await release(); }
}

export function cswapValidateActiveSequence(sequencePath: string): ExecuteHandBackDependencies['validateActiveSequence'] {
  return async (accountNumber, options) => {
    if (accountNumber === null) return;
    const sequence = readSequence(sequencePath);
    if (!options?.memberPlanned) requireAccount(sequence, accountNumber);
  };
}

export function cswapSetActiveAccountNumber(sequencePath: string): ExecuteHandBackDependencies['setActiveAccountNumber'] {
  return async (accountNumber, expected) => {
    if (accountNumber === null) return;
    requireAccount(readSequence(sequencePath), accountNumber);
    await updateSequence(sequencePath, (current) => {
      requireAccount(current, accountNumber);
      if (expected) refuseConflict(expected, 'sequence-member-conflict', memberState(current, expected));
      return current.activeAccountNumber === accountNumber ? null : { ...current, activeAccountNumber: accountNumber };
    });
  };
}

function memberState(sequence: CswapSequence, slot: QlbAddTarget): CswapArtifactState {
  const numbers = memberNumbers(sequence);
  const key = String(slot.accountNumber);
  const elsewhere = Object.entries(sequence.accounts)
    .some(([number, record]) => number !== key && isRecord(record) && sameCswapAccount(record, slot.member));
  if (elsewhere) return 'conflict';
  const record = sequence.accounts[key];
  if (record === undefined) return 'missing';
  if (!isRecord(record) || record.email !== slot.member.email || record.uuid !== slot.member.uuid
    || (record.organizationUuid ?? '') !== slot.member.organizationUuid) return 'conflict';
  return numbers.includes(slot.accountNumber) ? 'match' : 'missing';
}

function configState(path: string, slot: QlbAddTarget): CswapArtifactState {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  try {
    const oauthAccount: unknown = (JSON.parse(text) as { oauthAccount?: unknown } | null)?.oauthAccount;
    return isRecord(oauthAccount) && oauthAccount.accountUuid === slot.accountId && oauthAccount.emailAddress === slot.email
      ? 'match'
      : 'conflict';
  } catch { return 'conflict'; }
}

export function cswapConfigPath(backupDir: string, slot: Pick<QlbAddTarget, 'accountNumber' | 'email'>): string {
  return join(backupDir, 'configs', `.claude-config-${slot.accountNumber}-${slot.email}.json`);
}

export function cswapQlbAddArtifacts(backupDir: string, sequencePath: string): QlbAddArtifacts {
  return {
    configState: async (slot) => configState(cswapConfigPath(backupDir, slot), slot),
    memberState: async (slot) => memberState(readSequence(sequencePath), slot),
    writeMissingConfig: async (slot) => {
      const path = cswapConfigPath(backupDir, slot);
      const found = configState(path, slot);
      if (found === 'missing') {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        atomicWriteText(path, `${JSON.stringify({ oauthAccount: slot.oauthAccount })}\n`);
      }
      return found;
    },
    addMissingMember: async (slot) => {
      let found: CswapArtifactState = 'missing';
      await updateSequence(sequencePath, (current) => {
        found = memberState(current, slot);
        if (found !== 'missing') return null;
        const key = String(slot.accountNumber);
        const numbers = memberNumbers(current);
        return {
          ...current,
          accounts: { ...current.accounts, [key]: current.accounts[key] ?? slot.member },
          sequence: numbers.includes(slot.accountNumber) ? numbers : [...numbers, slot.accountNumber].sort((a, b) => a - b),
        };
      });
      return found;
    },
  };
}
