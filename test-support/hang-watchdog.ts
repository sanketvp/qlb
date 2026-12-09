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

const STREAM_TYPES = new Set(['FIFO', 'PIPE', 'sock', 'unix']);

/**
 * The pids other than `pid` in `lsof -F ftdi` output that share an end of `pid`'s stdout or stderr. Every process holding
 * one end of a pipe or socket shows the same inode (Linux) or, with none, the same address (macOS); the runner's end
 * differs. An end with neither, or a zeroed address, is never matched.
 */
export function outputHolders(lsof: string, pid: number): number[] {
  const ends: { pid: number; fd: string; key: string }[] = [];
  let end = { pid: 0, fd: '', t: '', d: '', i: '' };
  const keep = (): void => {
    const id = end.i !== '' ? end.i : /^0x0*[1-9a-f]/i.test(end.d) ? end.d : '';
    if (end.fd !== '' && id !== '' && STREAM_TYPES.has(end.t)) ends.push({ pid: end.pid, fd: end.fd, key: `${end.t} ${id}` });
  };
  for (const line of lsof.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p' || field === 'f') {
      keep();
      end = { pid: field === 'p' ? Number(value) : end.pid, fd: field === 'f' ? value : '', t: '', d: '', i: '' };
    } else if (field === 't' || field === 'd' || field === 'i') {
      end[field] = value;
    }
  }
  keep();
  const own = new Set(ends.filter((candidate) => candidate.pid === pid && ['1', '2'].includes(candidate.fd)).map(({ key }) => key));
  return [...new Set(ends.filter((candidate) => candidate.pid !== pid && own.has(candidate.key)).map((candidate) => candidate.pid))];
}

/** `lsof` exits 1 when a process vanished mid-scan; what it printed still holds. */
async function userOpenFiles(runPs: typeof runPsDefault): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined) return '';
  try {
    return await runPs('lsof', ['-nPw', '-u', String(uid), '-F', 'ftdi'], { env: PS_ENV });
  } catch (error) {
    const { stdout } = error as { stdout?: unknown };
    return typeof stdout === 'string' ? stdout : '';
  }
}

/**
 * What must die with the test file `pid`: its descendants, and any process still holding its stdout or stderr, which a
 * grandchild reparented away from the file can do, keeping the runner waiting for that output to close.
 */
export async function strays(pid: number, runPs = runPsDefault): Promise<Sighted[]> {
  let rows: PsRow[];
  try {
    rows = parsePs(await runPs('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { env: PS_ENV }));
  } catch {
    return [];
  }
  // Read after the table, so a pid reused between the two keeps the earlier start time and killVerified spares it.
  const holders = new Set(outputHolders(await userOpenFiles(runPs), pid));
  const found = descendantsIn(rows, pid);
  for (const row of rows) {
    if (holders.has(row.pid) && !found.some((target) => target.pid === row.pid)) found.push({ pid: row.pid, lstart: row.lstart });
  }
  return found;
}

/** The targets `ps` still shows with their recorded start time, so a pid reused since the table is never signalled. */
export async function stillRunning(targets: Sighted[], sight = (pid: number) => sightProcess(pid, { source: 'ps' })): Promise<Sighted[]> {
  const running: Sighted[] = [];
  for (const target of targets) {
    const now = await sight(target.pid);
    if (now.state === 'running' && now.lstart === target.lstart) running.push(target);
  }
  return running;
}

/**
 * SIGKILLs the targets, then the test file `pid`, with no await between them: a child that dies first could otherwise
 * let the file's test finish and pass before its own kill.
 */
function killAll(targets: Sighted[], pid: number): void {
  for (const target of targets) {
    try { process.kill(target.pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  process.kill(pid, 'SIGKILL');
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
    void strays(pid).then(stillRunning).then((targets) => killAll(targets, pid), () => killAll([], pid));
  }, Math.min(1000, limitMs / 4));
}
