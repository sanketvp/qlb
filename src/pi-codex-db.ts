import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { PI_CODEX_EXPECTED_ACCOUNT_KEY, PI_CODEX_OBSERVATION_KEY } from './pi-codex-observation';
import { newerSchemaMessage, readUserVersion, SCHEMA_VERSION } from './schema-version';

const KEYS = [PI_CODEX_OBSERVATION_KEY, PI_CODEX_EXPECTED_ACCOUNT_KEY] as const;
export type PiCodexKey = (typeof KEYS)[number];

const REQUIRED_TABLES = ['config', 'codex_slots', 'usage_polls'];

export type PiCodexDbRefusal = { kind: 'missing' } | { kind: 'refused'; reason: string };
export type PiCodexDbOpen = PiCodexDbRefusal | { kind: 'open'; db: DatabaseSync };

function refusal(db: DatabaseSync): string | null {
  const version = readUserVersion(db);
  if (version > SCHEMA_VERSION) return newerSchemaMessage(version);
  if (version < SCHEMA_VERSION) return `qlb.db schema user_version=${version} is older than this qlb (${SCHEMA_VERSION}); run any normal qlb command to upgrade it first`;
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const missing = REQUIRED_TABLES.find((name) => table.get(name) === undefined);
  return missing === undefined ? null : `qlb.db has no ${missing} table`;
}

/** Opens qlb.db without the Store, so no migration or scrub runs, and refuses a schema that is not current. */
function openChecked(dbPath: string, readOnly: boolean): PiCodexDbOpen {
  if (!existsSync(dbPath)) return { kind: 'missing' };
  const db = new DatabaseSync(dbPath, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const reason = refusal(db);
    if (reason === null) return { kind: 'open', db };
    db.close();
    return { kind: 'refused', reason };
  } catch (error) {
    try { db.close(); } catch { /* keep the first error */ }
    throw error;
  }
}

export function openPiCodexDbReadOnly(dbPath: string): PiCodexDbOpen {
  return openChecked(dbPath, true);
}

export function readPiCodexKey(db: DatabaseSync, key: PiCodexKey): string | null {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string | null } | undefined;
  return row?.value ?? null;
}

export function isManagedCodexSlot(db: DatabaseSync, slotId: string): boolean {
  return db.prepare('SELECT 1 FROM codex_slots WHERE account_id = ?').get(slotId) !== undefined;
}

export function readCodexBackoffUntilS(db: DatabaseSync, slotId: string): number | null {
  const row = db.prepare("SELECT backoff_until FROM usage_polls WHERE provider = 'openai-codex' AND account_id = ?").get(slotId) as { backoff_until: unknown } | undefined;
  const until = row?.backoff_until;
  return typeof until === 'number' && Number.isFinite(until) ? Math.ceil(until) : null;
}

/** Upserts one of the two Pi Codex config keys, or deletes it for `null`, and writes nothing else (plan §3.4). */
export function writePiCodexKey(dbPath: string, key: PiCodexKey, value: string | null): PiCodexDbRefusal | { kind: 'written' } {
  if (!KEYS.includes(key)) throw new Error('pi-codex-db writes only its own keys');
  const opened = openChecked(dbPath, false);
  if (opened.kind !== 'open') return opened;
  try {
    if (value === null) opened.db.prepare('DELETE FROM config WHERE key = ?').run(key);
    else opened.db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    return { kind: 'written' };
  } finally {
    opened.db.close();
  }
}
