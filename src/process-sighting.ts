/** One pid's state and start time from `ps`, shared by the Codex session scan and the lock owner check. */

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

export async function runPsDefault(
  command: string,
  args: string[],
  options: PsOptions,
  deadlineMs = PS_DEADLINE_MS,
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    encoding: 'utf8',
    env: options.env,
    timeout: deadlineMs,
    killSignal: 'SIGKILL',
  });
  return stdout;
}

export interface PsRunnerOptions {
  runPs?: PsRunner;
}

/** What `ps` shows for one pid now. */
export type ProcessSighting = { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };

const SIGHTING_LINE = /^(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/;

/**
 * The state and start time of `pid` from one `ps` call. Exited when no process has that pid (`ps -p` exits 1) or it is a
 * zombie (`Z`, or Linux `X`): `ps` still shows an exited, unreaped process with its start time. Running for any other
 * state `ps` documents, and unknown when `ps` fails otherwise or prints anything else.
 */
export async function sightProcess(pid: number, options: PsRunnerOptions = {}): Promise<ProcessSighting> {
  const runPs = options.runPs ?? runPsDefault;
  let output: string;
  try {
    output = await runPs('ps', ['-p', String(pid), '-o', 'stat=,lstart='], { env: PS_ENV });
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 1 ? { state: 'exited' } : { state: 'unknown' };
  }
  const match = SIGHTING_LINE.exec(output.trim());
  const lstart = match?.[2].replace(/\s+/g, ' ');
  if (match === null || lstart === undefined || startTime(lstart) === null) return { state: 'unknown' };
  if (/^[ZX][A-Za-z<>+]*$/.test(match[1])) return { state: 'exited' };
  return /^[DIRSTUW][A-Za-z<>+]*$/.test(match[1]) ? { state: 'running', lstart } : { state: 'unknown' };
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
