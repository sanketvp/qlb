import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { defaultConfig } from '../src/config';
import { piStaleSessionsCheck } from '../src/checks/pi-stale-sessions';
import { doctorQlb } from '../src/diagnostics';
import { qlbHomeDir } from '../src/home';
import { openStore } from '../src/store';
import { piReleaseFixture } from '../test-support/pi-release-fixture';

// Doctor reads Pi under qlbHomeDir(), so both databases deploy into that one Pi install.
const home = qlbHomeDir();
const release = piReleaseFixture(home);
const dbA = join(home, 'a', 'qlb.db');
const dbB = join(home, 'b', 'qlb.db');
mkdirSync(join(home, 'a'));
mkdirSync(join(home, 'b'));

const PI_BETWEEN_DEPLOYS = '  301 Sun Oct 26 12:00:00 2025 pi\n';

async function staleRow(dbPath: string, list: string) {
  const report = await doctorQlb({ ...defaultConfig(home), dbPath }, {
    command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', piProcessList: () => list,
  });
  return report.checks.find((row) => row.name === 'pi:stale-sessions');
}

describe('pi:stale-sessions when two databases deploy to one Pi install', () => {
  it('passes a session started after the only deploy, which is the installed one', async () => {
    release.deploy(dbA, 1, 'Sat Oct 25 12:00:00 2025');

    assert.deepEqual(await staleRow(dbA, PI_BETWEEN_DEPLOYS), { name: 'pi:stale-sessions', level: 'PASS', message: 'no stale Pi sessions found' });
  });

  it('never passes through a database whose deploy another database has since replaced', async () => {
    release.deploy(dbB, 2, 'Mon Oct 27 12:00:00 2025');

    const throughA = await staleRow(dbA, PI_BETWEEN_DEPLOYS);
    assert.equal(throughA?.level, 'WARN');
    assert.equal(throughA?.detail, undefined);
    assert.match(String(throughA?.message), /^unknown: .*qlb pi deploy/);
    assert.deepEqual((await staleRow(dbB, PI_BETWEEN_DEPLOYS))?.detail, [{ pid: 301, startedAt: 'Sun Oct 26 12:00:00 2025' }]);
  });

  it('passes again once this database deploys the installed extension', async () => {
    release.deploy(dbA, 3, 'Tue Oct 28 12:00:00 2025');

    assert.equal((await staleRow(dbA, '  302 Wed Oct 29 12:00:00 2025 pi\n'))?.level, 'PASS');
  });
});

describe('pi:stale-sessions reads the installed qlb-pi on both sides of the scan', () => {
  function twoDatabases() {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-two-db-'));
    mkdirSync(join(root, 'b'));
    return { root, release: piReleaseFixture(root), dbA: join(root, 'qlb.db'), dbB: join(root, 'b', 'qlb.db') };
  }
  const check = (f: ReturnType<typeof twoDatabases>, list: () => string) => piStaleSessionsCheck({ dbPath: f.dbA, home: f.root, list });

  it('never passes when another database deploys while Pi processes are listed', () => {
    const f = twoDatabases();
    f.release.deploy(f.dbA, 1, 'Sat Oct 25 12:00:00 2025');

    const row = check(f, () => { f.release.deploy(f.dbB, 2, 'Mon Oct 27 12:00:00 2025'); return PI_BETWEEN_DEPLOYS; });
    assert.deepEqual(row, { name: 'pi:stale-sessions', level: 'WARN', message: 'unknown: the installed qlb-pi is not the deployment this database recorded; run qlb pi deploy again' });
  });

  it('never passes when this database\'s bytes return during the scan after another deploy replaced them', () => {
    const f = twoDatabases();
    f.release.deploy(f.dbA, 1, 'Sat Oct 25 12:00:00 2025');
    f.release.deploy(f.dbB, 2, 'Mon Oct 27 12:00:00 2025');

    const row = check(f, () => { f.release.deploy(f.dbB, 1, 'Tue Oct 28 12:00:00 2025'); return PI_BETWEEN_DEPLOYS; });
    assert.equal(row.level, 'WARN');
    assert.match(row.message, /^unknown: the installed qlb-pi/);
  });

  it('never passes a database with no deploy record while another database\'s qlb-pi is installed, readable or not', () => {
    const f = twoDatabases();
    const store = openStore(f.dbA);
    store.setConfig('pi.anthropic.migratedAt', String(Date.parse('Sat Oct 25 12:00:00 2025 UTC')));
    store.close();
    assert.equal(check(f, () => PI_BETWEEN_DEPLOYS).level, 'PASS');

    f.release.deploy(f.dbB, 2, 'Mon Oct 27 12:00:00 2025');
    assert.match(check(f, () => PI_BETWEEN_DEPLOYS).message, /^unknown: the installed qlb-pi/);

    rmSync(join(f.root, '.pi', 'agent', 'src', 'redact.ts'));
    assert.match(check(f, () => PI_BETWEEN_DEPLOYS).message, /^unknown: the installed qlb-pi/);
  });

  it('never passes when the installed qlb-pi cannot be read', () => {
    const f = twoDatabases();
    f.release.deploy(f.dbA, 1, 'Sat Oct 25 12:00:00 2025');
    const target = join(f.root, '.pi', 'agent', 'extensions', 'qlb-pi');
    rmSync(target, { recursive: true });
    writeFileSync(target, 'not a directory\n');

    assert.match(check(f, () => PI_BETWEEN_DEPLOYS).message, /^unknown: the installed qlb-pi/);
  });
});
