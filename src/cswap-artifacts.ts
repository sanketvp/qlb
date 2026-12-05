// C-swap's backup-folder files that a hand-back reads and writes: sequence.json
// and the per-account config files. Credential bytes never pass through here.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { productionTryAcquireLock } from './cswap-agent';
import {
  CswapUndoSequenceError,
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

function sequenceNumbers(sequence: CswapSequence): unknown[] {
  if (sequence.sequence === undefined) return [];
  if (!Array.isArray(sequence.sequence)) throw new CswapUndoSequenceError('malformed');
  return sequence.sequence;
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
  return async (accountNumber) => {
    if (accountNumber === null) return;
    requireAccount(readSequence(sequencePath), accountNumber);
    await updateSequence(sequencePath, (current) => {
      requireAccount(current, accountNumber);
      return current.activeAccountNumber === accountNumber ? null : { ...current, activeAccountNumber: accountNumber };
    });
  };
}

/** C-swap names an account by (email, organization); QLB's importer refuses a repeated uuid. */
function sameAccount(record: Record<string, unknown>, member: QlbAddTarget['member']): boolean {
  return record.uuid === member.uuid
    || (record.email === member.email && (record.organizationUuid ?? '') === member.organizationUuid);
}

function memberState(sequence: CswapSequence, slot: QlbAddTarget): CswapArtifactState {
  const key = String(slot.accountNumber);
  const elsewhere = Object.entries(sequence.accounts)
    .some(([number, record]) => number !== key && isRecord(record) && sameAccount(record, slot.member));
  if (elsewhere) return 'conflict';
  const record = sequence.accounts[key];
  if (record === undefined) return 'missing';
  if (!isRecord(record) || record.email !== slot.member.email || record.uuid !== slot.member.uuid
    || (record.organizationUuid ?? '') !== slot.member.organizationUuid) return 'conflict';
  return sequenceNumbers(sequence).includes(slot.accountNumber) ? 'match' : 'missing';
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
        const numbers = sequenceNumbers(current);
        return {
          ...current,
          accounts: { ...current.accounts, [key]: current.accounts[key] ?? slot.member },
          sequence: numbers.includes(slot.accountNumber) ? numbers : [...numbers, slot.accountNumber].sort((a, b) => Number(a) - Number(b)),
        };
      });
      return found;
    },
  };
}
