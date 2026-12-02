import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { collectChild } from '../test-support/child-output';

function node(script: string) {
  return spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('collectChild', () => {
  it('returns the exit code and both streams once the child closes', async () => {
    const outcome = await collectChild(node('process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 4;'));
    assert.deepEqual(outcome, { code: 4, signal: null, stdout: 'out', stderr: 'err' });
  });

  it('settles after the grace when a grandchild keeps the output pipes open', { timeout: 4_000 }, async () => {
    const child = node(`require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
process.stdout.write('parent-done');
process.exit(3);`);
    const started = performance.now();
    const outcome = await collectChild(child, { graceMs: 200, deadlineMs: 3_000 });
    assert.equal(outcome.code, 3);
    assert.equal(outcome.stdout, 'parent-done');
    assert.ok(performance.now() - started < 2_000, 'settled within the grace, not when the grandchild exited');
    assert.equal(child.stdout?.destroyed, true);
  });

  it('fails with the pid and deadline when the child never exits, and kills it', { timeout: 4_000 }, async () => {
    const child = node('setTimeout(() => {}, 5000)');
    await assert.rejects(collectChild(child, { deadlineMs: 300 }), new RegExp(`pid ${child.pid} did not exit within 300 ms`));
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    assert.equal(child.signalCode, 'SIGKILL');
  });

  it('settles when attached after the child already closed', { timeout: 4_000 }, async () => {
    const child = node('process.exitCode = 2;');
    child.stdout?.resume();
    child.stderr?.resume();
    await once(child, 'close');
    const started = performance.now();
    const outcome = await collectChild(child, { graceMs: 3_000, deadlineMs: 3_000 });
    assert.equal(outcome.code, 2);
    assert.ok(performance.now() - started < 1_000, 'settled at once, not after the grace');
  });

  it('returns the same outcome to a second caller', { timeout: 4_000 }, async () => {
    const child = node('process.stdout.write("once"); process.exitCode = 1;');
    const first = await collectChild(child);
    assert.deepEqual(await collectChild(child, { deadlineMs: 1_000 }), first);
  });

  it('rejects when the child cannot start', { timeout: 4_000 }, async () => {
    const child = spawn('/nonexistent/qlb-child-output-fixture', [], { stdio: ['ignore', 'pipe', 'pipe'] });
    await assert.rejects(collectChild(child), /ENOENT/);
  });
});
