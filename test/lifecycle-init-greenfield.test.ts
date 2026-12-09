import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { runExecutingCommand } from '../src/app';
import { createLifecycleCommand } from '../src/commands/lifecycle';
import { defaultConfig } from '../src/config';
import { commandPresence, type CommandLookup } from '../src/credential-backends';
import {
  GREENFIELD_TEST_HOST, greenfieldEntryDecision, initGreenfield, type GreenfieldDeps, type GreenfieldEntryFacts,
} from '../src/greenfield';
import { lifecyclePhase } from '../src/lifecycle-read';
import { openStore, openStoreConnection } from '../src/store';
import { FakeHost, MACHINE_ID } from '../test-support/greenfield-fixtures';

const ATTEST = '--confirm-no-cswap-history';
const PIN_KEY = 'credentials.backend';
const EVIDENCE_KEY = 'lifecycle.greenfieldEvidence';
const M1 = { platform: 'linux' as const, stage: 'm1' as const };
const OTHER_MACHINE_ID = 'fedcba9876543210fedcba9876543210';
const ROOT_IGNORES_MODES = process.getuid?.() === 0 && 'root ignores file modes';

interface Fixture { home: string; dbPath: string; qlbDir: string; host: FakeHost }

function fixture(machineId: string | null = MACHINE_ID): Fixture {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'gf-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'gf-root-'));
  return { home, dbPath: defaultConfig(home).dbPath, qlbDir: join(home, '.qlb'), host: new FakeHost(root, machineId) };
}

interface Run { code: number; stdout: string[]; stderr: string[]; json: Record<string, unknown> | undefined }

function parsed(stdout: string[]): Record<string, unknown> | undefined {
  if (stdout.length !== 1) return undefined;
  try { return JSON.parse(stdout[0]) as Record<string, unknown>; } catch { return undefined; }
}

async function init(f: Fixture, options: { args?: string[]; deps?: GreenfieldDeps } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const config = { ...defaultConfig(f.home), dbPath: f.dbPath };
  const command = createLifecycleCommand({ greenfield: { ...f.host.deps(), site: M1, ...options.deps } });
  const code = await runExecutingCommand({ command, args: ['init-greenfield', ...(options.args ?? [ATTEST, '--json'])] }, {
    config, env: { QLB_TEST_MODE: '1', QLB_HOME: f.home }, home: f.home,
    stdout: (message) => stdout.push(message), stderr: (message) => stderr.push(message),
    loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  });
  return { code, stdout, stderr, json: parsed(stdout) };
}

function assertRefused(run: Run, code: string): void {
  assert.equal(run.code, 3, JSON.stringify(run));
  assert.equal(run.json?.ok, false, JSON.stringify(run));
  assert.equal(run.json?.code, code, JSON.stringify(run));
}

interface Stored { rows: Record<string, unknown>[]; pin: string | undefined; evidence: string | undefined }

/** The lifecycle rows and the two greenfield config values, through a writable open so a crashed WAL reads as the next open sees it. */
function stored(f: Fixture): Stored {
  if (!existsSync(f.dbPath)) return { rows: [], pin: undefined, evidence: undefined };
  const db = new DatabaseSync(f.dbPath);
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));
    const rows = tables.has('lifecycle') ? db.prepare('SELECT * FROM lifecycle ORDER BY id').all() as Record<string, unknown>[] : [];
    const read = (key: string): string | undefined => tables.has('config')
      ? (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value
      : undefined;
    return { rows: rows.map((row) => ({ ...row })), pin: read(PIN_KEY), evidence: read(EVIDENCE_KEY) };
  } finally { db.close(); }
}

function assertNoGreenfieldState(f: Fixture): void {
  assert.deepEqual(stored(f), { rows: [], pin: undefined, evidence: undefined });
}

function keyIdOf(key: Buffer): string {
  return createHmac('sha256', key).update('qlb credkey id v1').digest().subarray(0, 16).toString('hex');
}

function credkey(f: Fixture): Buffer {
  return readFileSync(join(f.qlbDir, '.credkey'));
}

const EMPTY_SHA256 = createHash('sha256').digest('hex');

function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        files.set(`${relative(root, path)}/`, 'dir');
        walk(path);
      } else {
        files.set(relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex'));
      }
    }
  };
  walk(root);
  return files;
}

/** Every file keeps its bytes and none is added, except the WAL index and an empty WAL a read-only reader of a WAL store leaves. */
function assertNothingWritten(before: Map<string, string>, after: Map<string, string>): void {
  const added = [...after.keys()].filter((path) => !before.has(path));
  assert.deepEqual(added.filter((path) => path !== join('.qlb', 'qlb.db-shm') && path !== join('.qlb', 'qlb.db-wal')), []);
  const wal = after.get(join('.qlb', 'qlb.db-wal'));
  assert.ok(wal === undefined || wal === EMPTY_SHA256, 'the WAL holds no frame');
  assert.deepEqual(new Map([...after].filter(([path]) => before.has(path))), before);
}

async function assertRefusedWithoutWrites(f: Fixture, code: string, deps: GreenfieldDeps = {}, args?: string[]): Promise<Run> {
  const before = snapshot(f.home);
  const run = await init(f, { deps, args });
  if (args === undefined) assertRefused(run, code);
  assertNothingWritten(before, snapshot(f.home));
  return run;
}

function seededStore(f: Fixture, sql: string): void {
  openStore(f.dbPath).close();
  const db = new DatabaseSync(f.dbPath);
  try { db.exec(sql); } finally { db.close(); }
}

function assertInitialised(f: Fixture, run: Run, machineId = MACHINE_ID): void {
  assert.equal(run.code, 0, JSON.stringify(run));
  assert.equal(run.json?.ok, true);
  assert.equal(run.json?.outcome, 'initialised');
  const { rows, pin, evidence } = stored(f);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.state, 'cutover');
  assert.equal(row.note, 'greenfield');
  assert.equal(typeof row.began_at, 'number');
  for (const field of ['cutover_at', 'window_end', 'extended_at', 'undo_began_at', 'rollback_at', 'retired_at', 'closed_at', 'drill_began_at', 'drill_done_at', 'pre_fence_state']) {
    assert.equal(row[field], null, field);
  }
  const key = credkey(f);
  assert.equal(key.length, 32);
  assert.equal(statSync(join(f.qlbDir, '.credkey')).mode & 0o777, 0o600);
  const expectedPin = { kind: 'linux-file', machineId, keyId: keyIdOf(key) };
  assert.deepEqual(JSON.parse(pin!), expectedPin);
  assert.deepEqual(run.json?.pin, expectedPin);
  assert.ok(!existsSync(join(f.qlbDir, 'credentials-linux.json')), 'init saves no credential');
  const record = JSON.parse(evidence!) as { attestation: string; passes: Array<{ at: number; content: string; evidence: { verdict: string; surfaces: Array<{ surface: string; state: string }> } }> };
  assert.equal(record.attestation, ATTEST);
  assert.equal(record.passes.length, 2);
  for (const pass of record.passes) {
    assert.equal(typeof pass.at, 'number');
    assert.equal(pass.content, 'absent');
    assert.equal(pass.evidence.verdict, 'absent');
    assert.deepEqual(pass.evidence.surfaces.map(({ surface, state }) => [surface, state]), [
      ['data-dir', 'absent'], ['executable', 'absent'], ['python-module', 'absent'], ['process', 'absent'],
      ['user-units', 'absent'], ['system-units', 'absent'], ['user-cron', 'absent'], ['system-cron', 'absent'],
    ]);
  }
  for (const secret of [key.toString('hex'), key.toString('base64')]) assert.ok(!evidence!.includes(secret) && !pin!.includes(secret));
  const phase = lifecyclePhase(f.dbPath);
  assert.deepEqual(phase, { available: true, phase: 'cutover', greenfield: true });
}

const GOOD: GreenfieldEntryFacts = {
  site: M1, attested: true, backend: 'linux-file', machineId: 'readable', initialised: 'none',
  passes: [{ content: 'absent', evidence: 'absent' }, { content: 'absent', evidence: 'absent' }], key: 'usable', inTransaction: 'absent',
};

describe('greenfieldEntryDecision', () => {
  it('commits only when every fact is in its good state, and takes the first rule that applies', () => {
    const cases: Array<[Partial<GreenfieldEntryFacts>, ReturnType<typeof greenfieldEntryDecision>]> = [
      [{}, { kind: 'commit' }],
      [{ site: { platform: 'linux', stage: 'm2' } }, { kind: 'commit' }],
      [{ site: { platform: 'darwin', stage: 'm1' } }, { kind: 'refuse', code: 'greenfield-linux-only' }],
      [{ site: { platform: 'darwin', stage: 'dark' }, attested: false }, { kind: 'refuse', code: 'greenfield-linux-only' }],
      [{ site: { platform: 'linux', stage: 'dark' }, attested: false }, { kind: 'refuse', code: 'linux-port-dark' }],
      [{ attested: false, backend: 'linux-libsecret' }, { kind: 'refuse', code: 'greenfield-attestation-missing' }],
      [{ attested: false, backend: 'unknown' }, { kind: 'refuse', code: 'greenfield-attestation-missing' }],
      [{ backend: 'unknown', machineId: 'unreadable' }, { kind: 'refuse', code: 'greenfield-backend-unknown' }],
      [{ backend: 'linux-libsecret', machineId: 'unreadable' }, { kind: 'refuse', code: 'greenfield-backend-unsupported' }],
      [{ backend: 'pending' }, { kind: 'continue' }],
      [{ machineId: 'unreadable' }, { kind: 'refuse', code: 'greenfield-machine-id-unknown' }],
      [{ machineId: 'pending' }, { kind: 'continue' }],
      [{ initialised: 'match', passes: [{ content: 'present', evidence: 'present' }] }, { kind: 'already-initialised' }],
      [{ initialised: 'unknown' }, { kind: 'refuse', code: 'store-state-unknown' }],
      [{ initialised: 'credential-host-changed' }, { kind: 'refuse', code: 'credential-host-changed' }],
      [{ initialised: 'credential-key-foreign' }, { kind: 'refuse', code: 'credential-key-foreign' }],
      [{ initialised: 'credential-backend-changed' }, { kind: 'refuse', code: 'credential-backend-changed' }],
      [{ initialised: 'pending' }, { kind: 'continue' }],
      [{ passes: [] }, { kind: 'continue' }],
      [{ passes: [{ content: 'present', evidence: 'present' }] }, { kind: 'refuse', code: 'store-not-empty' }],
      [{ passes: [{ content: 'unknown', evidence: 'present' }] }, { kind: 'refuse', code: 'store-state-unknown' }],
      [{ passes: [{ content: 'absent', evidence: 'present' }] }, { kind: 'refuse', code: 'cswap-trace-present' }],
      [{ passes: [{ content: 'absent', evidence: 'unknown' }] }, { kind: 'refuse', code: 'cswap-trace-unknown' }],
      [{ passes: [{ content: 'absent', evidence: 'absent' }], key: 'pending' }, { kind: 'continue' }],
      [{ passes: [{ content: 'absent', evidence: 'absent' }] }, { kind: 'continue' }],
      [{ key: 'foreign', passes: [GOOD.passes[0], { content: 'present', evidence: 'present' }] }, { kind: 'refuse', code: 'credential-key-foreign' }],
      [{ passes: [GOOD.passes[0], { content: 'absent', evidence: 'present' }] }, { kind: 'refuse', code: 'cswap-trace-present' }],
      [{ passes: [GOOD.passes[0], { content: 'present', evidence: 'absent' }] }, { kind: 'refuse', code: 'store-not-empty' }],
      [{ inTransaction: 'pending' }, { kind: 'continue' }],
      [{ inTransaction: 'present' }, { kind: 'refuse', code: 'store-not-empty' }],
      [{ inTransaction: 'unknown' }, { kind: 'refuse', code: 'store-state-unknown' }],
    ];
    for (const [change, expected] of cases) {
      assert.deepEqual(greenfieldEntryDecision({ ...GOOD, ...change }), expected, JSON.stringify(change));
    }
  });

  it('never commits unless the host is Linux past dark, attested, file-backed, identified, unclaimed, clean twice, keyed and clean in the transaction', () => {
    const pass = (content: 'absent' | 'present', evidence: 'absent' | 'unknown') => ({ content, evidence });
    const passLists = [[], [pass('absent', 'absent')], [pass('absent', 'absent'), pass('absent', 'absent')],
      [pass('present', 'absent'), pass('absent', 'absent')], [pass('absent', 'absent'), pass('absent', 'unknown')]];
    let commits = 0;
    for (const platform of ['linux', 'darwin'] as const) for (const stage of ['dark', 'm1', 'm2'] as const)
    for (const attested of [true, false]) for (const backend of ['linux-file', 'linux-libsecret', 'unknown', 'pending'] as const)
    for (const machineId of ['readable', 'unreadable', 'pending'] as const)
    for (const initialised of ['none', 'unknown', 'match', 'credential-key-foreign', 'pending'] as const)
    for (const passes of passLists) for (const key of ['usable', 'foreign', 'pending'] as const)
    for (const inTransaction of ['absent', 'present', 'unknown', 'pending'] as const) {
      const facts: GreenfieldEntryFacts = { site: { platform, stage }, attested, backend, machineId, initialised, passes, key, inTransaction };
      const decision = greenfieldEntryDecision(facts);
      const good = platform === 'linux' && stage !== 'dark' && attested && backend === 'linux-file' && machineId === 'readable'
        && initialised === 'none' && passes.length === 2 && passes.every((p) => p.content === 'absent' && p.evidence === 'absent')
        && key === 'usable' && inTransaction === 'absent';
      assert.equal(decision.kind === 'commit', good, JSON.stringify(facts));
      if (decision.kind === 'commit') commits += 1;
    }
    assert.equal(commits, 2);
  });
});

describe('qlb lifecycle init-greenfield', () => {
  it('initialises an empty home: one greenfield cutover row, the pin and the evidence record', async () => {
    const f = fixture();
    assertInitialised(f, await init(f));
    assert.ok(f.host.calls.filter((call) => call === 'python3').length === 2, 'the probes ran twice');
  });

  it('prints the outcome as text without --json', async () => {
    const f = fixture();
    const first = await init(f, { args: [ATTEST] });
    assert.equal(first.code, 0);
    assert.deepEqual(first.stdout, ['lifecycle: cutover (greenfield); credentials pinned to linux-file']);
    const again = await init(f, { args: [ATTEST] });
    assert.deepEqual([again.code, again.stdout], [0, ['lifecycle init-greenfield: already-initialised']]);
    const refused = fixture();
    refused.host.write('/home/u/.claude-swap-backup/x', 'x');
    const run = await init(refused, { args: [ATTEST] });
    assert.equal(run.code, 3);
    assert.equal(run.stderr[0], 'qlb lifecycle init-greenfield: refused: cswap-trace-present');
    assert.ok(run.stderr.some((line) => line.includes('data-dir') && line.includes('/home/u/.claude-swap-backup')), run.stderr.join('\n'));
  });

  it('adopts a .credkey left with no credential file, and pins its id', async () => {
    const f = fixture();
    mkdirSync(f.qlbDir, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    writeFileSync(join(f.qlbDir, '.credkey'), key, { mode: 0o600 });
    assertInitialised(f, await init(f));
    assert.deepEqual(credkey(f), key);
  });

  it('accepts what a release install, doctor, export and why leave in a fresh home', async () => {
    const f = fixture();
    mkdirSync(f.qlbDir, { recursive: true, mode: 0o700 });
    const db = openStoreConnection(f.dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('keychain.helperCheckIdentityHash', 'a'.repeat(64));
    } finally { db.close(); }
    openStore(f.dbPath).close();
    openStore(f.dbPath).close();
    assertInitialised(f, await init(f));
  });

  describe('refuses with nothing written', () => {
    it('off Linux, before opening or creating a store', async () => {
      const f = fixture();
      await assertRefusedWithoutWrites(f, 'greenfield-linux-only', { site: { platform: 'darwin', stage: 'm1' } });
      assert.ok(!existsSync(f.dbPath));
      assert.ok(!existsSync(join(f.qlbDir, 'backups')));
      assert.deepEqual(f.host.calls, [], 'no probe ran');

      const existing = fixture();
      openStore(existing.dbPath).close();
      const mtime = statSync(existing.dbPath).mtimeMs;
      await assertRefusedWithoutWrites(existing, 'greenfield-linux-only', { site: { platform: 'darwin', stage: 'm2' } });
      assert.equal(statSync(existing.dbPath).mtimeMs, mtime);
    });

    it('on a dark Linux build', async () => {
      const f = fixture();
      await assertRefusedWithoutWrites(f, 'linux-port-dark', { site: { platform: 'linux', stage: 'dark' } });
      assert.ok(!existsSync(f.qlbDir));
      assert.deepEqual(f.host.calls, []);
    });

    it('without the owner attestation, as a usage error', async () => {
      for (const args of [['--json'], [], ['--confirm', '--json'], [ATTEST, '--bogus']]) {
        const f = fixture();
        const run = await assertRefusedWithoutWrites(f, '', {}, args);
        assert.equal(run.code, 2, args.join(' '));
        assert.match(run.stderr.join('\n'), /usage: qlb lifecycle init-greenfield --confirm-no-cswap-history \[--json\]/);
        assert.ok(!existsSync(f.qlbDir));
        assert.deepEqual(f.host.calls, []);
      }
    });

    it('when the credential backend is not the Linux file store', async () => {
      const f = fixture();
      await assertRefusedWithoutWrites(f, 'greenfield-backend-unsupported', { commandPresence: () => 'present' });
      assert.ok(!existsSync(f.qlbDir));
    });

    it('when the secret-tool lookup itself fails, rather than reading it as absent', async () => {
      const f = fixture();
      const looked: string[] = [];
      await assertRefusedWithoutWrites(f, 'greenfield-backend-unknown', { commandPresence: (name) => { looked.push(name); return 'unknown'; } });
      assert.deepEqual(looked, ['secret-tool']);
      assert.ok(!existsSync(f.qlbDir));
      assert.deepEqual(f.host.calls, []);
    });

    it('when no machine id can be read', async () => {
      await assertRefusedWithoutWrites(fixture(null), 'greenfield-machine-id-unknown');
      const invalid = fixture(null);
      invalid.host.write('/etc/machine-id', 'uninitialized\n');
      invalid.host.write('/var/lib/dbus/machine-id', `${OTHER_MACHINE_ID}\n`);
      await assertRefusedWithoutWrites(invalid, 'greenfield-machine-id-unknown');
    });

    it('when /etc/machine-id cannot be read, even with a D-Bus machine id', { skip: ROOT_IGNORES_MODES }, async () => {
      const f = fixture();
      f.host.write('/var/lib/dbus/machine-id', `${OTHER_MACHINE_ID}\n`);
      chmodSync(f.host.real('/etc/machine-id'), 0o000);
      try {
        await assertRefusedWithoutWrites(f, 'greenfield-machine-id-unknown');
      } finally { chmodSync(f.host.real('/etc/machine-id'), 0o600); }
    });

    it('when the store holds state', async () => {
      const f = fixture();
      seededStore(f, "INSERT INTO claude_slots (account_id, slot_num, config_json, added_at) VALUES ('a', 1, '{}', 1)");
      const run = await assertRefusedWithoutWrites(f, 'store-not-empty');
      assert.ok(JSON.stringify(run.json?.findings).includes('claude_slots'));
      assert.ok(!existsSync(join(f.qlbDir, '.credkey')));

      const closed = fixture();
      seededStore(closed, "INSERT INTO lifecycle (state, began_at, closed_at) VALUES ('rolled-back', 1, 2)");
      await assertRefusedWithoutWrites(closed, 'store-not-empty');
    });

    it('when a credential file exists beside its key', async () => {
      const f = fixture();
      mkdirSync(f.qlbDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(f.qlbDir, '.credkey'), randomBytes(32), { mode: 0o600 });
      writeFileSync(join(f.qlbDir, 'credentials-linux.json'), JSON.stringify({ version: 1, algo: 'aes-256-gcm', items: {} }), { mode: 0o600 });
      await assertRefusedWithoutWrites(f, 'store-not-empty');
    });

    it('when a claude-swap trace is present', async () => {
      const f = fixture();
      f.host.write('/home/u/.local/share/claude-swap/state.json', '{}');
      const run = await assertRefusedWithoutWrites(f, 'cswap-trace-present');
      assert.ok(JSON.stringify(run.json?.findings).includes('/home/u/.local/share/claude-swap'));
    });

    it('when a claude-swap surface cannot be inspected', async () => {
      const f = fixture();
      f.host.answers.set('crontab -l', { kind: 'failed', reason: 'timed out' });
      const run = await assertRefusedWithoutWrites(f, 'cswap-trace-unknown');
      assert.ok(JSON.stringify(run.json?.findings).includes('user-cron'));
    });
  });

  describe('after the store is open', () => {
    it('refuses evidence that turns up between the two probe passes', async () => {
      const f = fixture();
      let finds = 0;
      f.host.onRun = (key) => {
        if (key === 'python3' && ++finds === 2) f.host.answers.set('python3', { kind: 'exited', status: 0, stdout: 'present\n', stderr: '' });
      };
      assertRefused(await init(f), 'cswap-trace-present');
      assertNoGreenfieldState(f);
    });

    it('refuses credential-key-foreign, creating no key, when a credential file appears before the key step', async () => {
      const f = fixture();
      f.host.onRun = (key) => {
        if (key === 'python3' && !existsSync(join(f.qlbDir, 'credentials-linux.json'))) {
          mkdirSync(f.qlbDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(f.qlbDir, 'credentials-linux.json'), JSON.stringify({ version: 1, algo: 'aes-256-gcm', items: {} }), { mode: 0o600 });
        }
      };
      assertRefused(await init(f), 'credential-key-foreign');
      assert.ok(!existsSync(join(f.qlbDir, '.credkey')));
      assertNoGreenfieldState(f);
    });

    it('re-checks the store inside the transaction', async () => {
      for (const sql of [
        "INSERT INTO lifecycle (state, began_at) VALUES ('pre-cutover', 1)",
        "INSERT INTO claude_slots (account_id, slot_num, config_json, added_at) VALUES ('a', 1, '{}', 1)",
        "INSERT INTO config (key, value) VALUES ('pi.owner', 'x')",
      ]) {
        const f = fixture();
        const onStep = (step: string): void => {
          if (step !== 'second-pass') return;
          const db = new DatabaseSync(f.dbPath);
          try { db.exec(sql); } finally { db.close(); }
        };
        assertRefused(await init(f, { deps: { onStep } }), 'store-not-empty');
        const { rows, pin, evidence } = stored(f);
        assert.ok(rows.every((row) => row.note !== 'greenfield'), sql);
        assert.deepEqual([pin, evidence], [undefined, undefined], sql);
      }
    });

    it('reports already-initialised when another init commits while this one runs', async () => {
      const f = fixture();
      let nested: Promise<Run> | undefined;
      const onStep = (step: string): void => {
        if (step === 'first-pass') nested ??= init(f);
      };
      const run = await init(f, { deps: { onStep } });
      const inner = await nested!;
      assert.equal(inner.json?.outcome, 'initialised', JSON.stringify(inner));
      assert.deepEqual([run.code, run.json], [0, { ok: true, outcome: 'already-initialised' }]);
      assert.equal(stored(f).rows.length, 1);
    });
  });

  describe('a second run', () => {
    it('on an initialised host reports already-initialised and writes nothing', async () => {
      const f = fixture();
      assertInitialised(f, await init(f));
      const before = snapshot(f.home);
      const calls = f.host.calls.length;
      const again = await init(f);
      assert.deepEqual([again.code, again.json], [0, { ok: true, outcome: 'already-initialised' }]);
      assertNothingWritten(before, snapshot(f.home));
      assert.equal(f.host.calls.length, calls, 'no probe ran');
    });

    it('refuses when the host or the key no longer matches the pin', async () => {
      const moved = fixture();
      assertInitialised(moved, await init(moved));
      moved.host.write('/etc/machine-id', `${OTHER_MACHINE_ID}\n`);
      await assertRefusedWithoutWrites(moved, 'credential-host-changed');

      const rekeyed = fixture();
      assertInitialised(rekeyed, await init(rekeyed));
      writeFileSync(join(rekeyed.qlbDir, '.credkey'), randomBytes(32), { mode: 0o600 });
      await assertRefusedWithoutWrites(rekeyed, 'credential-key-foreign');

      const unkeyed = fixture();
      assertInitialised(unkeyed, await init(unkeyed));
      rmSync(join(unkeyed.qlbDir, '.credkey'));
      await assertRefusedWithoutWrites(unkeyed, 'credential-key-foreign');
    });
  });
});

describe('commandPresence', () => {
  it('finds a command on the PATH and reports a missing one as absent', () => {
    assert.equal(commandPresence('sh'), 'present');
    assert.equal(commandPresence('qlb-no-such-command-7f3a'), 'absent');
  });

  it('only looks a name up, never runs it as shell syntax', () => {
    const marker = join(mkdtempSync(join(process.env.QLB_HOME!, 'lookup-')), 'ran');
    assert.equal(commandPresence(`sh; touch ${marker}`), 'absent');
    assert.ok(!existsSync(marker));
  });

  it('reads only status 0, 1 and 127 as an answer; a spawn error, a signal or any other status is unknown', () => {
    const seen: string[][] = [];
    const answering = (answer: ReturnType<CommandLookup>): CommandLookup => (file, args) => {
      seen.push([file, ...args]);
      return answer;
    };
    const cases: Array<[ReturnType<CommandLookup>, string]> = [
      [{ status: 0, signal: null }, 'present'],
      [{ status: 1, signal: null }, 'absent'],
      [{ status: 127, signal: null }, 'absent'],
      [{ status: 2, signal: null }, 'unknown'],
      [{ status: 126, signal: null }, 'unknown'],
      [{ status: null, signal: 'SIGKILL' }, 'unknown'],
      [{ status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), { code: 'ETIMEDOUT' }) }, 'unknown'],
      [{ status: null, signal: null, error: Object.assign(new Error('spawnSync /bin/sh EAGAIN'), { code: 'EAGAIN' }) }, 'unknown'],
      [{ status: 0, signal: null, error: new Error('late') }, 'unknown'],
    ];
    for (const [answer, expected] of cases) {
      assert.equal(commandPresence('secret-tool', answering(answer)), expected, JSON.stringify(answer));
    }
    assert.equal(seen[0][0], '/bin/sh');
    assert.equal(seen[0].at(-1), 'secret-tool');
    assert.ok(!seen[0].slice(0, -1).some((arg) => arg.includes('secret-tool')), 'the name is an argument, not part of the script');
  });
});

describe('the test host seam', () => {
  it('is read only in test mode', () => {
    const global = globalThis as Record<symbol, unknown>;
    const beganAt = (env: NodeJS.ProcessEnv): unknown => {
      const f = fixture();
      const outcome = initGreenfield({ attested: true, dbPath: f.dbPath, home: f.home, env }, { ...f.host.deps(), site: M1 });
      assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
      return stored(f).rows[0].began_at;
    };
    try {
      global[GREENFIELD_TEST_HOST] = { now: () => 42 };
      assert.equal(beganAt({ QLB_TEST_MODE: '1' }), 42);
      assert.notEqual(beganAt({}), 42);
    } finally {
      delete global[GREENFIELD_TEST_HOST];
    }
  });

  it('is named in src/ only by the greenfield module', () => {
    const src = join(__dirname, '..', '..', 'src');
    const named = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => /GREENFIELD_TEST_HOST|qlb\.greenfieldHost\.test/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(src, path));
    assert.deepEqual(named, ['greenfield.ts']);
  });
});

const CHILD = join(__dirname, '..', 'test-support', 'greenfield-init-child.js');

interface ChildRun { status: number | null; signal: NodeJS.Signals | null; result: Run | undefined }

function childArgs(f: Fixture, mode: string): string[] {
  return ['--disable-warning=ExperimentalWarning', CHILD, f.home, f.host.root, mode];
}

function childResult(stdout: string): Run | undefined {
  if (stdout === '') return undefined;
  const run = JSON.parse(stdout) as Omit<Run, 'json'>;
  return { ...run, json: parsed(run.stdout) };
}

describe('crashes and races between processes', () => {
  for (const step of ['key-ready', 'second-pass', 'row-inserted', 'pin-written']) {
    it(`a kill at ${step} leaves no row, pin or evidence, and the next init adopts the key`, async () => {
      const f = fixture();
      const crashed = spawnSync(process.execPath, childArgs(f, `crash:${step}`), { encoding: 'utf8', timeout: 60_000 });
      assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
      assertNoGreenfieldState(f);
      const key = credkey(f);
      assertInitialised(f, await init(f));
      assert.deepEqual(credkey(f), key);
    });
  }

  it('a child reads the host the test built and never rewrites it', () => {
    const f = fixture(OTHER_MACHINE_ID);
    const go = join(f.host.root, 'go');
    writeFileSync(go, '');
    const child = spawnSync(process.execPath, childArgs(f, `wait:${go}`), { encoding: 'utf8', timeout: 60_000 });
    const run = childResult(child.stdout);
    assert.ok(run, child.stderr);
    assertInitialised(f, run, OTHER_MACHINE_ID);
  });

  it('two concurrent inits make one row and one pin', async () => {
    const f = fixture();
    const go = join(f.host.root, 'go');
    const runs = [0, 1].map(() => new Promise<ChildRun>((resolve) => {
      const child = spawn(process.execPath, childArgs(f, `wait:${go}`), { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
      child.on('close', (status, signal) => resolve({ status, signal, result: childResult(out) }));
    }));
    for (let i = 0; i < 3000 && readdirSync(f.host.root).filter((name) => name.endsWith('.ready')).length < 2; i += 1) await sleep(10);
    writeFileSync(go, '');
    const results = await Promise.all(runs);
    const outcomes = results.map(({ result }) => result?.json?.outcome ?? result?.json?.code).sort();
    assert.equal(outcomes.filter((outcome) => outcome === 'initialised').length, 1, JSON.stringify(results));
    for (const { status, result } of results) {
      assert.ok(
        (status === 0 && ['initialised', 'already-initialised'].includes(String(result?.json?.outcome))) || status === 3,
        JSON.stringify(result),
      );
    }
    const { rows, pin } = stored(f);
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(pin!), { kind: 'linux-file', machineId: MACHINE_ID, keyId: keyIdOf(credkey(f)) });
  });
});

const CLI = join(__dirname, '..', 'src', 'cli.js');
const PRELOADS = ['linux-platform', 'linux-port-m1', 'greenfield-host'];

function cli(f: Fixture, args: string[]): { code: number | null; stdout: string; stderr: string } {
  const argv = ['--disable-warning=ExperimentalWarning', ...PRELOADS.flatMap((name) => ['--require', join(__dirname, '..', 'test-support', `${name}.js`)]), CLI, ...args];
  const result = spawnSync(process.execPath, argv, {
    encoding: 'utf8', cwd: f.home, timeout: 120_000,
    env: { PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: f.home, HOME: f.home, QLB_TEST_GREENFIELD_ROOT: f.host.root },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function cliInit(f: Fixture): Run {
  const result = cli(f, ['lifecycle', 'init-greenfield', ATTEST, '--json']);
  const stdout = result.stdout.trim() === '' ? [] : [result.stdout.trim()];
  return { code: result.code ?? -1, stdout, stderr: [result.stderr], json: parsed(stdout) };
}

describe('the runbook order through the built CLI on Linux at m1', () => {
  it('reads the host the test built and never rewrites it', () => {
    const f = fixture(OTHER_MACHINE_ID);
    assertInitialised(f, cliInit(f), OTHER_MACHINE_ID);
  });

  it('S4 as the first command on an empty home', () => {
    const f = fixture();
    assertInitialised(f, cliInit(f));
    const status = cli(f, ['lifecycle', 'status', '--json']);
    assert.equal(status.code, 0, status.stderr);
    assert.deepEqual([JSON.parse(status.stdout).state, JSON.parse(status.stdout).greenfield], ['cutover', true]);
  });

  it('S2 release install and doctor, S3 export and why, then S4, then S4 again', () => {
    const f = fixture();
    mkdirSync(dirname(f.dbPath), { recursive: true, mode: 0o700 });
    const db = openStoreConnection(f.dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('keychain.helperCheckIdentityHash', 'a'.repeat(64));
    } finally { db.close(); }
    for (const args of [['doctor'], ['export', '--cache-only', '--json'], ['why']]) {
      const run = cli(f, args);
      assert.notEqual(run.code, null, `${args.join(' ')} did not finish`);
    }
    assert.ok(readdirSync(join(f.qlbDir, 'backups')).length > 0, 'doctor opened the store');
    assertInitialised(f, cliInit(f));
    const again = cliInit(f);
    assert.deepEqual([again.code, again.json], [0, { ok: true, outcome: 'already-initialised' }]);
    assert.equal(stored(f).rows.length, 1);
  });
});
