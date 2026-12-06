import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { claudeOutgoingBackupCheck } from '../src/checks/claude-outgoing-backup';
import { claudeOutgoingIdentityCheck } from '../src/checks/claude-outgoing-identity';
import { claudeOutgoingLineageCheck } from '../src/checks/claude-outgoing-lineage';
import { openStore } from '../src/store';

const T = 1_700_000_000_000;

function fixture(...slots: { id: string; dead?: boolean; archivedAt?: number; healedAt?: number }[]) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-doctor-outgoing-lineage-')), 'qlb.db');
  openStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  for (const slot of slots) {
    db.prepare(`INSERT INTO claude_slots (account_id, config_json, dead, archived_at, healed_at, added_at) VALUES (?, '{}', ?, ?, ?, ?)`)
      .run(slot.id, slot.dead ? 1 : 0, slot.archivedAt ?? null, slot.healedAt ?? null, T - 60_000);
  }
  const switchRow = (ts: number, from: string, outcome: string, detail: string | null = null) => db.prepare(`INSERT INTO switch_log
    (ts, provider, from_account, to_account, trigger, outcome, detail) VALUES (?, 'anthropic', ?, 'target', 'manual', ?, ?)`).run(ts, from, outcome, detail);
  const lineageRow = (ts: number, accountId: string) => db.prepare(`INSERT INTO lineage_log
    (ts, provider, account_id, from_fp, to_fp, cause, by, evidence) VALUES (?, 'anthropic', ?, 'from', 'to', 'post', 'qlb-auto', 'post')`).run(ts, accountId);
  const discardRow = (ts: number, accountId: string) => db.prepare(`INSERT INTO lineage_log
    (ts, provider, account_id, from_fp, to_fp, cause, by, evidence) VALUES (?, 'anthropic', ?, 'gone', 'gone', 'stash-discard', 'qlb-cli', NULL)`).run(ts, accountId);
  return { dbPath, switchRow, lineageRow, discardRow, close: () => db.close() };
}

describe('qlb doctor claude:outgoing-lineage', () => {
  it('names each live account whose switch away was refused for unknown lineage, with its remedy', () => {
    const fx = fixture({ id: 'acct-a' }, { id: 'acct-b' }, { id: 'acct-c' });
    fx.lineageRow(T - 1, 'acct-a');
    fx.switchRow(T, 'acct-a', 'refused', 'outgoing-lineage-unknown');
    fx.switchRow(T, 'acct-b', 'refused', 'republish:outgoing-lineage-unknown');
    fx.switchRow(T, 'acct-c', 'refused', 'breaker-open');
    fx.close();
    const row = claudeOutgoingLineageCheck(fx.dbPath, 'cutover');
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /: acct-a, acct-b;/);
    assert.match(row.message, /qlb claude add --replace acct-a; qlb claude add --replace acct-b; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command$/);
    assert.doesNotMatch(row.message, /acct-c/);
  });

  for (const [name, clear] of [
    ['a later refresh records lineage', (fx: ReturnType<typeof fixture>) => fx.lineageRow(T + 1, 'acct-a')],
    ['a later switch away succeeds', (fx: ReturnType<typeof fixture>) => fx.switchRow(T, 'acct-a', 'ok')],
  ] as const) {
    it(`passes once ${name}`, () => {
      const fx = fixture({ id: 'acct-a' });
      fx.switchRow(T, 'acct-a', 'refused', 'outgoing-lineage-unknown');
      clear(fx);
      fx.close();
      assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'cutover').level, 'PASS');
    });
  }

  it('passes once claude add --replace stores a login after the refusal, and warns again on a later refusal', () => {
    const healed = fixture({ id: 'acct-a', healedAt: T + 1 });
    healed.switchRow(T, 'acct-a', 'refused', 'outgoing-lineage-unknown');
    healed.close();
    assert.equal(claudeOutgoingLineageCheck(healed.dbPath, 'retired').level, 'PASS');

    const again = fixture({ id: 'acct-a', healedAt: T + 1 });
    again.switchRow(T, 'acct-a', 'refused', 'outgoing-lineage-unknown');
    again.switchRow(T + 2, 'acct-a', 'ok');
    again.switchRow(T + 3, 'acct-a', 'refused', 'outgoing-lineage-unknown');
    again.close();
    assert.equal(claudeOutgoingLineageCheck(again.dbPath, 'cutting-over').level, 'WARN');
  });

  it('is not cleared by a later stash discard record (H7)', () => {
    const fx = fixture({ id: 'acct-a' });
    fx.switchRow(T, 'acct-a', 'refused', 'outgoing-lineage-unknown');
    fx.discardRow(T + 1, 'acct-a');
    fx.close();
    assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'cutover').level, 'WARN');
  });

  it('ignores dead and archived slots', () => {
    const fx = fixture({ id: 'acct-dead', dead: true }, { id: 'acct-archived', archivedAt: T });
    fx.switchRow(T, 'acct-dead', 'refused', 'outgoing-lineage-unknown');
    fx.switchRow(T, 'acct-archived', 'refused', 'outgoing-lineage-unknown');
    fx.close();
    assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'cutover').level, 'PASS');
  });

  it('is not applicable before cutover and warns when the phase is unknown', () => {
    const fx = fixture();
    fx.close();
    assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'pre-cutover').level, 'N/A');
    assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'unknown').level, 'WARN');
    assert.equal(claudeOutgoingLineageCheck(fx.dbPath, 'not-a-phase').level, 'WARN');
  });
});

describe('qlb doctor claude:outgoing-identity', () => {
  it('names each live account whose switch away was refused for an unconfirmed login, with its remedy', () => {
    const fx = fixture({ id: 'acct-a' }, { id: 'acct-b' }, { id: 'acct-c' });
    fx.switchRow(T, 'acct-a', 'refused', 'outgoing-identity-unknown');
    fx.switchRow(T, 'acct-b', 'refused', 'republish:outgoing-identity-unknown');
    fx.switchRow(T, 'acct-c', 'refused', 'outgoing-lineage-unknown');
    fx.close();
    const row = claudeOutgoingIdentityCheck(fx.dbPath, 'cutover');
    assert.equal(row.name, 'claude:outgoing-identity');
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /: acct-a, acct-b;/);
    assert.match(row.message, /wait until the Claude profile lookup works, then switch again/);
    assert.match(row.message, /qlb claude add --replace acct-a; qlb claude add --replace acct-b; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command$/);
    assert.doesNotMatch(row.message, /acct-c/);
    assert.doesNotMatch(claudeOutgoingLineageCheck(fx.dbPath, 'cutover').message, /acct-a|acct-b/);
  });

  for (const [name, clear] of [
    ['a later refresh records lineage', (fx: ReturnType<typeof fixture>) => fx.lineageRow(T + 1, 'acct-a')],
    ['a later switch away succeeds', (fx: ReturnType<typeof fixture>) => fx.switchRow(T, 'acct-a', 'ok')],
  ] as const) {
    it(`passes once ${name}`, () => {
      const fx = fixture({ id: 'acct-a' });
      fx.switchRow(T, 'acct-a', 'refused', 'outgoing-identity-unknown');
      clear(fx);
      fx.close();
      assert.equal(claudeOutgoingIdentityCheck(fx.dbPath, 'cutover').level, 'PASS');
    });
  }

  it('passes once claude add --replace stores a login after the refusal', () => {
    const fx = fixture({ id: 'acct-a', healedAt: T + 1 });
    fx.switchRow(T, 'acct-a', 'refused', 'outgoing-identity-unknown');
    fx.close();
    assert.equal(claudeOutgoingIdentityCheck(fx.dbPath, 'retired').level, 'PASS');
  });

  it('is not applicable before cutover and warns when the phase is unknown', () => {
    const fx = fixture();
    fx.close();
    assert.equal(claudeOutgoingIdentityCheck(fx.dbPath, 'pre-cutover').level, 'N/A');
    assert.equal(claudeOutgoingIdentityCheck(fx.dbPath, 'unknown').level, 'WARN');
  });
});

describe('qlb doctor claude:outgoing-backup', () => {
  it('names each live account whose switch away failed while saving its login, with its remedy', () => {
    const fx = fixture({ id: 'acct-a' }, { id: 'acct-b' }, { id: 'acct-c' });
    fx.switchRow(T, 'acct-a', 'failed', 'outgoing-backup-failed');
    fx.switchRow(T, 'acct-b', 'failed', 'republish:outgoing-backup-failed');
    fx.switchRow(T, 'acct-c', 'failed', 'switch-failed');
    fx.close();
    const row = claudeOutgoingBackupCheck(fx.dbPath, 'cutover');
    assert.equal(row.name, 'claude:outgoing-backup');
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /: acct-a, acct-b;/);
    assert.match(row.message, /then switch again$/);
    assert.doesNotMatch(row.message, /acct-c/);
    assert.doesNotMatch(claudeOutgoingLineageCheck(fx.dbPath, 'cutover').message, /acct-a|acct-b/);
  });

  it('passes once a later switch away succeeds', () => {
    const fx = fixture({ id: 'acct-a' });
    fx.switchRow(T, 'acct-a', 'failed', 'outgoing-backup-failed');
    fx.switchRow(T, 'acct-a', 'ok');
    fx.close();
    assert.equal(claudeOutgoingBackupCheck(fx.dbPath, 'cutover').level, 'PASS');
  });

  it('is not applicable before cutover', () => {
    const fx = fixture();
    fx.close();
    assert.equal(claudeOutgoingBackupCheck(fx.dbPath, 'pre-cutover').level, 'N/A');
  });
});
