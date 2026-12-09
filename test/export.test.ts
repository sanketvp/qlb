import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { runCodexPiAccountCommand } from '../src/commands/codex-pi-account';
import { runCodexPiStatusCommand } from '../src/commands/codex-pi-status';
import { cacheOnlyExport } from '../src/export';
import { beginCutover } from '../src/lifecycle';
import { openStore } from '../src/store';
import {
  ACCOUNT_A, ACCOUNT_B, EMAIL, PREFIX_A, PREFIX_B, SLOT_A, SLOT_B, USER,
  context, inFixture, piEntry, seedDb, writePiAuth,
} from '../test-support/pi-codex-fixtures';

const cliPath = join(__dirname, '..', 'src', 'cli.js');
const frozenNow = join(__dirname, '..', 'test-support', 'frozen-now.js');

type CliResult = { status: number; stdout: string; stderr: string };

function runExport(dbPath: string | undefined, preload?: string, env: NodeJS.ProcessEnv = {}): CliResult {
  const args = [preload ? `--require=${preload}` : '', cliPath, 'export', '--cache-only', '--json'].filter(Boolean);
  try {
    const stdout = execFileSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', ...env, ...(dbPath === undefined ? {} : { QLB_DB_PATH: dbPath }) },
      timeout: 5_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const error = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      status: typeof error.status === 'number' ? error.status : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function fixtureDb(includeExternalCache = false): { path: string; now: number; freshAt: number; staleAt: number; poolRecordedAt: number } {
  const root = mkdtempSync(join(tmpdir(), 'qlb-export-'));
  const path = join(root, 'qlb.db');
  const now = Date.now();
  const freshAt = now - 300_000 + 1_000;
  const staleAt = now - 300_000 - 1_000;
  const poolRecordedAt = now - 60_000;
  const store = openStore(path);
  try {
    beginCutover(store, poolRecordedAt - 1);
    store.upsertAccount('anthropic-a', 'anthropic', 'account-a');
    store.upsertAccount('anthropic-b', 'anthropic', 'account-b');
    store.recordPiExportTargetsIfEmptyClassified('anthropic', () => ({
      recordedAt: poolRecordedAt,
      complete: false,
      targets: [
        { provider: 'anthropic' as const, target: 'pi-a', slotAccountId: 'anthropic-a', lineageFp: 'not-exported-a', recordedAt: poolRecordedAt },
        { provider: 'anthropic' as const, target: 'pi-b', slotAccountId: 'anthropic-b', lineageFp: 'not-exported-b', recordedAt: poolRecordedAt },
      ],
      members: [
        { target: 'pi-a', slotAccountId: 'anthropic-a' },
        { target: 'pi-b', slotAccountId: 'anthropic-b' },
        { target: 'pi-unmatched', slotAccountId: null },
      ],
    }), () => ({ ok: true }));
    store.upsertSnapshot('anthropic-a', 'five-hour', {
      usedPct: 12,
      remaining: 88,
      fetchedAt: freshAt,
      source: 'provider-poll',
      confidence: 'authoritative',
    });
    store.upsertSnapshot('anthropic-a', 'seven-day', {
      usedPct: 75,
      fetchedAt: staleAt,
      source: 'headers',
      confidence: 'advisory',
    });
    if (includeExternalCache) {
      store.upsertSnapshot('anthropic-b', 'five-hour', {
        usedPct: 25,
        fetchedAt: freshAt,
        source: 'external-cache',
        confidence: 'unknown',
      });
    }
  } finally {
    store.close();
  }
  return { path, now, freshAt, staleAt, poolRecordedAt };
}

describe('cache-only export', () => {
  it('demotes fresh readings after a later failed provider attempt', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-failed-poll-'));
    const path = join(root, 'qlb.db');
    const now = Date.now();
    const store = openStore(path);
    try {
      store.upsertAccount('anthropic-a', 'anthropic', 'account-a');
      store.upsertSnapshot('anthropic-a', '5h', {
        usedPct: 12,
        fetchedAt: now - 60_000,
        source: 'provider-poll',
        confidence: 'authoritative',
      });
      store.recordUsagePollResult('anthropic', 'anthropic-a', {
        attemptedAt: Math.floor(now / 1_000),
        status: 'http-429',
        http429: true,
      });
    } finally {
      store.close();
    }

    assert.equal(cacheOnlyExport(now, path).readings[0]?.routingAuthority, 'display-only');
  });

  it('demotes failed providerless legacy usage_polls attempts', () => {
    const fixture = fixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      db.exec('DROP TABLE usage_polls; CREATE TABLE usage_polls (account_id TEXT PRIMARY KEY, last_attempt_at INTEGER, last_status TEXT);');
      db.prepare('INSERT INTO usage_polls VALUES (?, ?, ?)').run('anthropic-a', Math.floor(Date.now() / 1_000), 'http-429');
    } finally {
      db.close();
    }

    assert.equal(cacheOnlyExport(Date.now(), fixture.path).readings[0]?.routingAuthority, 'display-only');
  });

  it('demotes provider rows superseded by a newer provider observation', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-superseded-'));
    const path = join(root, 'qlb.db');
    const now = Date.now();
    const store = openStore(path);
    try {
      store.upsertAccount('anthropic-a', 'anthropic', 'account-a');
      store.upsertSnapshot('anthropic-a', '5h', {
        usedPct: 12, fetchedAt: now, source: 'provider-poll', confidence: 'authoritative',
      });
      store.upsertSnapshot('anthropic-a', '7d', {
        usedPct: 12, fetchedAt: now - 60_000, source: 'provider-poll', confidence: 'authoritative',
      });
    } finally {
      store.close();
    }

    assert.deepEqual(cacheOnlyExport(now, path).readings.map((reading) => ({
      bucket: reading.bucket, routingAuthority: reading.routingAuthority,
    })), [
      { bucket: '5h', routingAuthority: 'fresh-provider' },
      { bucket: '7d', routingAuthority: 'display-only' },
    ]);
  });

  it('marks a fresh direct reading without a percentage as display-only', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-no-percentage-'));
    const path = join(root, 'qlb.db');
    const now = Date.now();
    const store = openStore(path);
    try {
      store.upsertAccount('kimi-a', 'kimi-coding', 'kimi');
      store.upsertSnapshot('kimi-a', '5h', {
        usedPct: null,
        fetchedAt: now,
        source: 'provider-poll',
        confidence: 'authoritative',
      });
    } finally {
      store.close();
    }

    assert.equal(cacheOnlyExport(now, path).readings[0]?.routingAuthority, 'display-only');
  });

  it('emits stored readings with timestamps and stale flags without changing the database', () => {
    const fixture = fixtureDb(true);
    const before = hash(fixture.path);
    // The export reads the fixture's clock, so the 1 s margins around the stale line hold however late the child starts.
    const result = runExport(fixture.path, frozenNow, { QLB_TEST_NOW: String(fixture.now) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(hash(fixture.path), before);

    const body = JSON.parse(result.stdout) as {
      exportedAt: number;
      readings: Array<{ bucket: string; fetchedAt: number; stale: boolean; routingAuthority: string; accountId: string; provider: string; source: string; status: string }>;
      surfaces: Array<{ id: string; recordedAt: number; complete: boolean; members: Array<{ target: string; accountId: string | null; readings: unknown[] }> }>;
    };
    assert.equal(body.exportedAt, fixture.now);
    assert.deepEqual(body.readings.map((reading) => ({
      bucket: reading.bucket,
      fetchedAt: reading.fetchedAt,
      stale: reading.stale,
      accountId: reading.accountId,
      provider: reading.provider,
      source: reading.source,
      status: reading.status,
      routingAuthority: reading.routingAuthority,
    })), [
      { bucket: 'five-hour', fetchedAt: fixture.freshAt, stale: false, accountId: 'anthropic-a', provider: 'anthropic', source: 'provider-poll', status: 'active', routingAuthority: 'fresh-provider' },
      { bucket: 'seven-day', fetchedAt: fixture.staleAt, stale: true, accountId: 'anthropic-a', provider: 'anthropic', source: 'headers', status: 'active', routingAuthority: 'display-only' },
      { bucket: 'five-hour', fetchedAt: fixture.freshAt, stale: false, accountId: 'anthropic-b', provider: 'anthropic', source: 'external-cache', status: 'active', routingAuthority: 'display-only' },
    ]);
    assert.deepEqual(body.surfaces, [{
      id: 'anthropic-pi-pool',
      source: 'pool-inventory',
      recordedAt: fixture.poolRecordedAt,
      complete: false,
      members: [
        { target: 'pi-a', accountId: 'anthropic-a', readings: body.readings.slice(0, 2) },
        { target: 'pi-b', accountId: 'anthropic-b', readings: body.readings.slice(2) },
        { target: 'pi-unmatched', accountId: null, readings: [] },
      ],
    }]);
    assert.doesNotMatch(result.stdout, /lineage/i);
    assert.equal(result.stdout.includes('not-exported-a'), false);
    assert.equal(result.stdout.includes('not-exported-b'), false);
  });

  it('omits surfaces when no persisted Anthropic Pi targets exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-empty-'));
    const path = join(root, 'qlb.db');
    const store = openStore(path);
    store.close();
    assert.deepEqual(cacheOnlyExport(Date.now(), path).surfaces, []);
  });

  it('preserves ordinary readings when an older database lacks inventory tables', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-legacy-'));
    const path = join(root, 'qlb.db');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE snapshots (account_id TEXT NOT NULL, bucket TEXT NOT NULL, used_pct REAL, used REAL, limit_val REAL, remaining REAL, reset_at INTEGER, fetched_at INTEGER NOT NULL, source TEXT NOT NULL, confidence TEXT NOT NULL);
      `);
      db.prepare(`INSERT INTO accounts VALUES ('legacy-anthropic', 'anthropic', 'legacy', 'active')`).run();
      db.prepare(`INSERT INTO snapshots VALUES ('legacy-anthropic', '5h', 25, NULL, NULL, NULL, NULL, 1700000000000, 'poll', 'authoritative')`).run();
    } finally {
      db.close();
    }
    const result = runExport(path);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).surfaces, []);
    assert.equal(JSON.parse(result.stdout).readings[0].accountId, 'legacy-anthropic');
    assert.equal('piCodex' in JSON.parse(result.stdout), false);
  });

  it('omits target mappings until an inventory is recorded', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-target-only-'));
    const path = join(root, 'qlb.db');
    const store = openStore(path);
    try {
      beginCutover(store, 1);
      store.replacePiExportTargets('anthropic', [{
        provider: 'anthropic', target: 'legacy-target', slotAccountId: 'legacy-account', lineageFp: 'legacy-fp', recordedAt: 1,
      }]);
    } finally {
      store.close();
    }
    assert.deepEqual(cacheOnlyExport(Date.now(), path).surfaces, []);
  });

  it('serves persisted pool inventory only in active lifecycle states', () => {
    const fixture = fixtureDb();
    const setState = (state: string | null) => {
      const db = new DatabaseSync(fixture.path);
      try {
        if (state === null) db.exec('DELETE FROM lifecycle');
        else db.prepare('UPDATE lifecycle SET state = ?').run(state);
      } finally {
        db.close();
      }
    };
    for (const state of ['cutting-over', 'cutover', 'retired']) {
      setState(state);
      assert.equal(cacheOnlyExport(Date.now(), fixture.path).surfaces.length, 1, state);
    }
    for (const state of ['undoing', 'rolled-back', 'aborted']) {
      setState(state);
      assert.deepEqual(cacheOnlyExport(Date.now(), fixture.path).surfaces, [], state);
    }
    setState(null);
    assert.deepEqual(cacheOnlyExport(Date.now(), fixture.path).surfaces, []);
    const store = openStore(fixture.path);
    try {
      beginCutover(store, Date.now());
      (store as unknown as { db: DatabaseSync }).db.prepare("UPDATE lifecycle SET state = 'retired'").run();
    } finally {
      store.close();
    }
    assert.deepEqual(cacheOnlyExport(Date.now(), fixture.path).surfaces, []);
  });

  it('requires a new inventory after beginning a new lifecycle generation', () => {
    const fixture = fixtureDb();
    const store = openStore(fixture.path);
    const beganAt = Date.now();
    const recordedAt = beganAt + 1;
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare("UPDATE lifecycle SET state = 'closed'").run();
      beginCutover(store, beganAt);
      assert.deepEqual(cacheOnlyExport(Date.now(), fixture.path).surfaces, []);

      const recorded = store.recordPiExportTargetsIfEmptyClassified('anthropic', () => ({
        recordedAt,
        complete: true,
        targets: [],
        members: [
          { target: 'pi-a', slotAccountId: 'anthropic-a' },
          { target: 'pi-b', slotAccountId: 'anthropic-b' },
        ],
      }), () => ({ ok: true }));
      assert.equal(recorded.ok, true);
    } finally {
      store.close();
    }
    const [surface] = cacheOnlyExport(Date.now(), fixture.path).surfaces;
    assert.equal(surface?.recordedAt, recordedAt);
    assert.equal(surface?.complete, true);
  });

  it('refuses a database schema newer than this build without output rows', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-export-newer-'));
    const path = join(root, 'qlb.db');
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA user_version = 7');
    } finally {
      db.close();
    }
    const result = runExport(path);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /newer than this binary/);
  });

  it('uses the configured database path', () => {
    const fixture = fixtureDb();
    const home = mkdtempSync(join(tmpdir(), 'qlb-export-home-'));
    mkdirSync(join(home, '.qlb'));
    writeFileSync(join(home, '.qlb', 'config.json'), JSON.stringify({ dbPath: fixture.path }));
    const result = runExport(undefined, undefined, { QLB_HOME: home });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).readings.length, 2);
  });

  it('does not load provider adapters or credential modules', () => {
    const fixture = fixtureDb();
    const guard = join(mkdtempSync(join(tmpdir(), 'qlb-export-guard-')), 'guard.cjs');
    writeFileSync(guard, `
const Module = require('node:module');
const load = Module._load;
const allowed = new Set(['./export', './config', './home', './schema-version', './usage-freshness', './pi-codex-observation']);
Module._load = function(request, parent, isMain) {
  if (!isMain && !request.startsWith('node:') && !allowed.has(request)) {
    throw new Error('forbidden module loaded: ' + request);
  }
  return load.call(this, request, parent, isMain);
};
`);
    const result = runExport(fixture.path, guard);
    assert.equal(result.status, 0, result.stderr);
  });

  it('keeps ordinary commands in the invoking process', () => {
    const guard = join(mkdtempSync(join(tmpdir(), 'qlb-cli-guard-')), 'guard.cjs');
    writeFileSync(guard, `
const childProcess = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = () => { throw new Error('unexpected child process'); };
}
`);
    const output = execFileSync(process.execPath, [`--require=${guard}`, cliPath, '--list-commands', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: mkdtempSync(join(tmpdir(), 'qlb-cli-home-')) },
    });
    assert.ok(JSON.parse(output).includes('status'));
  });

  it('spends under 200 ms of CPU and never blocks for seconds on a fixture export in process', () => {
    const fixture = fixtureDb();
    const startedAt = performance.now();
    const started = process.cpuUsage();
    const output = cacheOnlyExport(Date.now(), fixture.path);
    const spent = process.cpuUsage(started);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(output.readings.length, 2);
    assert.ok((spent.user + spent.system) / 1_000 < 200);
    assert.ok(elapsedMs < 5_000, `export took ${elapsedMs} ms`);
  });
});

describe('cache-only export: the Pi Codex block (SAN-210 S3)', () => {
  const NOW = 1_800_000_000_000;
  const EXPECTED = 'pi.codex.expectedAccount';
  const OBSERVATION = 'pi.codex.observation';
  const READING = { usedPct: 42, resetAtMs: NOW + 3_600_000, windowMin: 300, source: 'provider-poll', confidence: 'authoritative' };
  const NONE = { status: 'none', slotIdPrefix: null, managedSlot: null, observedAtMs: null, nextEligibleAtMs: null, lastOk: null };

  function observation(slotId: string | null, fields: { status?: string; fetchedAtMs?: number } = {}): string {
    return JSON.stringify({
      v: 1, slotId, managedSlot: slotId !== null, status: fields.status ?? 'ok', observedAtMs: NOW - 60_000,
      lastAttemptAtMs: NOW - 61_000, retryAfterUntilMs: null, nextEligibleAtMs: NOW - 1_000,
      lastOk: slotId === null ? null : { slotId, fetchedAtMs: fields.fetchedAtMs ?? NOW - 60_000, readings: [READING] },
    });
  }

  async function piCodexFor(config: Record<string, string>) {
    let block: unknown;
    await inFixture((f) => {
      seedDb(f, [SLOT_A], config);
      block = cacheOnlyExport(NOW, f.dbPath).piCodex;
    });
    return block;
  }

  it('shows the last observation, the expected account and their match, with prefixes only', async () => {
    const block = await piCodexFor({ [EXPECTED]: SLOT_A, [OBSERVATION]: observation(SLOT_A) });
    assert.deepEqual(block, {
      status: 'ok', slotIdPrefix: PREFIX_A, managedSlot: true, observedAtMs: NOW - 60_000, nextEligibleAtMs: NOW - 1_000,
      expectedSlotIdPrefix: PREFIX_A, configuredMatch: 'match',
      lastOk: { slotIdPrefix: PREFIX_A, fetchedAtMs: NOW - 60_000, readings: [READING], stale: false, routingAuthority: 'display-only' },
    });
    for (const id of [SLOT_A, ACCOUNT_A, USER]) assert.equal(JSON.stringify(block).includes(id), false, `${id} exported`);
  });

  it('compares the expected account with the observation: mismatch, unknown and unset', async () => {
    assert.deepEqual(await piCodexFor({ [EXPECTED]: SLOT_A, [OBSERVATION]: observation(SLOT_B) }), {
      status: 'ok', slotIdPrefix: PREFIX_B, managedSlot: true, observedAtMs: NOW - 60_000, nextEligibleAtMs: NOW - 1_000,
      expectedSlotIdPrefix: PREFIX_A, configuredMatch: 'mismatch',
      lastOk: { slotIdPrefix: PREFIX_B, fetchedAtMs: NOW - 60_000, readings: [READING], stale: false, routingAuthority: 'display-only' },
    });
    assert.deepEqual(await piCodexFor({ [EXPECTED]: SLOT_A, [OBSERVATION]: observation(null, { status: 'no-pi-login' }) }), {
      status: 'no-pi-login', slotIdPrefix: null, managedSlot: false, observedAtMs: NOW - 60_000, nextEligibleAtMs: NOW - 1_000,
      expectedSlotIdPrefix: PREFIX_A, configuredMatch: 'unknown', lastOk: null,
    });
    assert.deepEqual(await piCodexFor({ [OBSERVATION]: observation(SLOT_A) }), {
      status: 'ok', slotIdPrefix: PREFIX_A, managedSlot: true, observedAtMs: NOW - 60_000, nextEligibleAtMs: NOW - 1_000,
      expectedSlotIdPrefix: null, configuredMatch: 'unset',
      lastOk: { slotIdPrefix: PREFIX_A, fetchedAtMs: NOW - 60_000, readings: [READING], stale: false, routingAuthority: 'display-only' },
    });
  });

  it('with no observation row the status is none, and an expected account is unknown', async () => {
    assert.deepEqual(await piCodexFor({}), { ...NONE, expectedSlotIdPrefix: null, configuredMatch: 'unset' });
    assert.deepEqual(await piCodexFor({ [EXPECTED]: SLOT_A }), { ...NONE, expectedSlotIdPrefix: PREFIX_A, configuredMatch: 'unknown' });
  });

  it('a malformed observation row is unknown', async () => {
    for (const text of ['{', JSON.stringify({ v: 2 }), JSON.stringify({ ...JSON.parse(observation(SLOT_A)), observedAtMs: 'soon' })]) {
      assert.deepEqual(await piCodexFor({ [EXPECTED]: SLOT_A, [OBSERVATION]: text }), {
        ...NONE, status: 'unknown', expectedSlotIdPrefix: PREFIX_A, configuredMatch: 'unknown',
      }, text);
    }
  });

  it('marks lastOk stale only past 5 minutes, or when it is in the future', async () => {
    const staleAt = async (fetchedAtMs: number) => (await piCodexFor({ [OBSERVATION]: observation(SLOT_A, { fetchedAtMs }) }) as { lastOk: { stale: boolean } }).lastOk.stale;
    assert.equal(await staleAt(NOW - 300_000), false);
    assert.equal(await staleAt(NOW - 300_001), true);
    assert.equal(await staleAt(NOW + 1), true);
  });

  it('follows pi-account set --current and clear, and keeps the observation\'s basis when Pi has moved on', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A));
    seedDb(f, [SLOT_A], { [OBSERVATION]: observation(SLOT_A) });
    const match = () => (cacheOnlyExport(NOW, f.dbPath).piCodex as { configuredMatch: string } | undefined)?.configuredMatch;
    assert.equal(match(), 'unset');
    assert.equal(await runCodexPiAccountCommand(['set', '--current'], context(f)), 0);
    assert.equal(match(), 'match');
    writePiAuth(f, piEntry(ACCOUNT_B));
    assert.equal(match(), 'match', 'the export compares with the last observation, not with Pi now');
    assert.equal(await runCodexPiStatusCommand([], context(f), { now: () => NOW }), 0);
    assert.ok(f.out.includes('configuredMatch: mismatch'), 'pi-status compares with Pi now');
    assert.equal(await runCodexPiAccountCommand(['clear'], context(f)), 0);
    assert.equal(match(), 'unset');
  }));

  it('the CLI export prints the block and leaves the database unchanged', () => inFixture((f) => {
    seedDb(f, [SLOT_A], { [EXPECTED]: SLOT_A, [OBSERVATION]: observation(SLOT_A) });
    const wal = () => { try { return readFileSync(`${f.dbPath}-wal`).length; } catch { return 0; } };
    const before = { hash: hash(f.dbPath), wal: wal() };
    const result = runExport(f.dbPath, frozenNow, { QLB_TEST_NOW: String(NOW) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual({ hash: hash(f.dbPath), wal: wal() }, before);
    const body = JSON.parse(result.stdout) as { piCodex?: { configuredMatch: string; status: string } };
    assert.equal(body.piCodex?.status, 'ok');
    assert.equal(body.piCodex?.configuredMatch, 'match');
    for (const id of [SLOT_A, SLOT_B, ACCOUNT_A, ACCOUNT_B, USER, EMAIL]) assert.equal(result.stdout.includes(id), false, `${id} exported`);
  }));
});
