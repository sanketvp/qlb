import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { claudeKeychainAheadCheck } from '../src/checks/claude-keychain-ahead';
import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = Date.UTC(2026, 0, 1);
const FIRST = credential('slot', { refreshToken: 'refresh-first-secret', accessToken: 'access-first-secret' });
const SECOND = credential('slot', { refreshToken: 'refresh-second-secret', accessToken: 'access-second-secret' });
const fp = (blob: string): string => credentialFingerprint(blob)!;

function fixture(): string {
  const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-ahead-'));
  const dbPath = join(home, 'qlb.db');
  openStore(dbPath).close();
  return dbPath;
}

function sql(dbPath: string, statement: string, ...args: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(statement).run(...args);
  } finally {
    db.close();
  }
}

function slotRow(dbPath: string, accountId: string, head: string | null, options: { prev?: string; dead?: boolean } = {}): void {
  sql(dbPath, `INSERT INTO claude_slots (account_id, config_json, fingerprint, prev_fingerprint, dead, added_at)
    VALUES (?, '{}', ?, ?, ?, ?)`, accountId, head, options.prev ?? null, options.dead ? 1 : 0, NOW);
}

function lineage(dbPath: string, accountId: string, from: string, to: string): void {
  sql(dbPath, `INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
    VALUES (?, 'anthropic', ?, ?, ?, 'post', 'qlb-cli', 'post')`, NOW, accountId, from, to);
}

function spend(dbPath: string, accountId: string, record: Record<string, unknown>): void {
  sql(dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', `claude.spend.${accountId}`, JSON.stringify(record));
}

class CountingKeychain extends MockKeychain {
  readonly reads = new Map<string, number>();
  failure: unknown = null;

  item(accountId: string, value: string): this {
    this.setSync(qlbKeychainService('anthropic', accountId), QLB_KEYCHAIN_ACCOUNT, value);
    return this;
  }

  override getSync(service: string, account: string): string {
    this.reads.set(service, (this.reads.get(service) ?? 0) + 1);
    if (this.failure !== null) throw this.failure;
    return super.getSync(service, account);
  }

  readsOf(accountId: string): number {
    return this.reads.get(qlbKeychainService('anthropic', accountId)) ?? 0;
  }
}

describe('claude:keychain-ahead', () => {
  it('passes when every live slot item holds its row head', () => {
    const dbPath = fixture();
    slotRow(dbPath, 'slot', fp(FIRST));
    assert.deepEqual(claudeKeychainAheadCheck(dbPath, new CountingKeychain().item('slot', FIRST)), {
      name: 'claude:keychain-ahead', level: 'PASS', message: 'no Claude slot Keychain item is ahead of its database row',
    });
  });

  it('warns for an item whose lineage the row never recorded, held or not yet sent, with the re-login step', () => {
    for (const record of [null, { fp: fp(SECOND), at: NOW }]) {
      const dbPath = fixture();
      slotRow(dbPath, 'slot', fp(FIRST));
      if (record) spend(dbPath, 'slot', record);
      const row = claudeKeychainAheadCheck(dbPath, new CountingKeychain().item('slot', SECOND));
      assert.equal(row.level, 'WARN');
      assert.deepEqual(row.detail, [{ accountId: 'slot', spend: record ? 'held' : 'none' }]);
      assert.match(row.message, /^Claude slot Keychain item is ahead of its database row/);
      assert.match(row.message, record ? /slot \(its refresh token was sent with no known answer\)/ : /slot \(QLB has not sent its refresh token\)/);
      assert.match(row.message, /log in to Claude Code as each account and run qlb claude add --replace <id>/);
      assert.doesNotMatch(JSON.stringify(row), /secret/);
    }
  });

  it('fails when Anthropic rejected the ahead item\'s refresh token, since the slot cannot be marked dead', () => {
    const dbPath = fixture();
    slotRow(dbPath, 'held', fp(FIRST));
    slotRow(dbPath, 'rejected', fp(FIRST));
    spend(dbPath, 'held', { fp: fp(SECOND), at: NOW });
    spend(dbPath, 'rejected', { fp: fp(SECOND), at: NOW, rejected: true });
    const row = claudeKeychainAheadCheck(dbPath, new CountingKeychain().item('held', SECOND).item('rejected', SECOND));
    assert.equal(row.level, 'FAIL');
    assert.deepEqual(row.detail, [{ accountId: 'held', spend: 'held' }, { accountId: 'rejected', spend: 'rejected' }]);
    assert.match(row.message, /rejected \(Anthropic rejected its refresh token\)/);
  });

  it('does not flag an item behind its row, a removed item, or a row with no recorded lineage', () => {
    const behindByLog = fixture();
    slotRow(behindByLog, 'slot', fp(SECOND));
    lineage(behindByLog, 'slot', fp(FIRST), fp(SECOND));
    spend(behindByLog, 'slot', { fp: fp(FIRST), at: NOW, rejected: true });
    assert.equal(claudeKeychainAheadCheck(behindByLog, new CountingKeychain().item('slot', FIRST)).level, 'PASS');

    const behindByPrev = fixture();
    slotRow(behindByPrev, 'slot', fp(SECOND), { prev: fp(FIRST) });
    assert.equal(claudeKeychainAheadCheck(behindByPrev, new CountingKeychain().item('slot', FIRST)).level, 'PASS');

    const removed = fixture();
    slotRow(removed, 'slot', fp(FIRST));
    assert.equal(claudeKeychainAheadCheck(removed, new CountingKeychain()).level, 'PASS');

    const unrecorded = fixture();
    slotRow(unrecorded, 'slot', null);
    assert.equal(claudeKeychainAheadCheck(unrecorded, new CountingKeychain().item('slot', FIRST)).level, 'PASS');
  });

  it('reads no item of a dead slot', () => {
    const dbPath = fixture();
    slotRow(dbPath, 'dead', fp(FIRST), { dead: true });
    const keychain = new CountingKeychain().item('dead', SECOND);
    assert.equal(claudeKeychainAheadCheck(dbPath, keychain).level, 'PASS');
    assert.equal(keychain.readsOf('dead'), 0);
  });

  it('warns that an unreadable item cannot be compared, never passing it', () => {
    const dbPath = fixture();
    slotRow(dbPath, 'slot', fp(FIRST));
    const keychain = new CountingKeychain().item('slot', FIRST);
    keychain.failure = Object.assign(new Error('read EIO'), { code: 'EIO' });
    const row = claudeKeychainAheadCheck(dbPath, keychain);
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /Claude slot Keychain item unreadable, so it cannot be compared with its row: slot/);

    const empty = claudeKeychainAheadCheck(dbPath, new CountingKeychain().item('slot', ''));
    assert.equal(empty.level, 'WARN');
    assert.match(empty.message, /Claude slot Keychain item unreadable, so it cannot be compared with its row: slot/);
  });

  it('warns instead of passing when the database cannot be read', () => {
    const row = claudeKeychainAheadCheck(join(mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-ahead-')), 'absent.db'), new CountingKeychain());
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /^Claude slot Keychain items cannot be compared with their rows/);
  });

  it('adds no Keychain read to a doctor run: each live slot item is read once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-ahead-run-'));
    const config = defaultConfig(home);
    openStore(config.dbPath).close();
    slotRow(config.dbPath, 'current', fp(FIRST));
    slotRow(config.dbPath, 'ahead', fp(FIRST));
    const keychain = new CountingKeychain().item('current', FIRST).item('ahead', SECOND);
    const report = await doctorQlb(config, { command: () => '', hostCommand: () => '', now: () => NOW, keychain });
    const row = report.checks.find((check) => check.name === 'claude:keychain-ahead');
    assert.equal(row?.level, 'WARN');
    assert.deepEqual(row?.detail, [{ accountId: 'ahead', spend: 'none' }]);
    assert.equal(keychain.readsOf('current'), 1);
    assert.equal(keychain.readsOf('ahead'), 1);
  });
});
