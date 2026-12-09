import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  exe?: string;
  /** The argv `/proc/<pid>/cmdline` holds, each followed by a NUL as the kernel writes it. */
  cmdline?: string[];
}

export interface FakeProc {
  bootId?: string;
  pidNs?: string;
  timeNs?: string;
  nspid?: string;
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
    if (typeof process !== 'string' && process.cmdline !== undefined) {
      writeFileSync(join(root, pid, 'cmdline'), process.cmdline.map((arg) => `${arg}\0`).join(''));
    }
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

/** One case of `test/fixtures/process-identity-model-cases.json`, which `proofs/process-identity/Gen.lean` writes. */
export interface ModelCase {
  recorded: string;
  bootId: string | null;
  pidNs: string | null;
  timeNs: string | null;
  procfsProven: boolean;
  signal: 'absent' | 'present' | 'unknown';
  stat: { state: string; ticks: string } | null;
  sighting: { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };
  liveness: 'alive' | 'dead' | 'unknown';
}

export const MODEL_CASES_PATH = join('test', 'fixtures', 'process-identity-model-cases.json');

export function readModelCases(): ModelCase[] {
  return JSON.parse(readFileSync(join(process.cwd(), MODEL_CASES_PATH), 'utf8')) as ModelCase[];
}

/**
 * A /proc a reader whose pid is `ownPid` sees for `entry`, with `holder` the recorded pid. Each `form` picks another way
 * a fact can be unreadable or unproven, so every form gives the model's verdict.
 */
export function modelProcSpec(entry: ModelCase, form: number, holder: number, ownPid = process.pid): FakeProc {
  const pick = <T>(forms: T[]): T => forms[form % forms.length];
  return {
    bootId: entry.bootId ?? pick([undefined, 'not-a-boot-id', '0F6C2A1E-4B7D-4E2A-9C3B-5D8E1F2A3B4C']),
    pidNs: entry.pidNs ?? pick([undefined, 'x', '']),
    timeNs: entry.timeNs ?? pick([undefined, 'x', '']),
    nspid: entry.procfsProven
      ? String(ownPid)
      : pick([`${ownPid + 7}\t${ownPid}`, undefined, String(ownPid + 1), `${ownPid}\t${ownPid + 7}`]),
    processes: entry.stat === null
      ? pick<Record<number, FakeProcess | string>>([{}, { [holder]: 'garbage\n' }, { [holder]: { state: 'RS', ticks: 1n } }])
      : { [holder]: { state: entry.stat.state, ticks: BigInt(entry.stat.ticks) } },
  };
}
