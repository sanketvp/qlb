import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { CodexTickEngineDeps } from '../src/auto/openai-codex';
import type { CodexEngineCancel } from '../src/codex-switch-binding';
import { readCodexAuthStableWithStat, type CodexAuthDocument } from '../src/codex-auth';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { defaultConfig } from '../src/config';
import { MockKeychain } from '../src/keychain';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';
import type { FileKeychain } from './file-keychain';

export const NOW = 1_700_000_000_000;
export const PROVIDER = 'openai-codex';
export const A = 'a:account';
export const B = 'b:account';
/** The refresh token a test token endpoint issues for A's login. */
export const SUCCESSOR_REFRESH_TOKEN = 'auto-tick-a-successor';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

export function login(user: string, refresh: string, expiresAt: number, lastRefresh = NOW - 60_000): CodexAuthDocument {
  return {
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }),
      access_token: jwt({ exp: Math.floor(expiresAt / 1_000), tag: refresh }),
      refresh_token: refresh,
      account_id: 'account',
    },
    last_refresh: new Date(lastRefresh).toISOString(),
  };
}

export interface CodexHomeOptions {
  /** A directory to build the home in; a new temporary one when unset. */
  root?: string;
  activeExpiresAt?: number;
  targetLastRefresh?: number;
  /** The test Keychain; a new in-memory one when unset. A file Keychain lets a later process reopen the same home. */
  keychain?: MockKeychain | FileKeychain;
  /** Reopen a home an earlier `codexHome` built in `root`, as it was left, without seeding it again. */
  reopen?: boolean;
}

/**
 * A cutover test home with Codex slots A (live) and B, and engine deps for a real tick on the harness
 * topology: a test Keychain, an auth.json in the home, no live process scan, and a counting refresh transport.
 * The deps take a tick's cancellation the way the production binding does: `stop` on the deps and the auth-lock wait,
 * and `exitDue` on the deps.
 */
export function codexHome(options: CodexHomeOptions = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'qlb-auto-codex-tick-'));
  const config = defaultConfig(root);
  mkdirSync(join(root, '.codex'), { recursive: true });
  const authPath = join(root, '.codex', 'auth.json');
  const journalDir = join(root, 'journal');
  const store = openStore(config.dbPath);
  const db = (store as unknown as { db: DatabaseSync }).db;
  const keychain = options.keychain ?? new MockKeychain();
  if (!options.reopen) {
    db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run('cutover', NOW - 10_000_000, NOW - 9_000_000);
    const a = login('a', 'auto-tick-a', options.activeExpiresAt ?? NOW + 10 * 3_600_000);
    const b = login('b', 'auto-tick-b', NOW + 10 * 3_600_000, options.targetLastRefresh);
    importActiveCodexSlot(a, { store, keychain, now: () => NOW - 10 });
    importActiveCodexSlot(b, { store, keychain, now: () => NOW - 5 });
    store.setActiveLogin(PROVIDER, A, 'import', NOW - 1);
    writeFileSync(authPath, JSON.stringify(a));
  }
  const slots = new CodexSlots({ keychain, stashDir: join(root, 'unclaimed'), now: () => NOW });
  const posts: string[] = [];
  let clock = NOW;
  let attempts = 0;
  const engineDeps = (store: Store, overrides: Partial<CodexTickEngineDeps> = {}, cancel?: CodexEngineCancel): CodexTickEngineDeps => ({
    store,
    authPath,
    dbPath: store.dbPath,
    journalDir,
    authLockOptions: { home: root, timeoutMs: 200, retryMinMs: 1, retryJitterMs: 1, ...(cancel ? { signal: cancel.stop } : {}) },
    ...(cancel ? { stop: cancel.stop, exitDue: cancel.exitDue } : {}),
    keychain,
    slots,
    list: async () => [],
    transport: async (request) => {
      posts.push(request.url);
      return { status: 200, body: JSON.stringify({ refresh_token: `auto-tick-a-${posts.length}`, access_token: login('a', 'next', NOW + 10 * 3_600_000).tokens.access_token }) };
    },
    readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }),
    cswapProcesses: () => [],
    now: () => clock,
    sleep: async () => { throw new Error('skip foreground checks'); },
    journalOwner: { pid: process.pid, lstart: 'fixture-owner' },
    attempt: `auto-tick-attempt-${++attempts}`,
    flagEnabled: true,
    buildStamp: 'build-abc',
    lifecycleId: () => 1,
    autoLog: () => {},
    ...overrides,
  });
  const ctx: Pick<CommandContext, 'env' | 'config'> = { env: { QLB_TEST_MODE: '1', HOME: root, QLB_HOME: join(root, 'qlb') }, config };
  return {
    root, config, store, db, authPath, journalDir, posts, ctx, engineDeps, slots,
    setClock: (at: number) => { clock = at; },
    stageStart: (stage: 1 | 2 = 1) => {
      store.appendCodexStageEvent({ kind: 'stage-start', now: NOW - 1_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true, stage,
        detail: stage === 2 ? { allow: [], frozenStatus: 'pass' } : { allow: [] } });
    },
    close: () => { store.close(); if (options.root === undefined) rmSync(root, { recursive: true, force: true }); },
  };
}

export type CodexHome = ReturnType<typeof codexHome>;
