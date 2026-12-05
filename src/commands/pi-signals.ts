/**
 * `qlb pi signals`: the Pi cutover signals QLB keeps in its own store, for the
 * Pi providers cutover runbook's smoke check and L4 observation day.
 *
 * Read-only: it opens the configured database with `openReadOnlyStore`, so it
 * never creates, migrates, chmods or switches the journal mode of the store,
 * and it is not lifecycle-admitted, because admission opens a writable store.
 * It prints only parsed timestamps, counts and presence flags: the stored
 * fingerprint is tested for presence inside SQLite and never read.
 */

import type { DatabaseSync } from 'node:sqlite';

import { safeNonNegativeInt } from '../codex-l13-receipt';
import { PI_GATE_PROVIDERS, type PiGateProvider } from '../pi-owner-document';
import type { CommandContext, CommandDefinition } from '../registry';
import { openReadOnlyStore } from '../store';

const USAGE = 'usage: qlb pi signals [--provider <provider>] [--since <epoch-ms|ISO time with zone>] [--json]';
const ISO_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const LAST_DATE_MS = 8_640_000_000_000_000;
const LEVELS = ['PASS', 'WARN', 'FAIL'] as const;

interface Options { providers: readonly PiGateProvider[]; since: number | null; json: boolean }

export interface ProviderSignal {
  provider: PiGateProvider;
  lastServedAt: number | null;
  /** False only when a stored value is not a millisecond timestamp. */
  lastServedAtValid: boolean;
  /** Null when no --since was given or the stored value is malformed: unknown never passes. */
  servedAfterSince: boolean | null;
  fingerprint: 'present' | 'absent';
}

export interface PiSignals {
  dbPath: string;
  since: number | null;
  providers: ProviderSignal[];
  healthLog: { count: number; PASS: number; WARN: number; FAIL: number; other: number };
}

function timestamp(value: string | null): number | null {
  const ms = safeNonNegativeInt(value);
  return ms !== null && ms <= LAST_DATE_MS ? ms : null;
}

function parseSince(value: string): number | null {
  if (/^\d+$/.test(value)) return timestamp(value);
  const fields = ISO_WITH_ZONE.exec(value)?.slice(1, 7).map((field) => Number(field ?? 0));
  if (fields === undefined) return null;
  const [year, month, day, hour, minute, second] = fields as [number, number, number, number, number, number];
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const rolledOver = wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day
    || wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute || wall.getUTCSeconds() !== second;
  const ms = Date.parse(value);
  return !rolledOver && ms >= 0 && ms <= LAST_DATE_MS ? ms : null;
}

function parse(args: string[]): Options | null {
  let provider: PiGateProvider | undefined;
  let since: number | null | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1];
    if (arg === '--json' && !json) {
      json = true;
    } else if (arg === '--provider' && provider === undefined && (PI_GATE_PROVIDERS as readonly string[]).includes(value ?? '')) {
      provider = value as PiGateProvider;
      index += 1;
    } else if (arg === '--since' && since === undefined && value !== undefined) {
      since = parseSince(value);
      if (since === null) return null;
      index += 1;
    } else {
      return null;
    }
  }
  return { providers: provider === undefined ? PI_GATE_PROVIDERS : [provider], since: since ?? null, json };
}

function providerSignal(db: DatabaseSync, provider: PiGateProvider, since: number | null): ProviderSignal {
  const served = db.prepare('SELECT value FROM config WHERE key = ?').get(`pi.${provider}.lastServedAt`) as { value: string | null } | undefined;
  const fingerprint = db.prepare("SELECT 1 FROM config WHERE key = ? AND value IS NOT NULL AND value <> ''")
    .get(`pi.${provider}.lastServedFingerprint`);
  const recorded = served?.value != null;
  const lastServedAt = recorded ? timestamp(served.value) : null;
  const lastServedAtValid = !recorded || lastServedAt !== null;
  let servedAfterSince: boolean | null = null;
  if (since !== null && lastServedAtValid) servedAfterSince = lastServedAt !== null && lastServedAt > since;
  return { provider, lastServedAt, lastServedAtValid, servedAfterSince, fingerprint: fingerprint ? 'present' : 'absent' };
}

function healthLog(db: DatabaseSync, since: number | null): PiSignals['healthLog'] {
  const rows = db.prepare('SELECT overall, COUNT(*) AS n FROM health_log WHERE ? IS NULL OR ts > ? GROUP BY overall')
    .all(since, since) as Array<{ overall: string; n: number }>;
  const counts = { count: 0, PASS: 0, WARN: 0, FAIL: 0, other: 0 };
  for (const { overall, n } of rows) {
    counts.count += n;
    if ((LEVELS as readonly string[]).includes(overall)) counts[overall as (typeof LEVELS)[number]] += n;
    else counts.other += n;
  }
  return counts;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function text(signals: PiSignals): string[] {
  const lines = [`database: ${signals.dbPath}`, signals.since === null ? 'since: not given' : `since: ${iso(signals.since)} (${signals.since})`];
  for (const row of signals.providers) {
    const served = !row.lastServedAtValid ? 'served value malformed'
      : row.lastServedAt === null ? 'never served' : `served ${iso(row.lastServedAt)} (${row.lastServedAt})`;
    const after = signals.since === null ? '' : `, after --since: ${row.servedAfterSince === null ? 'unknown' : row.servedAfterSince ? 'yes' : 'no'}`;
    lines.push(`${row.provider}: ${served}${after}, fingerprint: ${row.fingerprint}`);
  }
  const h = signals.healthLog;
  lines.push(`health_log ${signals.since === null ? 'total' : 'after --since'}: ${h.count} (PASS ${h.PASS}, WARN ${h.WARN}, FAIL ${h.FAIL}, other ${h.other})`);
  return lines;
}

export function runPiSignalsCommand(args: string[], ctx: CommandContext): number {
  const options = parse(args);
  if (options === null) {
    ctx.stderr(USAGE);
    return 2;
  }
  const { dbPath } = ctx.config;
  const opened = openReadOnlyStore(dbPath);
  if (!('db' in opened)) {
    ctx.stderr(`qlb pi signals: refused: ${opened.reason}`);
    return 3;
  }
  const { db } = opened;
  let signals: PiSignals;
  try {
    // One read transaction, so every signal comes from one snapshot.
    db.exec('BEGIN');
    signals = {
      dbPath,
      since: options.since,
      providers: options.providers.map((provider) => providerSignal(db, provider, options.since)),
      healthLog: healthLog(db, options.since),
    };
  } finally {
    db.close();
  }
  if (options.json) ctx.stdout(JSON.stringify(signals));
  else for (const line of text(signals)) ctx.stdout(line);
  return 0;
}

const command: CommandDefinition = { name: 'pi signals', execute: runPiSignalsCommand };
export default command;
