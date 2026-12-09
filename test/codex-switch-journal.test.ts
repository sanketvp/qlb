import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  codexSwitchJournalPath,
  finishCodexSwitchAttempt,
  readCodexSwitchJournal,
  withCodexSwitchJournalOwner,
  writeCodexSwitchJournal,
  type CodexSwitchJournal,
} from '../src/codex-switch-journal';

const journal: CodexSwitchJournal = {
  v: 2, attemptId: 'symlink-attempt', from: 'a:account', to: 'b:account',
  target: { identity: { chatgpt_user_id: 'b', account_id: 'account' }, fingerprint: 'fixture-fingerprint' },
  adoptingTarget: [], trigger: 'manual', decision: null, openSessions: [],
  outgoing: { sha256: 'sha256-file:fixture', inode: 1 }, publishedAt: 1_700_000_000_100,
  owner: { pid: process.pid, lstart: 'fixture-owner', state: 'active' },
};

function withRoot(fn: (root: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-journal-'));
  return (async () => {
    try { await fn(root); } finally {
      finishCodexSwitchAttempt(journal.attemptId);
      rmSync(root, { recursive: true, force: true });
    }
  })();
}

describe('Codex switch journal symlink refusal (SAN-239)', () => {
  it('a journal directory that is a symlink is not followed: writes and the owner lock refuse, a read fails closed', async () => {
    await withRoot(async (root) => {
      const target = join(root, 'journal-target');
      mkdirSync(target);
      const journalDir = join(root, 'journal');
      symlinkSync(target, journalDir);
      assert.throws(() => writeCodexSwitchJournal(journal, { journalDir }));
      await assert.rejects(withCodexSwitchJournalOwner({ journalDir }, () => undefined));
      assert.deepEqual(readdirSync(target), []);
      writeFileSync(join(target, 'switch-openai-codex.json'), `${JSON.stringify(journal)}\n`);
      assert.deepEqual(readCodexSwitchJournal({ journalDir }), { state: 'malformed' });
      assert.equal(lstatSync(journalDir).isSymbolicLink(), true);
    });
  });

  it('a symlinked journal directory named with a trailing slash is still refused', async () => {
    await withRoot(async (root) => {
      const target = join(root, 'journal-target');
      mkdirSync(target);
      const link = join(root, 'journal');
      symlinkSync(target, link);
      const journalDir = `${link}/`;
      assert.throws(() => writeCodexSwitchJournal(journal, { journalDir }));
      await assert.rejects(withCodexSwitchJournalOwner({ journalDir }, () => undefined));
      assert.deepEqual(readdirSync(target), []);
    });
  });

  it('a journal path that is a symlink is not followed and the link target is untouched', async () => {
    await withRoot((root) => {
      const journalDir = join(root, 'journal');
      mkdirSync(journalDir);
      const target = join(root, 'target');
      writeFileSync(target, 'unchanged');
      symlinkSync(target, codexSwitchJournalPath({ journalDir }));
      assert.throws(() => writeCodexSwitchJournal(journal, { journalDir }));
      assert.equal(readFileSync(target, 'utf8'), 'unchanged');
      assert.equal(lstatSync(codexSwitchJournalPath({ journalDir })).isSymbolicLink(), true);
    });
  });
});

describe('Codex switch journal field bounds (SAN-198)', () => {
  const MAX_ATTEMPT_ID = 4 * 1024;
  const hostile: Array<[string, Partial<CodexSwitchJournal> | Record<string, unknown>]> = [
    ['an over-long attemptId', { attemptId: 'x'.repeat(MAX_ATTEMPT_ID + 1) }],
    ['an unknown decision.leftTrigger', { decision: { leftHeadroom: 1, leftRecoveryAtMs: 2, leftTrigger: 'caller-controlled-trigger' } }],
  ];

  for (const [what, patch] of hostile) {
    it(`a write with ${what} is refused and leaves no journal`, async () => {
      await withRoot((root) => {
        const journalDir = join(root, 'journal');
        assert.throws(() => writeCodexSwitchJournal({ ...journal, ...patch } as CodexSwitchJournal, { journalDir }), /Invalid Codex switch journal/);
        assert.deepEqual(readCodexSwitchJournal({ journalDir }), { state: 'absent' });
      });
    });

    it(`a stored journal with ${what} reads as malformed, never throws`, async () => {
      await withRoot((root) => {
        const journalDir = join(root, 'journal');
        mkdirSync(journalDir, { mode: 0o700 });
        writeFileSync(codexSwitchJournalPath({ journalDir }), `${JSON.stringify({ ...journal, ...patch })}\n`);
        assert.deepEqual(readCodexSwitchJournal({ journalDir }), { state: 'malformed' });
      });
    });
  }

  it('in-bound values round-trip unchanged: a 4096-character attemptId and every autoswitch leftTrigger', async () => {
    await withRoot((root) => {
      const journalDir = join(root, 'journal');
      const candidates: CodexSwitchJournal[] = [
        journal,
        { ...journal, attemptId: 'y'.repeat(MAX_ATTEMPT_ID) },
        ...(['proactive', 'at-limit', 'failover', 'consume-first', 'parked'] as const).map((leftTrigger) => ({
          ...journal, decision: { leftHeadroom: 3, leftRecoveryAtMs: 4, leftTrigger },
        })),
      ];
      for (const candidate of candidates) {
        writeCodexSwitchJournal(candidate, { journalDir });
        finishCodexSwitchAttempt(candidate.attemptId);
        assert.deepEqual(readCodexSwitchJournal({ journalDir }), { state: 'ok', journal: candidate });
      }
    });
  });
});
