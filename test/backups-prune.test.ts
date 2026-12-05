import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { applyBackupPrune, planBackupPrune } from '../src/backups';
import { backupsCheck } from '../src/checks/fs-backups';
import { executeBackupsPrune } from '../src/commands/backups-prune';
import { pruneBackupsAfterInstall, runReleaseCommand } from '../src/commands/release';
import { defaultConfig } from '../src/config';
import { ReleaseIntegrityError } from '../src/release';
import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now() + 400 * DAY;

interface Fixture { root: string; dbPath: string; dir: string }

function fixture(withDb = true): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-backups-prune-'));
  const dbPath = join(root, 'qlb.db');
  if (withDb) {
    openStore(dbPath).close();
    recordHistory(dbPath, 1);
  }
  const dir = join(root, 'backups');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  return { root, dbPath, dir };
}

function age(path: string, days: number, now = NOW): void {
  const at = new Date(now - days * DAY);
  utimesSync(path, at, at);
}

function file(path: string, days: number, bytes = 16): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 1));
  age(path, days);
  return path;
}

function recordHistory(dbPath: string, ts: number): void {
  exec("INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'pre-cutover', 'PASS', '[]', '[]')", dbPath, ts);
}

function liveFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
}

function snapshot(dir: string, name: string, days: number, now = NOW): string {
  const live = join(dir, '..', 'qlb.db');
  copyFileSync(existsSync(live) ? live : template(), join(dir, name));
  for (const suffix of ['-wal', '-shm']) file(join(dir, `${name}${suffix}`), days);
  for (const suffix of ['', '-wal', '-shm']) age(join(dir, `${name}${suffix}`), days, now);
  return name;
}

let templatePath: string | undefined;
function template(): string {
  if (templatePath) return templatePath;
  templatePath = join(mkdtempSync(join(tmpdir(), 'qlb-backups-template-')), 'qlb.db');
  openStore(templatePath).close();
  recordHistory(templatePath, 1);
  return templatePath;
}

function releaseName(i: number): string { return `db-${1_700_000_000_000 + i}.sqlite`; }
function migrateName(i: number): string { return `db-${1_700_000_000_000 + i}-4242.sqlite`; }

function exec(sql: string, dbPath: string, ...params: Array<string | number | null>): void {
  const db = openStoreConnection(dbPath);
  try { db.prepare(sql).run(...params); } finally { db.close(); }
}

function context(fx: Fixture, out: string[], err: string[]): CommandContext {
  return {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: process.env,
    config: { ...defaultConfig(fx.root), dbPath: fx.dbPath },
    loadConfig: () => { throw new Error('not used'); },
    home: fx.root,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

interface PruneJson {
  ok: boolean;
  code?: string;
  dryRun: boolean;
  pruned: Array<{ name: string; kind: string; files: string[] }>;
  kept: Array<{ name: string; kind: string; reason: string }>;
  excluded: string[];
  failed: Array<{ name: string; reason: string }>;
}

async function prune(fx: Fixture, ...args: string[]): Promise<{ code: number; json: PruneJson; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await executeBackupsPrune([...args, '--json'], context(fx, out, err), NOW);
  return { code, json: JSON.parse(out.join('\n')) as PruneJson, err };
}

function names(dir: string): string[] { return readdirSync(dir).sort(); }

function scope(fx: Fixture) {
  const { piAuthJsonPath, anthropicPoolPath } = defaultConfig(fx.root);
  return { home: fx.root, dbPath: fx.dbPath, piAuthJsonPath, anthropicPoolPath };
}

describe('qlb backups prune', () => {
  it('keeps the newest 10 and anything under 30 days for each kind, and prunes the rest with their siblings', async () => {
    const fx = fixture();
    const release = Array.from({ length: 15 }, (_, i) => snapshot(fx.dir, releaseName(i), 54 - i));
    const migrate = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, migrateName(100 + i), 12 - i));
    const oldMigrate = Array.from({ length: 3 }, (_, i) => snapshot(fx.dir, migrateName(i), 60 - i));

    const { code, json } = await prune(fx);

    assert.equal(code, 0);
    assert.deepEqual(json.pruned.map((group) => group.name).sort(), [...release.slice(0, 5), ...oldMigrate].sort());
    for (const name of [...release.slice(0, 5), ...oldMigrate]) {
      for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(join(fx.dir, `${name}${suffix}`)), false, `${name}${suffix}`);
    }
    for (const name of [...release.slice(5), ...migrate]) {
      for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(join(fx.dir, `${name}${suffix}`)), true, `${name}${suffix}`);
    }
    const reasons = new Map(json.kept.map((group) => [group.name, group.reason]));
    assert.equal(reasons.get(release[14]), 'newest');
    assert.equal(reasons.get(migrate[11]), 'newest');
    assert.equal(reasons.get(migrate[0]), 'recent');
  });

  it('keeps a snapshot any database value references, whatever the key or table', async () => {
    const fx = fixture();
    const all = Array.from({ length: 14 }, (_, i) => snapshot(fx.dir, releaseName(i), 70 - i));
    exec("INSERT INTO config (key, value) VALUES ('codex.rekey.backupPath', ?)", fx.dbPath, join(fx.dir, all[0]));
    exec("INSERT INTO config (key, value) VALUES ('codex.rekey.baseline', ?)", fx.dbPath, JSON.stringify({ v: 1, backupPath: join(fx.dir, all[1]) }));
    exec("INSERT INTO lifecycle (state, began_at, closed_at, note) VALUES ('aborted', ?, ?, ?)", fx.dbPath, NOW - 90 * DAY, NOW - 80 * DAY, `restore from ${all[2]} if needed`);

    const { code, json } = await prune(fx);

    assert.equal(code, 0);
    assert.deepEqual(json.pruned.map((group) => group.name), [all[3]]);
    for (const name of all.slice(0, 3)) {
      assert.equal(existsSync(join(fx.dir, name)), true);
      assert.equal(json.kept.find((group) => group.name === name)?.reason, 'referenced');
    }
  });

  it('keeps the newest snapshot of each kind taken before an open cutover lifecycle began', async () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 51 - i));
    exec("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", fx.dbPath, NOW - 50.5 * DAY);

    const { json } = await prune(fx);

    assert.deepEqual(json.pruned.map((group) => group.name), [all[1]]);
    assert.equal(json.kept.find((group) => group.name === all[0])?.reason, 'lifecycle-baseline');
  });

  it('dates a snapshot by its main file, not by a -shm file that a later read touched', async () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    exec("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", fx.dbPath, NOW - 49.5 * DAY);
    age(join(fx.dir, `${all[1]}-shm`), 0);

    const { json } = await prune(fx);

    assert.deepEqual(json.pruned.map((group) => group.name), [all[1]]);
    assert.equal(json.kept.find((group) => group.name === all[0])?.reason, 'lifecycle-baseline');
  });

  it('never lets an orphaned -wal/-shm pair stand in for the pre-cutover baseline', async () => {
    const fx = fixture();
    const baseline = snapshot(fx.dir, releaseName(0), 50);
    for (const suffix of ['-wal', '-shm']) file(join(fx.dir, `${releaseName(1)}${suffix}`), 46);
    Array.from({ length: 10 }, (_, i) => snapshot(fx.dir, releaseName(10 + i), 40 - i));
    exec("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)", fx.dbPath, NOW - 45 * DAY);

    const { json } = await prune(fx);

    assert.equal(json.kept.find((group) => group.name === baseline)?.reason, 'lifecycle-baseline');
    assert.deepEqual(json.pruned.map((group) => group.name), [releaseName(1)]);
  });

  it('never touches credential copies, journals, plists, archives or unknown names', async () => {
    const fx = fixture();
    const protectedFiles = [
      'pi-auth/anthropic.json',
      'pi-auth/by-auth/0123456789abcdef/anthropic.json',
      'pi-replaced/anthropic.0123456789abcdef.json',
      'cswap-plist/com.cswap.auto.plist',
      'qlb-plist/com.qlb.auto.plist',
      'cswap-import-run1/journal.json',
      'cswap-import.lock',
      'cswap-retired-1700000000000.tar.gz',
      'db-notes.sqlite',
      'db-1700000000000.sqlite.bak',
      'notes.txt',
    ].map((path) => file(join(fx.dir, path), 400));
    const all = Array.from({ length: 11 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));

    const { json } = await prune(fx);

    assert.deepEqual(json.pruned.map((group) => group.name), [all[0]]);
    for (const path of protectedFiles) assert.equal(existsSync(path), true, path);
    assert.deepEqual(json.excluded, [
      'cswap-import-run1', 'cswap-import.lock', 'cswap-plist', 'cswap-retired-1700000000000.tar.gz',
      'db-1700000000000.sqlite.bak', 'db-notes.sqlite', 'notes.txt', 'pi-auth', 'pi-replaced', 'qlb-plist',
    ]);
  });

  it('--dry-run deletes nothing and lists exactly what a real run then deletes', async () => {
    const fx = fixture();
    Array.from({ length: 13 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    const before = names(fx.dir);

    const dry = await prune(fx, '--dry-run');
    assert.equal(dry.code, 0);
    assert.equal(dry.json.dryRun, true);
    assert.deepEqual(names(fx.dir), before);

    const real = await prune(fx);
    assert.deepEqual(real.json.pruned, dry.json.pruned);
    const gone = before.filter((name) => !names(fx.dir).includes(name));
    assert.deepEqual(gone.sort(), dry.json.pruned.flatMap((group) => group.files).sort());
  });

  it('does not follow or delete a symlink inside the backups directory', async () => {
    const fx = fixture();
    const outside = file(join(fx.root, 'outside', 'precious.sqlite'), 400);
    const link = join(fx.dir, releaseName(0));
    symlinkSync(outside, link);
    const linkedDir = join(fx.dir, releaseName(1));
    symlinkSync(join(fx.root, 'outside'), linkedDir);
    Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(10 + i), 50 - i));

    const { json } = await prune(fx);

    assert.equal(json.pruned.length, 2);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(lstatSync(linkedDir).isSymbolicLink(), true);
    assert.equal(existsSync(outside), true);
    assert.ok(json.excluded.includes(releaseName(0)));
  });

  it('refuses when the backups directory is itself a symlink', async () => {
    const fx = fixture();
    const real = join(fx.root, 'elsewhere');
    mkdirSync(real);
    Array.from({ length: 12 }, (_, i) => snapshot(real, releaseName(i), 50 - i));
    rmSync(fx.dir, { recursive: true });
    symlinkSync(real, fx.dir);

    const { code, json } = await prune(fx);

    assert.equal(code, 3);
    assert.equal(json.code, 'backups-dir-not-directory');
    assert.equal(names(real).length, 36);
  });

  it('keeps a snapshot written while the prune runs and skips a planned file that was replaced', () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    const plan = planBackupPrune(fx.dbPath, NOW);
    assert.equal(plan.state, 'ready');
    assert.deepEqual(plan.prune.map((group) => group.name), all.slice(0, 2));

    rmSync(join(fx.dir, all[0]));
    file(join(fx.dir, all[0]), 0);
    const fresh = snapshot(fx.dir, releaseName(99), 0);
    const result = applyBackupPrune(plan);

    assert.deepEqual(result.pruned.map((group) => group.name), [all[1]]);
    assert.deepEqual(result.failed.map(({ group }) => group.name), [all[0]]);
    assert.equal(existsSync(join(fx.dir, all[0])), true);
    assert.equal(existsSync(join(fx.dir, fresh)), true);
  });

  for (const [label, setup] of [
    ['missing', (fx: Fixture) => rmSync(fx.dbPath)],
    ['unreadable', (fx: Fixture) => { rmSync(fx.dbPath); writeFileSync(fx.dbPath, 'not a database at all, just bytes'.repeat(200)); }],
  ] as const) {
    it(`refuses and deletes nothing when qlb.db is ${label}`, async () => {
      const fx = fixture();
      Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
      for (const suffix of ['-wal', '-shm']) rmSync(`${fx.dbPath}${suffix}`, { force: true });
      setup(fx);
      const before = names(fx.dir);

      const { code, json } = await prune(fx);

      assert.equal(code, 3);
      assert.equal(json.ok, false);
      assert.equal(json.code, 'references-unknown');
      assert.deepEqual(names(fx.dir), before);
    });
  }

  for (const [label, replace] of [
    ['lost and created again', (fx: Fixture) => { liveFiles(fx.dbPath); openStore(fx.dbPath).close(); }],
    ['emptied in place and set up again', (fx: Fixture) => {
      for (const suffix of ['-wal', '-shm']) rmSync(`${fx.dbPath}${suffix}`, { force: true });
      truncateSync(fx.dbPath, 0);
      openStore(fx.dbPath).close();
    }],
  ] as const) {
    it(`keeps every snapshot the live qlb.db does not contain, as after qlb.db was ${label}`, async () => {
      const fx = fixture();
      const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 51 - i));
      replace(fx);
      recordHistory(fx.dbPath, 2);

      const { code, json } = await prune(fx);

      assert.equal(code, 0);
      assert.deepEqual(json.pruned, []);
      assert.equal(json.kept.find((group) => group.name === all[0])?.reason, 'not-in-live-db');
    });
  }

  it('keeps a snapshot newer than an older copy that was restored over qlb.db', async () => {
    const fx = fixture();
    const restored = snapshot(fx.dir, releaseName(0), 60);
    recordHistory(fx.dbPath, 2);
    const rekeyed = snapshot(fx.dir, migrateName(0), 50);
    liveFiles(fx.dbPath);
    copyFileSync(join(fx.dir, restored), fx.dbPath);
    recordHistory(fx.dbPath, 3);
    Array.from({ length: 10 }, (_, i) => snapshot(fx.dir, migrateName(1 + i), 40 - i));

    const { json } = await prune(fx);

    assert.deepEqual(json.pruned, []);
    assert.equal(json.kept.find((group) => group.name === rekeyed)?.reason, 'not-in-live-db');
  });

  it('keeps a snapshot it cannot read', async () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 51 - i));
    writeFileSync(join(fx.dir, all[0]), 'not a database at all, just bytes'.repeat(200));
    age(join(fx.dir, all[0]), 51);

    const { json } = await prune(fx);

    assert.deepEqual(json.pruned.map((group) => group.name), [all[1]]);
    assert.equal(json.kept.find((group) => group.name === all[0])?.reason, 'not-in-live-db');
  });

  it('keeps a snapshot that holds no history to compare, and an empty qlb.db proves nothing', async () => {
    const fx = fixture();
    exec('DELETE FROM health_log', fx.dbPath);
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 51 - i));

    assert.deepEqual((await prune(fx)).json.pruned, []);

    liveFiles(fx.dbPath);
    writeFileSync(fx.dbPath, '');
    const { code, json } = await prune(fx);
    assert.equal(code, 0);
    assert.deepEqual(json.pruned, []);
    assert.equal(json.kept.find((group) => group.name === all[0])?.reason, 'not-in-live-db');
  });

  it('does not let orphaned -wal or -shm files take the newest slots from real snapshots', async () => {
    const fx = fixture();
    const real = [snapshot(fx.dir, releaseName(0), 60), snapshot(fx.dir, releaseName(1), 50)];
    const orphans = Array.from({ length: 10 }, (_, i) => file(join(fx.dir, `${releaseName(10 + i)}-shm`), 40 - i));

    const { json } = await prune(fx);

    for (const name of real) assert.equal(json.kept.find((group) => group.name === name)?.reason, 'newest');
    assert.equal(json.pruned.length, orphans.length);
    for (const path of orphans) assert.equal(existsSync(path), false);
  });

  it('does nothing when the backups directory does not exist', async () => {
    const fx = fixture();
    rmSync(fx.dir, { recursive: true });
    const { code, json } = await prune(fx);
    assert.equal(code, 0);
    assert.deepEqual(json.pruned, []);
    assert.equal(existsSync(fx.dir), false);
  });

  it('rejects unknown arguments', async () => {
    const fx = fixture();
    const err: string[] = [];
    assert.equal(await executeBackupsPrune(['--force'], context(fx, [], err)), 2);
    assert.match(err.join('\n'), /usage: qlb backups prune/);
  });
});

describe('qlb release install prunes backups only after a successful install', () => {
  function releaseContext(fx: Fixture, out: string[], err: string[]): CommandContext {
    return { ...context(fx, out, err), env: { QLB_TEST_MODE: '1', QLB_HOME: fx.root } };
  }
  const installed = async () => ({ releaseDir: 'release', currentPath: 'current' });

  it('prunes old snapshots after the install succeeds', async () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    const out: string[] = [];
    const err: string[] = [];

    const code = await runReleaseCommand(['install', '--sha', 'prune-sha'], releaseContext(fx, out, err), {
      sourceDir: fx.root, install: installed, shaForSource: () => 'unused',
      prune: (dbPath, ctx) => pruneBackupsAfterInstall(dbPath, ctx, NOW),
    });

    assert.equal(code, 0, err.join('\n'));
    assert.equal(existsSync(join(fx.dir, all[0])), false);
    assert.equal(existsSync(join(fx.dir, all[2])), true);
    assert.match(out.join('\n'), /pruned 2 old database backups/);
  });

  it('does not prune when the install fails', async () => {
    const fx = fixture();
    const all = Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    let pruneCalls = 0;

    const code = await runReleaseCommand(['install', '--sha', 'fail-sha'], releaseContext(fx, [], []), {
      sourceDir: fx.root,
      install: async () => { throw new ReleaseIntegrityError('fixture refusal'); },
      shaForSource: () => 'unused',
      prune: () => { pruneCalls += 1; throw new Error('must not run'); },
    });

    assert.equal(code, 3);
    assert.equal(pruneCalls, 0);
    assert.equal(existsSync(join(fx.dir, all[0])), true);
  });

  it('still succeeds when pruning throws', async () => {
    const fx = fixture();
    const err: string[] = [];

    const code = await runReleaseCommand(['install', '--sha', 'throw-sha'], releaseContext(fx, [], err), {
      sourceDir: fx.root, install: installed, shaForSource: () => 'unused',
      prune: () => { throw new Error('disk on fire'); },
    });

    assert.equal(code, 0);
    assert.match(err.join('\n'), /installed, but backups were not pruned: disk on fire/);
  });

  it('keeps every snapshot when the install itself recreated a lost qlb.db', async () => {
    const fx = fixture();
    Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 51 - i, Date.now()));
    liveFiles(fx.dbPath);
    const before = names(fx.dir);
    const out: string[] = [];

    const code = await runReleaseCommand(['install', '--sha', 'recreate-sha'], releaseContext(fx, out, []), {
      sourceDir: fx.root,
      install: async () => { openStore(fx.dbPath).close(); return installed(); },
      shaForSource: () => 'unused',
    });

    assert.equal(code, 0);
    for (const name of before) assert.equal(existsSync(join(fx.dir, name)), true, name);
    assert.doesNotMatch(out.join('\n'), /pruned/);
  });

  it('still succeeds when pruning refuses', async () => {
    const fx = fixture(false);
    Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    const err: string[] = [];

    const code = await runReleaseCommand(['install', '--sha', 'refuse-sha'], releaseContext(fx, [], err), {
      sourceDir: fx.root, install: installed, shaForSource: () => 'unused',
    });

    assert.equal(code, 0);
    assert.match(err.join('\n'), /backups were not pruned: references-unknown/);
    assert.equal(names(fx.dir).length, 36);
  });
});

describe('doctor fs:backups', () => {
  function bigSnapshot(dir: string, name: string, days: number): void {
    const path = join(dir, snapshot(dir, name, days));
    truncateSync(path, 8 * 1024 * 1024);
    age(path, days);
  }

  it('shows the count and size and passes while prune would reclaim under 64 MiB', () => {
    const fx = fixture();
    Array.from({ length: 12 }, (_, i) => snapshot(fx.dir, releaseName(i), 50 - i));
    file(join(fx.dir, 'pi-auth', 'anthropic.json'), 400);

    const row = backupsCheck(scope(fx), NOW);

    assert.equal(row.name, 'fs:backups');
    assert.equal(row.level, 'PASS');
    assert.match(row.message, /^37 files, /);
    assert.match(row.message, /qlb backups prune would remove 6 files/);
  });

  it('warns and names qlb backups prune once prune would reclaim 64 MiB or more', () => {
    const fx = fixture();
    Array.from({ length: 18 }, (_, i) => bigSnapshot(fx.dir, releaseName(i), 50 - i));

    const row = backupsCheck(scope(fx), NOW);

    assert.equal(row.level, 'WARN');
    assert.match(row.message, /54 files, 144\.0 MiB/);
    assert.match(row.message, /run qlb backups prune/);
  });

  it('does not count or follow a symlinked directory', () => {
    const fx = fixture();
    for (let i = 0; i < 5; i += 1) file(join(fx.root, 'outside', `f${i}`), 400);
    symlinkSync(join(fx.root, 'outside'), join(fx.dir, 'linked'));
    file(join(fx.dir, 'pi-auth', 'anthropic.json'), 400);

    assert.match(backupsCheck(scope(fx), NOW).message, /^1 file, 16 B/);
  });

  it('reports when the prune evidence is unknown without failing', () => {
    const fx = fixture(false);
    snapshot(fx.dir, releaseName(0), 50);

    const row = backupsCheck(scope(fx), NOW);

    assert.equal(row.level, 'INFO');
    assert.match(row.message, /3 files/);
    assert.match(row.message, /references-unknown/);
  });
});
