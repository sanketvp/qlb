import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';

import { runCodexPiStatusCommand } from '../src/commands/codex-pi-status';
import { openStoreConnection } from '../src/store';
import {
  ACCOUNT_A, ACCOUNT_B, EMAIL, PLACEHOLDER, PREFIX_A, PREFIX_B, REFRESH_MARKER, SLOT_A, SLOT_B, USER,
  accessToken, context, inFixture, piEntry, seedDb, writePiAuth, type PiCodexFixture,
} from '../test-support/pi-codex-fixtures';

const NOW = 1_000_000;
const READING = { usedPct: 42, resetAtMs: NOW + 3_600_000, windowMin: 300, source: 'provider-poll', confidence: 'authoritative' };

function config(expected: string | null, observedSlot?: string): Record<string, string> {
  const observation = {
    v: 1, slotId: observedSlot, managedSlot: true, status: 'ok',
    observedAtMs: NOW - 60_000, lastAttemptAtMs: NOW - 61_000, retryAfterUntilMs: null, nextEligibleAtMs: NOW - 1_000,
    lastOk: { slotId: observedSlot, fetchedAtMs: NOW - 60_000, readings: [READING] },
  };
  return {
    ...(expected === null ? {} : { 'pi.codex.expectedAccount': expected }),
    ...(observedSlot === undefined ? {} : { 'pi.codex.observation': JSON.stringify(observation) }),
  };
}

const run = (f: PiCodexFixture, args: string[] = []) => runCodexPiStatusCommand(args, context(f), { now: () => NOW });

async function scenario(pi: unknown, slots: string[], settings: Record<string, string>): Promise<{ code: number; out: string }> {
  let result = { code: -1, out: '' };
  await inFixture(async (f) => {
    writePiAuth(f, pi);
    seedDb(f, slots, settings);
    const code = await run(f);
    result = { code, out: [...f.out, ...f.err.map((line) => `ERR:${line}`)].join('\n') };
  });
  return result;
}

/** A read-only open of a WAL database may leave SQLite's -shm and an empty -wal; anything written would land in the -wal. */
function dbState(f: PiCodexFixture): { files: string[]; bytes: Buffer; mtimeMs: number; walBytes: number } {
  const wal = `${f.dbPath}-wal`;
  return {
    files: readdirSync(dirname(f.dbPath)).filter((name) => !/-(shm|wal)$/.test(name)).sort(),
    bytes: readFileSync(f.dbPath),
    mtimeMs: statSync(f.dbPath).mtimeMs,
    walBytes: existsSync(wal) ? statSync(wal).size : 0,
  };
}

describe('qlb codex pi-status: configuredMatch is live (plan S1, r4 A1)', () => {
  it('expected A, observation A, live B: mismatch, shows B and hides A\'s reading', async () => {
    const { code, out } = await scenario(piEntry(ACCOUNT_B), [SLOT_A], config(SLOT_A, SLOT_A));
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`^pi account: ${PREFIX_B} \\(unmanaged\\)$`, 'm'));
    assert.match(out, /^configuredMatch: mismatch$/m);
    assert.match(out, /^last reading: none for this account$/m);
    assert.doesNotMatch(out, /42%/);
  });

  it('expected A, observation B, live A: match', async () => {
    assert.match((await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(SLOT_A, SLOT_B))).out, /^configuredMatch: match$/m);
  });

  it('expected A, observation A, live slot null: unknown', async () => {
    for (const pi of [{ ...piEntry(ACCOUNT_A), refresh: '' }, PLACEHOLDER, piEntry(ACCOUNT_A, ACCOUNT_B)]) {
      const { out } = await scenario(pi, [SLOT_A], config(SLOT_A, SLOT_A));
      assert.match(out, /^configuredMatch: unknown$/m, out);
      assert.match(out, /^last reading: none for this account$/m, out);
    }
  });

  it('expected A, no observation row, live A: match', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [], config(SLOT_A));
    assert.match(out, /^configuredMatch: match$/m);
    assert.match(out, /^last observation: none$/m);
  });

  it('expected unset: unset', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(null, SLOT_A));
    assert.match(out, /^expected account: unset$/m);
    assert.match(out, /^configuredMatch: unset$/m);
  });
});

describe('qlb codex pi-status: report', () => {
  it('shows the managed label, the last observation and the matching reading with its age', async () => {
    const { code, out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(SLOT_A, SLOT_A));
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`^pi account: ${PREFIX_A} \\(managed\\)$`, 'm'));
    assert.match(out, new RegExp(`^expected account: ${PREFIX_A}$`, 'm'));
    assert.match(out, new RegExp(`^last observation: ok at ${new Date(NOW - 60_000).toISOString()} for ${PREFIX_A}$`, 'm'));
    assert.match(out, new RegExp(`^next eligible: ${new Date(NOW - 1_000).toISOString()}$`, 'm'));
    assert.match(out, /^last reading: .* 60s old \(fresh\): 42% of 300m window/m);
  });

  it('reports each identity status with no account, and a malformed row as unknown', async () => {
    const cells: Array<[unknown, string]> = [
      [undefined, 'no-pi-login'], [PLACEHOLDER, 'qlb-placeholder'],
      [piEntry(ACCOUNT_A, ACCOUNT_B), 'unattributed'], [{ access: 'x' }, 'pi-auth-unreadable'],
    ];
    for (const [pi, status] of cells) {
      const { code, out } = await scenario(pi, [], { 'pi.codex.observation': '{' });
      assert.equal(code, 0, out);
      assert.match(out, new RegExp(`^pi account: none \\(${status}\\)$`, 'm'));
      assert.match(out, /^last observation: unknown$/m);
    }
  });

  it('with no qlb.db prints Pi\'s account and exits 0 without creating one; other arguments exit 2', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    assert.equal(await run(f, ['--bogus']), 2);
    assert.equal(await run(f, ['--probe', '--probe']), 2);
    assert.equal(await run(f), 0);
    assert.deepEqual(f.out, [`pi account: ${PREFIX_A}`, 'no QLB database']);
    assert.deepEqual(readdirSync(dirname(f.dbPath)), []);
  }));

  it('refuses an older schema with exit 1 and leaves the database unchanged', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], config(SLOT_A, SLOT_A));
    const db = openStoreConnection(f.dbPath);
    db.exec('PRAGMA user_version = 5');
    db.close();
    const before = dbState(f);
    assert.equal(await run(f), 1);
    assert.match(f.err.join('\n'), /schema/);
    assert.deepEqual(dbState(f), before);
  }));

  it('a corrupt database exits 1 with a fixed message', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    writeFileSync(f.dbPath, `not sqlite ${REFRESH_MARKER}`);
    assert.equal(await run(f), 1);
    assert.deepEqual(f.err, ['qlb codex pi-status: input unavailable']);
  }));
});

describe('qlb codex pi-status: the Codex CLI backoff (r5.1 §6.1, C3)', () => {
  it('shows the shared backoff for Pi\'s key, rounded up, and the later of it and the next eligible time', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], config(SLOT_A, SLOT_A));
    const db = openStoreConnection(f.dbPath);
    db.prepare("INSERT INTO usage_polls (provider, account_id, backoff_until) VALUES ('openai-codex', ?, ?)").run(SLOT_A, NOW / 1000 + 120.25);
    db.prepare("INSERT INTO usage_polls (provider, account_id, backoff_until) VALUES ('anthropic', ?, ?)").run(SLOT_A, NOW / 1000 + 9_000);
    db.close();
    assert.equal(await run(f), 0);
    assert.match(f.out.join('\n'), new RegExp(`^codex cli backoff until: ${new Date(NOW + 121_000).toISOString()}$`, 'm'));
    assert.match(f.out.join('\n'), new RegExp(`^eligible at: ${new Date(NOW + 121_000).toISOString()}$`, 'm'));
  }));

  it('with no backoff for Pi\'s key the eligible time is the observation\'s', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(SLOT_A, SLOT_A));
    assert.doesNotMatch(out, /^codex cli backoff until:/m);
    assert.match(out, new RegExp(`^eligible at: ${new Date(NOW - 1_000).toISOString()}$`, 'm'));
  });
});

describe('qlb codex pi-status: read-only and redacted (plan S1, P6)', () => {
  it('leaves qlb.db, its directory and Pi auth unchanged', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], config(SLOT_A, SLOT_A));
    const piState = () => ({ bytes: readFileSync(f.piPath), mtimeMs: statSync(f.piPath).mtimeMs });
    const before = { db: dbState(f), pi: piState() };
    assert.equal(await run(f), 0);
    assert.deepEqual({ db: dbState(f), pi: piState() }, before);
  }));

  it('prints no token, refresh token, email or full account id', async () => {
    for (const settings of [config(SLOT_A, SLOT_A), config(SLOT_B, SLOT_B)]) {
      const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], settings);
      for (const secret of [accessToken(ACCOUNT_A), 'access-marker', REFRESH_MARKER, EMAIL, ACCOUNT_A, ACCOUNT_B, USER]) {
        assert.equal(out.includes(secret), false, `${secret} leaked`);
      }
    }
  });

  it('Pi auth that changes between reads is pi-auth-unreadable', () => inFixture(async (f) => {
    execFileSync('mkfifo', [f.piPath]);
    // A write that meets a reader closing its end fails with EPIPE; the writer must outlive it, or the next read blocks forever.
    const writer = 'const fs = require("fs"); for (let i = 0; ; i++) { try { fs.writeFileSync(process.argv[1], process.argv[2 + (i % 2)]); } catch {} }';
    const contents = [ACCOUNT_A, ACCOUNT_B].map((account) => JSON.stringify({ 'openai-codex': piEntry(account) }));
    const child = spawn(process.execPath, ['-e', writer, f.piPath, ...contents], { stdio: 'ignore' });
    try {
      seedDb(f, [SLOT_A], {});
      assert.equal(await run(f), 0);
      assert.equal(f.out[0], 'pi account: none (pi-auth-unreadable)');
    } finally {
      child.kill('SIGKILL');
    }
  }));
});
