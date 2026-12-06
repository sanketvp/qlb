// The thread runtime-guard.ts starts in every test file. It runs beside the file's main thread, so a test
// blocked in a synchronous call (a FIFO read, spawnSync) cannot keep it from firing, as it does --test-timeout.
import { writeSync } from 'node:fs';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { PS_ENV, runPsDefault, sightProcess } from '../src/process-sighting';

/** A process named by its pid and `ps` start time. */
export interface Sighted {
  pid: number;
  lstart: string;
}

interface PsRow extends Sighted {
  ppid: number;
}

const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/;

/** The rows of `ps -A -o pid=,ppid=,lstart=`. */
export function parsePs(table: string): PsRow[] {
  return table.split('\n').flatMap((line) => {
    const row = PS_ROW.exec(line);
    return row === null ? [] : [{ pid: Number(row[1]), ppid: Number(row[2]), lstart: row[3].replace(/\s+/g, ' ') }];
  });
}

/** Every process below `root` in one `ps` table. */
export function descendantsIn(rows: PsRow[], root: number): Sighted[] {
  const found: Sighted[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const row of rows.filter((candidate) => candidate.ppid === parent)) {
      found.push({ pid: row.pid, lstart: row.lstart });
      queue.push(row.pid);
    }
  }
  return found;
}

/** What must die with the test file `pid`. */
export async function strays(pid: number, runPs = runPsDefault): Promise<Sighted[]> {
  try {
    return descendantsIn(parsePs(await runPs('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { env: PS_ENV })), pid);
  } catch {
    return [];
  }
}

/** SIGKILLs each target; returns the ones it signalled. */
export async function killVerified(targets: Sighted[], sight = sightProcess): Promise<Sighted[]> {
  void sight;
  const killed: Sighted[] = [];
  for (const target of targets) {
    try {
      process.kill(target.pid, 'SIGKILL');
      killed.push(target);
    } catch { /* already exited */ }
  }
  return killed;
}

if (!isMainThread) {
  const { file, limitMs, pid } = workerData as { file: string; limitMs: number; pid: number };
  let doing = 'loading the file';
  let since = performance.now();
  let firing = false;
  parentPort?.on('message', (message: string) => {
    doing = message;
    since = performance.now();
  });
  setInterval(() => {
    if (firing || performance.now() - since < limitMs) return;
    firing = true;
    // writeSync: the main thread forwards a worker's process.stderr, and it is the thread that is stuck.
    writeSync(2, `\ntest watchdog: ${file} made no progress for ${limitMs / 1000} s while ${doing}; killing it and its child processes\n`);
    void strays(pid).then((targets) => killVerified(targets)).finally(() => process.kill(pid, 'SIGKILL'));
  }, Math.min(1000, limitMs / 4));
}
