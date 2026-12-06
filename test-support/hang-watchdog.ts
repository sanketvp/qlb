// The thread runtime-guard.ts starts in every test file. It runs beside the file's main thread, so a test
// blocked in a synchronous call (a FIFO read, spawnSync) cannot keep it from firing, as it does --test-timeout.
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const { file, limitMs, pid } = workerData as { file: string; limitMs: number; pid: number };
let doing = 'loading the file';
let since = performance.now();
parentPort?.on('message', (message: string) => {
  doing = message;
  since = performance.now();
});

/** Every process below the test file's, from `ps` reading only pids and parent pids. */
function descendants(): number[] {
  const children = new Map<number, number[]>();
  for (const line of (spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '').split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child > 0 && parent > 0) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

setInterval(() => {
  if (performance.now() - since < limitMs) return;
  // writeSync: the main thread forwards a worker's process.stderr, and it is the thread that is stuck.
  writeSync(2, `\ntest watchdog: ${file} made no progress for ${limitMs / 1000} s while ${doing}; killing it and its child processes\n`);
  // A child left running can hold the runner's output pipe open, so the runner would wait on it forever.
  for (const child of descendants()) {
    try { process.kill(child, 'SIGKILL'); } catch { /* already exited */ }
  }
  process.kill(pid, 'SIGKILL');
}, Math.min(1000, limitMs / 4));
