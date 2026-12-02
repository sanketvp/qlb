import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { autoswitchLines, DEFAULT_AUTOSWITCH_SETTINGS, type AutoswitchSettings } from '../autoswitch';
import { assertAdmittedInConnection } from '../lifecycle';
import type { CommandContext, CommandDefinition } from '../registry';
import { openStore, openStoreConnection, readAutoswitchSettings } from '../store';

const USAGE = 'usage: qlb claude threshold [--default|--weekly|<account-id|slot> <pct|--clear>]';
const PCT = /^\d+(\.\d+)?$/;
const CONFIG_KEY = { default: 'autoswitch.threshold', weekly: 'autoswitch.weeklyThreshold' } as const;

type Target = { kind: 'default' | 'weekly' } | { kind: 'account'; selector: string };
type Request =
  | { kind: 'show' }
  | { kind: 'set'; target: Target; value: number | null }
  | { kind: 'error'; message: string };

interface SlotLine {
  accountId: string;
  slotNum: number | null;
  threshold: number | null;
}

const USAGE_ERROR: Request = { kind: 'error', message: USAGE };
const PCT_ERROR: Request = { kind: 'error', message: 'qlb claude threshold: <pct> must be a number from 50 to 99.9' };

function parse(args: string[]): Request {
  if (args.length === 0) return { kind: 'show' };
  if (args.length !== 2) return USAGE_ERROR;
  const [first, raw] = args;
  const target: Target | null = first === '--default' || first === '--weekly'
    ? { kind: first === '--default' ? 'default' : 'weekly' }
    : first === '' || first.startsWith('-') ? null : { kind: 'account', selector: first };
  if (!target || (raw.startsWith('--') && raw !== '--clear')) return USAGE_ERROR;
  if (raw === '--clear') return { kind: 'set', target, value: null };
  const value = Number(raw);
  return PCT.test(raw) && value >= 50 && value <= 99.9 ? { kind: 'set', target, value } : PCT_ERROR;
}

function liveSlots(db: DatabaseSync): SlotLine[] {
  return (db.prepare(`SELECT account_id, slot_num, threshold FROM claude_slots
    WHERE archived_at IS NULL ORDER BY slot_num IS NULL, slot_num, account_id`).all() as Array<Record<string, unknown>>)
    .map((row) => ({
      accountId: String(row.account_id),
      slotNum: typeof row.slot_num === 'number' ? row.slot_num : null,
      threshold: typeof row.threshold === 'number' ? row.threshold : null,
    }));
}

function resolveAccount(slots: readonly SlotLine[], selector: string): SlotLine | undefined {
  return slots.find((slot) => slot.accountId === selector)
    ?? (/^\d+$/.test(selector) ? slots.find((slot) => slot.slotNum === Number(selector)) : undefined);
}

function render(settings: Pick<AutoswitchSettings, 'threshold' | 'weeklyThreshold'>, slots: readonly SlotLine[]): string[] {
  const lines = [
    `default  ${settings.threshold}`,
    `weekly   ${settings.weeklyThreshold ?? 'same as 5h'}`,
  ];
  for (const slot of slots) {
    const { fiveHour, weekly } = autoswitchLines(slot.threshold == null ? {} : { threshold: slot.threshold }, settings);
    const source = slot.threshold == null ? 'default' : 'override';
    lines.push(`slot ${slot.slotNum ?? '-'}  ${slot.accountId}  5h ${fiveHour}  weekly ${weekly}  ${source}`);
  }
  return lines;
}

function stored(db: DatabaseSync): string[] {
  return render(readAutoswitchSettings(db), liveSlots(db));
}

function show(dbPath: string): string[] {
  if (!existsSync(dbPath)) return render(DEFAULT_AUTOSWITCH_SETTINGS, []);
  const db = openStoreConnection(dbPath, true);
  try {
    return stored(db);
  } finally {
    db.close();
  }
}

function write(db: DatabaseSync, target: Target, value: number | null): string | null {
  const admission = assertAdmittedInConnection(db, 'claude-threshold');
  if (!admission.ok) return `refused: ${admission.code}`;
  if (target.kind === 'account') {
    const slot = resolveAccount(liveSlots(db), target.selector);
    if (!slot) return `refused: unknown Claude account ${target.selector}`;
    db.prepare('UPDATE claude_slots SET threshold = ? WHERE account_id = ?').run(value, slot.accountId);
  } else if (value === null) {
    db.prepare('DELETE FROM config WHERE key = ?').run(CONFIG_KEY[target.kind]);
  } else {
    db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(CONFIG_KEY[target.kind], String(value));
  }
  return null;
}

export async function runClaudeThresholdCommand(args: string[], ctx: CommandContext): Promise<number> {
  const request = parse(args);
  if (request.kind === 'error') {
    ctx.stderr(request.message);
    return 2;
  }
  if (request.kind === 'show') {
    for (const line of show(ctx.config.dbPath)) ctx.stdout(line);
    return 0;
  }

  if (!existsSync(ctx.config.dbPath)) {
    ctx.stderr('qlb claude threshold: refused: no-store');
    return 3;
  }
  openStore(ctx.config.dbPath).close();
  const db = openStoreConnection(ctx.config.dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    let refusal: string | null;
    try {
      refusal = write(db, request.target, request.value);
      db.exec(refusal === null ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (refusal !== null) {
      ctx.stderr(`qlb claude threshold: ${refusal}`);
      return 3;
    }
    for (const line of stored(db)) ctx.stdout(line);
    return 0;
  } finally {
    db.close();
  }
}

const command: CommandDefinition = { name: 'claude threshold', execute: runClaudeThresholdCommand };
export default command;
