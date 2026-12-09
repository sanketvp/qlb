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
  /** The command name, which may hold spaces and parentheses. */
  comm?: string;
}

/** A procfs tree as one reader sees it. A field left undefined is missing from the tree, as an unreadable one would be. */
export interface FakeProc {
  bootId?: string;
  pidNs?: string;
  timeNs?: string;
  /** The `NSpid:` value of the reader's own `status`; one field equal to its pid proves the mount. */
  nspid?: string;
  processes?: Record<number, FakeProcess | string>;
}

/** `/proc/<pid>/stat` with `starttime` (field 22) set to `ticks`. */
export function statLine(pid: number, { state, ticks, comm = 'node' }: FakeProcess): string {
  const middle = Array.from({ length: 18 }, (_, index) => index + 4).join(' ');
  return `${pid} (${comm}) ${state} ${middle} ${ticks} 1000 200\n`;
}

/** Builds `spec` under a fresh directory and returns its path, for the Linux reader's injected proc root. */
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
  for (const [pid, process] of Object.entries(spec.processes ?? {})) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, 'stat'), typeof process === 'string' ? process : statLine(Number(pid), process));
  }
  return root;
}

/** The scope of a reader that is this test process in the init namespaces, with its procfs proven. */
export function provenReader(processes: Record<number, FakeProcess | string> = {}): FakeProc {
  return { bootId: BOOT, pidNs: PID_NS, timeNs: TIME_NS, nspid: String(process.pid), processes };
}

export function procIdentity(ticks: bigint, scope: { bootId?: string; pidNs?: string; timeNs?: string } = {}): string {
  return `proc:${scope.bootId ?? BOOT}:${scope.pidNs ?? PID_NS}:${scope.timeNs ?? TIME_NS}:${ticks}`;
}

/** `own`, a `proc:` identity, as a process that held the same pid one tick earlier would have recorded it. */
export function procStartedBefore(own: string): string {
  const [prefix, ticks] = [own.slice(0, own.lastIndexOf(':') + 1), own.slice(own.lastIndexOf(':') + 1)];
  if (!own.startsWith('proc:') || !/^\d+$/.test(ticks) || BigInt(ticks) === 0n) throw new Error(`not a proc identity: ${own}`);
  return `${prefix}${BigInt(ticks) - 1n}`;
}
