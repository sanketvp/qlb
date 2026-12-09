import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import { runPiGate } from '../src/pi-gate';
import { LoopbackProxy } from '../src/proxy';
import { openStore } from '../src/store';
import { ParentCheckTimeout, psParent, tokenCallAllowed } from '../src/token-guard';

const STALL_SECONDS = 20;

/** A directory holding a `ps` that never answers. `exec` keeps the stall in the killed pid, so no grandchild holds the pipe. */
function stalledPsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-ps-stall-'));
  writeFileSync(join(dir, 'ps'), `#!/bin/sh\nexec /bin/sleep ${STALL_SECONDS}\n`);
  chmodSync(join(dir, 'ps'), 0o755);
  return dir;
}

async function withStalledPsOnPath<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = `${stalledPsDir()}:${saved ?? ''}`;
  try {
    return await run();
  } finally {
    process.env.PATH = saved;
  }
}

/** Linux reads identity from /proc; this runs `run` on the `ps` reader, as macOS does. */
async function withPsIdentity<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.QLB_TEST_PROCESS_IDENTITY;
  process.env.QLB_TEST_PROCESS_IDENTITY = 'ps';
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.QLB_TEST_PROCESS_IDENTITY;
    else process.env.QLB_TEST_PROCESS_IDENTITY = saved;
  }
}

function elapsedMs(since: number): number {
  return performance.now() - since;
}

describe('a stalled ps cannot hang its caller', () => {
  it('the token guard refuses with ParentCheckTimeout once ps passes its deadline', () => {
    const ps = { binary: join(stalledPsDir(), 'ps'), deadlineMs: 500 };
    const started = performance.now();
    assert.throws(() => psParent(process.pid, ps), ParentCheckTimeout);
    assert.throws(
      () => tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
        isTty: () => false,
        piPackageRoot: () => null,
        parent: () => psParent(process.pid, ps),
      }),
      ParentCheckTimeout,
    );
    assert.ok(elapsedMs(started) < 5_000, `took ${Math.round(elapsedMs(started))} ms`);
  });

  it('qlb gate names the timeout and reads no credential', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let read = false;
    const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-ps-stall-gate-')), 'qlb.db');
    openStore(dbPath).close();
    const result = await runPiGate('xai', {
      dbPath,
      env: { QLB_PI_TOKEN_CALL: '1' },
      deliver: (value) => stdout.push(value),
      stderr: (line) => stderr.push(line),
      guard: () => { throw new ParentCheckTimeout(); },
      admitted: () => ({ ok: true }),
      prerequisites: () => undefined,
      provider: { read: () => { read = true; return { token: 'fixture-secret', accountId: 'xai-default', source: 'fixture' }; } },
    });
    assert.equal(result, 3);
    assert.equal(read, false);
    assert.deepEqual(stdout, []);
    assert.deepEqual(stderr, ['token-call-ps-timeout']);
  });

  it('the proxy refuses to start instead of waiting on ps or publishing an unverifiable owner', async () => {
    const store = openStore(join(mkdtempSync(join(tmpdir(), 'qlb-ps-stall-proxy-')), 'qlb.db'));
    const infoPath = join(mkdtempSync(join(tmpdir(), 'qlb-ps-stall-info-')), 'proxy.json');
    const proxy = new LoopbackProxy({ store, infoPath, noIdle: true, getCredentialForAccount: async () => 'upstream-secret' });
    const started = performance.now();
    try {
      await assert.rejects(withStalledPsOnPath(() => withPsIdentity(() => proxy.start())), /proxy start time unknown: ps did not show it/);
      assert.ok(elapsedMs(started) < 10_000, `took ${Math.round(elapsedMs(started))} ms`);
      assert.equal(existsSync(infoPath), false);
      assert.throws(() => proxy.address());
    } finally {
      await proxy.stop();
      store.close();
    }
  });

  it('the proxy token helper refuses instead of waiting on ps', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-ps-stall-helper-'));
    const infoPath = join(home, 'proxy.json');
    writeFileSync(infoPath, JSON.stringify({ port: 47391, token: 'token-one', pid: process.pid, startedAt: Date.now(), lstart: 'Mon Jan  1 00:00:00 2024' }));
    const helper = join(__dirname, '..', '..', 'harness', 'qlb-proxy-token');
    const started = performance.now();
    const run = spawnSync('/usr/bin/python3', [helper], {
      env: { ...process.env, PATH: `${stalledPsDir()}:${process.env.PATH ?? ''}`, QLB_HOME: home, QLB_PROXY_INFO_PATH: infoPath },
      encoding: 'utf8',
      timeout: (STALL_SECONDS - 5) * 1_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(run.status, 1, `status ${run.status} signal ${run.signal}`);
    assert.equal(run.stdout, '');
    assert.ok(elapsedMs(started) < 10_000, `took ${Math.round(elapsedMs(started))} ms`);
  });
});
