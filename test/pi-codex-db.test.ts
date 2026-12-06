import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { openPiCodexDbReadOnly, writePiCodexKey } from '../src/pi-codex-db';
import { openStoreConnection } from '../src/store';
import { piCodexFixture, removeFixture, seedDb, type PiCodexFixture } from '../test-support/pi-codex-fixtures';

function withDb(fn: (f: PiCodexFixture) => void): void {
  const f = piCodexFixture();
  try {
    fn(f);
  } finally {
    removeFixture(f);
  }
}

function configRows(f: PiCodexFixture): Array<{ key: string; value: string }> {
  const db = openStoreConnection(f.dbPath, true);
  try {
    return db.prepare('SELECT key, value FROM config ORDER BY key').all() as Array<{ key: string; value: string }>;
  } finally {
    db.close();
  }
}

describe('pi-codex-db (plan §3.4)', () => {
  it('the read-only open cannot write', () => withDb((f) => {
    seedDb(f);
    const opened = openPiCodexDbReadOnly(f.dbPath);
    assert.equal(opened.kind, 'open');
    if (opened.kind !== 'open') return;
    try {
      assert.throws(() => opened.db.prepare("INSERT INTO config (key, value) VALUES ('x', 'y')").run(), /readonly/i);
    } finally {
      opened.db.close();
    }
  }));

  it('a missing database is missing and is not created', () => withDb((f) => {
    assert.deepEqual(openPiCodexDbReadOnly(f.dbPath), { kind: 'missing' });
    assert.deepEqual(writePiCodexKey(f.dbPath, 'pi.codex.expectedAccount', 'a'), { kind: 'missing' });
    assert.equal(existsSync(f.dbPath), false);
  }));

  it('refuses a schema that is not current, and a database missing a needed table', () => withDb((f) => {
    seedDb(f);
    const db = openStoreConnection(f.dbPath);
    db.exec('PRAGMA user_version = 5');
    db.close();
    const before = readFileSync(f.dbPath);
    assert.equal(openPiCodexDbReadOnly(f.dbPath).kind, 'refused');
    assert.equal(writePiCodexKey(f.dbPath, 'pi.codex.expectedAccount', 'a').kind, 'refused');
    assert.deepEqual(readFileSync(f.dbPath), before);

    const current = openStoreConnection(f.dbPath);
    current.exec('PRAGMA user_version = 6; DROP TABLE usage_polls');
    current.close();
    assert.equal(openPiCodexDbReadOnly(f.dbPath).kind, 'refused');
  }));

  it('the writer upserts only its own two keys', () => withDb((f) => {
    seedDb(f, [], { other: 'kept' });
    const before = configRows(f);
    assert.deepEqual(writePiCodexKey(f.dbPath, 'pi.codex.expectedAccount', 'a'), { kind: 'written' });
    assert.deepEqual(writePiCodexKey(f.dbPath, 'pi.codex.expectedAccount', 'b'), { kind: 'written' });
    assert.deepEqual(writePiCodexKey(f.dbPath, 'pi.codex.observation', '{}'), { kind: 'written' });
    assert.throws(() => writePiCodexKey(f.dbPath, 'other' as 'pi.codex.observation', 'changed'), /own keys/);
    const added = [{ key: 'pi.codex.expectedAccount', value: 'b' }, { key: 'pi.codex.observation', value: '{}' }];
    assert.deepEqual(configRows(f), [...before, ...added].sort((a, b) => (a.key < b.key ? -1 : 1)));
  }));
});
