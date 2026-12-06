import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

export const USER = 'user-fixtureUserIdAAAAAAAA';
export const ACCOUNT_A = 'aaaaaaaa-1111-4111-8111-111111111111';
export const ACCOUNT_B = 'bbbbbbbb-2222-4222-8222-222222222222';
export const SLOT_A = `${USER}:${ACCOUNT_A}`;
export const SLOT_B = `${USER}:${ACCOUNT_B}`;
export const PREFIX_A = 'user-fix…:aaaaaaaa…';
export const PREFIX_B = 'user-fix…:bbbbbbbb…';
export const EMAIL = 'owner@example.test';
export const REFRESH_MARKER = 'refresh-marker-never-printed';

export function accessToken(accountId: string | undefined): string {
  const auth = { chatgpt_user_id: USER, ...(accountId === undefined ? {} : { chatgpt_account_id: accountId }) };
  const payload = { exp: 1_900_000_000, email: EMAIL, 'https://api.openai.com/auth': auth };
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.access-marker`;
}

export function piEntry(accountId: string | undefined, stored?: string): Record<string, unknown> {
  return {
    type: 'oauth',
    access: accessToken(accountId),
    refresh: REFRESH_MARKER,
    expires: 1_900_000_000_000,
    ...(stored === undefined ? {} : { accountId: stored }),
  };
}

export const PLACEHOLDER = { type: 'oauth', access: 'qlb-managed', refresh: '', expires: 1_900_000_000_000 };

export interface PiCodexFixture {
  root: string;
  home: string;
  piPath: string;
  dbPath: string;
  out: string[];
  err: string[];
}

export function piCodexFixture(): PiCodexFixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-pi-codex-'));
  const home = join(root, 'home');
  const piPath = join(home, '.pi', 'agent', 'auth.json');
  const dbPath = join(root, 'qlb', 'qlb.db');
  mkdirSync(dirname(piPath), { recursive: true });
  mkdirSync(dirname(dbPath), { recursive: true });
  return { root, home, piPath, dbPath, out: [], err: [] };
}

export function removeFixture(f: PiCodexFixture): void {
  rmSync(f.root, { recursive: true, force: true });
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
      db.prepare(`INSERT INTO codex_slots (account_id, chatgpt_user_id, chatgpt_account_id, added_at)
        VALUES (?, ?, ?, 1)`).run(slot, user, account);
    }
    for (const [key, value] of Object.entries(config)) {
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, value);
    }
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
