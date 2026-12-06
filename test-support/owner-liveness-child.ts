import './runtime-guard';

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { claudeSwitchJournalCheck } from '../src/checks/claude-switch-journal';
import { SqliteClaudeSlotRepository } from '../src/cc-slots';
import { createClaudeSwitchJournal, type ClaudeSwitchJournalOptions } from '../src/cc-switch-journal';
import { startTime } from '../src/codex-sessions';
import { listCodexOldAccountSessions, probeCodexSwitchJournal } from '../src/codex-switch';
import { writeCodexSwitchJournal } from '../src/codex-switch-journal';
import { openStore } from '../src/store';

/**
 * For a parent that puts a fake `ps` alone on PATH: records `pid`, started at `lstart`, as the owner of a Codex switch
 * journal, of a Codex session listed on an old account, and of a Claude switch journal, then prints what each reader
 * decides about that owner as one JSON line.
 */
const [root, pidText, lstart] = process.argv.slice(2) as [string, string, string];
const owner = { pid: Number(pidText), lstart };
const NOW = 1_700_000_000_000;

async function settle<T>(read: () => Promise<T>): Promise<T | string> {
  try { return await read(); } catch (error) { return `failed: ${String(error)}`; }
}

async function codexProbe(): Promise<string> {
  const journalDir = join(root, 'codex-journal');
  writeCodexSwitchJournal({
    v: 2, attemptId: 'attempt-1', from: 'from:account', to: 'to:account',
    target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: 'fp-target' },
    adoptingTarget: [], trigger: 'manual', decision: null,
    openSessions: [{ ...owner, host: 'codex' }],
    outgoing: { sha256: 'sha256-file:outgoing', inode: 42 }, publishedAt: NOW,
    owner: { ...owner, state: 'active' },
  }, { journalDir });
  const probe = await probeCodexSwitchJournal({
    journalDir, now: () => NOW, ownerLockTimeoutMs: 20, ownerLockRetryMinMs: 1, ownerLockRetryJitterMs: 0,
  });
  return probe.state;
}

async function oldAccountSessions(dbPath: string): Promise<number> {
  const revertedAt = startTime(lstart)! + 60_000;
  const store = openStore(dbPath);
  try {
    store.recordSwitch({ ts: revertedAt, provider: 'openai-codex', fromAccount: 'a:account', toAccount: 'b:account',
      trigger: 'manual', outcome: 'reverted-by-codex', publishedAt: revertedAt });
  } finally { store.close(); }
  const sessions = await listCodexOldAccountSessions({
    dbPath, journalDir: join(root, 'scan-journal'), list: async () => [{ ...owner, host: 'codex' }],
  }, { from: 'a:account' });
  return sessions.length;
}

async function claudeDoctor(dbPath: string): Promise<{ level: string; message: string }> {
  const repository = SqliteClaudeSlotRepository.open(dbPath);
  try {
    for (const accountId of ['a', 'b']) repository.createSlot({ accountId, fingerprint: null, prevFingerprint: null, addedAt: NOW });
  } finally { repository.close(); }
  const journal: ClaudeSwitchJournalOptions = {
    journalDir: join(root, 'claude-journal'), home: root, configPath: join(root, '.claude.json'), keychainService: 'Claude Code-credentials',
  };
  createClaudeSwitchJournal({
    v: 1, provider: 'anthropic', attemptId: 'orphaned-attempt', from: 'a', to: 'b', trigger: 'manual', by: 'qlb-cli', republish: false,
    injected: false, detail: null, decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null }, outgoingKind: 'own-bytes',
    bindingJson: null, step: 7, stagedBlobService: 'qlb:anthropic:staged-rollback:orphaned', stagedAccount: 'qlb', stagedWritten: true,
    keychainService: journal.keychainService!, configPath: journal.configPath!, configText: null, configWrittenHash: null,
    fromOauthAccount: null, credentialsWrittenHash: createHash('sha256').update('fixture').digest('hex'), credentialsWriteStarted: true,
    credentialsWritten: true, configWriteStarted: false, configWritten: false, closed: null, startedAt: NOW, owner,
  }, journal);
  const { level, message } = await claudeSwitchJournalCheck(dbPath, 'cutover', { journal });
  return { level, message };
}

async function main(): Promise<void> {
  const dbPath = join(root, 'qlb.db');
  const probe = await settle(codexProbe);
  const sessions = await settle(() => oldAccountSessions(dbPath));
  const doctor = await settle(() => claudeDoctor(dbPath));
  process.stdout.write(`${JSON.stringify({ probe, sessions, doctor })}\n`);
}

void main();
