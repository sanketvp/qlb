import './runtime-guard';
import { existsSync, writeFileSync } from 'node:fs';

import { runExecutingCommand } from '../src/app';
import { createLifecycleCommand } from '../src/commands/lifecycle';
import { defaultConfig } from '../src/config';
import type { GreenfieldStep } from '../src/greenfield';
import { FakeHost } from './greenfield-fixtures';

/**
 * Runs `qlb lifecycle init-greenfield --confirm-no-cswap-history --json` on `home` against the fake host at `root`.
 * `crash:<step>` kills this process with SIGKILL at that step; `wait:<path>` writes `<path>.<pid>.ready` at the first pass,
 * then holds there until `path` exists.
 * Prints `{ code, stdout, stderr }` as JSON.
 */
const [home, root, mode] = process.argv.slice(2);
const [action, arg] = mode.split(/:(.*)/s);
const pause = new Int32Array(new SharedArrayBuffer(4));

function onStep(step: GreenfieldStep): void {
  if (action === 'crash' && step === arg) process.kill(process.pid, 'SIGKILL');
  if (action === 'wait' && step === 'first-pass') {
    writeFileSync(`${arg}.${process.pid}.ready`, '');
    while (!existsSync(arg)) Atomics.wait(pause, 0, 0, 2);
  }
}

void (async () => {
  const config = defaultConfig(home);
  const stdout: string[] = [];
  const stderr: string[] = [];
  // The test built this host; `null` leaves its machine id alone, since a rewrite truncates it under a concurrent reader.
  const command = createLifecycleCommand({ greenfield: { ...new FakeHost(root, null).deps(), site: { platform: 'linux', stage: 'm1' }, onStep } });
  const code = await runExecutingCommand({ command, args: ['init-greenfield', '--confirm-no-cswap-history', '--json'] }, {
    config, env: { QLB_TEST_MODE: '1', QLB_HOME: home }, home,
    stdout: (message) => stdout.push(message), stderr: (message) => stderr.push(message),
    loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  });
  process.stdout.write(JSON.stringify({ code, stdout, stderr }));
})();
