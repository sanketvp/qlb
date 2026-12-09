import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { runCodexPiAccountCommand } from '../src/commands/codex-pi-account';
import { runCodexPiStatusCommand } from '../src/commands/codex-pi-status';
import { openStore, openStoreConnection } from '../src/store';
import {
  ACCOUNT_A, ACCOUNT_B, EMAIL, PLACEHOLDER, PREFIX_A, PREFIX_B, REFRESH_MARKER, SLOT_A, SLOT_B, USER,
  accessToken, context, dumpTables, inFixture, piEntry, seedDb, writePiAuth, type PiCodexFixture,
} from '../test-support/pi-codex-fixtures';

const EXPECTED = 'pi.codex.expectedAccount';
const OBSERVATION = 'pi.codex.observation';
const NOW = 1_800_000_000_000;

const account = (f: PiCodexFixture, args: string[]) => runCodexPiAccountCommand(args, context(f));

function observationFor(slotId: string): string {
  return JSON.stringify({
    v: 1, slotId, managedSlot: true, status: 'ok', observedAtMs: NOW - 60_000, lastAttemptAtMs: NOW - 61_000,
    retryAfterUntilMs: null, nextEligibleAtMs: NOW - 1_000,
    lastOk: { slotId, fetchedAtMs: NOW - 60_000, readings: [{ usedPct: 42, source: 'provider-poll', confidence: 'authoritative' }] },
  });
}

function expectedRow(f: PiCodexFixture): string | null {
  const config = dumpTables(f.dbPath).config as Array<{ key: string; value: string }>;
  return config.find((entry) => entry.key === EXPECTED)?.value ?? null;
}

/** Every row of every table, the file bytes and the WAL size: anything written changes one of them. */
function dbState(f: PiCodexFixture) {
  const wal = `${f.dbPath}-wal`;
  return { tables: dumpTables(f.dbPath), bytes: readFileSync(f.dbPath), walBytes: existsSync(wal) ? statSync(wal).size : 0 };
}

async function statusOut(f: PiCodexFixture): Promise<string> {
  f.out.length = 0;
  assert.equal(await runCodexPiStatusCommand([], context(f), { now: () => NOW }), 0);
  return f.out.join('\n');
}

describe('qlb codex pi-account set <slotId> (plan S3, r5.1 §6.2)', () => {
  it('sets a managed slot and pi-status then shows it as expected', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A]);
    assert.equal(await account(f, ['set', SLOT_A]), 0, f.err.join('\n'));
    assert.equal(expectedRow(f), SLOT_A);
    assert.deepEqual(f.out, [`expected account: ${PREFIX_A} (managed)`]);
    assert.match(await statusOut(f), new RegExp(`^expected account: ${PREFIX_A}$`, 'm'));
  }));

  it('refuses a slot that is not managed, and a prefix of one, writing nothing', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], { [EXPECTED]: SLOT_A });
    const before = dbState(f);
    for (const slot of [SLOT_B, SLOT_A.slice(0, 20), `${SLOT_A} `, 'label']) {
      f.err.length = 0;
      assert.equal(await account(f, ['set', slot]), 1, slot);
      assert.match(f.err.join('\n'), /not a managed Codex slot/);
      assert.equal(f.err.join('\n').includes(slot), false, 'the refused id is echoed');
    }
    assert.deepEqual(dbState(f), before);
  }));
});

describe('qlb codex pi-account set --current (plan S3, r4 A2)', () => {
  it('first use: no observation row and an unmanaged native login sets the live slot, and pi-status then matches', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, []);
    assert.equal(await account(f, ['set', '--current']), 0, f.err.join('\n'));
    assert.equal(expectedRow(f), SLOT_A);
    assert.deepEqual(f.out, [`expected account: ${PREFIX_A} (unmanaged)`]);
    const out = await statusOut(f);
    assert.match(out, /^configuredMatch: match$/m);
    assert.match(out, /^last observation: none$/m);
  }));

  it('cached A, live B: sets B, never the observed account', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_B));
    seedDb(f, [SLOT_A], { [EXPECTED]: SLOT_A, [OBSERVATION]: observationFor(SLOT_A) });
    assert.equal(await account(f, ['set', '--current']), 0, f.err.join('\n'));
    assert.equal(expectedRow(f), SLOT_B);
    assert.deepEqual(f.out, [`expected account: ${PREFIX_B} (unmanaged)`]);
  }));

  it('an expired token, or one with no exp, still sets the live slot', async () => {
    for (const expS of [1, 'no-exp'] as const) {
      await inFixture(async (f) => {
        writePiAuth(f, piEntry(ACCOUNT_A, undefined, { expS }));
        seedDb(f, [SLOT_A]);
        assert.equal(await account(f, ['set', '--current']), 0, String(expS));
        assert.equal(expectedRow(f), SLOT_A, String(expS));
      });
    }
  });

  it('with no attributable Pi account it exits 1 and writes nothing', async () => {
    const cells: Array<[unknown, string]> = [
      [undefined, 'no-pi-login'], [{ access: 'x' }, 'pi-auth-unreadable'], [{ ...piEntry(ACCOUNT_A), refresh: '' }, 'pi-auth-unreadable'],
      [PLACEHOLDER, 'qlb-placeholder'], [piEntry(ACCOUNT_A, ACCOUNT_B), 'unattributed'],
    ];
    for (const [pi, status] of cells) {
      const configs: Array<Record<string, string>> = [{}, { [EXPECTED]: SLOT_B, [OBSERVATION]: observationFor(SLOT_A) }];
      for (const config of configs) {
        await inFixture(async (f) => {
          writePiAuth(f, pi);
          seedDb(f, [SLOT_A, SLOT_B], config);
          const before = dbState(f);
          assert.equal(await account(f, ['set', '--current']), 1, status);
          assert.deepEqual(f.out, []);
          assert.deepEqual(f.err, [`qlb codex pi-account set --current: Pi has no attributable Codex account (${status}); nothing was written`]);
          assert.deepEqual(dbState(f), before, status);
        });
      }
    }
  });

  it('a missing Pi auth file is no-pi-login and writes nothing', () => inFixture(async (f) => {
    seedDb(f, [SLOT_A]);
    const before = dbState(f);
    assert.equal(await account(f, ['set', '--current']), 1);
    assert.match(f.err.join('\n'), /\(no-pi-login\)/);
    assert.deepEqual(dbState(f), before);
  }));
});

describe('qlb codex pi-account clear and show', () => {
  it('clear removes the expected account, and clearing again is a no-op', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], { [EXPECTED]: SLOT_A });
    assert.equal(await account(f, ['clear']), 0);
    assert.equal(expectedRow(f), null);
    assert.deepEqual(f.out, ['expected account: unset']);
    assert.equal(await account(f, ['clear']), 0);
    assert.equal(expectedRow(f), null);
    assert.match(await statusOut(f), /^configuredMatch: unset$/m);
  }));

  it('show prints the expected account and whether it is managed, and writes nothing', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A]);
    const show = async () => {
      f.out.length = 0;
      assert.equal(await account(f, ['show']), 0, f.err.join('\n'));
      return f.out;
    };
    let before = dbState(f);
    assert.deepEqual(await show(), ['expected account: unset']);
    assert.deepEqual(dbState(f), before);
    assert.equal(await account(f, ['set', SLOT_A]), 0);
    before = dbState(f);
    assert.deepEqual(await show(), [`expected account: ${PREFIX_A} (managed)`]);
    assert.deepEqual(dbState(f), before);
    writePiAuth(f, piEntry(ACCOUNT_B));
    assert.equal(await account(f, ['set', '--current']), 0);
    assert.deepEqual(await show(), [`expected account: ${PREFIX_B} (unmanaged)`]);
  }));
});

describe('qlb codex pi-account: the database', () => {
  it('with no qlb.db, set and clear exit 1 and show prints no QLB database; none creates it', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    for (const args of [['set', SLOT_A], ['set', '--current'], ['clear']]) {
      f.err.length = 0;
      assert.equal(await account(f, args), 1, args.join(' '));
      assert.deepEqual(f.err, ['qlb codex pi-account: no QLB database; run any normal qlb command first']);
    }
    assert.equal(await account(f, ['show']), 0);
    assert.deepEqual(f.out, ['no QLB database']);
    assert.deepEqual(readdirSync(dirname(f.dbPath)), []);
  }));

  it('refuses a schema that is not current with exit 1 and leaves the database unchanged', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], { [EXPECTED]: SLOT_B });
    const db = openStoreConnection(f.dbPath);
    db.exec('PRAGMA user_version = 5');
    db.close();
    const before = dbState(f);
    for (const args of [['set', SLOT_A], ['set', '--current'], ['clear'], ['show']]) {
      f.err.length = 0;
      assert.equal(await account(f, args), 1, args.join(' '));
      assert.match(f.err.join('\n'), /^qlb codex pi-account: qlb\.db schema user_version=5 is older/);
    }
    assert.deepEqual(dbState(f), before);
  }));

  it('a corrupt database exits 1 with a fixed message', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    writeFileSync(f.dbPath, `not sqlite ${REFRESH_MARKER}`);
    for (const args of [['set', SLOT_A], ['set', '--current'], ['clear'], ['show']]) {
      f.err.length = 0;
      assert.equal(await account(f, args), 1, args.join(' '));
      assert.deepEqual(f.err, ['qlb codex pi-account: input unavailable']);
    }
  }));

  it('any other arguments exit 2 and touch nothing', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A]);
    const before = dbState(f);
    for (const args of [[], ['bogus'], ['set'], ['set', SLOT_A, SLOT_A], ['set', '--current', 'x'], ['clear', 'x'], ['show', '--json']]) {
      f.err.length = 0;
      assert.equal(await account(f, args), 2, args.join(' '));
      assert.deepEqual(f.err, ['usage: qlb codex pi-account set <slotId> | set --current | clear | show']);
    }
    assert.deepEqual(dbState(f), before);
  }));
});

describe('qlb codex pi-account writes only its own key (r5.1 C1, I1)', () => {
  it('set <slotId>, set --current and clear change only pi.codex.expectedAccount, and touch neither Pi nor ~/.codex', async () => {
    const cells: Array<[string[], string | null]> = [[['set', SLOT_A], SLOT_A], [['set', '--current'], SLOT_A], [['clear'], null]];
    for (const [args, expected] of cells) {
      await inFixture(async (f) => {
        writePiAuth(f, piEntry(ACCOUNT_A));
        seedDb(f, [SLOT_A, SLOT_B], { [EXPECTED]: SLOT_B, [OBSERVATION]: observationFor(SLOT_A) });
        const db = openStoreConnection(f.dbPath);
        db.prepare("INSERT INTO usage_polls (provider, account_id, backoff_until) VALUES ('openai-codex', ?, 1)").run(SLOT_A);
        db.close();
        const store = openStore(f.dbPath);
        store.setActiveLogin('openai-codex', SLOT_A, 'import', 1);
        store.close();
        const piBytes = readFileSync(f.piPath);
        const before = dumpTables(f.dbPath);
        assert.equal(await account(f, args), 0, args.join(' '));
        const after = dumpTables(f.dbPath);
        const withoutExpected = (tables: Record<string, unknown[]>) => ({
          ...tables, config: tables.config!.filter((entry) => (entry as { key: string }).key !== EXPECTED),
        });
        assert.deepEqual(withoutExpected(after), withoutExpected(before), args.join(' '));
        assert.equal(expectedRow(f), expected, args.join(' '));
        assert.deepEqual(readFileSync(f.piPath), piBytes);
        assert.equal(existsSync(join(f.home, '.codex')), false);
      });
    }
  });
});

describe('qlb codex pi-account: redaction (plan P6, S1 8+8 rule)', () => {
  it('prints no token, refresh token, email or full id on any path', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A]);
    for (const args of [['set', SLOT_A], ['show'], ['set', '--current'], ['set', SLOT_B], ['clear']]) await account(f, args);
    writePiAuth(f, piEntry(ACCOUNT_A, ACCOUNT_B));
    await account(f, ['set', '--current']);
    const printed = [...f.out, ...f.err].join('\n');
    for (const secret of [accessToken(ACCOUNT_A), 'access-marker', REFRESH_MARKER, EMAIL, ACCOUNT_A, ACCOUNT_B, USER, SLOT_A, SLOT_B]) {
      assert.equal(printed.includes(secret), false, `${secret} printed`);
    }
  }));
});
