import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';

export type ChildOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type ResultOptions = {
  deadlineMs?: number;
  graceMs?: number;
  kill?: (child: ChildProcess) => void;
};

export type ChildCollector = {
  child: ChildProcess;
  result(options?: ResultOptions): Promise<ChildOutcome>;
};

function pipes(child: ChildProcess): Readable[] {
  return [child.stdout, child.stderr].filter((pipe): pipe is Readable => pipe !== null);
}

export function startCollecting(child: ChildProcess): ChildCollector {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`child pid ${child.pid} already exited; start collecting at spawn`);
  }
  if (pipes(child).some((pipe) => pipe.readableFlowing !== null)) {
    throw new Error(`child pid ${child.pid} output is already read by another listener; start collecting at spawn`);
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const waiters = new Set<() => void>();
  let exited = false;
  let closed = false;
  let error: Error | undefined;
  const update = (change: () => void) => {
    change();
    for (const waiter of [...waiters]) waiter();
  };
  const record = (into: Buffer[]) => (chunk: Buffer | string) => { into.push(Buffer.from(chunk)); };
  child.stdout?.on('data', record(stdout));
  child.stderr?.on('data', record(stderr));
  child.once('exit', () => update(() => { exited = true; }));
  child.once('close', () => update(() => { exited = true; closed = true; }));
  child.on('error', (err) => update(() => { error = err; }));
  const outcome = (): ChildOutcome => ({
    code: child.exitCode,
    signal: child.signalCode,
    stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'),
  });
  const result = ({ deadlineMs = 60_000, graceMs = 2_000, kill = (c) => c.kill('SIGKILL') }: ResultOptions = {}) =>
    new Promise<ChildOutcome>((resolve, reject) => {
      let grace: NodeJS.Timeout | undefined;
      let overdue = false;
      const finish = (settle: () => void) => {
        clearTimeout(deadline);
        clearTimeout(grace);
        waiters.delete(check);
        for (const pipe of pipes(child)) pipe.destroy();
        settle();
      };
      const fail = () => finish(() => reject(new Error(`child pid ${child.pid} did not exit within ${deadlineMs} ms`)));
      const deadline = setTimeout(() => {
        if (exited) return finish(() => resolve(outcome()));
        overdue = true;
        kill(child);
        grace = setTimeout(fail, graceMs);
      }, deadlineMs);
      const check = () => {
        if (error) finish(() => reject(error));
        else if (overdue) { if (exited) fail(); }
        else if (closed) finish(() => resolve(outcome()));
        else if (exited && !grace) grace = setTimeout(() => finish(() => resolve(outcome())), graceMs);
      };
      waiters.add(check);
      check();
    });
  return { child, result };
}
