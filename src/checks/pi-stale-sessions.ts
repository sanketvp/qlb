import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { DoctorCheck } from '../diagnostics';
import { qlbHomeDir } from '../home';
import { readInstalledPiDeployment } from '../pi-deployment';
import { listProcProcesses, parseProcIdentity, readProcScope, type ProcScope } from '../process-sighting';
import { check } from './_check';

export default check('pi:stale-sessions');

export interface PiProcess {
  pid: number;
  startedAt: string;
  startedAtMs: number;
}

/**
 * `pi.deployedBoot` is the deploy moment as a `/proc` start (`procNow`), and `pi.deployedBootMigratedAt` the
 * `pi.anthropic.migratedAt` that deploy read when it recorded it. Only a Linux deploy records either.
 */
const PI_DEPLOY_RECORD_KEYS = ['pi.deployPending', 'pi.deployedAt', 'pi.deployedBoot', 'pi.deployedBootMigratedAt', 'pi.extensionHash', 'pi.anthropic.migratedAt'] as const;

export type PiDeployRecord = Readonly<Record<(typeof PI_DEPLOY_RECORD_KEYS)[number], string | null>>;

export function readPiDeployRecord(db: DatabaseSync): PiDeployRecord {
  const select = db.prepare('SELECT value FROM config WHERE key = ?');
  return Object.fromEntries(PI_DEPLOY_RECORD_KEYS.map((key) => {
    const row = select.get(key) as { value?: unknown } | undefined;
    return [key, typeof row?.value === 'string' ? row.value : null];
  })) as PiDeployRecord;
}

const RECORD_CHANGED: DoctorCheck = {
  name: 'pi:stale-sessions', level: 'WARN',
  message: 'unknown: a qlb pi deploy changed the deployment record during the check; run it again',
};

export function confirmPiDeployRecord(scan: DoctorCheck, scanned: PiDeployRecord, current: PiDeployRecord): DoctorCheck {
  return PI_DEPLOY_RECORD_KEYS.every((key) => scanned[key] === current[key]) ? scan : RECORD_CHANGED;
}

const INSTALLED_CHANGED: DoctorCheck = {
  name: 'pi:stale-sessions', level: 'WARN',
  message: 'unknown: the installed qlb-pi is not the deployment this database recorded; run qlb pi deploy again',
};

/** A PASS stands only while the installed qlb-pi, read before and after the scan, is the one `record` names. */
export function confirmInstalledPiDeployment(scan: DoctorCheck, record: PiDeployRecord, installed: ReadonlyArray<string | null | undefined>): DoctorCheck {
  return scan.level !== 'PASS' || installed.every((hash) => hash === record['pi.extensionHash']) ? scan : INSTALLED_CHANGED;
}

const NO_DEPLOY_RECORD = Object.fromEntries(PI_DEPLOY_RECORD_KEYS.map((key) => [key, null])) as PiDeployRecord;

function readPiDeployRecordAt(dbPath: string): PiDeployRecord {
  if (!existsSync(dbPath)) return NO_DEPLOY_RECORD;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return readPiDeployRecord(db);
    } finally {
      db.close();
    }
  } catch {
    return NO_DEPLOY_RECORD;
  }
}

const PS_TIME_ZONE = 'UTC';

function listProcesses(): string {
  if (process.env.QLB_TEST_MODE === '1') throw new Error('Pi process listing requires an injected fixture in test mode');
  return execFileSync('ps', ['-axo', 'pid=,lstart=,command='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', TZ: PS_TIME_ZONE },
  });
}

function isPiCommand(command: string): boolean {
  // ps joins argv with spaces, so a path that contains a space spans several words.
  const words = command.trim().split(/\s+/);
  const argv0 = words[0]?.split(/[\\/]/).pop();
  return argv0 === 'pi' || argv0 === 'pi-rpc' || words.some((word) => /[\\/]pi(?:-rpc)?$/.test(word))
    || /(?:^|[\\/])node_modules[\\/]@earendil-works[\\/]pi-coding-agent(?:[\\/]|$)|(?:^|[\\/\s])@earendil-works[\\/]pi-coding-agent(?:[\\/\s]|$)/.test(command);
}

function parseProcesses(output: string): { processes: PiProcess[]; malformed: boolean } {
  let malformed = false;
  const processes: PiProcess[] = [];
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return { processes, malformed: true };
  for (const line of lines) {
    const match = /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    if (!match) {
      malformed = true;
      continue;
    }
    const startedAtMs = Date.parse(`${match[2]} ${PS_TIME_ZONE}`);
    if (!Number.isFinite(startedAtMs)) {
      malformed = true;
      continue;
    }
    if (isPiCommand(match[3])) {
      processes.push({ pid: Number(match[1]), startedAt: match[2], startedAtMs });
    }
  }
  return { processes, malformed };
}

/** pi deploy stores epoch seconds; pi migrate stores epoch milliseconds. */
function toEpochMs(value: number): number {
  return value >= 1e11 ? value : value * 1_000;
}

type DeploymentThreshold = { state: 'absent' } | { state: 'pending' } | { state: 'recorded'; atMs: number };

function deploymentThreshold(record: PiDeployRecord): DeploymentThreshold {
  if (record['pi.deployPending']) return { state: 'pending' };
  const values = [record['pi.deployedAt'], record['pi.anthropic.migratedAt']]
    .filter((value): value is string => value != null)
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0)
    .map(toEpochMs);
  return values.length > 0 ? { state: 'recorded', atMs: Math.max(...values) } : { state: 'absent' };
}

/** With `procRoot` (Linux), Pi starts are read from `/proc` as boot ticks; otherwise from `ps` as wall time. */
export function piStaleSessionsCheck(options: { dbPath: string; home?: string; list?: () => string; procRoot?: string }): DoctorCheck {
  const home = options.home ?? qlbHomeDir();
  const scanned = readPiDeployRecordAt(options.dbPath);
  const installed = readInstalledPiDeployment(home);
  const scan = options.procRoot === undefined ? scanPiStaleSessions(scanned, options.list) : scanPiStaleSessionsByBoot(scanned, options.procRoot);
  const confirmed = confirmPiDeployRecord(scan, scanned, readPiDeployRecordAt(options.dbPath));
  return confirmInstalledPiDeployment(confirmed, scanned, [installed, readInstalledPiDeployment(home)]);
}

function unknown(why: string): DoctorCheck {
  return { name: 'pi:stale-sessions', level: 'WARN', message: `unknown: ${why}` };
}

const PENDING = 'the last qlb pi deploy did not record; run qlb pi deploy again';
const ABSENT = 'Pi deployment or Anthropic migration time is absent';

/** The argv `/proc/<pid>/cmdline` holds, joined as `ps` joins it; null for a pid that has ended or shows none (a kernel thread). */
function readCmdline(procRoot: string, pid: number): string | null {
  let raw: string;
  try {
    raw = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
  const argv = raw.replace(/\0+$/, '').split('\0').join(' ');
  return argv === '' ? null : argv;
}

/**
 * Linux: procps renders a start time from a boot time it derives from the wall clock, so a clock step moves it. This
 * compares each Pi's `/proc/<pid>/stat` start with the boot ticks `qlb pi deploy` recorded on the same boot and time
 * namespace. A record from another boot, or an Anthropic migration (wall time only) the deploy did not see when it
 * recorded, proves nothing either way. A deploy that saw the migration came after it, so its boot ticks decide.
 */
export function scanPiStaleSessionsByBoot(record: PiDeployRecord, procRoot: string): DoctorCheck {
  const threshold = deploymentThreshold(record);
  if (threshold.state === 'pending') return unknown(PENDING);
  if (threshold.state === 'absent') return unknown(ABSENT);
  const migratedAt = Number(record['pi.anthropic.migratedAt']);
  if (Number.isFinite(migratedAt) && migratedAt > 0 && record['pi.deployedBootMigratedAt'] !== record['pi.anthropic.migratedAt']) {
    return unknown('the Anthropic migration records wall time only, which this check does not compare on Linux; run qlb pi deploy again');
  }
  const deployed = parseProcIdentity(record['pi.deployedBoot'] ?? '');
  if (deployed === null) return unknown('the Pi deployment has no boot-relative record; run qlb pi deploy again');
  const onDeployClock = (scope: ProcScope): boolean => scope.bootId === deployed.bootId && scope.timeNs === deployed.timeNs;
  const scope = readProcScope(procRoot);
  if (scope === null) return unknown('unable to list Pi processes');
  if (!onDeployClock(scope)) {
    return unknown('the Pi deployment was recorded on another boot or time namespace; run qlb pi deploy again');
  }

  const stale: Array<{ pid: number; startedAt: string }> = [];
  try {
    for (const { pid, identity } of listProcProcesses(procRoot)) {
      const started = parseProcIdentity(identity);
      if (started === null || !onDeployClock(started)) return unknown('unable to list Pi processes');
      const argv = readCmdline(procRoot, pid);
      if (argv !== null && isPiCommand(argv) && started.ticks <= deployed.ticks) stale.push({ pid, startedAt: identity });
    }
  } catch {
    return unknown('unable to list Pi processes');
  }
  return staleRow(stale);
}

function staleRow(stale: Array<{ pid: number; startedAt: string }>): DoctorCheck {
  if (stale.length === 0) {
    return { name: 'pi:stale-sessions', level: 'PASS', message: 'no stale Pi sessions found' };
  }
  return {
    name: 'pi:stale-sessions', level: 'WARN',
    message: `${stale.length} stale Pi session${stale.length === 1 ? '' : 's'} must be restarted`,
    detail: stale,
  };
}

export function scanPiStaleSessions(record: PiDeployRecord, list: () => string = listProcesses): DoctorCheck {
  const threshold = deploymentThreshold(record);
  if (threshold.state === 'absent') return unknown(ABSENT);
  if (threshold.state === 'pending') return unknown(PENDING);

  let parsed: ReturnType<typeof parseProcesses>;
  try {
    parsed = parseProcesses(list());
  } catch {
    return unknown('unable to list Pi processes');
  }
  if (parsed.malformed) return unknown('process list contained unparseable data');

  // ps and pi.deployedAt are both floored to the second, so an equal start may predate the deployment.
  return staleRow(parsed.processes.filter((process) => process.startedAtMs <= threshold.atMs).map(({ pid, startedAt }) => ({ pid, startedAt })));
}
