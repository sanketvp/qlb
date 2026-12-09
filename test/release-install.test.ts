import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  installRelease as installReleaseForPlatform,
  readRecordedConfig,
  readReleaseManifest,
  releaseDigest,
  ReleaseIntegrityError,
} from '../src/release';
import { runReleaseCommand } from '../src/commands/release';
import { autoAgentCheck } from '../src/checks/auto-agent';
import { defaultConfig } from '../src/config';
import { beginCutover, transition } from '../src/lifecycle';
import { currentReleaseSha } from '../src/release';
import { inspectHelperSigning, verifyHelperIdentity } from '../src/helper-signing';
import { releaseCurrentCheck } from '../src/checks/release-current';
import type { CommandContext } from '../src/registry';
import { backupBeforeMigrate, openStore, verifyBackup } from '../src/store';

const QLB_HELPER_SIGNING = {
  authority: 'QLB Keychain Helper', binaryHash: 'a'.repeat(40), identityHash: 'b'.repeat(40),
};
const validHelperVerifier = { verifyHelperSigning: () => QLB_HELPER_SIGNING };

// Fixture releases do not model macOS packaging unless a test opts in explicitly.
const installRelease = (options: Parameters<typeof installReleaseForPlatform>[0]) =>
  installReleaseForPlatform({ platform: 'linux', ...options });

function shippedBuildDigest(source: string): string {
  const paths: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      const path = absolute.slice(source.length + 1);
      if (path === join('dist', '.build-sha')) continue;
      paths.push(path);
      if (entry.isDirectory()) visit(absolute);
    }
  };
  for (const output of ['dist', 'extensions']) {
    const absolute = join(source, output);
    if (existsSync(absolute)) visit(absolute);
  }
  const hash = createHash('sha256');
  for (const path of paths.sort()) {
    const stat = lstatSync(join(source, path));
    hash.update(`${path}\0${stat.isDirectory() ? 'd' : 'f'}\0`);
    if (!stat.isDirectory()) hash.update(readFileSync(join(source, path)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function buildStamp(sha: string, dirty = false, buildDigest?: string): string {
  return `${JSON.stringify({ sha, dirty, ...(buildDigest ? { buildDigest } : {}) })}\n`;
}

function sourceBuild(dir: string, sha = 'test-sha', dependencies: Record<string, string> = {}): string {
  const source = join(dir, 'source');
  mkdirSync(join(source, 'dist'), { recursive: true });
  writeFileSync(join(source, 'dist', 'cli.js'), 'console.log("fixture build")\n');
  writeFileSync(join(source, 'package.json'), `${JSON.stringify({ name: 'fixture', dependencies })}\n`);
  writeFileSync(join(source, 'dist', '.build-sha'), buildStamp(sha, false, shippedBuildDigest(source)));
  return source;
}

function compiledSource(dir: string, sha: string): string {
  const repo = join(__dirname, '..', '..');
  const source = join(dir, 'source');
  cpSync(join(repo, 'dist'), join(source, 'dist'), { recursive: true });
  cpSync(join(repo, 'package.json'), join(source, 'package.json'));
  cpSync(join(repo, 'extensions'), join(source, 'extensions'), { recursive: true });
  mkdirSync(join(source, 'src'), { recursive: true });
  cpSync(join(repo, 'src', 'redact.ts'), join(source, 'src', 'redact.ts'));
  cpSync(join(repo, 'src', 'pi-owner-document.ts'), join(source, 'src', 'pi-owner-document.ts'));
  cpSync(join(repo, 'node_modules', 'yaml'), join(source, 'node_modules', 'yaml'), { recursive: true });
  writeFileSync(join(source, 'dist', '.build-sha'), buildStamp(sha, false, shippedBuildDigest(source)));
  return source;
}

function openStoreInChild(root: string, dbPath: string) {
  return spawnSync(process.execPath, ['-e', 'require(process.argv[1]).openStore(process.argv[2]).close()',
    join(__dirname, '..', 'src', 'store.js'), dbPath], {
    encoding: 'utf8',
    env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: join(root, 'home') },
  });
}

describe('release install (AC45)', () => {
  it('reads no helper pin from a missing database without creating it', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-recorded-config-missing-'));
    const dbPath = join(root, 'qlb.db');

    assert.equal(readRecordedConfig(dbPath, 'keychain.helperCheckIdentityHash'), null);
    assert.equal(existsSync(dbPath), false);
  });

  it('reads no helper pin from a database without a config table', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-recorded-config-no-table-'));
    const dbPath = join(root, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    db.close();

    assert.equal(readRecordedConfig(dbPath, 'keychain.helperCheckIdentityHash'), null);
  });

  it('reads an existing helper pin', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-recorded-config-pin-'));
    const dbPath = join(root, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); INSERT INTO config VALUES ('keychain.helperCheckIdentityHash', 'pinned-identity')");
    db.close();

    assert.equal(readRecordedConfig(dbPath, 'keychain.helperCheckIdentityHash'), 'pinned-identity');
  });

  it('refuses to skip a helper pin when the database remains exclusively locked', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-recorded-config-locked-'));
    const dbPath = join(root, 'qlb.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)');
    db.close();
    const home = join(root, 'home');
    const qlbHome = join(root, 'qlb-home');
    mkdirSync(home);
    mkdirSync(qlbHome);
    const locker = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN EXCLUSIVE');
      process.stdout.write('lock held\\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 7000);
    `, dbPath], {
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: qlbHome, HOME: home },
    });
    const lockerExit = new Promise<void>((resolve, reject) => {
      locker.once('error', reject);
      locker.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`locker exited ${code}`)));
    });
    await new Promise<void>((resolve, reject) => {
      locker.once('error', reject);
      locker.stdout.once('data', (chunk: Buffer) => {
        if (chunk.toString() === 'lock held\n') resolve();
        else reject(new Error(`unexpected locker signal: ${chunk.toString()}`));
      });
    });

    try {
      assert.throws(
        () => readRecordedConfig(dbPath, 'keychain.helperCheckIdentityHash'),
        (error: unknown) => error instanceof ReleaseIntegrityError && error.message === 'could not read helper identity pin',
      );
    } finally {
      await lockerExit;
    }
  });

  it('refuses a non-SQLite helper-pin database', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-recorded-config-invalid-'));
    const dbPath = join(root, 'qlb.db');
    writeFileSync(dbPath, 'not sqlite');

    assert.throws(
      () => readRecordedConfig(dbPath, 'keychain.helperCheckIdentityHash'),
      (error: unknown) => error instanceof ReleaseIntegrityError && error.message === 'could not read helper identity pin',
    );
  });

  it('backs up an existing database, publishes the build, and atomically repoints current', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-install-'));
    const sourceDir = sourceBuild(root);
    const qlbHome = join(root, 'qlb-home');
    const appDir = join(qlbHome, 'app');
    const dbPath = join(qlbHome, 'qlb.db');
    mkdirSync(qlbHome, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE rows (id INTEGER); INSERT INTO rows VALUES (1)');
    db.close();

    const installed = await installRelease({ sourceDir, appDir, sha: 'test-sha', dbPath });

    assert.equal(installed.releaseDir, join(appDir, 'test-sha'));
    assert.ok(existsSync(join(installed.releaseDir, 'dist', 'cli.js')));
    assert.equal(readFileSync(join(installed.releaseDir, 'dist', 'cli.js'), 'utf8'), 'console.log("fixture build")\n');
    assert.ok(lstatSync(installed.currentPath).isSymbolicLink());
    assert.equal(readlinkSync(installed.currentPath), 'test-sha');
    assert.ok(installed.backupPath && existsSync(installed.backupPath));
    assert.ok(readReleaseManifest(installed.releaseDir));
    const restored = new DatabaseSync(installed.backupPath!, { readOnly: true });
    try {
      assert.equal((restored.prepare('SELECT count(*) AS n FROM rows').get() as { n: number }).n, 1);
    } finally {
      restored.close();
    }
  });

  it('installs while another process keeps writing to the database', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-live-writer-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    const startedPath = join(root, 'writer-started');
    const stopPath = join(root, 'stop-writer');
    const seeded = new DatabaseSync(dbPath);
    seeded.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE rows (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO rows (value) SELECT hex(zeroblob(100)) FROM n`);

    const writer = spawn(process.execPath, ['-e', `
      const { existsSync, writeFileSync } = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const [dbPath, startedPath, stopPath] = process.argv.slice(1);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      const insert = db.prepare("INSERT INTO rows (value) VALUES ('live')");
      const timer = setInterval(() => {
        insert.run();
        if (!existsSync(startedPath)) writeFileSync(startedPath, 'started');
        if (!existsSync(stopPath)) return;
        clearInterval(timer);
        db.close();
      }, 1);
    `, dbPath, startedPath, stopPath], {
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: join(root, 'home') },
    });
    const writerExit = new Promise<number | null>((resolve, reject) => {
      writer.once('error', reject);
      writer.once('exit', resolve);
    });
    const rowCount = (db: DatabaseSync): number =>
      (db.prepare('SELECT count(*) AS n FROM rows').get() as { n: number }).n;
    try {
      for (let attempts = 0; !existsSync(startedPath); attempts += 1) {
        assert.ok(attempts < 500, 'writer did not start');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const before = rowCount(seeded);
      const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath });
      const after = rowCount(seeded);

      assert.equal(readlinkSync(installed.currentPath), 'test-sha');
      const restored = new DatabaseSync(installed.backupPath!, { readOnly: true });
      try {
        const copied = rowCount(restored);
        assert.ok(copied >= before && copied <= after, `${copied} copied rows outside ${before}..${after}`);
        assert.equal((restored.prepare('SELECT max(id) AS id FROM rows').get() as { id: number }).id, copied);
      } finally {
        restored.close();
      }
    } finally {
      seeded.close();
      writeFileSync(stopPath, 'stop');
    }
    assert.equal(await writerExit, 0, 'no writer may fail because install holds the lock');
  });

  it('installs while another process holds the write lock throughout', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-held-lock-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    const seeded = new DatabaseSync(dbPath);
    seeded.exec('PRAGMA journal_mode = WAL; CREATE TABLE rows (id INTEGER); INSERT INTO rows VALUES (1)');
    seeded.close();
    const holder = new DatabaseSync(dbPath);
    holder.exec('BEGIN IMMEDIATE; INSERT INTO rows VALUES (2)');
    try {
      const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath });

      assert.equal(readlinkSync(installed.currentPath), 'test-sha');
      const restored = new DatabaseSync(installed.backupPath!, { readOnly: true });
      try {
        assert.equal((restored.prepare('SELECT count(*) AS n FROM rows').get() as { n: number }).n, 1);
      } finally {
        restored.close();
      }
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
  });

  it('waits for another process that briefly has exclusive use of the database', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-exclusive-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    openStore(dbPath).close();
    const holder = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE');
      process.stdout.write('held');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 1500);
    `, dbPath], {
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: join(root, 'home') },
    });
    const holderExit = new Promise<number | null>((resolve, reject) => {
      holder.once('error', reject);
      holder.once('exit', resolve);
    });
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));

    const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath });

    assert.equal(readlinkSync(installed.currentPath), 'test-sha');
    assert.equal(await holderExit, 0);
  });

  it('never blocks a forced-401 gate claim, and verifies what it copied', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-gate-claim-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    openStore(dbPath).close();
    const seeded = new DatabaseSync(dbPath);
    seeded.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO decisions (ts, snapshot_json) SELECT i, hex(zeroblob(200)) FROM n`);
    seeded.close();
    const claimRow = (path: string): unknown => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare("SELECT value FROM config WHERE key = 'pi.anthropic.forced401'").get();
      } finally {
        db.close();
      }
    };
    const runGateClaim = (hour: number) => spawnSync(process.execPath, ['-e', `
      const [anthropicGate, store, dbPath, hour] = process.argv.slice(1);
      const opened = require(store).openStore(dbPath);
      const now = Date.now() + Number(hour) * 3_600_000;
      if (!require(anthropicGate).claimForced401(opened, 'account', 'fp-' + hour, now)) process.exitCode = 2;
      opened.close();
    `, join(__dirname, '..', 'src', 'gate', 'anthropic.js'), join(__dirname, '..', 'src', 'store.js'), dbPath, String(hour)], {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: join(root, 'home') },
    });
    const claims: Array<ReturnType<typeof runGateClaim>> = [];

    const installed = await installRelease({
      sourceDir,
      appDir: join(root, 'app'),
      sha: 'test-sha',
      dbPath,
      backup: (path) => {
        const claimThenVerify: typeof verifyBackup = (source, copy) => {
          claims.push(runGateClaim(2));
          return verifyBackup(source, copy);
        };
        const pending = backupBeforeMigrate(path, undefined, claimThenVerify);
        // SQLite copies 100 pages per event-loop turn, so this lands mid-copy.
        claims.push(runGateClaim(1));
        return pending;
      },
    });

    assert.deepEqual(claims.map(({ status }) => status), [0, 0], claims.map(({ stderr }) => stderr).join('\n'));
    assert.equal(readlinkSync(installed.currentPath), 'test-sha');
    assert.notEqual(claimRow(dbPath), undefined);
    assert.equal(claimRow(installed.backupPath!), undefined);
  });

  it('lets a Store open while a later install backs up a database that holds only the helper pin', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-pin-only-'));
    const sourceDir = sourceBuild(root);
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const options = {
      sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath, ...validHelperVerifier,
      verifyHelperIdentity: () => ({ trusted: true as const }),
    };
    const first = await installRelease(options);
    assert.equal(first.backupPath, undefined, 'the first install creates the database');

    const opens: Array<ReturnType<typeof openStoreInChild>> = [];
    const second = await installRelease({
      ...options,
      backup: (path) => backupBeforeMigrate(path, undefined, (source, copy) => {
        opens.push(openStoreInChild(root, path));
        return verifyBackup(source, copy);
      }),
    });

    assert.deepEqual(opens.map(({ status }) => status), [0], opens.map(({ stderr }) => stderr).join('\n'));
    const restored = new DatabaseSync(second.backupPath!, { readOnly: true });
    try {
      assert.deepEqual(
        restored.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name),
        ['config'],
      );
    } finally {
      restored.close();
    }
  });

  it('refuses a rollback-journal database without copying it, and installs once a Store has opened it', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-rollback-journal-'));
    const sourceDir = sourceBuild(root);
    const appDir = join(root, 'app');
    const dbPath = join(root, 'qlb.db');
    const seeded = new DatabaseSync(dbPath);
    seeded.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)');
    seeded.close();
    const options = { sourceDir, appDir, sha: 'test-sha', dbPath };

    await assert.rejects(installRelease(options), /qlb\.db is not in WAL mode; run `qlb why` once to convert it, then retry/);
    assert.equal(existsSync(join(root, 'backups')), false);
    assert.equal(existsSync(join(appDir, 'current')), false);

    const opened = openStoreInChild(root, dbPath);
    assert.equal(opened.status, 0, opened.stderr);
    await installRelease(options);
    assert.equal(readlinkSync(join(appDir, 'current')), 'test-sha');
  });

  it('installs while a Store open has created the database file but not yet written to it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-empty-database-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    const opening = new DatabaseSync(dbPath);
    try {
      const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath });

      assert.equal(readlinkSync(installed.currentPath), 'test-sha');
      assert.equal(installed.backupPath, undefined);
    } finally {
      opening.close();
    }
  });

  it('installs over a database file whose only transaction was killed before it committed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-killed-creation-'));
    const sourceDir = sourceBuild(root);
    const dbPath = join(root, 'qlb.db');
    const killed = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA cache_size = 1; BEGIN IMMEDIATE; CREATE TABLE rows (value TEXT); INSERT INTO rows VALUES (hex(zeroblob(100000)))');
      process.kill(process.pid, 'SIGKILL');
    `, dbPath]);
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(existsSync(`${dbPath}-journal`), true);
    assert.ok(lstatSync(dbPath).size > 0);

    const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'test-sha', dbPath });

    assert.equal(readlinkSync(installed.currentPath), 'test-sha');
  });

  it('ships a present Keychain helper byte-for-byte, executable, and attested', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-'));
    const sourceDir = sourceBuild(root, 'helper-sha');
    const sourceHelper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    mkdirSync(join(sourceDir, 'native', 'keychain-helper', 'build'), { recursive: true });
    writeFileSync(sourceHelper, 'plain fake helper bytes\n');

    const installed = await installRelease({
      sourceDir, appDir: join(root, 'app-with-helper'), sha: 'helper-sha', dbPath: join(root, 'db'), ...validHelperVerifier,
    });
    const installedHelper = join(installed.releaseDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    assert.deepEqual(readFileSync(installedHelper), readFileSync(sourceHelper));
    assert.equal(statSync(installedHelper).mode & 0o777, 0o755);
    const helperDigest = readReleaseManifest(installed.releaseDir)!.digest;

    unlinkSync(sourceHelper);
    const withoutHelper = await installRelease({
      sourceDir, appDir: join(root, 'app-without-helper'), sha: 'helper-sha', dbPath: join(root, 'db'), platform: 'linux', ...validHelperVerifier,
    });
    assert.equal(existsSync(join(withoutHelper.releaseDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper')), false);
    assert.notEqual(readReleaseManifest(withoutHelper.releaseDir)!.digest, helperDigest);
  });

  it('refuses a missing Keychain helper on darwin before publishing a release', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-missing-'));
    const sourceDir = sourceBuild(root, 'missing-helper-sha');
    const appDir = join(root, 'app');

    await assert.rejects(
      installRelease({ sourceDir, appDir, sha: 'missing-helper-sha', dbPath: join(root, 'db'), platform: 'darwin' }),
      /helper missing; run npm run build:helper/,
    );
    assert.equal(existsSync(join(appDir, 'missing-helper-sha')), false);
  });

  it('refuses an unsigned present Keychain helper before publishing a release', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-unsigned-'));
    const sourceDir = sourceBuild(root, 'unsigned-helper-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'unsigned fake helper bytes\n');
    const appDir = join(root, 'app');
    const unsigned = () => ({ status: 1, stdout: '', stderr: `${helper}: code object is not signed at all\n` });

    await assert.rejects(
      installRelease({
        sourceDir, appDir, sha: 'unsigned-helper-sha', dbPath: join(root, 'db'),
        verifyHelperSigning: (path) => inspectHelperSigning(path, unsigned),
      }),
      /helper not signed; run npm run build:helper/,
    );
    assert.equal(existsSync(join(appDir, 'unsigned-helper-sha')), false);
  });

  const codesignWithoutVerdict = {
    'times out': [
      () => ({ status: 0, error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) }),
      'qlb release: helper check incomplete: codesign timed out after 5 s; retry',
    ],
    'is not installed': [
      () => ({ status: null, error: Object.assign(new Error('spawnSync /usr/bin/codesign ENOENT'), { code: 'ENOENT' }) }),
      'qlb release: helper check unavailable: codesign not found',
    ],
  } as const;
  for (const [name, [run, refusal]] of Object.entries(codesignWithoutVerdict)) {
    it(`refuses without a rebuild hint when codesign ${name} during a release install`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-no-verdict-'));
      const sourceDir = sourceBuild(root, 'no-verdict-helper-sha');
      const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
      mkdirSync(dirname(helper), { recursive: true });
      writeFileSync(helper, 'fake helper bytes\n');
      const appDir = join(root, 'app');

      for (const checks of [
        { verifyHelperSigning: (path: string) => inspectHelperSigning(path, run) },
        {
          ...validHelperVerifier,
          helperConfigReader: () => QLB_HELPER_SIGNING.identityHash,
          verifyHelperIdentity: (path: string, pin: string) => verifyHelperIdentity(path, pin, run),
        },
      ]) {
        const errors: string[] = [];
        const ctx: CommandContext = {
          stdout: () => {}, stderr: (line) => errors.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: root },
          config: { dbPath: join(root, 'db') } as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: root,
          registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
        };
        const code = await runReleaseCommand(['install', '--sha', 'no-verdict-helper-sha'], ctx, {
          sourceDir,
          install: (options) => installRelease({ ...options, appDir, ...checks }),
          shaForSource: () => 'no-verdict-helper-sha',
        });
        assert.equal(code, 3);
        assert.deepEqual(errors, [refusal]);
      }
      assert.equal(existsSync(join(appDir, 'no-verdict-helper-sha')), false);
    });
  }

  it('refuses a present helper signed by another authority before publishing a release', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-authority-'));
    const sourceDir = sourceBuild(root, 'foreign-helper-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'foreign fake helper bytes\n');
    const appDir = join(root, 'app');
    const foreignHelperVerifier = {
      verifyHelperSigning: () => ({ ...QLB_HELPER_SIGNING, authority: 'Other Signing Identity' }),
    };

    await assert.rejects(
      installRelease({
        sourceDir, appDir, sha: 'foreign-helper-sha', dbPath: join(root, 'db'), ...foreignHelperVerifier,
      }),
      /helper signed by Other Signing Identity, expected QLB Keychain Helper; run npm run build:helper/,
    );
    assert.equal(existsSync(join(appDir, 'foreign-helper-sha')), false);
  });

  it('refuses a helper that does not match a recorded leaf pin before publishing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-'));
    const sourceDir = sourceBuild(root, 'pinned-helper-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'foreign fake helper bytes\n');
    const appDir = join(root, 'app');
    let inspected = false;

    await assert.rejects(
      installRelease({
        sourceDir, appDir, sha: 'pinned-helper-sha', dbPath: join(root, 'db'),
        helperConfigReader: () => QLB_HELPER_SIGNING.identityHash,
        verifyHelperIdentity: () => ({ trusted: false, reason: 'pinned leaf certificate did not verify' }),
        verifyHelperSigning: () => { inspected = true; return QLB_HELPER_SIGNING; },
      }),
      /helper pinned leaf certificate did not verify; run npm run build:helper or qlb keychain check-launchd/,
    );
    assert.equal(inspected, true);
    assert.equal(existsSync(join(appDir, 'pinned-helper-sha')), false);
  });

  it('records the verified helper leaf pin on a fresh release install', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-fresh-'));
    const sourceDir = sourceBuild(root, 'pin-fresh-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');

    await installRelease({
      sourceDir, appDir: join(root, 'app'), sha: 'pin-fresh-sha', dbPath, ...validHelperVerifier,
    });

    const store = openStore(dbPath);
    try {
      assert.equal(store.getConfig('keychain.helperCheckIdentityHash'), QLB_HELPER_SIGNING.identityHash);
    } finally { store.close(); }
  });

  it('keeps an equal recorded helper pin unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-equal-'));
    const sourceDir = sourceBuild(root, 'pin-equal-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const before = openStore(dbPath);
    before.setConfig('keychain.helperCheckIdentityHash', QLB_HELPER_SIGNING.identityHash);
    before.close();

    await installRelease({
      sourceDir, appDir: join(root, 'app'), sha: 'pin-equal-sha', dbPath,
      ...validHelperVerifier, verifyHelperIdentity: () => ({ trusted: true }),
    });

    const after = openStore(dbPath);
    try {
      assert.equal(after.getConfig('keychain.helperCheckIdentityHash'), QLB_HELPER_SIGNING.identityHash);
    } finally { after.close(); }
  });

  it('refuses a different recorded helper pin with exit 3 and leaves it unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-changed-'));
    const sourceDir = sourceBuild(root, 'pin-changed-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    const recordedPin = 'c'.repeat(40);
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const before = openStore(dbPath);
    before.setConfig('keychain.helperCheckIdentityHash', recordedPin);
    before.close();
    const errors: string[] = [];
    const ctx: CommandContext = {
      stdout: () => {}, stderr: (line) => errors.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: root },
      config: { dbPath } as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: root,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };

    const code = await runReleaseCommand(['install', '--sha', 'pin-changed-sha'], ctx, {
      sourceDir,
      install: (options) => installRelease({ ...options, ...validHelperVerifier }),
      shaForSource: () => 'pin-changed-sha',
    });

    assert.equal(code, 3);
    assert.deepEqual(errors, ['qlb release: helper-identity-changed']);
    const after = openStore(dbPath);
    try {
      assert.equal(after.getConfig('keychain.helperCheckIdentityHash'), recordedPin);
    } finally { after.close(); }
    assert.equal(existsSync(join(root, 'app', 'pin-changed-sha')), false);
  });

  it('refuses an unreadable helper leaf hash without recording a pin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-unreadable-'));
    const sourceDir = sourceBuild(root, 'pin-unreadable-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const store = openStore(dbPath);
    store.close();

    await assert.rejects(
      installRelease({
        sourceDir, appDir: join(root, 'app'), sha: 'pin-unreadable-sha', dbPath,
        verifyHelperSigning: () => ({ ...QLB_HELPER_SIGNING, identityHash: '' }),
      }),
      /helper identity hash is unavailable/,
    );

    const after = openStore(dbPath);
    try {
      assert.equal(after.getConfig('keychain.helperCheckIdentityHash'), null);
    } finally { after.close(); }
    assert.equal(existsSync(join(root, 'app', 'pin-unreadable-sha')), false);
  });

  it('records the pin without migrating a pre-existing database', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-no-migrate-'));
    const sourceDir = sourceBuild(root, 'pin-no-migrate-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const before = new DatabaseSync(dbPath);
    before.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE relogin_events (id INTEGER PRIMARY KEY, detail TEXT, evidence TEXT);
      PRAGMA user_version = 4;
    `);
    before.close();

    await installRelease({
      sourceDir, appDir: join(root, 'app'), sha: 'pin-no-migrate-sha', dbPath, ...validHelperVerifier,
    });

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 4);
      assert.equal(
        (after.prepare('SELECT value FROM config WHERE key = ?').get('keychain.helperCheckIdentityHash') as { value: string }).value,
        QLB_HELPER_SIGNING.identityHash,
      );
    } finally { after.close(); }
  });

  it('refuses a database from a newer binary without pinning or switching current', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-newer-schema-'));
    const sourceDir = sourceBuild(root, 'pin-newer-schema-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const appDir = join(root, 'app');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    mkdirSync(join(appDir, 'previous'), { recursive: true });
    symlinkSync('previous', join(appDir, 'current'));
    const before = new DatabaseSync(dbPath);
    before.exec('PRAGMA journal_mode = WAL; CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); PRAGMA user_version = 7');
    before.close();

    await assert.rejects(
      installRelease({ sourceDir, appDir, sha: 'pin-newer-schema-sha', dbPath, ...validHelperVerifier }),
      /qlb\.db schema user_version=7 is newer than this binary \(6\); upgrade qlb/,
    );

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(after.prepare('SELECT value FROM config WHERE key = ?').get('keychain.helperCheckIdentityHash'), undefined);
    } finally { after.close(); }
    assert.equal(readlinkSync(join(appDir, 'current')), 'previous');
  });

  it('refuses a newer schema committed after the former version check and before pinning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-racing-schema-'));
    const sourceDir = sourceBuild(root, 'pin-racing-schema-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const appDir = join(root, 'app');
    const dbPath = join(root, 'qlb.db');
    const readyPath = join(root, 'migrator-ready');
    const releasePath = join(root, 'release-migrator');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    const seeded = new DatabaseSync(dbPath);
    seeded.exec('PRAGMA journal_mode = WAL; CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); PRAGMA user_version = 5');
    seeded.close();

    const migrator = spawn(process.execPath, ['-e', `
      const { existsSync, writeFileSync } = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const [dbPath, readyPath, releasePath] = process.argv.slice(1);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      writeFileSync(readyPath, 'ready');
      const timer = setInterval(() => {
        if (!existsSync(releasePath)) return;
        clearInterval(timer);
        db.exec('PRAGMA user_version = 7; COMMIT');
        db.close();
      }, 5);
    `, dbPath, readyPath, releasePath], {
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: join(root, 'home') },
    });
    const migratorExit = new Promise<void>((resolve, reject) => {
      migrator.once('error', reject);
      migrator.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`migrator exited ${code}`)));
    });
    for (let attempts = 0; !existsSync(readyPath); attempts += 1) {
      assert.ok(attempts < 500, 'migrator did not acquire its write lock');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const originalExec = DatabaseSync.prototype.exec;
    let releasedMigrator = false;
    DatabaseSync.prototype.exec = function releaseMigratorBeforePin(sql: string): void {
      // Before the fix, CREATE TABLE is the first write after the version read.
      // After it, BEGIN IMMEDIATE is first, so the migrator commits before the
      // guarded read. Both schedules deterministically exercise the old gap.
      if (!releasedMigrator && (sql.includes('BEGIN IMMEDIATE') || sql.includes('CREATE TABLE IF NOT EXISTS config'))) {
        releasedMigrator = true;
        writeFileSync(releasePath, 'go');
      }
      originalExec.call(this, sql);
    };
    try {
      const installRejection = assert.rejects(
        installRelease({ sourceDir, appDir, sha: 'pin-racing-schema-sha', dbPath, ...validHelperVerifier }),
        /qlb\.db schema user_version=7 is newer than this binary \(6\); upgrade qlb/,
      );
      const migratorFailure = migratorExit.then(
        () => new Promise<never>(() => {}),
        (error: unknown) => Promise.reject(error),
      );
      await Promise.race([installRejection, migratorFailure]);
    } finally {
      DatabaseSync.prototype.exec = originalExec;
    }
    await migratorExit;

    assert.equal(releasedMigrator, true);
    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 7);
      assert.equal(after.prepare('SELECT value FROM config WHERE key = ?').get('keychain.helperCheckIdentityHash'), undefined);
    } finally { after.close(); }
    assert.equal(existsSync(join(appDir, 'current')), false);
  });

  it('keeps a newly recorded pin when publishing current fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-rollback-'));
    const sourceDir = sourceBuild(root, 'pin-rollback-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const appDir = join(root, 'app');
    const dbPath = join(root, 'qlb.db');
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    mkdirSync(join(appDir, 'current'), { recursive: true });

    await assert.rejects(
      installRelease({ sourceDir, appDir, sha: 'pin-rollback-sha', dbPath, ...validHelperVerifier }),
      /EISDIR|EEXIST|ENOTDIR/,
    );

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        (after.prepare('SELECT value FROM config WHERE key = ?').get('keychain.helperCheckIdentityHash') as { value: string }).value,
        QLB_HELPER_SIGNING.identityHash,
      );
    } finally { after.close(); }
    assert.ok(lstatSync(join(appDir, 'current')).isDirectory());
  });

  it('does not remove a shared pin after another installer uses it before this publication fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-pin-shared-'));
    const sourceDir = sourceBuild(root, 'pin-shared-sha');
    const helper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    const firstAppDir = join(root, 'first-app');
    const secondAppDir = join(root, 'second-app');
    const dbPath = join(root, 'qlb.db');
    let secondInstalled = false;
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, 'fake helper bytes\n');
    mkdirSync(join(firstAppDir, 'current'), { recursive: true });

    await assert.rejects(
      installRelease({
        sourceDir, appDir: firstAppDir, sha: 'pin-shared-sha', dbPath, ...validHelperVerifier,
        beforePublishCurrent: async () => {
          await installRelease({
            sourceDir, appDir: secondAppDir, sha: 'pin-shared-sha', dbPath, ...validHelperVerifier,
            verifyHelperIdentity: () => ({ trusted: true }),
          });
          secondInstalled = true;
        },
      }),
      /EISDIR|EEXIST|ENOTDIR/,
    );

    assert.equal(secondInstalled, true);
    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        (after.prepare('SELECT value FROM config WHERE key = ?').get('keychain.helperCheckIdentityHash') as { value: string }).value,
        QLB_HELPER_SIGNING.identityHash,
      );
    } finally { after.close(); }
    assert.equal(readlinkSync(join(secondAppDir, 'current')), 'pin-shared-sha');
  });

  it('refuses a helper reached through a symlinked ancestor outside the checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-symlink-'));
    const sourceDir = sourceBuild(root, 'symlink-helper-sha');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'qlb-keychain-helper'), 'outside fake helper bytes\n');
    mkdirSync(join(sourceDir, 'native', 'keychain-helper'), { recursive: true });
    symlinkSync(outside, join(sourceDir, 'native', 'keychain-helper', 'build'));
    const appDir = join(root, 'app');

    await assert.rejects(
      installRelease({ sourceDir, appDir, sha: 'symlink-helper-sha', dbPath: join(root, 'db'), ...validHelperVerifier }),
      /symlink .*native\/keychain-helper\/build\/qlb-keychain-helper resolves to .*outside/,
    );
    assert.equal(existsSync(join(appDir, 'symlink-helper-sha')), false);
  });

  it('detects an altered installed Keychain helper through the release digest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-helper-altered-'));
    const sourceDir = sourceBuild(root, 'helper-altered-sha');
    const sourceHelper = join(sourceDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper');
    mkdirSync(join(sourceDir, 'native', 'keychain-helper', 'build'), { recursive: true });
    writeFileSync(sourceHelper, 'plain fake helper bytes\n');
    const appDir = join(root, 'app');
    const installed = await installRelease({
      sourceDir, appDir, sha: 'helper-altered-sha', dbPath: join(root, 'db'), ...validHelperVerifier,
    });
    writeFileSync(join(installed.releaseDir, 'native', 'keychain-helper', 'build', 'qlb-keychain-helper'), 'altered fake helper bytes\n');

    const result = releaseCurrentCheck({ appDir, lifecycleReleaseSha: 'helper-altered-sha' });
    assert.equal(result.level, 'WARN');
    assert.match(result.message, /bytes/);
  });

  it('ignores Keychain helper build output', () => {
    const ignore = readFileSync(join(__dirname, '..', '..', '.gitignore'), 'utf8');
    assert.match(ignore, /^native\/keychain-helper\/build\/$/m);
  });

  it('copies production dependencies so an installed CLI starts without the checkout node_modules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-cli-'));
    const sha = 'cli-fixture-sha';
    const sourceDir = compiledSource(root, sha);
    const appDir = join(root, 'qlb-home', 'app');
    const installed = await installRelease({ sourceDir, appDir, sha, dbPath: join(root, 'qlb-home', 'qlb.db') });

    const output = execFileSync(process.execPath, [join(installed.releaseDir, 'dist', 'cli.js'), '--list-commands', '--json'], {
      cwd: installed.releaseDir,
      env: { ...process.env, HOME: join(root, 'home'), QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home') },
      encoding: 'utf8',
    });
    assert.match(output, /"release"/);
  });

  it('installs an executable CLI that runs through a bin link from a 0644 build', { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-cli-mode-'));
    const sha = 'cli-mode-sha';
    const sourceDir = compiledSource(root, sha);
    // A fresh tsc build emits 0644; pin that here so the checkout's own mode cannot mask the bug.
    const sourceCli = join(sourceDir, 'dist', 'cli.js');
    chmodSync(sourceCli, 0o644);
    const appDir = join(root, 'qlb-home', 'app');
    await installRelease({ sourceDir, appDir, sha, dbPath: join(root, 'qlb-home', 'qlb.db') });

    const installedCli = join(appDir, 'current', 'dist', 'cli.js');
    assert.equal(statSync(installedCli).mode & 0o777, 0o755);
    assert.equal(statSync(sourceCli).mode & 0o777, 0o644);
    mkdirSync(join(root, 'bin'));
    const binLink = join(root, 'bin', 'qlb');
    symlinkSync(installedCli, binLink);
    const output = execFileSync(binLink, ['--list-commands', '--json'], {
      cwd: root,
      env: { ...process.env, HOME: join(root, 'home'), QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home') },
      encoding: 'utf8',
    });
    assert.match(output, /"release"/);
  });

  it('refuses a missing or stale build stamp before replacing current', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-stamp-'));
    const sourceDir = sourceBuild(root, 'old-sha');
    const appDir = join(root, 'app');
    mkdirSync(join(appDir, 'previous'), { recursive: true });
    symlinkSync('previous', join(appDir, 'current'));

    unlinkSync(join(sourceDir, 'dist', '.build-sha'));
    await assert.rejects(installRelease({ sourceDir, appDir, sha: 'new-sha', dbPath: join(root, 'qlb.db') }), /stamp/);
    assert.equal(readlinkSync(join(appDir, 'current')), 'previous');
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('old-sha', false, shippedBuildDigest(sourceDir)));
    await assert.rejects(installRelease({ sourceDir, appDir, sha: 'new-sha', dbPath: join(root, 'qlb.db') }), /stamp/);
    assert.equal(readlinkSync(join(appDir, 'current')), 'previous');
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('new-sha', false, shippedBuildDigest(sourceDir)));
    await installRelease({ sourceDir, appDir, sha: 'new-sha', dbPath: join(root, 'qlb.db') });
    assert.equal(readlinkSync(join(appDir, 'current')), 'new-sha');
  });

  it('leaves current unchanged when a production dependency cannot be copied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-deps-'));
    const sourceDir = sourceBuild(root, 'new-sha', { yaml: '2.9.1' });
    const appDir = join(root, 'app');
    mkdirSync(join(appDir, 'previous'), { recursive: true });
    symlinkSync('previous', join(appDir, 'current'));

    await assert.rejects(installRelease({ sourceDir, appDir, sha: 'new-sha', dbPath: join(root, 'qlb.db') }), /runtime dependency yaml/);
    assert.equal(readlinkSync(join(appDir, 'current')), 'previous');
    assert.equal(existsSync(join(appDir, 'new-sha')), false);
  });

  it('uses the disposable QLB_HOME when command execution is in test mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-command-'));
    const sourceDir = sourceBuild(root, 'command-sha');
    const configuredDbPath = join(root, 'other-home', 'qlb.db');
    mkdirSync(join(root, 'other-home'), { recursive: true });
    const configuredDb = new DatabaseSync(configuredDbPath);
    configuredDb.exec('CREATE TABLE should_not_be_backed_up (id INTEGER)');
    configuredDb.close();
    const output: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => output.push(line), stderr: (line) => output.push(`ERR:${line}`),
      env: { QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home') },
      config: { dbPath: configuredDbPath } as CommandContext['config'],
      loadConfig: () => { throw new Error('not used'); }, home: join(root, 'other-home'), registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };

    const code = await runReleaseCommand(['install', '--sha', 'command-sha'], ctx, {
      sourceDir, install: installRelease, shaForSource: () => 'unused',
    });

    assert.equal(code, 0);
    assert.ok(existsSync(join(root, 'qlb-home', 'app', 'command-sha', 'dist', 'cli.js')));
    assert.equal(existsSync(join(root, 'other-home', '.qlb', 'app', 'command-sha')), false);
    assert.equal(existsSync(join(root, 'other-home', 'backups')), false);
    assert.match(output[0], /command-sha/);
  });

  it('reminds the operator to stop and reload the automatic agent safely so it runs the installed release (CX20, SAN-364)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-restart-'));
    const sourceDir = sourceBuild(root, 'kick-sha');
    const output: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => output.push(line), stderr: (line) => output.push(`ERR:${line}`),
      env: { QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home') },
      config: { dbPath: join(root, 'qlb-home', 'qlb.db') } as CommandContext['config'],
      loadConfig: () => { throw new Error('not used'); }, home: join(root, 'home'), registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
    assert.equal(await runReleaseCommand(['install', '--sha', 'kick-sha'], ctx, { sourceDir, install: installRelease, shaForSource: () => 'unused', platform: 'darwin' }), 0);
    assert.ok(output.some((line) => line.includes('launchctl kill SIGTERM gui/$(id -u)/com.modus.qlb-auto')), output.join('\n'));
    assert.ok(output.every((line) => !line.includes('kickstart')), output.join('\n'));
  });

  it('on a real release install layout the agent tick build equals currentReleaseSha, and a newer install makes it stale-build (CX20)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-agent-build-'));
    const qlbHome = join(root, 'qlb-home');
    const appDir = join(qlbHome, 'app');
    const dbPath = defaultConfig(qlbHome).dbPath;
    mkdirSync(join(root, 'a'));
    await installRelease({ sourceDir: compiledSource(join(root, 'a'), 'agent-sha-a'), appDir, sha: 'agent-sha-a', dbPath });
    const store = openStore(dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();

    const child = spawn(process.execPath, [join(appDir, 'current', 'dist', 'cli.js'), 'auto'], {
      env: { ...process.env, HOME: qlbHome, QLB_TEST_MODE: '1', QLB_HOME: qlbHome }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    const readTick = (): string | null => {
      if (!existsSync(dbPath)) return null;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM config WHERE key = 'auto.agentTick'").get() as { value?: string } | undefined;
        return row?.value ?? null;
      } catch { return null; } finally { db.close(); }
    };
    let raw: string | null = null;
    try {
      for (let attempt = 0; attempt < 600 && raw === null && child.exitCode === null; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        raw = readTick();
      }
    } finally {
      child.kill('SIGTERM');
    }
    assert.equal(await exited, 0, stderr);
    assert.ok(raw, `the agent wrote no tick: ${stderr}`);
    const tick = JSON.parse(raw) as { pid: number; build: { sha: string; dist: string } };
    assert.equal(tick.pid, child.pid);
    assert.equal(tick.build.sha, currentReleaseSha(appDir));
    const cutover = { available: true, phase: 'cutover' } as const;
    assert.equal(autoAgentCheck(dbPath, cutover, Date.now(), appDir).level, 'PASS');

    mkdirSync(join(root, 'b'));
    await installRelease({ sourceDir: compiledSource(join(root, 'b'), 'agent-sha-b'), appDir, sha: 'agent-sha-b', dbPath });
    const stale = autoAgentCheck(dbPath, cutover, Date.now(), appDir);
    assert.equal(stale.code, 'stale-build', stale.message);
    assert.match(stale.message, new RegExp(`pid ${child.pid}`));
  });

  it('records whether the build tree was dirty when it was stamped', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-build-stamp-'));
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    copyFileSync(join(__dirname, '..', '..', 'scripts', 'write-build-stamp.cjs'), join(root, 'scripts', 'write-build-stamp.cjs'));
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: root });
    writeFileSync(join(root, 'tracked.txt'), 'clean\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: root, stdio: 'ignore' });

    execFileSync(process.execPath, [join(root, 'scripts', 'write-build-stamp.cjs')]);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'dist', '.build-sha'), 'utf8')), {
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      dirty: false,
      buildDigest: shippedBuildDigest(root),
    });
    writeFileSync(join(root, 'tracked.txt'), 'dirty\n');
    execFileSync(process.execPath, [join(root, 'scripts', 'write-build-stamp.cjs')]);
    assert.equal(JSON.parse(readFileSync(join(root, 'dist', '.build-sha'), 'utf8')).dirty, true);
  });

  it('refuses dirty or SHA-mismatched build stamps with exit 3, including explicit --sha', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-integrity-'));
    const sourceDir = sourceBuild(root, 'clean-sha');
    const errors: string[] = [];
    const ctx: CommandContext = {
      stdout: () => {}, stderr: (line) => errors.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: join(root, 'home') },
      config: { dbPath: join(root, 'db') } as CommandContext['config'],
      loadConfig: () => { throw new Error('not used'); }, home: root, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('clean-sha', true, shippedBuildDigest(sourceDir)));
    assert.equal(await runReleaseCommand(['install', '--sha', 'clean-sha'], ctx, {
      sourceDir, install: installRelease, shaForSource: () => 'clean-sha',
    }), 3);
    assert.match(errors.pop()!, /dirty source tree/);
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('other-sha', false, shippedBuildDigest(sourceDir)));
    assert.equal(await runReleaseCommand(['install', '--sha', 'clean-sha'], ctx, {
      sourceDir, install: installRelease, shaForSource: () => 'clean-sha',
    }), 3);
    assert.match(errors.pop()!, /does not match requested release SHA/);
  });

  it('refuses to reuse a release SHA when its bytes differ from the build being installed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-reuse-'));
    const sourceDir = sourceBuild(root, 'same-sha');
    const appDir = join(root, 'app');
    await installRelease({ sourceDir, appDir, sha: 'same-sha', dbPath: join(root, 'db') });
    writeFileSync(join(sourceDir, 'dist', 'cli.js'), 'console.log("different build")\n');
    await assert.rejects(installRelease({ sourceDir, appDir, sha: 'same-sha', dbPath: join(root, 'db') }), /build output digest/);
  });

  it('refuses a build output changed after it was stamped, while an untouched build installs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-output-digest-'));
    const sourceDir = sourceBuild(root, 'digest-sha');
    const appDir = join(root, 'app');
    await installRelease({ sourceDir, appDir, sha: 'digest-sha', dbPath: join(root, 'db') });

    const changedSource = sourceBuild(root, 'changed-sha');
    writeFileSync(join(changedSource, 'dist', 'cli.js'), 'console.log("changed after stamp")\n');
    const errors: string[] = [];
    const ctx: CommandContext = {
      stdout: () => {}, stderr: (line) => errors.push(line), env: { QLB_TEST_MODE: '1', QLB_HOME: root },
      config: { dbPath: join(root, 'db') } as CommandContext['config'],
      loadConfig: () => { throw new Error('not used'); }, home: root, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
    assert.equal(await runReleaseCommand(['install', '--sha', 'changed-sha'], ctx, {
      sourceDir: changedSource, install: installRelease, shaForSource: () => 'changed-sha',
    }), 3);
    assert.match(errors.pop()!, /build output digest.*differs/);
    assert.equal(existsSync(join(appDir, 'changed-sha')), false);
  });

  it('refuses symlinks that leave a shipped source root or package directory, and detects cycles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-unsafe-symlink-'));
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.js'), 'outside\n');

    const sourceWithExternalFile = sourceBuild(join(root, 'external-file'), 'external-file-sha');
    symlinkSync(join(outside, 'secret.js'), join(sourceWithExternalFile, 'dist', 'outside.js'));
    await assert.rejects(
      installRelease({ sourceDir: sourceWithExternalFile, appDir: join(root, 'app-file'), sha: 'external-file-sha', dbPath: join(root, 'db-file') }),
      /outside\.js.*secret\.js/,
    );

    const sourceWithExternalPackage = sourceBuild(join(root, 'external-package'), 'external-package-sha', { linked: '1.0.0' });
    const externalPackage = join(outside, 'linked');
    mkdirSync(externalPackage);
    writeFileSync(join(externalPackage, 'package.json'), JSON.stringify({ name: 'linked', version: '1.0.0' }));
    mkdirSync(join(sourceWithExternalPackage, 'node_modules'), { recursive: true });
    symlinkSync(externalPackage, join(sourceWithExternalPackage, 'node_modules', 'linked'));
    await assert.rejects(
      installRelease({ sourceDir: sourceWithExternalPackage, appDir: join(root, 'app-package'), sha: 'external-package-sha', dbPath: join(root, 'db-package') }),
      /node_modules.*linked.*outside/,
    );

    const sourceWithCycle = sourceBuild(join(root, 'cycle'), 'cycle-sha');
    symlinkSync('.', join(sourceWithCycle, 'dist', 'cycle'));
    await assert.rejects(
      installRelease({ sourceDir: sourceWithCycle, appDir: join(root, 'app-cycle'), sha: 'cycle-sha', dbPath: join(root, 'db-cycle') }),
      /cyclic directory symlink.*cycle/,
    );
  });

  it('ships Pi check sources so doctor from an installed release emits Pi check rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-doctor-'));
    const sha = 'doctor-fixture-sha';
    const sourceDir = compiledSource(root, sha);
    const appDir = join(root, 'qlb-home', 'app');
    const installed = await installRelease({ sourceDir, appDir, sha, dbPath: join(root, 'qlb-home', 'qlb.db') });
    const home = join(root, 'home');
    // In test mode QLB resolves Pi paths under QLB_HOME (R0e), not HOME.
    cpSync(join(installed.releaseDir, 'extensions', 'qlb-pi'), join(root, 'qlb-home', '.pi', 'agent', 'extensions', 'qlb-pi'), { recursive: true });
    cpSync(join(installed.releaseDir, 'src'), join(root, 'qlb-home', '.pi', 'agent', 'src'), { recursive: true });
    const piRoot = join(root, 'pi');
    mkdirSync(piRoot, { recursive: true });
    writeFileSync(join(piRoot, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: 'fixture' }));
    const result = spawnSync(process.execPath, [join(installed.releaseDir, 'dist', 'cli.js'), 'doctor', '--json'], {
      env: { ...process.env, HOME: home, QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), QLB_PI_PACKAGE_ROOT: piRoot }, encoding: 'utf8',
    });
    const report = JSON.parse(result.stdout) as { checks: Array<{ name: string; message: string }> };
    assert.ok(report.checks.some((check) => check.name === 'pi:extension' && !/skipping Pi checks/.test(check.message)));
    assert.ok(report.checks.some((check) => check.name.startsWith('pi:seam:')));
  });

  it('dereferences package symlinks and includes their file bytes in the release', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-symlink-'));
    const sourceDir = sourceBuild(root, 'link-sha', { linked: '1.0.0' });
    const pkg = join(sourceDir, 'node_modules', 'linked');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'linked', version: '1.0.0' }));
    writeFileSync(join(pkg, 'real.js'), 'linked bytes\n');
    symlinkSync('real.js', join(pkg, 'alias.js'));
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('link-sha', false, shippedBuildDigest(sourceDir)));

    const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'link-sha', dbPath: join(root, 'db') });
    const alias = join(installed.releaseDir, 'node_modules', 'linked', 'alias.js');
    assert.equal(lstatSync(alias).isSymbolicLink(), false);
    assert.equal(readFileSync(alias, 'utf8'), 'linked bytes\n');
    const manifest = readReleaseManifest(installed.releaseDir)!;
    assert.equal(manifest.digest, releaseDigest(installed.releaseDir));
    writeFileSync(alias, 'altered linked bytes\n');
    assert.notEqual(manifest.digest, releaseDigest(installed.releaseDir));
  });

  it('resolves nested and present optional dependencies from their requiring package', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-nested-'));
    const sourceDir = sourceBuild(root, 'nested-sha', { parent: '1.0.0' });
    const parent = join(sourceDir, 'node_modules', 'parent');
    const nested = join(parent, 'node_modules');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(parent, 'package.json'), JSON.stringify({
      name: 'parent', version: '1.0.0', dependencies: { child: '1.0.0' }, optionalDependencies: { optional: '1.0.0' },
    }));
    for (const [name, contents] of [['child', 'nested child'], ['optional', 'optional child']] as const) {
      mkdirSync(join(nested, name), { recursive: true });
      writeFileSync(join(nested, name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
      writeFileSync(join(nested, name, 'index.js'), contents);
    }
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('nested-sha', false, shippedBuildDigest(sourceDir)));

    const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'nested-sha', dbPath: join(root, 'db') });
    assert.equal(readFileSync(join(installed.releaseDir, 'node_modules', 'parent', 'node_modules', 'child', 'index.js'), 'utf8'), 'nested child');
    assert.equal(readFileSync(join(installed.releaseDir, 'node_modules', 'parent', 'node_modules', 'optional', 'index.js'), 'utf8'), 'optional child');
  });

  it('copies aliased runtime packages to each Node resolution location', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-aliased-dependency-'));
    const sourceDir = sourceBuild(root, 'aliased-sha', { a: '1.0.0', x: '1.0.0' });
    const nestedX = join(sourceDir, 'node_modules', 'a', 'node_modules', 'x');
    mkdirSync(nestedX, { recursive: true });
    writeFileSync(join(sourceDir, 'node_modules', 'a', 'package.json'), JSON.stringify({
      name: 'a', version: '1.0.0', dependencies: { x: '1.0.0' },
    }));
    writeFileSync(join(nestedX, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    writeFileSync(join(nestedX, 'index.js'), 'module.exports = "nested x";\n');
    symlinkSync(join('a', 'node_modules', 'x'), join(sourceDir, 'node_modules', 'x'));
    writeFileSync(join(sourceDir, 'dist', 'cli.js'), 'console.log(require("x"));\n');
    writeFileSync(join(sourceDir, 'dist', '.build-sha'), buildStamp('aliased-sha', false, shippedBuildDigest(sourceDir)));

    const installed = await installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'aliased-sha', dbPath: join(root, 'db') });
    assert.ok(existsSync(join(installed.releaseDir, 'node_modules', 'x', 'index.js')));
    assert.ok(existsSync(join(installed.releaseDir, 'node_modules', 'a', 'node_modules', 'x', 'index.js')));
    const output = execFileSync(process.execPath, [join(installed.releaseDir, 'dist', 'cli.js')], {
      cwd: installed.releaseDir,
      env: { ...process.env, HOME: join(root, 'home'), QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home') },
      encoding: 'utf8',
    });
    assert.equal(output, 'nested x\n');
  });

  it('rejects dependency names that can escape node_modules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-dependency-name-'));
    const sourceDir = sourceBuild(root, 'name-sha', { '../outside': '1.0.0' });
    await assert.rejects(
      installRelease({ sourceDir, appDir: join(root, 'app'), sha: 'name-sha', dbPath: join(root, 'db') }),
      /dependency name.*invalid/,
    );
  });

  it('warns when the installed release digest is altered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-release-current-'));
    const sourceDir = sourceBuild(root, 'current-sha');
    const appDir = join(root, 'app');
    await installRelease({ sourceDir, appDir, sha: 'current-sha', dbPath: join(root, 'qlb.db') });
    const lifecycleMismatch = releaseCurrentCheck({
      appDir, lifecycleReleaseSha: 'current-sha', lifecycleReleaseDigest: '0'.repeat(64),
    });
    assert.equal(lifecycleMismatch.level, 'WARN');
    assert.match(lifecycleMismatch.message, /digest/);
    writeFileSync(join(appDir, 'current-sha', 'dist', 'cli.js'), 'altered\n');

    const result = releaseCurrentCheck({ appDir, lifecycleReleaseSha: 'current-sha' });
    assert.equal(result.level, 'WARN');
    assert.match(result.message, /bytes/);
  });
});
