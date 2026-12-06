/**
 * One pid's state and start time from `ps`, and whether a recorded process is provably gone: shared by the Codex session
 * scan, `qlb codex verify-l13` and the lock owner check.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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
}

/** What `ps` shows for one pid now. */
export type ProcessSighting = { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };

const SIGHTING_LINE = /^(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/;

/**
 * The state and start time of `pid` from one `ps` call. Exited when no process has that pid (`ps -p` exits 1 and signal 0
 * then fails with ESRCH) or it is a zombie (`Z`, or Linux `X`): `ps` still shows an exited, unreaped process with its
 * start time. Running for any other state `ps` documents, and unknown when `ps` fails otherwise or prints anything else.
 */
export async function sightProcess(pid: number, options: PsRunnerOptions = {}): Promise<ProcessSighting> {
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

let ownStart: string | undefined;

/**
 * This process's `ps` start time, kept once `ps` shows it. '' while `ps` cannot, and read again on the next call: a lock
 * token or journal that records '' names this process by pid alone, and `provenLiveness` reads it as gone only once
 * signal 0 finds that pid gone.
 */
export async function ownStartTime(): Promise<string> {
  if (ownStart === undefined) {
    const sighting = await sightProcess(process.pid);
    if (sighting.state === 'running') ownStart = sighting.lstart;
  }
  return ownStart ?? '';
}

/** Whether a process recorded by its pid and start time still runs. */
export type ProcessLiveness = 'alive' | 'dead' | 'unknown';

/**
 * Whether the process recorded by `pid` and `lstart` still runs, for a caller that removes or replaces what it held once
 * it is gone. Dead only when signal 0 finds no such pid, or `ps` cleanly shows that pid held by a process that started
 * later. Unknown whenever `ps` fails, writes to stderr or prints anything else, since its exit status alone cannot tell an
 * absent pid from a refused lookup.
 */
export async function provenLiveness(
  recorded: { pid: number; lstart: string },
  options: PsRunnerOptions = {},
): Promise<ProcessLiveness> {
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
