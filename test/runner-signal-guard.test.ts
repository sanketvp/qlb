import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { startCollecting } from '../test-support/child-output';

const GUARD = join(__dirname, '..', 'test-support', 'runtime-guard.js');

/** Runs `body` after the runtime guard in a detached child, so a group signal it sends reaches only its own group. */
function guardedChild(body: string) {
  const script = `require(process.argv[1]);
try { ${body} } catch (error) { process.stdout.write('caught\\n'); }
process.stdout.write('survived\\n');`;
  return startCollecting(spawn(process.execPath, ['-e', script, GUARD], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })).result();
}

describe('the runtime guard keeps tests from signalling the runner', () => {
  for (const [name, body] of [
    ['process group 0 (the caller\'s own group)', "process.kill(0, 'SIGKILL');"],
    ['the caller\'s own group by its negative id', "process.kill(-process.pid, 'SIGKILL');"],
  ]) {
    it(`refuses a signal to ${name}, and fails the test file even when the caller swallows the error`, async () => {
      const outcome = await guardedChild(body);
      assert.equal(outcome.signal, null, `the child was killed by ${outcome.signal}`);
      assert.equal(outcome.code, 1);
      assert.equal(outcome.stdout, 'caught\nsurvived\n');
      assert.match(outcome.stderr, /QLB tests refuse process\.kill\(-?[0-9]+, SIGKILL\): it signals the test runner's process group/);
    });
  }

  it('lets a probe with signal 0 through', async () => {
    const outcome = await guardedChild('process.kill(0, 0);');
    assert.deepEqual({ code: outcome.code, signal: outcome.signal, stdout: outcome.stdout }, { code: 0, signal: null, stdout: 'survived\n' });
  });

  it('still signals the group of a detached child the test created', async () => {
    const sleeper = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
    const exited = once(sleeper, 'exit');
    process.kill(-sleeper.pid!, 'SIGKILL');
    const [code, signal] = await exited;
    assert.deepEqual({ code, signal }, { code: null, signal: 'SIGKILL' });
  });
});
