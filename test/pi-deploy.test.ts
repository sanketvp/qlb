import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { runPiDeployCommand } from '../src/commands/pi-deploy';
import { piExtensionDriftCheck } from '../src/checks/pi-extension-drift';
import { piStaleSessionsCheck } from '../src/checks/pi-stale-sessions';
import { deployPiExtension, piRedactTarget, piSharedSrcDir } from '../src/pi-deploy';
import { openStore } from '../src/store';
import type { CommandContext } from '../src/registry';
import { fakeProcRoot, procIdentity, provenReader } from '../test-support/fake-proc';

function fixture(root: string): { home: string; appDir: string; dbPath: string; extension: string } {
  const home = join(root, 'home');
  const appDir = join(home, 'app');
  const release = join(appDir, 'release-fixture');
  const extension = join(release, 'extensions', 'qlb-pi');
  mkdirSync(extension, { recursive: true });
  mkdirSync(join(release, 'src'), { recursive: true });
  writeFileSync(join(release, 'src', 'redact.ts'), 'export const redact = 1;\n');
  writeFileSync(join(release, 'src', 'pi-owner-document.ts'), 'export const ownerDocument = 1;\n');
  writeFileSync(join(extension, 'index.ts'), 'export const version = 1;\n');
  writeFileSync(join(extension, 'manifest.json'), '{"fixture":true}\n');
  symlinkSync('release-fixture', join(appDir, 'current'));
  return { home, appDir, dbPath: join(home, 'qlb.db'), extension };
}

function context(home: string, dbPath: string, output: string[]): CommandContext {
  return {
    stdout: (line) => output.push(line),
    stderr: (line) => output.push(`ERR:${line}`),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home },
    config: { dbPath } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home: join(home, 'wrong-home'),
    registerSecret: () => {},
    deliverSecret: () => {},
    knownSecrets: () => [],
  };
}

describe('qlb pi deploy (P12)', () => {
  it('deploys from the current release, records its hash, and atomically replaces a prior extension', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-deploy-'));
    const f = fixture(root);

    const first = deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => 1_700_000_000_000 });
    const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
    assert.equal(first.target, target);
    assert.equal(readFileSync(join(target, 'index.ts'), 'utf8'), 'export const version = 1;\n');
    const redact = join(f.home, '.pi', 'agent', 'src', 'redact.ts');
    assert.equal(readFileSync(redact, 'utf8'), 'export const redact = 1;\n');
    const ownerDocument = join(f.home, '.pi', 'agent', 'src', 'pi-owner-document.ts');
    assert.equal(readFileSync(ownerDocument, 'utf8'), 'export const ownerDocument = 1;\n');
    assert.equal(existsSync(join(target, '..', '..', 'src', 'redact.ts')), true);
    const store = openStore(f.dbPath);
    assert.equal(store.getConfig('pi.deployedAt'), '1700000000');
    assert.equal(store.getConfig('pi.extensionHash'), first.hash);
    store.close();

    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    const second = deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => 1_700_000_010_000 });
    assert.notEqual(second.hash, first.hash);
    assert.equal(readFileSync(join(target, 'index.ts'), 'utf8'), 'export const version = 2;\n');
    assert.equal(existsSync(join(target, 'manifest.json')), true);
  });

  it('deploy with a symlinked extensions dir writes shared sources beside its real path and detects drift there', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-symlink-'));
    const f = fixture(root);
    const vaultExtensions = join(root, 'vault', 'pi-config', 'extensions');
    mkdirSync(vaultExtensions, { recursive: true });
    mkdirSync(join(f.home, '.pi', 'agent'), { recursive: true });
    symlinkSync(vaultExtensions, join(f.home, '.pi', 'agent', 'extensions'));

    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });

    const vaultSrc = join(root, 'vault', 'pi-config', 'src');
    assert.equal(readFileSync(join(vaultSrc, 'redact.ts'), 'utf8'), 'export const redact = 1;\n');
    assert.equal(readFileSync(join(vaultSrc, 'pi-owner-document.ts'), 'utf8'), 'export const ownerDocument = 1;\n');
    assert.equal(existsSync(join(f.home, '.pi', 'agent', 'src')), false);
    assert.equal(existsSync(join(root, 'vault', 'pi-config', '.qlb-pi-staging')), false);
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'PASS');

    writeFileSync(join(vaultSrc, 'redact.ts'), 'export const redact = 1;\nchanged\n');
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
  });

  it('deploy refuses a cross-volume layout before moving anything', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-cross-volume-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
    const redact = join(f.home, '.pi', 'agent', 'src', 'redact.ts');
    const ownerDocument = join(f.home, '.pi', 'agent', 'src', 'pi-owner-document.ts');
    const stagingRoot = join(f.home, '.pi', 'agent', '.qlb-pi-staging');
    const previousTarget = readFileSync(join(target, 'index.ts'));
    const previousRedact = readFileSync(redact);
    const previousOwnerDocument = readFileSync(ownerDocument);
    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');

    assert.throws(() => deployPiExtension({
      home: f.home,
      appDir: f.appDir,
      dbPath: f.dbPath,
      deviceOf: (path: string) => path === stagingRoot ? 2 : 1,
    }), /the Pi extensions folder and ~\/\.pi\/agent are on different volumes/);

    assert.deepEqual(readFileSync(join(target, 'index.ts')), previousTarget);
    assert.deepEqual(readFileSync(redact), previousRedact);
    assert.deepEqual(readFileSync(ownerDocument), previousOwnerDocument);
    assert.deepEqual(readdirSync(stagingRoot).filter((entry) => entry.startsWith('.qlb-pi-')), []);
    assert.equal(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => '  1 Mon Oct 20 12:00:00 2025 /usr/bin/true\n' }).level, 'PASS');
  });

  it('returns FAIL instead of throwing when the extensions path cannot be resolved', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-drift-loop-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const extensions = join(f.home, '.pi', 'agent', 'extensions');
    rmSync(extensions, { recursive: true });
    symlinkSync('extensions', extensions);

    const check = piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    assert.equal(check.level, 'FAIL');
    assert.match(check.message, /ELOOP/);
  });

  it('falls back to the unresolved agent src directory while extensions is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-missing-extensions-'));
    const home = join(root, 'home');

    assert.equal(piSharedSrcDir(home), join(home, '.pi', 'agent', 'src'));
  });

  it('dry-run reports source, target, and hash without writing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-deploy-dry-'));
    const f = fixture(root);
    const output: string[] = [];
    const code = await runPiDeployCommand(['--dry-run', '--json'], context(f.home, f.dbPath, output), {
      deploy: deployPiExtension,
      appDirFor: () => f.appDir,
    });

    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(output[0]), {
      source: join(f.appDir, 'release-fixture', 'extensions', 'qlb-pi'),
      target: join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi'),
      hash: JSON.parse(output[0]).hash,
      dryRun: true,
    });
    assert.equal(existsSync(join(f.home, '.pi')), false);
    assert.equal(existsSync(f.dbPath), false);
  });

  it('reports extension drift after an installed file is edited', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-drift-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });

    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'PASS');
    writeFileSync(join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi', 'index.ts'), 'changed\n');
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const redact = join(f.home, '.pi', 'agent', 'src', 'redact.ts');
    writeFileSync(redact, 'stale\n');
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const ownerDocument = join(f.home, '.pi', 'agent', 'src', 'pi-owner-document.ts');
    writeFileSync(ownerDocument, 'stale\n');
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    rmSync(redact);
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    mkdirSync(join(f.home, '.pi', 'agent', 'extensions', '.qlb-pi-old.previous'));
    assert.equal(piExtensionDriftCheck({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }).level, 'FAIL');
  });

  it('restores the old extension and redactor when publishing fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-restore-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
    const redact = join(f.home, '.pi', 'agent', 'src', 'redact.ts');
    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    writeFileSync(join(f.appDir, 'release-fixture', 'src', 'redact.ts'), 'export const redact = 2;\n');
    assert.throws(() => deployPiExtension({
      home: f.home,
      appDir: f.appDir,
      dbPath: f.dbPath,
      rename: (from, to) => {
        if (to === target && String(from).includes('.tmp')) throw new Error('simulated publish failure');
        renameSync(from, to);
      },
    }), /simulated publish failure/);
    assert.equal(readFileSync(join(target, 'index.ts'), 'utf8'), 'export const version = 1;\n');
    assert.equal(readFileSync(redact, 'utf8'), 'export const redact = 1;\n');
  });

  it('restores both previous files and preserves the record when redactor publication fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-redact-restore-'));
    const f = fixture(root);
    const first = deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => 1_700_000_000_000 });
    const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
    const redact = piRedactTarget(f.home);
    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    writeFileSync(join(f.appDir, 'release-fixture', 'src', 'redact.ts'), 'export const redact = 2;\n');
    const output: string[] = [];

    const code = runPiDeployCommand([], context(f.home, f.dbPath, output), {
      deploy: (options) => deployPiExtension({
        ...options,
        rename: (from, to) => {
          if (to === redact && String(from).includes('.redact-') && String(from).includes('.tmp')) {
            throw new Error('simulated redact publish failure');
          }
          renameSync(from, to);
        },
      }),
      appDirFor: () => f.appDir,
    });

    assert.equal(code, 1);
    assert.equal(readFileSync(join(target, 'index.ts'), 'utf8'), 'export const version = 1;\n');
    assert.equal(readFileSync(redact, 'utf8'), 'export const redact = 1;\n');
    const store = openStore(f.dbPath);
    assert.equal(store.getConfig('pi.deployedAt'), '1700000000');
    assert.equal(store.getConfig('pi.extensionHash'), first.hash);
    store.close();
  });

  it('removes both new files when redactor publication fails on a first deploy', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-redact-first-'));
    const f = fixture(root);
    const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
    const redact = join(f.home, '.pi', 'agent', 'src', 'redact.ts');

    assert.throws(() => deployPiExtension({
      home: f.home,
      appDir: f.appDir,
      dbPath: f.dbPath,
      rename: (from, to) => {
        if (to === redact && String(from).includes('.redact-') && String(from).includes('.tmp')) {
          throw new Error('simulated redact publish failure');
        }
        renameSync(from, to);
      },
    }), /simulated redact publish failure/);

    assert.equal(existsSync(target), false);
    assert.equal(existsSync(redact), false);
    assert.match(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => '' }).message, /did not record/);
  });

  it('sweeps legacy extension and redactor staging siblings before deploying', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-sweep-'));
    const f = fixture(root);
    const legacy = join(f.home, '.pi', 'agent', 'extensions', '.qlb-pi-old.previous');
    const legacyRedact = join(f.home, '.pi', 'agent', '.qlb-pi-staging', '.redact-x.tmp');
    mkdirSync(legacy, { recursive: true });
    mkdirSync(join(f.home, '.pi', 'agent', '.qlb-pi-staging'), { recursive: true });
    writeFileSync(join(legacy, 'index.ts'), 'old\n');
    writeFileSync(legacyRedact, 'old\n');
    const foreign = join(f.home, '.pi', 'agent', 'extensions', '.redact-custom');
    writeFileSync(foreign, 'not ours\n');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    assert.equal(existsSync(legacy), false);
    assert.equal(existsSync(legacyRedact), false);
    assert.equal(readFileSync(foreign, 'utf8'), 'not ours\n');
  });

  it('lists a Pi session started in the second the deployment was recorded', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-stale-second-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Sat Oct 25 12:00:00 2025 UTC') + 900 });

    const check = piStaleSessionsCheck({
      dbPath: f.dbPath, home: f.home,
      list: () => [
        '  301 Sat Oct 25 12:00:00 2025 pi',
        '  302 Sat Oct 25 12:00:01 2025 pi',
      ].join('\n'),
    });
    assert.equal(check.level, 'WARN');
    assert.deepEqual(check.detail, [{ pid: 301, startedAt: 'Sat Oct 25 12:00:00 2025' }]);
  });

  it('lists only Pi sessions that predate deployment and WARNs on malformed ps output', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-stale-'));
    const f = fixture(root);
    const store = openStore(f.dbPath);
    store.setConfig('pi.deployedAt', String(Math.floor(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000)));
    store.setConfig('pi.anthropic.migratedAt', String(Math.floor(Date.parse('Sat Oct 25 11:58:00 2025 UTC') / 1_000)));
    store.close();

    const check = piStaleSessionsCheck({
      dbPath: f.dbPath, home: f.home,
      list: () => [
        '  101 Sat Oct 25 11:59:59 2025 /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js',
        '  102 Sat Oct 25 12:00:01 2025 /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js',
        '  104 Sat Oct 25 11:00:00 2025 pi',
        '  105 Sat Oct 25 11:00:00 2025 pip install foo',
        '  106 Sat Oct 25 11:00:00 2025 grep pi',
        '  103 Sat Oct 25 11:00:00 2025 node ordinary-app.js',
      ].join('\n'),
    });
    assert.equal(check.level, 'WARN');
    assert.deepEqual(check.detail, [
      { pid: 101, startedAt: 'Sat Oct 25 11:59:59 2025' },
      { pid: 104, startedAt: 'Sat Oct 25 11:00:00 2025' },
    ]);
    assert.doesNotMatch(check.message, /cli\.js|ordinary-app/);

    const msStore = openStore(f.dbPath);
    msStore.setConfig('pi.anthropic.migratedAt', String(Date.parse('Sat Oct 25 12:00:00 2025 UTC')));
    msStore.close();
    const msCheck = piStaleSessionsCheck({
      dbPath: f.dbPath, home: f.home,
      list: () => [
        '  201 Sat Oct 25 13:00:00 2025 pi',
        '  202 Sat Oct 25 11:59:00 2025 pi',
      ].join('\n'),
    });
    assert.equal(msCheck.level, 'WARN');
    assert.deepEqual(msCheck.detail, [{ pid: 202, startedAt: 'Sat Oct 25 11:59:00 2025' }]);

    const malformed = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => 'not a ps record' });
    assert.equal(malformed.level, 'WARN');
    assert.match(malformed.message, /unknown/);
  });
  it('refuses the stale-session gate after a deploy that published but could not record, until a deploy records', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-unrecorded-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Sat Oct 25 12:00:00 2025 UTC') });
    const piBeforeSecondDeploy = () => '  301 Sun Oct 26 12:00:00 2025 pi\n';
    assert.equal(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: piBeforeSecondDeploy }).level, 'PASS');

    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    const holder = new DatabaseSync(f.dbPath);
    let locked = false;
    try {
      assert.throws(() => deployPiExtension({
        home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Mon Oct 27 12:00:00 2025 UTC'),
        rename: (from, to) => {
          if (!locked) { holder.exec('BEGIN IMMEDIATE'); locked = true; }
          renameSync(from, to);
        },
      }), /locked|busy/i);
    } finally {
      if (locked) holder.exec('ROLLBACK');
      holder.close();
    }
    const refused = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: piBeforeSecondDeploy });
    assert.equal(refused.level, 'WARN');
    assert.equal(refused.detail, undefined);
    assert.match(refused.message, /^unknown: /);

    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Tue Oct 28 12:00:00 2025 UTC') });
    assert.equal(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => '  302 Wed Oct 29 12:00:00 2025 pi\n' }).level, 'PASS');
  });

  it('refuses a deploy that overlaps another, so the record always describes the installed files', () => {
    for (const other of ['same database', 'another database']) {
      const root = mkdtempSync(join(tmpdir(), 'qlb-pi-overlap-'));
      const f = fixture(root);
      const otherDbPath = other === 'same database' ? f.dbPath : join(f.home, 'other', 'qlb.db');
      const target = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi');
      let overlapping: unknown = null;
      const outer = deployPiExtension({
        home: f.home, appDir: f.appDir, dbPath: f.dbPath,
        deviceOf: (path) => {
          if (overlapping === null) {
            overlapping = 'started';
            try {
              deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: otherDbPath });
              overlapping = 'completed';
            } catch (error) {
              overlapping = error;
            }
          }
          return statSync(path).dev;
        },
      });
      assert.match(String(overlapping), /another qlb pi deploy holds .*pi-deploy\.lock/, other);
      const store = openStore(f.dbPath);
      assert.equal(store.getConfig('pi.extensionHash'), outer.hash, other);
      store.close();
      assert.equal(readFileSync(join(target, 'index.ts'), 'utf8'), 'export const version = 1;\n', other);
    }
  });

  it('never passes the stale-session check when a deploy changes the record while Pi processes are listed', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-scan-race-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Sat Oct 25 12:00:00 2025 UTC') });
    const piBetweenDeploys = '  301 Sun Oct 26 12:00:00 2025 pi\n';

    const during = piStaleSessionsCheck({
      dbPath: f.dbPath, home: f.home,
      list: () => {
        writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
        deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Mon Oct 27 12:00:00 2025 UTC') });
        return piBetweenDeploys;
      },
    });
    assert.equal(during.level, 'WARN');
    assert.equal(during.detail, undefined);
    assert.match(during.message, /^unknown: .*run .*again/);
    assert.deepEqual(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => piBetweenDeploys }).detail, [{ pid: 301, startedAt: 'Sun Oct 26 12:00:00 2025' }]);
  });

  it('keeps the gate closed after a deploy is killed mid-publish, and the next deploy runs at once', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-killed-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Sat Oct 25 12:00:00 2025 UTC') });
    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    const options = JSON.stringify({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    const killed = spawnSync(process.execPath, ['-e', `
      const { renameSync } = require('node:fs');
      let renames = 0;
      require(${JSON.stringify(join(__dirname, '..', 'src', 'pi-deploy.js'))}).deployPiExtension({ ...${options},
        rename: (from, to) => { if (++renames === 2) process.kill(process.pid, 'SIGKILL'); renameSync(from, to); } });
    `], { env: process.env });
    assert.equal(killed.signal, 'SIGKILL');
    const piBeforeKilledDeploy = () => '  301 Sun Oct 26 12:00:00 2025 pi\n';
    assert.match(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: piBeforeKilledDeploy }).message, /did not record/);

    const started = performance.now();
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => Date.parse('Mon Oct 27 12:00:00 2025 UTC') });
    assert.ok(performance.now() - started < 4_000);
    assert.equal(readFileSync(join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi', 'index.ts'), 'utf8'), 'export const version = 2;\n');
    assert.equal(piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, list: () => '  302 Tue Oct 28 12:00:00 2025 pi\n' }).level, 'PASS');
  });

  it('leaves the installed extension untouched when the deployment record cannot be written', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-locked-'));
    const f = fixture(root);
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath });
    writeFileSync(join(f.extension, 'index.ts'), 'export const version = 2;\n');
    const holder = new DatabaseSync(f.dbPath);
    holder.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath }), /locked|busy/i);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    const installed = join(f.home, '.pi', 'agent', 'extensions', 'qlb-pi', 'index.ts');
    assert.equal(readFileSync(installed, 'utf8'), 'export const version = 1;\n');
  });

  it('reads Pi start times as UTC whatever the local time zone', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-stale-tz-'));
    const f = fixture(root);
    const store = openStore(f.dbPath);
    store.setConfig('pi.deployedAt', String(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000));
    store.close();
    const previous = process.env.TZ;
    try {
      for (const zone of ['IST-5:30', 'Asia/Kolkata', 'America/New_York']) {
        process.env.TZ = zone;
        const check = piStaleSessionsCheck({
          dbPath: f.dbPath, home: f.home,
          list: () => '  101 Sat Oct 25 11:59:59 2025 pi\n  102 Sat Oct 25 12:00:01 2025 pi\n',
        });
        assert.deepEqual(check.detail, [{ pid: 101, startedAt: 'Sat Oct 25 11:59:59 2025' }], zone);
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('counts a Pi launched through node as a Pi session', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-stale-node-'));
    const f = fixture(root);
    const store = openStore(f.dbPath);
    store.setConfig('pi.deployedAt', String(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000));
    store.close();
    const check = piStaleSessionsCheck({
      dbPath: f.dbPath, home: f.home,
      list: () => [
        '  401 Mon Oct 20 12:00:00 2025 node /opt/fixture/agent/bin/pi',
        '  402 Mon Oct 20 12:00:00 2025 node --no-warnings /opt/fixture/bin/pi-rpc --mode rpc',
        '  403 Mon Oct 20 12:00:00 2025 /usr/local/bin/node /opt/fixture/bin/pi',
        '  407 Mon Oct 20 12:00:00 2025 node -r /opt/fixture/hook.cjs /opt/fixture/bin/pi',
        '  408 Mon Oct 20 12:00:00 2025 node --import tsx /opt/fixture/bin/pi',
        '  409 Mon Oct 20 12:00:00 2025 /opt/fixture/Application Support/fnm/bin/node /opt/fixture/bin/pi',
        '  410 Mon Oct 20 12:00:00 2025 /opt/fixture/Application Support/bin/pi',
        '  404 Mon Oct 20 12:00:00 2025 node ordinary-app.js',
        '  405 Mon Oct 20 12:00:00 2025 node /opt/fixture/bin/pip install',
        '  406 Mon Oct 20 12:00:00 2025 node',
      ].join('\n'),
    });
    assert.deepEqual((check.detail as Array<{ pid: number }>).map((entry) => entry.pid), [401, 402, 403, 407, 408, 409, 410]);
  });
});

describe('qlb pi deploy boot record (Linux)', () => {
  const NOW = 1_700_000_000_000;
  const keys = (dbPath: string): Record<string, string | null> => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT key, value FROM config WHERE key LIKE 'pi.%' ORDER BY key").all() as Array<{ key: string; value: string }>;
      return Object.fromEntries(rows.map((row) => [row.key, row.value]));
    } finally {
      db.close();
    }
  };

  it('records the deploy moment as boot ticks beside the unchanged wall time', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-')));
    const result = deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: () => 'proc:fixture-point' });
    assert.deepEqual(keys(f.dbPath), {
      'pi.deployPending': '', 'pi.deployedAt': '1700000000', 'pi.deployedBoot': 'proc:fixture-point', 'pi.deployedBootMigratedAt': '', 'pi.extensionHash': result.hash,
    });
  });

  /** What `qlb pi migrate` leaves in the store (`src/pi-migrate.ts`), written here as the migration writes it. */
  const migrate = (dbPath: string, at: string): void => {
    const store = openStore(dbPath);
    store.setConfig('pi.anthropic.migratedAt', at);
    store.close();
  };

  it('records the Anthropic migration the deploy saw beside its boot ticks', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-migrated-')));
    migrate(f.dbPath, '1699999999123');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: () => 'proc:fixture-point' });
    assert.equal(keys(f.dbPath)['pi.deployedBootMigratedAt'], '1699999999123');
  });

  const pi = { state: 'S', ticks: 2_000n, cmdline: ['node', '/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'] };

  it('lets a Linux deploy recorded after an Anthropic migration decide pi:stale-sessions', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-supersede-')));
    migrate(f.dbPath, '1699999999123');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: () => procIdentity(1_000n) });
    const fresh = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, procRoot: fakeProcRoot(provenReader({ 301: pi })) });
    assert.equal(fresh.level, 'PASS', fresh.message);
    const stale = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, procRoot: fakeProcRoot(provenReader({ 302: { ...pi, ticks: 500n } })) });
    assert.equal(stale.level, 'WARN', stale.message);
    assert.deepEqual(stale.detail, [{ pid: 302, startedAt: procIdentity(500n) }]);
  });

  it('keeps pi:stale-sessions unknown on Linux for a migration recorded after the deploy, whatever its wall time', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-migrate-later-')));
    migrate(f.dbPath, '1699999999123');
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: () => procIdentity(1_000n) });
    migrate(f.dbPath, '1600000000000');
    const row = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, procRoot: fakeProcRoot(provenReader({ 301: pi })) });
    assert.equal(row.level, 'WARN', row.message);
    assert.match(row.message, /^unknown: .*Anthropic migration/);
  });

  it('keeps pi:stale-sessions unknown for a migration that commits after the deploy samples its boot ticks', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-sample-race-')));
    migrate(f.dbPath, '1600000000000');
    let landed = false;
    const sampleThenMigrate = (): string => {
      const other = new DatabaseSync(f.dbPath, { timeout: 0 });
      try {
        other.prepare("UPDATE config SET value = ? WHERE key = 'pi.anthropic.migratedAt'").run('1699999999123');
        landed = true;
      } catch (error) {
        assert.match(String(error), /locked|busy/i);
      } finally {
        other.close();
      }
      return procIdentity(1_000n);
    };
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: sampleThenMigrate });
    if (!landed) migrate(f.dbPath, '1699999999123');
    const row = piStaleSessionsCheck({ dbPath: f.dbPath, home: f.home, procRoot: fakeProcRoot(provenReader({ 301: { ...pi, ticks: 1_100n } })) });
    assert.equal(row.level, 'WARN', row.message);
    assert.match(row.message, /^unknown: .*Anthropic migration/);
  });

  it('clears an older boot record when this deploy cannot read its boot ticks', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-clear-')));
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW, bootPoint: () => 'proc:older' });
    deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW + 10_000, bootPoint: () => null });
    assert.equal(keys(f.dbPath)['pi.deployedBoot'], '');
  });

  it('writes exactly the macOS keys where processes are read through ps', () => {
    const f = fixture(mkdtempSync(join(tmpdir(), 'qlb-pi-boot-mac-')));
    const saved = process.env.QLB_TEST_PROCESS_IDENTITY;
    process.env.QLB_TEST_PROCESS_IDENTITY = 'ps';
    try {
      const result = deployPiExtension({ home: f.home, appDir: f.appDir, dbPath: f.dbPath, now: () => NOW });
      assert.deepEqual(keys(f.dbPath), { 'pi.deployPending': '', 'pi.deployedAt': '1700000000', 'pi.extensionHash': result.hash });
    } finally {
      if (saved === undefined) delete process.env.QLB_TEST_PROCESS_IDENTITY;
      else process.env.QLB_TEST_PROCESS_IDENTITY = saved;
    }
  });
});
