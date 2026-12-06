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
  accessToken, context, piCodexFixture, piEntry, removeFixture, seedDb, writePiAuth, type PiCodexFixture,
} from '../test-support/pi-codex-fixtures';

const NOW = 1_000_000;

function observation(slotId: string | null, lastOkSlot: string | null = slotId): string {
  return JSON.stringify({
    v: 1, slotId, managedSlot: true, status: 'ok',
    observedAtMs: NOW - 60_000, lastAttemptAtMs: NOW - 61_000, retryAfterUntilMs: null, nextEligibleAtMs: NOW - 1_000,
    lastOk: lastOkSlot === null ? null : {
      slotId: lastOkSlot, fetchedAtMs: NOW - 60_000,
      readings: [{ usedPct: 42, resetAtMs: NOW + 3_600_000, windowMin: 300, source: 'provider-poll', confidence: 'authoritative' }],
    },
  });
}

function config(expected: string | null, observed: string | null): Record<string, string> {
  return {
    ...(expected === null ? {} : { 'pi.codex.expectedAccount': expected }),
    ...(observed === null ? {} : { 'pi.codex.observation': observed }),
  };
}

async function run(f: PiCodexFixture, args: string[] = []): Promise<number> {
  return runCodexPiStatusCommand(args, context(f), { now: () => NOW });
}

async function scenario(pi: unknown, slots: string[], settings: Record<string, string>): Promise<{ code: number; out: string }> {
  const f = piCodexFixture();
  try {
    writePiAuth(f, pi);
    seedDb(f, slots, settings);
    const code = await run(f);
    return { code, out: [...f.out, ...f.err.map((line) => `ERR:${line}`)].join('\n') };
  } finally {
    removeFixture(f);
  }
}

function dbState(f: PiCodexFixture): { files: string[]; bytes: Buffer; mtimeMs: number } {
  return { files: readdirSync(dirname(f.dbPath)).sort(), bytes: readFileSync(f.dbPath), mtimeMs: statSync(f.dbPath).mtimeMs };
}

describe('qlb codex pi-status: configuredMatch is live (plan S1, r4 A1)', () => {
  it('expected A, observation A, live B: mismatch, shows B and hides A\'s reading', async () => {
    const { code, out } = await scenario(piEntry(ACCOUNT_B), [SLOT_A], config(SLOT_A, observation(SLOT_A)));
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`^pi account: ${PREFIX_B} \\(unmanaged\\)$`, 'm'));
    assert.match(out, /^configuredMatch: mismatch$/m);
    assert.match(out, /^last reading: none for this account$/m);
    assert.doesNotMatch(out, /42%/);
  });

  it('expected A, observation B, live A: match', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(SLOT_A, observation(SLOT_B)));
    assert.match(out, /^configuredMatch: match$/m);
  });

  it('expected A, observation A, live slot null: unknown', async () => {
    for (const pi of [{ ...piEntry(ACCOUNT_A), refresh: '' }, PLACEHOLDER, piEntry(ACCOUNT_A, ACCOUNT_B)]) {
      const { out } = await scenario(pi, [SLOT_A], config(SLOT_A, observation(SLOT_A)));
      assert.match(out, /^configuredMatch: unknown$/m, out);
      assert.match(out, /^last reading: none for this account$/m, out);
    }
  });

  it('expected A, no observation row, live A: match', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [], config(SLOT_A, null));
    assert.match(out, /^configuredMatch: match$/m);
    assert.match(out, /^last observation: none$/m);
  });

  it('expected unset: unset', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(null, observation(SLOT_A)));
    assert.match(out, /^expected account: unset$/m);
    assert.match(out, /^configuredMatch: unset$/m);
  });
});

describe('qlb codex pi-status: report', () => {
  it('shows the managed label, the last observation and the matching reading with its age', async () => {
    const { code, out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], config(SLOT_A, observation(SLOT_A)));
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`^pi account: ${PREFIX_A} \\(managed\\)$`, 'm'));
    assert.match(out, new RegExp(`^expected account: ${PREFIX_A}$`, 'm'));
    assert.match(out, new RegExp(`^last observation: ok at ${new Date(NOW - 60_000).toISOString()} for ${PREFIX_A}$`, 'm'));
    assert.match(out, new RegExp(`^next eligible: ${new Date(NOW - 1_000).toISOString()}$`, 'm'));
    assert.match(out, /^last reading: .* 60s old \(fresh\): 42% of 300m window/m);
  });

  it('reports each identity status with no account', async () => {
    const cells: Array<[unknown, string]> = [
      [undefined, 'no-pi-login'], [PLACEHOLDER, 'qlb-placeholder'],
      [piEntry(ACCOUNT_A, ACCOUNT_B), 'unattributed'], [{ access: 'x' }, 'pi-auth-unreadable'],
    ];
    for (const [pi, status] of cells) {
      const { code, out } = await scenario(pi, [], {});
      assert.equal(code, 0, out);
      assert.match(out, new RegExp(`^pi account: none \\(${status}\\)$`, 'm'));
    }
  });

  it('a malformed observation row shows unknown', async () => {
    const { out } = await scenario(piEntry(ACCOUNT_A), [], config(null, '{'));
    assert.match(out, /^last observation: unknown$/m);
  });

  it('with no qlb.db prints Pi\'s account and exits 0 without creating one', async () => {
    const f = piCodexFixture();
    try {
      writePiAuth(f, piEntry(ACCOUNT_A));
      assert.equal(await run(f), 0);
      assert.deepEqual(f.out, [`pi account: ${PREFIX_A}`, 'no QLB database']);
      assert.equal(existsSync(f.dbPath), false);
      assert.deepEqual(readdirSync(dirname(f.dbPath)), []);
    } finally {
      removeFixture(f);
    }
  });

  it('refuses an older schema with exit 1 and leaves the database unchanged', async () => {
    const f = piCodexFixture();
    try {
      writePiAuth(f, piEntry(ACCOUNT_A));
      seedDb(f, [SLOT_A], config(SLOT_A, observation(SLOT_A)));
      const db = openStoreConnection(f.dbPath);
      db.exec('PRAGMA user_version = 5');
      db.close();
      const before = dbState(f);
      assert.equal(await run(f), 1);
      assert.match(f.err.join('\n'), /schema/);
      assert.deepEqual(dbState(f), before);
    } finally {
      removeFixture(f);
    }
  });

  it('a corrupt database exits 1 with a fixed message', async () => {
    const f = piCodexFixture();
    try {
      writePiAuth(f, piEntry(ACCOUNT_A));
      writeFileSync(f.dbPath, `not sqlite ${REFRESH_MARKER}`);
      assert.equal(await run(f), 1);
      assert.deepEqual(f.err, ['qlb codex pi-status: input unavailable']);
    } finally {
      removeFixture(f);
    }
  });

  it('rejects arguments with exit 2', async () => {
    const f = piCodexFixture();
    try {
      assert.equal(await run(f, ['--probe']), 2);
    } finally {
      removeFixture(f);
    }
  });
});

describe('qlb codex pi-status: read-only and redacted (plan S1, P6)', () => {
  it('leaves qlb.db, its directory and Pi auth unchanged', async () => {
    const f = piCodexFixture();
    try {
      writePiAuth(f, piEntry(ACCOUNT_A));
      seedDb(f, [SLOT_A], config(SLOT_A, observation(SLOT_A)));
      const before = dbState(f);
      const pi = { bytes: readFileSync(f.piPath), mtimeMs: statSync(f.piPath).mtimeMs };
      assert.equal(await run(f), 0);
      assert.deepEqual(dbState(f), before);
      assert.deepEqual({ bytes: readFileSync(f.piPath), mtimeMs: statSync(f.piPath).mtimeMs }, pi);
    } finally {
      removeFixture(f);
    }
  });

  it('prints no token, refresh token, email or full account id', async () => {
    for (const settings of [config(SLOT_A, observation(SLOT_A)), config(SLOT_B, observation(SLOT_B))]) {
      const { out } = await scenario(piEntry(ACCOUNT_A), [SLOT_A], settings);
      for (const secret of [accessToken(ACCOUNT_A), 'access-marker', REFRESH_MARKER, EMAIL, ACCOUNT_A, ACCOUNT_B, USER]) {
        assert.equal(out.includes(secret), false, `${secret} leaked`);
      }
    }
  });

  it('Pi auth that changes between reads is pi-auth-unreadable', async () => {
    const f = piCodexFixture();
    execFileSync('mkfifo', [f.piPath]);
    const writer = 'const fs = require("fs"); for (let i = 0; ; i++) fs.writeFileSync(process.argv[1], process.argv[2 + (i % 2)]);';
    const contents = [ACCOUNT_A, ACCOUNT_B].map((account) => JSON.stringify({ 'openai-codex': piEntry(account) }));
    const child = spawn(process.execPath, ['-e', writer, f.piPath, ...contents], { stdio: 'ignore' });
    try {
      seedDb(f, [SLOT_A], {});
      assert.equal(await run(f), 0);
      assert.equal(f.out[0], 'pi account: none (pi-auth-unreadable)');
    } finally {
      child.kill('SIGKILL');
      removeFixture(f);
    }
  });
});
