import { existsSync, readFileSync } from 'node:fs';

const pause = new Int32Array(new SharedArrayBuffer(4));

function completePid(path: string): number | undefined {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return undefined; }
  const pid = /^[0-9]+\n$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

/**
 * The pid a fixture wrote with `echo $$ > path`, once the whole line is there.
 * The shell creates the file before it writes the pid, and Number('') is 0:
 * a signal to pid 0 reaches the test runner's whole process group.
 * Undefined when the file is absent, or still not one pid after timeoutMs.
 */
export function waitForOwnPid(path: string, timeoutMs = 1_500): number | undefined {
  if (!existsSync(path)) return undefined;
  const until = performance.now() + timeoutMs;
  for (;;) {
    const pid = completePid(path);
    if (pid !== undefined || performance.now() >= until) return pid;
    Atomics.wait(pause, 0, 0, 20);
  }
}
