/**
 * One pid's state and start identity, and whether a recorded process is provably gone: shared by the Codex session
 * scan, `qlb codex verify-l13` and the lock owner check. macOS reads `ps`, whose start time the kernel stores at fork.
 * Linux reads `/proc`: procps renders `lstart` from the boot time it derives from the clock on every call, so a clock
 * step there moves a running process's start.
 */

import { execFile } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Where a process identity comes from: `/proc` on Linux, `ps` elsewhere. */
export type IdentitySource = 'proc' | 'ps';

/** The reader for `platform`. A test run (QLB_TEST_MODE=1) may pin `ps` on Linux with QLB_TEST_PROCESS_IDENTITY=ps. */
export function identitySource(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): IdentitySource {
  if (env.QLB_TEST_MODE === '1' && env.QLB_TEST_PROCESS_IDENTITY === 'ps') return 'ps';
  return platform === 'linux' ? 'proc' : 'ps';
}

export interface PsOptions {
  env: {
    LC_ALL: 'C';
    TZ: 'UTC';
    PATH?: string;
  };
}

export type PsRunner = (
  command: string,
  args: string[],
  options: PsOptions,
) => Promise<string>;

export const PS_ENV: PsOptions['env'] = {
  LC_ALL: 'C',
  TZ: 'UTC',
  ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
};

/** How long one `ps` or `lsof` may run. Past it the process is killed and the call fails, which every caller reads as unknown. */
export const PS_DEADLINE_MS = 5_000;

function execPs(
  command: string,
  args: string[],
  options: PsOptions,
  deadlineMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(command, args, {
    encoding: 'utf8',
    env: options.env,
    timeout: deadlineMs,
    killSignal: 'SIGKILL',
  });
}

export async function runPsDefault(
  command: string,
  args: string[],
  options: PsOptions,
  deadlineMs = PS_DEADLINE_MS,
): Promise<string> {
  return (await execPs(command, args, options, deadlineMs)).stdout;
}

/** `runPsDefault` for a decision that removes what a process held: a `ps` that writes anything to stderr fails the call. */
async function runPsClean(command: string, args: string[], options: PsOptions): Promise<string> {
  const { stdout, stderr } = await execPs(command, args, options, PS_DEADLINE_MS);
  if (stderr !== '') throw new Error(`${command} wrote to stderr: ${stderr.trim()}`);
  return stdout;
}

/** What signal 0 shows of a pid: absent only on ESRCH, and present on EPERM, a process of another user. */
export type PidProbe = (pid: number) => 'absent' | 'present' | 'unknown';

export function probePid(pid: number): ReturnType<PidProbe> {
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ESRCH') return 'absent';
    return code === 'EPERM' ? 'present' : 'unknown';
  }
}

export interface PsRunnerOptions {
  runPs?: PsRunner;
  /** Signal 0, the only proof that a pid is absent: `ps -p` exits 1 for an absent pid and for one it is refused alike. */
  probePid?: PidProbe;
  /** Defaults to {@link identitySource}. */
  source?: IdentitySource;
  /** The procfs the Linux reader reads; tests point it at a fake tree. */
  procRoot?: string;
}

/**
 * What one pid shows now. `lstart` is its start identity: the `ps` start time on macOS, the `proc:` identity on Linux.
 * A caller compares it only with a start the same reader recorded.
 */
export type ProcessSighting = { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };

const PROC_PREFIX = 'proc:';

/** What a Linux writer records when it cannot prove its own identity. No reader ever takes it as gone. */
export const UNVERIFIABLE_IDENTITY = `${PROC_PREFIX}unverifiable`;

/** Whether `start` was recorded by the Linux reader, which no `ps` start compares with. */
export function isProcIdentity(start: string): boolean {
  return start.startsWith(PROC_PREFIX);
}

/** A Linux process: boot, pid and time namespaces, and start time in clock ticks after boot (`/proc/<pid>/stat` field 22). */
export interface ProcIdentity {
  bootId: string;
  pidNs: string;
  timeNs: string;
  ticks: bigint;
}

/** The reader's boot id and namespace inode numbers. The pid namespace numbers pids, and the time namespace offsets ticks. */
export type ProcScope = Omit<ProcIdentity, 'ticks'>;

const BOOT_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const PROC_IDENTITY = new RegExp(`^${PROC_PREFIX}(${BOOT_ID}):(\\d+):(\\d+):(\\d+)$`);

function parseProcIdentity(start: string): ProcIdentity | null {
  const match = PROC_IDENTITY.exec(start);
  return match === null ? null : { bootId: match[1], pidNs: match[2], timeNs: match[3], ticks: BigInt(match[4]) };
}

function formatProcIdentity({ bootId, pidNs, timeNs, ticks }: ProcIdentity): string {
  return `${PROC_PREFIX}${bootId}:${pidNs}:${timeNs}:${ticks}`;
}

/** Every input of the Linux owner decision. The wall clock is not one. */
export interface ProcLivenessFacts {
  /** The owner's record: a `proc:` identity, {@link UNVERIFIABLE_IDENTITY}, or a `ps` start or '' an earlier build wrote. */
  recorded: string;
  /** Null when the reader's boot id or either namespace cannot be read. */
  scope: ProcScope | null;
  /** The reader's `/proc/self/status` `NSpid:` is one field equal to its pid, so `/proc/<pid>` numbers pids as signal 0 does. */
  procfsProven: boolean;
  signal: ReturnType<PidProbe>;
  /** `/proc/<pid>/stat`: its state letter and start ticks; null when missing, unreadable or malformed. */
  stat: { state: string; ticks: bigint } | null;
}

type ProcSighting = { state: 'running'; identity: ProcIdentity } | { state: 'exited' } | { state: 'unknown' };

const PROC_GONE = /^[ZXx]$/;
const PROC_RUNNING = /^[RSDTtWKPI]$/;

/** What the reader's proven procfs and signal 0 show at the pid, in the reader's own scope. */
function procSighting({ scope, procfsProven, signal, stat }: Omit<ProcLivenessFacts, 'recorded'>): ProcSighting {
  if (scope === null || !procfsProven || signal === 'unknown') return { state: 'unknown' };
  if (signal === 'absent') return { state: 'exited' };
  if (stat === null) return { state: 'unknown' };
  if (PROC_GONE.test(stat.state)) return { state: 'exited' };
  return PROC_RUNNING.test(stat.state) ? { state: 'running', identity: { ...scope, ticks: stat.ticks } } : { state: 'unknown' };
}

/**
 * The Linux rule (C4) for whether the process `recorded` names is gone. A namespace that differs or cannot be read
 * leaves it unknown, since pids and ticks then count differently. In the same namespaces, another boot means it is gone.
 * In the same boot, only a proven procfs speaks for the pid: signal 0 ESRCH, a zombie, or later ticks mean gone, and
 * equal ticks mean it runs. A record from before this build keeps the earlier rule: gone only when signal 0 finds no pid.
 */
export function decideProcLiveness(facts: ProcLivenessFacts): ProcessLiveness {
  const record = parseProcIdentity(facts.recorded);
  if (record === null) return !isProcIdentity(facts.recorded) && facts.signal === 'absent' ? 'dead' : 'unknown';
  const { scope } = facts;
  if (scope === null || scope.pidNs !== record.pidNs || scope.timeNs !== record.timeNs) return 'unknown';
  if (scope.bootId !== record.bootId) return 'dead';
  const seen = procSighting(facts);
  if (seen.state !== 'running') return seen.state === 'exited' ? 'dead' : 'unknown';
  if (seen.identity.ticks === record.ticks) return 'alive';
  return seen.identity.ticks > record.ticks ? 'dead' : 'unknown';
}

function readOrNull(read: () => string): string | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function namespaceInode(root: string, kind: 'pid' | 'time'): string | null {
  const link = readOrNull(() => readlinkSync(join(root, 'self', 'ns', kind)));
  return link === null ? null : new RegExp(`^${kind}:\\[(\\d+)\\]$`).exec(link)?.[1] ?? null;
}

function readProcScope(root: string): ProcScope | null {
  const bootId = readOrNull(() => readFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim());
  const pidNs = namespaceInode(root, 'pid');
  const timeNs = namespaceInode(root, 'time');
  if (bootId === null || !new RegExp(`^${BOOT_ID}$`).test(bootId) || pidNs === null || timeNs === null) return null;
  return { bootId, pidNs, timeNs };
}

function procfsIsProven(root: string): boolean {
  const status = readOrNull(() => readFileSync(join(root, 'self', 'status'), 'utf8'));
  const fields = status === null ? null : /^NSpid:[ \t]*(.*)$/m.exec(status)?.[1].trim().split(/\s+/);
  return fields?.length === 1 && fields[0] === String(process.pid);
}

function readProcStat(root: string, pid: number): ProcLivenessFacts['stat'] {
  const text = readOrNull(() => readFileSync(join(root, String(pid), 'stat'), 'utf8'));
  if (text === null) return null;
  // The command name (field 2) may hold spaces and parentheses, so the fields start after its last ')'.
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(' ');
  // fields[0] is field 3 (state), so field 22 (starttime) is fields[19].
  const state = fields[0] ?? '';
  const ticks = fields[19] ?? '';
  return /^[A-Za-z]$/.test(state) && /^\d+$/.test(ticks) ? { state, ticks: BigInt(ticks) } : null;
}

function readProcFacts(pid: number, options: PsRunnerOptions): Omit<ProcLivenessFacts, 'recorded'> {
  const root = options.procRoot ?? '/proc';
  return {
    scope: readProcScope(root),
    procfsProven: procfsIsProven(root),
    signal: (options.probePid ?? probePid)(pid),
    stat: readProcStat(root, pid),
  };
}

const SIGHTING_LINE = /^(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/;

/**
 * The state and start identity of `pid`. On Linux, from `/proc` once its mount is proven: exited when signal 0 finds no
 * such pid or it is a zombie, running with its `proc:` identity for another known state, and unknown otherwise.
 * Elsewhere, from one `ps` call: exited when no process has that pid (`ps -p` exits 1 and signal 0 then fails with
 * ESRCH) or it is a zombie (`Z`, or Linux `X`), since `ps` still shows an exited, unreaped process with its start time.
 * Running for any other state `ps` documents, and unknown when `ps` fails otherwise or prints anything else.
 */
export async function sightProcess(pid: number, options: PsRunnerOptions = {}): Promise<ProcessSighting> {
  if ((options.source ?? identitySource()) === 'proc') {
    const seen = procSighting(readProcFacts(pid, options));
    return seen.state === 'running' ? { state: 'running', lstart: formatProcIdentity(seen.identity) } : seen;
  }
  const runPs = options.runPs ?? runPsDefault;
  let output: string;
  try {
    output = await runPs('ps', ['-p', String(pid), '-o', 'stat=,lstart='], { env: PS_ENV });
  } catch (error) {
    const absent = typeof error === 'object' && error !== null && 'code' in error && error.code === 1
      && (options.probePid ?? probePid)(pid) === 'absent';
    return absent ? { state: 'exited' } : { state: 'unknown' };
  }
  const match = SIGHTING_LINE.exec(output.trim());
  const lstart = match?.[2].replace(/\s+/g, ' ');
  if (match === null || lstart === undefined || startTime(lstart) === null) return { state: 'unknown' };
  if (/^[ZX][A-Za-z<>+]*$/.test(match[1])) return { state: 'exited' };
  return /^[DIRSTUW][A-Za-z<>+]*$/.test(match[1]) ? { state: 'running', lstart } : { state: 'unknown' };
}

const ownStarts = new Map<IdentitySource, string>();

/**
 * This process's start identity, kept once read. Read again on the next call while it cannot be read, when it is ''
 * from `ps`: a lock token or journal that records '' names this process by pid alone, and `provenLiveness` reads it as
 * gone only once signal 0 finds that pid gone. On Linux it is then {@link UNVERIFIABLE_IDENTITY}, which never reads as
 * gone. `options` is for tests, and bypasses the kept value.
 */
export async function ownStartTime(options?: PsRunnerOptions): Promise<string> {
  const source = options?.source ?? identitySource();
  const kept = options === undefined ? ownStarts.get(source) : undefined;
  if (kept !== undefined) return kept;
  const sighting = await sightProcess(process.pid, { ...options, source });
  if (sighting.state !== 'running') return source === 'proc' ? UNVERIFIABLE_IDENTITY : '';
  if (options === undefined) ownStarts.set(source, sighting.lstart);
  return sighting.lstart;
}

/** Whether a process recorded by its pid and start time still runs. */
export type ProcessLiveness = 'alive' | 'dead' | 'unknown';

/**
 * Whether the process recorded by `pid` and `lstart` still runs, for a caller that removes or replaces what it held once
 * it is gone. On Linux, {@link decideProcLiveness} over `/proc`. Elsewhere, dead only when signal 0 finds no such pid,
 * or `ps` cleanly shows that pid held by a process that started later; unknown whenever `ps` fails, writes to stderr or
 * prints anything else, since its exit status alone cannot tell an absent pid from a refused lookup.
 */
export async function provenLiveness(
  recorded: { pid: number; lstart: string },
  options: PsRunnerOptions = {},
): Promise<ProcessLiveness> {
  if ((options.source ?? identitySource()) === 'proc') {
    return decideProcLiveness({ recorded: recorded.lstart, ...readProcFacts(recorded.pid, options) });
  }
  const signalled = (options.probePid ?? probePid)(recorded.pid);
  if (signalled === 'absent') return 'dead';
  if (signalled === 'unknown') return 'unknown';
  let output: string;
  try {
    output = await (options.runPs ?? runPsClean)('ps', ['-p', String(recorded.pid), '-o', 'lstart='], { env: PS_ENV });
  } catch {
    return 'unknown';
  }
  const holder = startTime(output.trim().replace(/\s+/g, ' '));
  const owner = startTime(recorded.lstart);
  if (holder === null || owner === null) return 'unknown';
  if (holder === owner) return 'alive';
  // A pid is reused only after its holder ended, so the next holder started later.
  return owner < holder && holder <= Date.now() ? 'dead' : 'unknown';
}

export function startTime(lstart: string): number | null {
  const match = /^(\w{3}) (\w{3}) (\d{1,2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(lstart);
  if (!match) return null;
  const [, weekday, month, day, time, year] = match;
  const utc = `${weekday}, ${day.padStart(2, '0')} ${month} ${year} ${time} GMT`;
  const moment = Date.parse(utc);
  // Date.parse accepts a wrong weekday and 30 February.
  return new Date(moment).toUTCString() === utc ? moment : null;
}
