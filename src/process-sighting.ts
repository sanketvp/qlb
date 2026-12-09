/**
 * macOS reads `ps`, whose start time the kernel stores at fork. Linux reads `/proc`: procps renders `lstart` from the
 * boot time it derives from the clock on every call, so a clock step there moves a running process's start.
 */

import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type IdentitySource = 'proc' | 'ps';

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
  source?: IdentitySource;
  procRoot?: string;
}

export type ProcessSighting = { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };

const PROC_PREFIX = 'proc:';

export const UNVERIFIABLE_IDENTITY = `${PROC_PREFIX}unverifiable`;

export function isProcIdentity(start: string): boolean {
  return start.startsWith(PROC_PREFIX);
}

export interface ProcIdentity {
  bootId: string;
  pidNs: string;
  timeNs: string;
  ticks: bigint;
}

/** The pid namespace numbers pids, and the time namespace offsets ticks. */
export type ProcScope = Omit<ProcIdentity, 'ticks'>;

const BOOT_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const PROC_IDENTITY = new RegExp(`^${PROC_PREFIX}(${BOOT_ID}):(\\d+):(\\d+):(\\d+)$`);

export function parseProcIdentity(start: string): ProcIdentity | null {
  const match = PROC_IDENTITY.exec(start);
  return match === null ? null : { bootId: match[1], pidNs: match[2], timeNs: match[3], ticks: BigInt(match[4]) };
}

function formatProcIdentity({ bootId, pidNs, timeNs, ticks }: ProcIdentity): string {
  return `${PROC_PREFIX}${bootId}:${pidNs}:${timeNs}:${ticks}`;
}

export interface ProcLivenessFacts {
  recorded: string;
  scope: ProcScope | null;
  /** The reader's `/proc/self/status` `NSpid:` is one field equal to its pid, so `/proc/<pid>` numbers pids as signal 0 does. */
  procfsProven: boolean;
  signal: ReturnType<PidProbe>;
  stat: { state: string; ticks: bigint } | null;
}

type ProcSighting = { state: 'running'; identity: ProcIdentity } | { state: 'exited' } | { state: 'unknown' };

const PROC_GONE = /^[ZXx]$/;
const PROC_RUNNING = /^[RSDTtWKPI]$/;

function procSighting({ scope, procfsProven, signal, stat }: Omit<ProcLivenessFacts, 'recorded'>): ProcSighting {
  if (scope === null || !procfsProven || signal === 'unknown') return { state: 'unknown' };
  if (signal === 'absent') return { state: 'exited' };
  if (stat === null) return { state: 'unknown' };
  if (PROC_GONE.test(stat.state)) return { state: 'exited' };
  return PROC_RUNNING.test(stat.state) ? { state: 'running', identity: { ...scope, ticks: stat.ticks } } : { state: 'unknown' };
}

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

export function readProcScope(root: string): ProcScope | null {
  const bootId = readOrNull(() => readFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim());
  const pidNs = namespaceInode(root, 'pid');
  const timeNs = namespaceInode(root, 'time');
  if (bootId === null || !new RegExp(`^${BOOT_ID}$`).test(bootId) || pidNs === null || timeNs === null) return null;
  return { bootId, pidNs, timeNs };
}

/** `root`'s `self/status` `NSpid:` is one field equal to this pid, so `root/<pid>` numbers pids as `process.ppid` and signal 0 do. */
export function procfsIsProven(root: string): boolean {
  const status = readOrNull(() => readFileSync(join(root, 'self', 'status'), 'utf8'));
  const fields = status === null ? null : /^NSpid:[ \t]*(.*)$/m.exec(status)?.[1].trim().split(/\s+/);
  return fields?.length === 1 && fields[0] === String(process.pid);
}

const STAT_STATE = 3;
const STAT_STARTTIME = 22;

interface ProcStat {
  comm: string;
  state: string;
  ticks: bigint;
}

function statPath(root: string, pid: number): string {
  return join(root, String(pid), 'stat');
}

function readProcStat(root: string, pid: number): ProcStat | null {
  const text = readOrNull(() => readFileSync(statPath(root, pid), 'utf8'));
  return text === null ? null : parseProcStat(text);
}

function parseProcStat(text: string): ProcStat | null {
  // The command name (field 2) may hold spaces and parentheses, so the fields start after its last ')'.
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 1).trim().split(' ');
  const state = fields[0] ?? '';
  const ticks = fields[STAT_STARTTIME - STAT_STATE] ?? '';
  return /^[A-Za-z]$/.test(state) && /^\d+$/.test(ticks) ? { comm: text.slice(open + 1, close), state, ticks: BigInt(ticks) } : null;
}

/** A child forked now prints its own `/proc/self/stat`, so its start is this moment in the ticks every listed start uses. */
function freshChildStat(): string {
  return execFileSync(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync("/proc/self/stat", "utf8"))'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PS_DEADLINE_MS, killSignal: 'SIGKILL', env: {},
  });
}

/**
 * This moment as a `/proc` start in this reader's boot and namespaces, comparable with each `listProcProcesses` identity
 * and never with a wall clock. Null when `/proc` or the child does not show it.
 */
export function procNow(root = '/proc', childStat: () => string = freshChildStat): string | null {
  const scope = readProcScope(root);
  if (scope === null) return null;
  const stat = readOrNull(childStat);
  const parsed = stat === null ? null : parseProcStat(stat);
  return parsed === null ? null : formatProcIdentity({ ...scope, ticks: parsed.ticks });
}

export interface ProcListing {
  pid: number;
  comm: string;
  identity: string;
}

export function listProcProcesses(root = '/proc'): ProcListing[] {
  const scope = readProcScope(root);
  if (scope === null) throw new Error(`${root} shows no boot id, pid namespace or time namespace`);
  if (!procfsIsProven(root)) throw new Error(`${root} does not number pids as signal 0 does (NSpid)`);
  const processes: ProcListing[] = [];
  for (const entry of readdirSync(root)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = listedStat(root, pid);
    if (stat !== null) processes.push({ pid, comm: stat.comm, identity: formatProcIdentity({ ...scope, ticks: stat.ticks }) });
  }
  return processes.sort((left, right) => left.pid - right.pid);
}

/** Null only for a process that ended while it was listed; any other failed read throws, since that pid may be a holder. */
function listedStat(root: string, pid: number): ProcStat | null {
  let text: string;
  try {
    text = readFileSync(statPath(root, pid), 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
  if (text === '') return null;
  const stat = parseProcStat(text);
  if (stat === null) throw new Error(`${statPath(root, pid)} cannot be parsed`);
  return stat;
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

export async function readOwnStartTime(options: PsRunnerOptions = {}): Promise<string> {
  const source = options.source ?? identitySource();
  const sighting = await sightProcess(process.pid, { ...options, source });
  if (sighting.state === 'running') return sighting.lstart;
  return source === 'proc' ? UNVERIFIABLE_IDENTITY : '';
}

export async function ownStartTime(): Promise<string> {
  const source = identitySource();
  const kept = ownStarts.get(source);
  if (kept !== undefined) return kept;
  const start = await readOwnStartTime({ source });
  if (start !== '' && start !== UNVERIFIABLE_IDENTITY) ownStarts.set(source, start);
  return start;
}

/** Whether a process recorded by its pid and start time still runs. */
export type ProcessLiveness = 'alive' | 'dead' | 'unknown';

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
