import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { qlbHomeDir } from '../src/home';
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
