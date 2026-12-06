import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

export const USER = 'user-fixtureUserIdAAAAAAAA';
export const USER_2 = 'user-fixtureUserIdBBBBBBBB';
export const ACCOUNT_A = 'aaaaaaaa-1111-4111-8111-111111111111';
export const ACCOUNT_B = 'bbbbbbbb-2222-4222-8222-222222222222';
export const SLOT_A = `${USER}:${ACCOUNT_A}`;
export const SLOT_B = `${USER}:${ACCOUNT_B}`;
export const PREFIX_A = 'user-fix…:aaaaaaaa…';
export const PREFIX_B = 'user-fix…:bbbbbbbb…';
export const EMAIL = 'owner@example.test';
export const REFRESH_MARKER = 'refresh-marker-never-printed';
export const PLACEHOLDER = { type: 'oauth', access: 'qlb-managed', refresh: '', expires: 1_900_000_000_000 };

/** The access token's user (default `USER`) and `exp` in seconds (default 1,900,000,000; null for none). */
export type TokenClaims = { user?: string; expS?: number | null };

export function accessToken(accountId: string | undefined, claims: TokenClaims = {}): string {
  const auth = { chatgpt_user_id: claims.user ?? USER, ...(accountId === undefined ? {} : { chatgpt_account_id: accountId }) };
  const expS = claims.expS === undefined ? 1_900_000_000 : claims.expS;
  const payload = { ...(expS === null ? {} : { exp: expS }), email: EMAIL, 'https://api.openai.com/auth': auth };
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.access-marker`;
}

export function piEntry(accountId: string | undefined, stored?: string, claims: TokenClaims = {}): Record<string, unknown> {
  const entry = { type: 'oauth', access: accessToken(accountId, claims), refresh: REFRESH_MARKER, expires: 1_900_000_000_000 };
  return stored === undefined ? entry : { ...entry, accountId: stored };
}

export function piCodexFixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-pi-codex-'));
  const home = join(root, 'home');
  const fixture = { root, home, piPath: join(home, '.pi', 'agent', 'auth.json'), dbPath: join(root, 'qlb', 'qlb.db'), out: [] as string[], err: [] as string[] };
  mkdirSync(dirname(fixture.piPath), { recursive: true });
  mkdirSync(dirname(fixture.dbPath), { recursive: true });
  return fixture;
}
export type PiCodexFixture = ReturnType<typeof piCodexFixture>;

export async function inFixture(fn: (f: PiCodexFixture) => unknown): Promise<void> {
  const f = piCodexFixture();
  try {
    await fn(f);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}

/** Writes Pi's auth.json with this `openai-codex` entry, or with no entry when it is undefined. */
export function writePiAuth(f: PiCodexFixture, entry: unknown): void {
  writeFileSync(f.piPath, JSON.stringify(entry === undefined ? {} : { 'openai-codex': entry }));
}

/** Creates a current-schema qlb.db holding these managed slots and config rows. */
export function seedDb(f: PiCodexFixture, slots: string[] = [], config: Record<string, string> = {}): void {
  openStore(f.dbPath).close();
  const db = openStoreConnection(f.dbPath);
  try {
    for (const slot of slots) {
      const [user, account] = slot.split(':');
      db.prepare('INSERT INTO codex_slots (account_id, chatgpt_user_id, chatgpt_account_id, added_at) VALUES (?, ?, ?, 1)').run(slot, user, account);
    }
    for (const [key, value] of Object.entries(config)) db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, value);
  } finally {
    db.close();
  }
}

export function context(f: PiCodexFixture): CommandContext {
  return {
    stdout: (line) => f.out.push(line),
    stderr: (line) => f.err.push(line),
    env: { QLB_TEST_MODE: '1', HOME: f.home },
    config: { piAuthJsonPath: f.piPath, dbPath: f.dbPath } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home: f.home,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

/** Every row of every table, in rowid order, keyed by table name. */
export function dumpTables(dbPath: string): Record<string, unknown[]> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map((row) => ({ ...row }))]));
  } finally {
    db.close();
  }
}
