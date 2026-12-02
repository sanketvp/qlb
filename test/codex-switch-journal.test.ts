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
