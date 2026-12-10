import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { credentialWithRefresh } from '../test-support/claude-fixtures';
import { fakeProcRoot, procIdentity, provenReader } from '../test-support/fake-proc';
import { piReleaseFixture } from '../test-support/pi-release-fixture';
import { defaultConfig } from '../src/config';
import { credentialFingerprint } from '../src/anthropic-oauth';
import { createCutoverCommand } from '../src/commands/cutover';
import { runExecutingCommand } from '../src/app';
import { CSWAP_ANTHROPIC_STORE, CONSUME_STATE } from '../src/cswap-consume';
import { CUTOVER_BEGIN_IN_PROGRESS, PI_PROVIDERS, beginCutover, commitCutover, phase } from '../src/lifecycle';
import type { CswapAgent } from '../src/cswap-agent';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';

// The other commit tests feed ps rows; on Linux, commit reads /proc unless a test pins ps.
process.env.QLB_TEST_PROCESS_IDENTITY = 'ps';

const support = join(__dirname, '..', '..', 'test-support');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildV4Store } = require(join(support, 'v4-fixture.cjs')) as {
  buildV4Store: (path: string, rows?: Array<Record<string, unknown>>) => string;
};

function fixture(createStore = true): { root: string; dbPath: string; context: CommandContext; output: string[]; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), 'qlb-cutover-command-'));
  const dbPath = join(root, 'qlb.db');
  if (createStore) {
    const store = openStore(dbPath);
    store.close();
  }
  const config = { ...defaultConfig(root), dbPath };
  const output: string[] = [];
  return {
    root,
    dbPath,
    output,
    context: {
      stdout: (line) => output.push(line),
      stderr: (line) => output.push(line),
      env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root },
      config,
      loadConfig: () => config,
      home: root,
      registerSecret: () => {},
      deliverSecret: () => {},
      knownSecrets: () => [],
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

class TestKeychain {
  private readonly values = new Map<string, string>();

  async get(service: string, account: string): Promise<string> {
    const value = this.values.get(`${service}\0${account}`);
    if (value === undefined) throw new Error('item not found');
    return value;
  }

  async set(service: string, account: string, value: string): Promise<void> {
    this.values.set(`${service}\0${account}`, value);
  }
}

function prepareDeferredCommit(dbPath: string): void {
  const store = openStore(dbPath);
  try {
    beginCutover(store, 10);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`INSERT INTO claude_slots (account_id, slot_num, config_json, added_at)
        VALUES (?, ?, ?, ?)`).run('claude-a', 1, '{}', 10);
    } finally { db.close(); }
    store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-a', toAccount: 'claude-b', trigger: 'manual', outcome: 'ok' });
    store.recordSwitch({ provider: 'anthropic', fromAccount: 'claude-b', toAccount: 'claude-a', trigger: 'manual', outcome: 'ok' });
    store.setConfig('keychain.liveItemsAuthorizedAt', '19');
    store.upsertMigration(CSWAP_ANTHROPIC_STORE, CONSUME_STATE, '{}', 20);
  } finally { store.close(); }
}

test('begin dry-run is read-only for missing and v4 stores', async () => {
  const missing = fixture(false);
  try {
    const code = await runExecutingCommand({ command: createCutoverCommand(), args: ['begin', '--dry-run', '--json'] }, missing.context);
    assert.equal(code, 0);
    assert.equal(existsSync(missing.dbPath), false);
    assert.deepEqual(JSON.parse(missing.output[0]!), { ok: true, phase: 'pre-cutover', wouldBegin: true });
  } finally { missing.cleanup(); }

  const v4 = fixture(false);
  try {
    buildV4Store(v4.dbPath);
    const before = readFileSync(v4.dbPath);
    const beforeMtime = statSync(v4.dbPath).mtimeMs;

    const code = await runExecutingCommand({ command: createCutoverCommand(), args: ['begin', '--dry-run', '--json'] }, v4.context);

    assert.equal(code, 3);
    assert.deepEqual(readFileSync(v4.dbPath), before);
    assert.equal(statSync(v4.dbPath).mtimeMs, beforeMtime);
    assert.deepEqual(v4.output, ['qlb cutover: refused: schema-migration-required']);
  } finally { v4.cleanup(); }
});

test('begin calls the injected agent in S57 order', async () => {
  const f = fixture();
  try {
    const calls: string[] = [];
    const agent: CswapAgent = {
      bootout: () => { calls.push('bootout'); return { ok: true }; },
      disable: () => { calls.push('disable'); return { ok: true }; },
      movePlist: () => { calls.push('movePlist'); return { ok: true }; },
      drain: () => { calls.push('drain'); return { ok: true }; },
      restorePlist: () => { calls.push('restorePlist'); return { ok: true }; },
    };
    let factoryCalls = 0;
    const command = createCutoverCommand({
      makeAgent: (ctx) => {
        factoryCalls += 1;
        assert.equal(ctx, f.context);
        return agent;
      },
    });

    assert.equal(await command.execute!(['begin', '--json'], f.context), 0);
    assert.equal(factoryCalls, 1);
    assert.deepEqual(calls, ['bootout', 'disable', 'movePlist', 'drain']);
    assert.deepEqual(JSON.parse(f.output[0]!), { ok: true, state: 'cutting-over' });
  } finally {
    f.cleanup();
  }
});

test('commit records release_sha', async () => {
  const f = fixture();
  try {
    const sha = 'a'.repeat(40);
    const releaseDir = join(f.root, 'app', sha);
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, 'release.json'), JSON.stringify({ sha, digest: 'b'.repeat(64) }));
    symlinkSync(sha, join(f.root, 'app', 'current'));
    prepareDeferredCommit(f.dbPath);

    const command = createCutoverCommand();
    assert.equal(await command.execute!(['commit', '--pi-deferred', '--json'], f.context), 0);
    assert.equal(JSON.parse(f.output[0]!).row.releaseSha, sha);
    const store = openStore(f.dbPath);
    try { assert.equal(phase(store).releaseSha, sha); } finally { store.close(); }
  } finally {
    f.cleanup();
  }
});

const DEPLOYED = { 'pi.deployedAt': String(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000) };
const PI_STARTED_BEFORE_DEPLOY = '  101 Sat Oct 25 11:59:59 2025 pi\n';
const PI_STARTED_IN_DEPLOY_SECOND = '  103 Sat Oct 25 12:00:00 2025 pi\n';
const PI_STARTED_AFTER_DEPLOY = '  102 Sat Oct 25 12:00:01 2025 pi\n';

function preparePiCommit(dbPath: string, config: Record<string, string>, targetProvider = 'anthropic'): void {
  prepareDeferredCommit(dbPath);
  const store = openStore(dbPath);
  try {
    for (const provider of PI_PROVIDERS) store.setConfig(`pi.${provider}.state`, 'migrated');
    for (const [key, value] of Object.entries(config)) store.setConfig(key, value);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('INSERT INTO pi_export_targets (provider, target, slot_account_id, lineage_fp, recorded_at) VALUES (?, ?, ?, ?, ?)')
        .run(targetProvider, 'pool', 'claude-a', 'fp', 1);
    } finally { db.close(); }
  } finally { store.close(); }
}

for (const route of [['--pi-deferred'], []]) {
  const label = route.length > 0 ? 'commit --pi-deferred' : 'commit';

  test(`${label} with a shared Pi target commits once no stale Pi session is alive`, async () => {
    const f = fixture();
    try {
      preparePiCommit(f.dbPath, DEPLOYED);
      const command = createCutoverCommand({ piProcessList: () => PI_STARTED_AFTER_DEPLOY });

      assert.equal(await command.execute!(['commit', ...route, '--json'], f.context), 0);
      const result = JSON.parse(f.output[0]!) as { ok: boolean; state: string };
      assert.equal(result.ok, true);
      assert.equal(result.state, 'cutover');
    } finally { f.cleanup(); }
  });

  test(`${label} with a shared Pi target refuses while a stale Pi session is alive or cannot be ruled out`, async () => {
    const cases: Array<{ name: string; list: () => string; code: string; config?: Record<string, string> }> = [
      { name: 'stale session', list: () => PI_STARTED_BEFORE_DEPLOY + PI_STARTED_AFTER_DEPLOY, code: 'pi-stale-sessions-shared' },
      { name: 'start in the deployment second', list: () => PI_STARTED_IN_DEPLOY_SECOND, code: 'pi-stale-sessions-shared' },
      { name: 'stored counts are ignored', list: () => PI_STARTED_BEFORE_DEPLOY, code: 'pi-stale-sessions-shared',
        config: { ...DEPLOYED, 'pi.staleSessionCount': '0', 'pi.staleSessions': 'false' } },
      { name: 'unreadable ps output', list: () => 'not a ps record', code: 'pi-stale-sessions-unknown' },
      { name: 'ps failure', list: () => { throw new Error('ps failed'); }, code: 'pi-stale-sessions-unknown' },
      { name: 'no deployment time', list: () => PI_STARTED_AFTER_DEPLOY, code: 'pi-stale-sessions-unknown', config: {} },
      { name: 'unrecorded deploy', list: () => PI_STARTED_AFTER_DEPLOY, code: 'pi-stale-sessions-unknown',
        config: { ...DEPLOYED, 'pi.deployPending': 'fixture-hash' } },
    ];
    for (const item of cases) {
      const f = fixture();
      try {
        preparePiCommit(f.dbPath, item.config ?? DEPLOYED);
        const command = createCutoverCommand({ piProcessList: item.list });

        assert.equal(await command.execute!(['commit', ...route, '--json'], f.context), 3, item.name);
        assert.deepEqual(JSON.parse(f.output[0]!), { ok: false, code: item.code, state: 'cutting-over' }, item.name);
      } finally { f.cleanup(); }
    }
  });

  test(`${label} refuses when a Pi deploy changes the record while the sessions are checked`, async () => {
    const cases: Array<{ name: string; deploy: Record<string, string> }> = [
      { name: 'deploy marked pending', deploy: { 'pi.deployPending': 'fixture-next' } },
      { name: 'deploy recorded', deploy: { 'pi.deployedAt': String(Date.parse('Sat Oct 25 12:00:05 2025 UTC') / 1_000), 'pi.extensionHash': 'fixture-next' } },
      { name: 'redeploy in the same second', deploy: { 'pi.extensionHash': 'fixture-next' } },
    ];
    for (const item of cases) {
      const f = fixture();
      try {
        preparePiCommit(f.dbPath, { ...DEPLOYED, 'pi.extensionHash': 'fixture-current' });
        let deployWrote = false;
        const command = createCutoverCommand({
          piProcessList: () => {
            const db = new DatabaseSync(f.dbPath);
            try {
              db.exec('PRAGMA busy_timeout = 0');
              const write = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
              for (const [key, value] of Object.entries(item.deploy)) write.run(key, value);
              deployWrote = true;
            } finally { db.close(); }
            return PI_STARTED_AFTER_DEPLOY;
          },
        });

        assert.equal(await command.execute!(['commit', ...route, '--json'], f.context), 3, item.name);
        assert.deepEqual(JSON.parse(f.output[0]!), { ok: false, code: 'pi-stale-sessions-unknown', state: 'cutting-over' }, item.name);
        assert.equal(deployWrote, true, `${item.name}: the session check does not hold the database write lock`);
      } finally { f.cleanup(); }
    }
  });

  test(`${label} without a shared Anthropic target does not depend on Pi sessions`, async () => {
    const f = fixture();
    try {
      preparePiCommit(f.dbPath, DEPLOYED, 'openai-codex');
      const command = createCutoverCommand({ piProcessList: () => PI_STARTED_BEFORE_DEPLOY });

      assert.equal(await command.execute!(['commit', ...route, '--json'], f.context), 0);
    } finally { f.cleanup(); }
  });
}

test('commit never commits through a database whose Pi deploy another database has since replaced', async () => {
  for (const route of [['--pi-deferred'], []]) {
    const f = fixture();
    try {
      const release = piReleaseFixture(f.root);
      release.deploy(f.dbPath, 1, 'Sat Oct 25 12:00:00 2025');
      mkdirSync(join(f.root, 'b'));
      release.deploy(join(f.root, 'b', 'qlb.db'), 2, 'Mon Oct 27 12:00:00 2025');
      preparePiCommit(f.dbPath, {});
      const command = createCutoverCommand({ piProcessList: () => '  301 Sun Oct 26 12:00:00 2025 pi\n' });

      assert.equal(await command.execute!(['commit', ...route, '--json'], f.context), 3, route.join(' '));
      assert.deepEqual(JSON.parse(f.output[0]!), { ok: false, code: 'pi-stale-sessions-unknown', state: 'cutting-over' });
    } finally { f.cleanup(); }
  }
});

test('commit never commits when another database deploys to Pi while the sessions are checked', async () => {
  const f = fixture();
  try {
    const release = piReleaseFixture(f.root);
    release.deploy(f.dbPath, 1, 'Sat Oct 25 12:00:00 2025');
    mkdirSync(join(f.root, 'b'));
    preparePiCommit(f.dbPath, {});
    const command = createCutoverCommand({
      piProcessList: () => { release.deploy(join(f.root, 'b', 'qlb.db'), 2, 'Mon Oct 27 12:00:00 2025'); return '  301 Sun Oct 26 12:00:00 2025 pi\n'; },
    });

    assert.equal(await command.execute!(['commit', '--pi-deferred', '--json'], f.context), 3);
    assert.deepEqual(JSON.parse(f.output[0]!), { ok: false, code: 'pi-stale-sessions-unknown', state: 'cutting-over' });
  } finally { f.cleanup(); }
});

test('commit never commits when this database\'s bytes return during the check after another deploy replaced them', async () => {
  const f = fixture();
  try {
    const release = piReleaseFixture(f.root);
    const dbB = join(f.root, 'b', 'qlb.db');
    release.deploy(f.dbPath, 1, 'Sat Oct 25 12:00:00 2025');
    mkdirSync(join(f.root, 'b'));
    release.deploy(dbB, 2, 'Mon Oct 27 12:00:00 2025');
    preparePiCommit(f.dbPath, {});
    const command = createCutoverCommand({
      piProcessList: () => { release.deploy(dbB, 1, 'Tue Oct 28 12:00:00 2025'); return '  301 Sun Oct 26 12:00:00 2025 pi\n'; },
    });

    assert.equal(await command.execute!(['commit', '--pi-deferred', '--json'], f.context), 3);
    assert.deepEqual(JSON.parse(f.output[0]!), { ok: false, code: 'pi-stale-sessions-unknown', state: 'cutting-over' });
  } finally { f.cleanup(); }
});

test('commit commits through the database whose deploy is installed', async () => {
  const f = fixture();
  try {
    piReleaseFixture(f.root).deploy(f.dbPath, 1, 'Sat Oct 25 12:00:00 2025');
    preparePiCommit(f.dbPath, {});

    assert.equal(await createCutoverCommand({ piProcessList: () => '  301 Sun Oct 26 12:00:00 2025 pi\n' }).execute!(['commit', '--pi-deferred', '--json'], f.context), 0);
  } finally { f.cleanup(); }
});

test('commit finds a stale session in any locale and past 1 MiB of process table', {
  skip: process.platform === 'linux' && 'outside test mode, commit reads /proc on Linux, not ps',
}, async () => {
  const f = fixture();
  const saved = { QLB_TEST_MODE: process.env.QLB_TEST_MODE, PATH: process.env.PATH, LC_ALL: process.env.LC_ALL };
  try {
    preparePiCommit(f.dbPath, DEPLOYED);
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ps'), [
      '#!/bin/sh',
      'if [ "$LC_ALL" = C ]; then date="Sat Oct 25"; else date="Sat 25 Oct"; fi',
      'awk -v d="$date" \'BEGIN { p = sprintf("%1000s", ""); gsub(/ /, "x", p); for (i = 0; i < 1100; i++) print "  " 1000 + i " " d " 12:00:01 2025 node " p }\'',
      'echo "  101 $date 11:59:59 2025 pi"',
      '',
    ].join('\n'));
    chmodSync(join(bin, 'ps'), 0o755);
    delete process.env.QLB_TEST_MODE;
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.LC_ALL = 'en_GB.UTF-8';

    assert.equal(await createCutoverCommand().execute!(['commit', '--pi-deferred', '--json'], f.context), 3);
    assert.equal(JSON.parse(f.output[0]!).code, 'pi-stale-sessions-shared');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    f.cleanup();
  }
});

test('commit never reads the real process table in test mode', async () => {
  const f = fixture();
  try {
    preparePiCommit(f.dbPath, DEPLOYED);

    assert.equal(await createCutoverCommand().execute!(['commit', '--pi-deferred', '--json'], f.context), 3);
    assert.equal(JSON.parse(f.output[0]!).code, 'pi-stale-sessions-unknown');
  } finally { f.cleanup(); }
});

test('a test process stays guarded when the command context lacks the flag', async () => {
  const f = fixture();
  const saved = process.env.QLB_TEST_MODE;
  process.env.QLB_TEST_MODE = '1';
  try {
    const { QLB_TEST_MODE: _dropped, ...env } = f.context.env;
    const command = createCutoverCommand();

    assert.equal(await command.execute!(['begin', '--json'], { ...f.context, env }), 3);
    assert.equal(JSON.parse(f.output[0]!).code, 'cswap-agent-not-yet-available');
  } finally {
    if (saved === undefined) delete process.env.QLB_TEST_MODE;
    else process.env.QLB_TEST_MODE = saved;
    f.cleanup();
  }
});

test('test mode without an injected agent never reaches launchctl', async () => {
  const f = fixture();
  try {
    const command = createCutoverCommand();

    assert.equal(await command.execute!(['begin', '--json'], f.context), 3);
    assert.deepEqual(JSON.parse(f.output[0]!), {
      ok: false,
      code: 'cswap-agent-not-yet-available',
      state: 'cutting-over',
      nextStep: 'C-swap may still be stopping. Run: qlb cutover abort',
    });
  } finally {
    f.cleanup();
  }
});

test('cutover begin then abort with no QLB agent installed ends aborted with C-swap restored', async () => {
  const f = fixture();
  const savedTestMode = process.env.QLB_TEST_MODE;
  delete process.env.QLB_TEST_MODE;
  try {
    const calls: string[] = [];
    const agent: CswapAgent = {
      bootout: () => { calls.push('cswap-bootout'); return { ok: true }; },
      disable: () => { calls.push('cswap-disable'); return { ok: true }; },
      movePlist: () => { calls.push('cswap-move'); return { ok: true }; },
      drain: () => { calls.push('cswap-drain'); return { ok: true }; },
      restorePlist: () => { calls.push('restore-cswap'); return { ok: true }; },
    };
    const command = createCutoverCommand({
      makeAgent: () => agent,
      undoCswap: {
        bootoutQlbAgent: () => { calls.push('bootout-qlb'); return { ok: true }; },
        listQlbPids: () => [], listHeldLocks: () => [], pendingStash: () => null,
      },
    });
    // The production mover is intentionally selected: no test-mode marker and
    // no injected QLB plist mover. Every path it can touch remains under this
    // test's temporary HOME.
    const source = join(f.root, 'Library', 'LaunchAgents', 'com.modus.qlb-auto.plist');
    const target = join(f.root, '.qlb', 'backups', 'qlb-plist', 'com.modus.qlb-auto.plist');
    assert.ok(source.startsWith(`${f.root}/`));
    assert.ok(target.startsWith(`${f.root}/`));
    const productionContext = { ...f.context, env: { QLB_HOME: f.root, HOME: f.root } };

    assert.equal(await command.execute!(['begin'], productionContext), 0);
    assert.equal(await command.execute!(['abort'], productionContext), 0);
    assert.deepEqual(calls, ['cswap-bootout', 'cswap-disable', 'cswap-move', 'cswap-drain', 'bootout-qlb', 'restore-cswap']);
    const completed = openStore(f.dbPath);
    try {
      assert.equal(phase(completed).state, 'aborted');
      assert.equal(phase(completed).note, null);
    } finally { completed.close(); }
    assert.match(f.output.at(-1)!, /qlb lifecycle close \d+/);
  } finally {
    if (savedTestMode === undefined) delete process.env.QLB_TEST_MODE;
    else process.env.QLB_TEST_MODE = savedTestMode;
    f.cleanup();
  }
});

test('direct cutover abort observes the cutover-begin in-progress fence', async () => {
  const f = fixture();
  try {
    const store = openStore(f.dbPath);
    try {
      beginCutover(store, 10);
      const db = new DatabaseSync(f.dbPath);
      try { db.prepare('UPDATE lifecycle SET note = ?').run(CUTOVER_BEGIN_IN_PROGRESS); } finally { db.close(); }
    } finally { store.close(); }
    const command = createCutoverCommand();

    assert.equal(await command.execute!(['abort', '--json'], f.context), 3);
    assert.equal(JSON.parse(f.output[0]!).ok, false);
    assert.equal(JSON.parse(f.output[0]!).code, CUTOVER_BEGIN_IN_PROGRESS);
    const current = openStore(f.dbPath);
    try { assert.equal(phase(current).state, 'cutting-over'); } finally { current.close(); }
  } finally { f.cleanup(); }
});

test('abort after import hands back and ends aborted', async () => {
  const f = fixture();
  try {
    const keychain = new TestKeychain();
    const active = credentialWithRefresh('account-a', 'refresh-current');
    await keychain.set('qlb:anthropic:account-a', 'qlb', active);
    const store = openStore(f.dbPath);
    try {
      beginCutover(store, 10);
      const db = new DatabaseSync(f.dbPath);
      try {
        db.prepare(`INSERT INTO claude_slots (account_id, slot_num, email, config_json, fingerprint, added_at, source, dead)
          VALUES (?, ?, ?, '{}', ?, ?, 'cswap-import', 0)`).run('account-a', 1, 'a@example.test', credentialFingerprint(active), 10);
        db.prepare("INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('anthropic', 'account-a', 10, 'test')").run();
      } finally { db.close(); }
    } finally { store.close(); }
    const agent: CswapAgent = {
      bootout: () => ({ ok: true }), disable: () => ({ ok: true }), movePlist: () => ({ ok: true }), drain: () => ({ ok: true }), restorePlist: () => ({ ok: true }),
    };
    const command = createCutoverCommand({
      makeAgent: () => agent,
      undoCswap: {
        keychain,
        backupDir: f.root,
        bootoutQlbAgent: () => ({ ok: true }), listQlbPids: () => [], listHeldLocks: () => [], pendingStash: () => null,
        withActiveLocks: async (fn) => fn(),
        readActiveCredential: async () => ({ credential: active, accountId: 'account-a' }),
        resyncActive: async () => undefined,
        validateActiveSequence: async () => undefined,
        setActiveAccountNumber: async () => undefined,
        moveQlbPlist: () => ({ ok: true }),
      },
    });

    assert.equal(await command.execute!(['abort'], f.context), 0);
    assert.equal(await keychain.get('claude-swap', 'account-1-a@example.test'), active);
    const completed = openStore(f.dbPath);
    try { assert.equal(phase(completed).state, 'aborted'); } finally { completed.close(); }
  } finally { f.cleanup(); }
});

test('T4d-12: remeasure without a usable --note is a usage error before the store opens', async () => {
  for (const args of [['remeasure'], ['remeasure', '--json'], ['remeasure', '--note'], ['remeasure', '--note', ''], ['remeasure', '--note', 'why', '--force'], ['remeasure', '--note', 'why', '--json', '--json']]) {
    const f = fixture(false);
    try {
      assert.equal(await runExecutingCommand({ command: createCutoverCommand(), args }, f.context), 2, args.join(' '));
      assert.deepEqual(f.output, ['usage: qlb cutover remeasure --note "<why>" [--json]'], args.join(' '));
      assert.equal(existsSync(f.dbPath), false, args.join(' '));
    } finally { f.cleanup(); }
  }
});

test('T4d-12: remeasure in test mode without a launchctl seam refuses exec-seam-required before the store opens', async () => {
  for (const [args, expected] of [
    [['remeasure', '--note', 'why'], 'cutover remeasure refused: exec-seam-required'],
    [['remeasure', '--note', 'why', '--json'], JSON.stringify({ ok: false, code: 'exec-seam-required' })],
  ] as const) {
    const f = fixture(false);
    try {
      assert.equal(await runExecutingCommand({ command: createCutoverCommand(), args: [...args] }, f.context), 3);
      assert.deepEqual(f.output, [expected]);
      assert.equal(existsSync(f.dbPath), false);
    } finally { f.cleanup(); }
  }
});

test('T4d-12: the cutover usage line names remeasure', async () => {
  const f = fixture(false);
  try {
    assert.equal(await runExecutingCommand({ command: createCutoverCommand(), args: ['bogus'] }, f.context), 2);
    assert.match(f.output.join('\n'), /remeasure --note "<why>"/);
  } finally { f.cleanup(); }
});

test('commit reads Pi starts from /proc by boot ticks when the process identity source is proc, as doctor does (SAN-405)', () => {
  const f = fixture();
  try {
    preparePiCommit(f.dbPath, { ...DEPLOYED, 'pi.deployedBoot': procIdentity(1_000n) });
    const pi = (ticks: bigint) => ({ state: 'S', ticks, cmdline: ['node', '/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'] });
    // What ps would show after a wall-clock step: the stale Pi as started after the deploy, the fresh one before it.
    const steppedPs = (pid: number, at: string) => () => `  ${pid} ${at} pi\n`;
    const stale = fakeProcRoot(provenReader({ 302: pi(500n) }));
    const fresh = fakeProcRoot(provenReader({ 301: pi(2_000n) }));
    const store = openStore(f.dbPath);
    try {
      const commit = (procRoot: string, list: () => string) =>
        commitCutover(store, { piSource: 'proc', piProcRoot: procRoot, piProcessList: list, piHome: f.root, now: 20 });
      assert.equal(commit(stale, steppedPs(302, 'Sat Oct 25 12:00:01 2025')).code, 'pi-stale-sessions-shared');
      assert.equal(commit(fresh, steppedPs(301, 'Sat Oct 25 11:59:59 2025')).ok, true);
    } finally {
      store.close();
      for (const root of [stale, fresh]) rmSync(root, { recursive: true, force: true });
    }
  } finally { f.cleanup(); }
});
