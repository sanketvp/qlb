import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';

export type ChildOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type CollectOptions = {
  deadlineMs?: number;
  graceMs?: number;
  kill?: (child: ChildProcess) => void;
};

type Watch = {
  stdout: Buffer[];
  stderr: Buffer[];
  exited: boolean;
  closed: boolean;
  error?: Error;
  waiters: Set<() => void>;
};

const watches = new WeakMap<ChildProcess, Watch>();

function pipes(child: ChildProcess): Readable[] {
  return [child.stdout, child.stderr].filter((pipe): pipe is Readable => pipe !== null);
}

function watch(child: ChildProcess): Watch {
  const existing = watches.get(child);
  if (existing) return existing;
  const exited = child.exitCode !== null || child.signalCode !== null;
  const state: Watch = {
    stdout: [],
    stderr: [],
    exited,
    closed: exited && pipes(child).every((pipe) => pipe.destroyed),
    waiters: new Set(),
  };
  const update = (change: () => void) => {
    change();
    for (const waiter of [...state.waiters]) waiter();
  };
  const record = (into: Buffer[]) => (chunk: Buffer | string) => { into.push(Buffer.from(chunk)); };
  child.stdout?.on('data', record(state.stdout));
  child.stderr?.on('data', record(state.stderr));
  child.once('exit', () => update(() => { state.exited = true; }));
  child.once('close', () => update(() => { state.exited = true; state.closed = true; }));
  child.on('error', (err) => update(() => { state.error = err; }));
  watches.set(child, state);
  return state;
}

export function collectChild(
  child: ChildProcess,
  { deadlineMs = 60_000, graceMs = 2_000, kill = (c) => c.kill('SIGKILL') }: CollectOptions = {},
): Promise<ChildOutcome> {
  const state = watch(child);
  const outcome = (): ChildOutcome => ({
    code: child.exitCode,
    signal: child.signalCode,
    stdout: Buffer.concat(state.stdout).toString('utf8'),
    stderr: Buffer.concat(state.stderr).toString('utf8'),
  });
  return new Promise((resolve, reject) => {
    let grace: NodeJS.Timeout | undefined;
    let overdue = false;
    const finish = (settle: () => void) => {
      clearTimeout(deadline);
      clearTimeout(grace);
      state.waiters.delete(check);
      for (const pipe of pipes(child)) pipe.destroy();
      settle();
    };
    const fail = () => finish(() => reject(new Error(`child pid ${child.pid} did not exit within ${deadlineMs} ms`)));
    const deadline = setTimeout(() => {
      if (state.exited) return finish(() => resolve(outcome()));
      overdue = true;
      kill(child);
      grace = setTimeout(fail, graceMs);
    }, deadlineMs);
    const check = () => {
      if (state.error) finish(() => reject(state.error));
      else if (overdue) { if (state.exited) fail(); }
      else if (state.closed) finish(() => resolve(outcome()));
      else if (state.exited && !grace) grace = setTimeout(() => finish(() => resolve(outcome())), graceMs);
    };
    state.waiters.add(check);
    check();
  });
}
