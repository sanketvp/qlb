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
    assert.equal(child.signalCode, 'SIGKILL');
  });

  it('keeps output written before the caller first waits on it', { timeout: 4_000 }, async () => {
    const child = node('process.stderr.write("early"); process.exitCode = 2;');
    const pending = collectChild(child);
    await once(child, 'exit');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await pending, { code: 2, signal: null, stdout: '', stderr: 'early' });
  });

  it('refuses a child that already exited, whose unread output is gone', { timeout: 4_000 }, async () => {
    const child = node('process.stderr.write("lost"); process.exitCode = 2;');
    await once(child, 'exit');
    assert.throws(() => collectChild(child), /already exited/);
  });

  it('refuses a child whose output another reader already took', { timeout: 4_000 }, async () => {
    const child = node('process.stdout.write("taken");');
    child.stdout?.on('data', () => {});
    assert.throws(() => collectChild(child), /already read/);
    await once(child, 'close');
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
