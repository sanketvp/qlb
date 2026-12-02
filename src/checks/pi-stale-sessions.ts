import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { DoctorCheck } from '../diagnostics';
import { check } from './_check';

export default check('pi:stale-sessions');

export interface PiProcess {
  pid: number;
  startedAt: string;
  startedAtMs: number;
}

const PI_DEPLOY_RECORD_KEYS = ['pi.deployPending', 'pi.deployedAt', 'pi.extensionHash', 'pi.anthropic.migratedAt'] as const;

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

export function piStaleSessionsCheck(options: { dbPath: string; list?: () => string }): DoctorCheck {
  const scanned = readPiDeployRecordAt(options.dbPath);
  const scan = scanPiStaleSessions(scanned, options.list);
  return confirmPiDeployRecord(scan, scanned, readPiDeployRecordAt(options.dbPath));
}

export function scanPiStaleSessions(record: PiDeployRecord, list: () => string = listProcesses): DoctorCheck {
  const threshold = deploymentThreshold(record);
  if (threshold.state === 'absent') {
    return { name: 'pi:stale-sessions', level: 'WARN', message: 'unknown: Pi deployment or Anthropic migration time is absent' };
  }
  if (threshold.state === 'pending') {
    return { name: 'pi:stale-sessions', level: 'WARN', message: 'unknown: the last qlb pi deploy did not record; run qlb pi deploy again' };
  }

  let parsed: ReturnType<typeof parseProcesses>;
  try {
    parsed = parseProcesses(list());
  } catch {
    return { name: 'pi:stale-sessions', level: 'WARN', message: 'unknown: unable to list Pi processes' };
  }
  if (parsed.malformed) {
    return { name: 'pi:stale-sessions', level: 'WARN', message: 'unknown: process list contained unparseable data' };
  }

  // ps and pi.deployedAt are both floored to the second, so an equal start may predate the deployment.
  const stale = parsed.processes.filter((process) => process.startedAtMs <= threshold.atMs);
  if (stale.length === 0) {
    return { name: 'pi:stale-sessions', level: 'PASS', message: 'no stale Pi sessions found' };
  }
  return {
    name: 'pi:stale-sessions', level: 'WARN',
    message: `${stale.length} stale Pi session${stale.length === 1 ? '' : 's'} must be restarted`,
    detail: stale.map(({ pid, startedAt }) => ({ pid, startedAt })),
  };
}
