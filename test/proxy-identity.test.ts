import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import type { LinuxPortStage } from '../src/linux-stage';
import { identitySource } from '../src/process-sighting';
import { LoopbackProxy, proxyOwnerIdentity } from '../src/proxy';
import { openStore } from '../src/store';
import { fakeProcRoot, procIdentity, provenReader } from '../test-support/fake-proc';
import { OPEN_PORT_SITE } from '../test-support/proxy-identity';

const OWN_TICKS = 987_654n;
const temps: string[] = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function root(spec = provenReader({ [process.pid]: { state: 'R', ticks: OWN_TICKS } })): string {
  const dir = fakeProcRoot(spec);
  temps.push(dir);
  return dir;
}

const linux = (stage: LinuxPortStage) => ({ platform: 'linux' as const, stage });

/** Runs `read` with a `ps` first on PATH that records each call, and returns what it read and whether `ps` ran. */
async function watchingPs<T>(read: () => Promise<T>): Promise<{ value: T; psRan: boolean }> {
  const dir = temp('qlb-ps-watch-');
  const marker = join(dir, 'ran');
  writeFileSync(join(dir, 'ps'), `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`);
  chmodSync(join(dir, 'ps'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved ?? ''}`;
  try {
    return { value: await read(), psRan: existsSync(marker) };
  } finally {
    process.env.PATH = saved;
  }
}

describe('the identity proxy.json records (SAN-388, G7)', () => {
  it('on Linux at m2 is the G5a proc identity of this process, and ps never runs', async () => {
    const read = await watchingPs(() => proxyOwnerIdentity({ site: linux('m2'), source: 'proc', procRoot: root() }));
    assert.deepEqual(read, { value: { lstart: procIdentity(OWN_TICKS) }, psRan: false });
  });

  it('on Linux below m2 refuses without falling back to ps', async () => {
    for (const [stage, refused] of [['dark', 'linux-port-dark'], ['m1', 'linux-m2-pending']] as const) {
      const read = await watchingPs(() => proxyOwnerIdentity({ site: linux(stage), source: 'proc', procRoot: root() }));
      assert.deepEqual(read, { value: { refused }, psRan: false }, stage);
    }
  });

  it('on Linux refuses when /proc cannot prove this process, without falling back to ps', async () => {
    const own = provenReader({ [process.pid]: { state: 'R', ticks: OWN_TICKS } });
    const unproven = {
      'two NSpid fields': { ...own, nspid: `${process.pid + 7}\t${process.pid}` },
      'no time namespace': { ...own, timeNs: undefined },
      'no stat': provenReader({}),
    };
    for (const [label, spec] of Object.entries(unproven)) {
      const read = await watchingPs(() => proxyOwnerIdentity({ site: linux('m2'), source: 'proc', procRoot: root(spec) }));
      assert.deepEqual(read, { value: { refused: '/proc did not prove it' }, psRan: false }, label);
    }
  });

  it('on macOS is exactly what ps -o lstart= prints, whatever the stage', async () => {
    const raw = spawnSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(raw, '');
    for (const stage of ['dark', 'm1', 'm2'] as const) {
      assert.deepEqual(await proxyOwnerIdentity({ site: { platform: 'darwin', stage }, source: 'ps' }), { lstart: raw }, stage);
    }
  });

  it('a proxy started on this host publishes its own identity, and on a dark Linux build publishes nothing', async () => {
    const store = openStore(':memory:');
    try {
      for (const stage of ['dark', 'm2'] as const) {
        const infoPath = join(temp('qlb-proxy-identity-'), 'proxy.json');
        const proxy = new LoopbackProxy({
          store, infoPath, noIdle: true, site: { ...OPEN_PORT_SITE, stage }, getCredentialForAccount: async () => 'upstream-secret',
        });
        try {
          if (identitySource() === 'proc' && stage === 'dark') {
            await assert.rejects(proxy.start(), /proxy start time unknown: linux-port-dark, so proxy\.json is not published/);
            assert.equal(existsSync(infoPath), false);
            continue;
          }
          const info = await proxy.start();
          const expected = await proxyOwnerIdentity({ site: OPEN_PORT_SITE });
          assert.deepEqual({ lstart: info.lstart }, expected, stage);
          assert.equal((JSON.parse(readFileSync(infoPath, 'utf8')) as { lstart: string }).lstart, info.lstart);
        } finally {
          await proxy.stop();
        }
      }
    } finally {
      store.close();
    }
  });
});
