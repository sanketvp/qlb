import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BOOT = '0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c';
export const OTHER_BOOT = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
export const PID_NS = '4026531836';
export const TIME_NS = '4026531834';

export interface FakeProcess {
  state: string;
  ticks: bigint;
  comm?: string;
  /** Where `/proc/<pid>/exe` points. */
  exe?: string;
}

export interface FakeProc {
  bootId?: string;
  pidNs?: string;
  timeNs?: string;
  nspid?: string;
  /** The `btime` line of `/proc/stat`: the boot time procps derives from the wall clock. */
  btime?: number;
  processes?: Record<number, FakeProcess | string>;
}

export function statLine(pid: number, { state, ticks, comm = 'node' }: FakeProcess): string {
  const middle = Array.from({ length: 18 }, (_, index) => index + 4).join(' ');
  return `${pid} (${comm}) ${state} ${middle} ${ticks} 1000 200\n`;
}

export function fakeProcRoot(spec: FakeProc): string {
  const root = mkdtempSync(join(tmpdir(), 'qlb-fake-proc-'));
  if (spec.bootId !== undefined) {
    mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
    writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), `${spec.bootId}\n`);
  }
  mkdirSync(join(root, 'self', 'ns'), { recursive: true });
  if (spec.pidNs !== undefined) symlinkSync(`pid:[${spec.pidNs}]`, join(root, 'self', 'ns', 'pid'));
  if (spec.timeNs !== undefined) symlinkSync(`time:[${spec.timeNs}]`, join(root, 'self', 'ns', 'time'));
  if (spec.nspid !== undefined) writeFileSync(join(root, 'self', 'status'), `Name:\tnode\nNSpid:\t${spec.nspid}\nThreads:\t7\n`);
  if (spec.btime !== undefined) setBtime(root, spec.btime);
  for (const [pid, process] of Object.entries(spec.processes ?? {})) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, 'stat'), typeof process === 'string' ? process : statLine(Number(pid), process));
    if (typeof process !== 'string' && process.exe !== undefined) symlinkSync(process.exe, join(root, pid, 'exe'));
  }
  return root;
}

/** Steps the boot time a fake `/proc/stat` shows, as a wall-clock step does on a real host. */
export function setBtime(root: string, btime: number): void {
  writeFileSync(join(root, 'stat'), `cpu  1 2 3 4 5 6 7 0 0 0\nbtime ${btime}\nprocesses 4242\n`);
}

export function provenReader(processes: Record<number, FakeProcess | string> = {}): FakeProc {
  return { bootId: BOOT, pidNs: PID_NS, timeNs: TIME_NS, nspid: String(process.pid), processes };
}

export function procIdentity(ticks: bigint, scope: { bootId?: string; pidNs?: string; timeNs?: string } = {}): string {
  return `proc:${scope.bootId ?? BOOT}:${scope.pidNs ?? PID_NS}:${scope.timeNs ?? TIME_NS}:${ticks}`;
}

export function procStartedBefore(own: string): string {
  const [prefix, ticks] = [own.slice(0, own.lastIndexOf(':') + 1), own.slice(own.lastIndexOf(':') + 1)];
  if (!own.startsWith('proc:') || !/^\d+$/.test(ticks) || BigInt(ticks) === 0n) throw new Error(`not a proc identity: ${own}`);
  return `${prefix}${BigInt(ticks) - 1n}`;
}
