import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { ClaudeCodeLockTimeout, withCodexAuthLock } from '../src/cc-locks';
import { readCodexAuthStableWithStat, codexFingerprint, type CodexAuthDocument } from '../src/codex-auth';
import { codexLockPaths, withCodexSwitchLock } from '../src/codex-consume';
import type { CodexProcess, CodexRecoveryFence } from '../src/codex-sessions';
import { importActiveCodexSlot } from '../src/codex-slots';
import {
  CODEX_WATCH_OVERDUE_MS,
  codexWatchTick,
  reconcileCodexRecovery,
  runDueCodexWatches,
  switchCodex,
  type CodexSwitchDeps,
  type CodexWatch,
} from '../src/codex-switch';
import { closeLifecycle } from '../src/lifecycle';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { openStore, type Store } from '../src/store';

const NOW = 1_700_000_000_000;

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function login(user: string, refresh: string): CodexAuthDocument {
  return {
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }),
      access_token: jwt({ exp: Math.floor(1_700_100_000_000 / 1_000) }),
      refresh_token: refresh,
      account_id: 'account',
    },
    last_refresh: '2023-10-01T00:00:00.000Z',
  };
}

/** A store with slots A and B, A live, and deps for a real switch and its watch. */
function harness() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-watch-verdict-'));
  const store = openStore(join(root, 'qlb.db'));
  const db = (store as unknown as { db: DatabaseSync }).db;
  const keychain = new MockKeychain();
  const authPath = join(root, 'auth.json');
  const a = login('a', 'verdict-a');
  const b = login('b', 'verdict-b');
  importActiveCodexSlot(a, { store, keychain, now: () => NOW - 10 });
  importActiveCodexSlot(b, { store, keychain, now: () => NOW - 5 });
  store.setActiveLogin('openai-codex', 'a:account', 'import', NOW - 1);
  writeFileSync(authPath, JSON.stringify(a));
  const slots = {
    readSlot: (id: string) => {
      const doc = JSON.parse(keychain.getSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT)) as CodexAuthDocument;
      return { document: doc, fingerprint: codexFingerprint(doc) };
    },
    writeSlot: (id: string, document: CodexAuthDocument) => {
      keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
      db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(document), id);
    },
    stashUnclaimed: () => 'unused',
    ensureUnclaimedStash: async () => ({ stashId: 'unused', created: false }),
  };
  let tick = NOW;
  const deps = (overrides: Partial<CodexSwitchDeps> = {}): CodexSwitchDeps => ({
    store,
    authPath,
    dbPath: store.dbPath,
    journalDir: join(root, 'journal'),
    authLockOptions: { home: root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 },
    keychain,
    slots: slots as never,
    list: async () => [],
    transport: async () => { throw new Error('unexpected transport'); },
    readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }),
    cswapProcesses: () => [],
    now: () => tick++,
    sleep: async () => undefined,
    journalOwner: { pid: process.pid, lstart: 'fixture-owner' },
    attempt: 'verdict-attempt',
    // Switch tests run with the go-live flag on; the latch tests cover it off (KTD17).
    flagEnabled: true,
    ...overrides,
  });
  return { root, store, db, keychain, authPath, a, b, slots, deps };
}

type Harness = ReturnType<typeof harness>;

function close(h: Harness): void {
  h.store.close();
  rmSync(h.root, { recursive: true, force: true });
}

/** Commit a real A→B switch, skipping its foreground checks, and return its durable watch. */
async function committedWatch(h: Harness, trigger = 'manual', list: () => Promise<CodexProcess[]> = async () => [],
  overrides: Partial<CodexSwitchDeps> = {}): Promise<CodexWatch> {
  if (trigger !== 'manual') {
    // An automatic switch needs the S15 receipt and an open Stage 2 run (KTD17).
    h.store.setConfig('codex.l13VerifiedAt', '1');
    h.store.appendCodexStageEvent({ kind: 'stage-start', now: NOW - 1_000, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 2,
      detail: { allow: [], frozenStatus: 'pass' } });
  }
  const result = await switchCodex(h.deps({ list, sleep: async () => { throw new Error('skip foreground checks'); }, ...overrides }), { target: 'b:account', trigger });
  assert.equal(result.outcome, 'ok');
  return loadWatch(h);
}

/** The one pending watch, as the due runner's join supplies it. */
function loadWatch(h: Harness): CodexWatch {
  const row = h.db.prepare(`SELECT w.switch_id, w.outgoing, w.target, w.until, s.trigger, json_extract(s.steps_json, '$.attempt') AS attempt,
    s.published_at, s.open_sessions_json FROM codex_watch w JOIN switch_log s ON s.id = w.switch_id`).get() as {
    switch_id: number; outgoing: string; target: string; until: number; trigger: string; attempt: string; published_at: number; open_sessions_json: string;
  };
  return { switchId: row.switch_id, outgoing: row.outgoing, target: row.target, trigger: row.trigger, attempt: row.attempt,
    publishedAt: row.published_at, until: row.until,
    openSessions: (JSON.parse(row.open_sessions_json) as CodexProcess[]).map(({ pid, lstart, host }) => ({ pid, lstart, host })) };
}

/** One durable runner pass at a fixed clock. */
function due(h: Harness, at: number, overrides: Partial<CodexSwitchDeps> = {}): Promise<void> {
  return runDueCodexWatches(h.deps({ now: () => at, ...overrides }), at);
}

function verdictOf(h: Harness, switchId: number): string | null {
  return h.store.listCodexWatchVerdicts().find((row) => row.switchId === switchId)?.verdict ?? null;
}

function watchCount(h: Harness): number {
  return (h.db.prepare('SELECT COUNT(*) AS count FROM codex_watch').get() as { count: number }).count;
}

function switchRowCount(h: Harness): number {
  return (h.db.prepare('SELECT COUNT(*) AS count FROM switch_log').get() as { count: number }).count;
}

/** Codex's own save: new bytes at a new inode. */
function codexWrites(h: Harness, doc: CodexAuthDocument): void {
  const temp = `${h.authPath}.codex-save`;
  writeFileSync(temp, JSON.stringify(doc));
  renameSync(temp, h.authPath);
}

function fenceFor(watch: CodexWatch): CodexRecoveryFence {
  return { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: watch.outgoing, to: watch.target, publishedAt: watch.publishedAt,
    reason: 'slot-split', involvedAccounts: [watch.outgoing, watch.target], since: watch.publishedAt + 1 };
}

/**
 * Holds this switch's fence open: B's Keychain copy no longer matches its
 * recorded head, so recovery cannot resolve the fence (a slot split).
 */
function holdOwnFence(h: Harness, watch: CodexWatch): void {
  h.store.setRecoveryFence(fenceFor(watch));
  h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(login('b', 'split-b')));
}

/** A fence recovery cannot read, so it belongs to no known switch and stays set. */
function holdForeignFence(h: Harness): void {
  h.store.setConfig('codex.recoveryFence', '{');
}

const holderOfA: CodexProcess = { pid: 4401, lstart: 'Mon Nov 13 10:00:00 2023', host: 'codex' };

function endingsUnderLock(h: Harness): { store: Store; held: boolean[] } {
  const lock = codexLockPaths(h.store.dbPath, '').switch;
  const held: boolean[] = [];
  const store = Object.create(h.store, { endCodexWatch: { value: (input: Parameters<Store['endCodexWatch']>[0]) => {
    held.push(existsSync(lock));
    h.store.endCodexWatch(input);
  } } }) as Store;
  return { store, held };
}

describe('Codex watch verdicts (U5): one verdict per watch ending', () => {
  it('quiet at until with the target live and no fence: confirmed', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const rowsBefore = switchRowCount(h);
      await due(h, watch.until);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
      assert.equal(switchRowCount(h), rowsBefore, 'no switch_log row for a quiet ending');
    } finally { close(h); }
  });

  it('quiet before until: no verdict, the row stays', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until - 1_000);
      assert.equal(watchCount(h), 1);
      assert.equal(verdictOf(h, watch.switchId), null);
    } finally { close(h); }
  });

  it('a tick at until under this switch\'s fence reports fenced and keeps the row', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      holdOwnFence(h, watch);
      assert.deepEqual(await codexWatchTick(h.deps({ now: () => watch.until }), watch), { state: 'fenced' });
      await due(h, watch.until);
      assert.equal(watchCount(h), 1);
      assert.equal(verdictOf(h, watch.switchId), null);
    } finally { close(h); }
  });

  it('a tick at until under a different switch\'s fence keeps the row and records no confirmed verdict', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      holdForeignFence(h);
      await due(h, watch.until);
      assert.equal(watchCount(h), 1);
      assert.equal(verdictOf(h, watch.switchId), null);
    } finally { close(h); }
  });

  it('this switch\'s fence resolving ok: confirmed', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'quiet' }, attempt: watch.attempt, now: watch.until + 1 });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  // Owner decision (2026-11-22): an ok resolution confirms only once the window has ended.
  it('this switch\'s fence resolving ok before until keeps the watch open, and the at-until check confirms', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'quiet' }, attempt: watch.attempt, now: watch.until - 1 });
      assert.equal(watchCount(h), 1);
      assert.equal(verdictOf(h, watch.switchId), null);
      await due(h, watch.until);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  it('after an ok resolution before until, a Codex write-back in the window is still reverted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'quiet' }, attempt: watch.attempt, now: watch.publishedAt + 10_000 });
      codexWrites(h, login('a', 'a-prime'));
      assert.deepEqual(await codexWatchTick(h.deps({ now: () => watch.publishedAt + 30_000, list: async () => [holderOfA] }), watch),
        { state: 'reverted' });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
    } finally { close(h); }
  });

  it('this switch\'s fence still set at until, later resolving failed: unresolved, not confirmed', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      holdOwnFence(h, watch);
      await due(h, watch.until);
      assert.equal(watchCount(h), 1);
      const fence = fenceFor(watch);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'failed', detail: 'wiped' }, attempt: watch.attempt, now: watch.until + 2 });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'unresolved');
    } finally { close(h); }
  });

  it('a fence resolution for a switch with no watch writes no verdict', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'failed', detail: 'wiped' }, attempt: watch.attempt, now: watch.until + 5 });
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  it('Codex writing back its own login: reverted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      codexWrites(h, login('a', 'a-prime'));
      assert.deepEqual(await codexWatchTick(h.deps({ now: () => watch.publishedAt + 30_000, list: async () => [holderOfA] }), watch),
        { state: 'reverted' });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
    } finally { close(h); }
  });

  it('an unreadable login file at until: inconclusive', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until, { readLive: async () => ({ status: 'unreadable', code: 'EACCES' }) as never });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
    } finally { close(h); }
  });

  it('a logged-out login file: inconclusive', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until - 1_000, { readLive: async () => ({ status: 'missing' }) });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
    } finally { close(h); }
  });

  it('a wiped live login: wiped', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until - 1_000, { readLive: async () => ({ status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } }) as never });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'wiped');
    } finally { close(h); }
  });

  it('an unknown live identity: unknown-live-identity', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.commitCodexWatchStop({ watch, attempt: watch.attempt, now: watch.publishedAt + 30_000 });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'unknown-live-identity');
    } finally { close(h); }
  });

  it('a later switch replacing the watch: superseded', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.recordSwitch({ ts: watch.publishedAt + 1, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
        outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'later', via: 'switch' }), publishedAt: watch.publishedAt + 1,
        committedAt: watch.publishedAt + 1 });
      await due(h, watch.until - 1_000);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'superseded');
    } finally { close(h); }
  });

  it('a lifecycle that no longer admits the watch: not-admitted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until - 1_000, { admitted: () => ({ ok: false, reason: 'phase' }) });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'not-admitted');
    } finally { close(h); }
  });
});

describe('Codex watch verdicts (U5): overdue watches', () => {
  it('AE7: consumed more than 60 s past until, no fence, target still live: late, with no switch_log row', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const rowsBefore = switchRowCount(h);
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS + 1);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'late');
      assert.equal(switchRowCount(h), rowsBefore);
    } finally { close(h); }
  });

  it('consumed 90 s past until after Codex wrote back its own login: reverted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      codexWrites(h, login('a', 'a-prime-late'));
      await due(h, watch.until + 90_000, { list: async () => [holderOfA] });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
    } finally { close(h); }
  });

  it('overdue with an unreadable login file: inconclusive', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      await due(h, watch.until + 90_000, { readLive: async () => ({ status: 'unreadable', code: 'EACCES' }) as never });
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
    } finally { close(h); }
  });

  it('overdue while this switch\'s fence is still set: unresolved', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      holdOwnFence(h, watch);
      await due(h, watch.until + 90_000);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'unresolved');
    } finally { close(h); }
  });

  it('overdue while a different switch\'s fence is set: inconclusive, never confirmed or late', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      holdForeignFence(h);
      await due(h, watch.until + 90_000);
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
    } finally { close(h); }
  });

  it('overdue with a tick that throws: inconclusive, so the row is not retried on every pass', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const hooks = { afterWatchLock: () => { throw new Error('slot read failed'); } };
      // Before overdue the error still reaches the caller and the row stays.
      await assert.rejects(due(h, watch.until, { hooks }), /slot read failed/);
      assert.equal(watchCount(h), 1);
      assert.equal(verdictOf(h, watch.switchId), null);
      await due(h, watch.until + 90_000, { hooks });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.deepEqual(h.store.listCodexWatchVerdicts()[0]?.detail, { error: 'slot read failed' });
    } finally { close(h); }
  });
});

describe('Codex watch verdicts (U5): one writer', () => {
  it('a second ending for the same switch leaves the first verdict', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.endCodexWatch({ switchId: watch.switchId, verdict: 'confirmed', now: watch.until });
      h.store.endCodexWatch({ switchId: watch.switchId, verdict: 'reverted', now: watch.until + 1 });
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  it('no bare watch delete remains outside the store\'s ending method', () => {
    const srcDir = join(__dirname, '..', '..', 'src');
    const sources = (readdirSync(srcDir, { recursive: true }) as string[])
      .filter((name) => name.endsWith('.ts'))
      .map((name) => [name, readFileSync(join(srcDir, name), 'utf8')] as const);
    const deletions = sources.flatMap(([name, text]) => (text.match(/DELETE FROM codex_watch\b(?!_)/g) ?? []).map(() => name));
    assert.deepEqual(deletions, ['store.ts'], 'one deletion site, inside the ending helper');
    assert.deepEqual(sources.filter(([, text]) => text.includes('deleteCodexWatch')).map(([name]) => name), []);
  });
});

describe('Codex watch verdicts (CX19): written under the switch lock', () => {
  it('an inconclusive foreground verdict is committed before the switch lock is released', async () => {
    const h = harness();
    try {
      const ending = endingsUnderLock(h);
      let clock = NOW;
      let foreground = false;
      const result = await switchCodex(h.deps({
        store: ending.store,
        now: () => clock++,
        sleep: async () => { foreground = true; clock += 310_000; },
        readLive: async () => foreground
          ? { status: 'unreadable', code: 'EACCES' } as never
          : readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
      }), { target: 'b:account', trigger: 'manual' });
      assert.equal(result.outcome, 'ok', JSON.stringify(result));
      assert.deepEqual(result.watch, { state: 'stopped', reason: 'inconclusive' });
      const [verdict] = h.store.listCodexWatchVerdicts();
      assert.equal(verdict?.verdict, 'inconclusive');
      assert.ok(ending.held.length > 0);
      assert.deepEqual(ending.held.filter((held) => !held), [], 'every ending was written while the switch lock was held');
    } finally { close(h); }
  });

  it('an overdue watch whose tick threw ends inconclusive under the switch lock', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const ending = endingsUnderLock(h);
      await due(h, watch.until + 90_000, { store: ending.store, hooks: { afterWatchLock: () => { throw new Error('slot read failed'); } } });
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.deepEqual(ending.held, [true]);
    } finally { close(h); }
  });

  it('an overdue watch whose tick threw on the auth lock still ends inconclusive', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const ending = endingsUnderLock(h);
      let release!: () => void;
      const releasing = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => { entered = resolve; });
      const holder = withCodexAuthLock({ home: h.root, retryMinMs: 1, retryJitterMs: 0 }, async () => { entered(); await releasing; });
      await holding;
      try {
        await due(h, watch.until + 90_000, { store: ending.store });
      } finally {
        release();
        await holder;
      }
      assert.equal(watchCount(h), 0);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.deepEqual(ending.held, [true]);
    } finally { close(h); }
  });

  it('an overdue watch whose tick waited out the switch lock stays open for the next pass', async (t) => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.appendCodexStageEvent({ kind: 'stage-start', now: NOW, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 1,
        detail: { allow: [] } });
      let release!: () => void;
      const releasing = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => { entered = resolve; });
      const holder = withCodexSwitchLock(h.store.dbPath, async () => { entered(); await releasing; });
      await holding;
      const realNow = performance.now.bind(performance);
      let elapsed = 0;
      t.mock.method(performance, 'now', () => realNow() + elapsed);
      const run = due(h, watch.until + 90_000).then(() => null, (error: unknown) => error);
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        elapsed = 11_000;
        await new Promise((resolve) => setTimeout(resolve, 700));
      } finally {
        release();
        await holder;
      }
      assert.ok(await run instanceof ClaudeCodeLockTimeout);
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.equal(watchCount(h), 1);
      assert.deepEqual(h.store.readCodexStageLog().events.filter((event) => event.kind === 'latch-set'), []);
    } finally { close(h); }
  });

  it('a watch the lifecycle no longer admits ends not-admitted while another process holds the auth lock', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.appendCodexStageEvent({ kind: 'stage-start', now: NOW, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 1,
        detail: { allow: [] } });
      const ending = endingsUnderLock(h);
      let release!: () => void;
      const releasing = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => { entered = resolve; });
      const holder = withCodexAuthLock({ home: h.root, retryMinMs: 1, retryJitterMs: 0 }, async () => { entered(); await releasing; });
      await holding;
      try {
        await due(h, watch.until + 90_000, { store: ending.store, admitted: async () => ({ ok: false, reason: 'phase-retiring' }) });
      } finally {
        release();
        await holder;
      }
      assert.equal(verdictOf(h, watch.switchId), 'not-admitted');
      assert.deepEqual(ending.held, [true]);
      assert.deepEqual(h.store.readCodexStageLog().events.filter((event) => event.kind === 'latch-set'), []);
    } finally { close(h); }
  });
});


const latchSets = (h: Harness) => h.store.readCodexStageLog().events.filter((event) => event.kind === 'latch-set');

function openStageOne(h: Harness): void {
  h.store.appendCodexStageEvent({ kind: 'stage-start', now: NOW, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 1,
    detail: { allow: [] } });
}

/** The two overdue paths that cannot observe the live file, each run once at the overdue clock. */
const unobservedOverduePaths: ReadonlyArray<readonly [string, (h: Harness, watch: CodexWatch) => Promise<void>]> = [
  ['while another process holds the auth lock', async (h, watch) => {
    let release!: () => void;
    const releasing = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withCodexAuthLock({ home: h.root, retryMinMs: 1, retryJitterMs: 0 }, async () => { entered(); await releasing; });
    await holding;
    let failure: unknown = null;
    try {
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS);
    } catch (error) {
      failure = error;
    } finally {
      release();
      await holder;
    }
    assert.ok(failure === null || failure instanceof ClaudeCodeLockTimeout, String(failure));
  }],
  ['when its tick threw', async (h, watch) => {
    let failure: unknown = null;
    try {
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS, { hooks: { afterWatchLock: () => { throw new Error('slot read failed'); } } });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure === null || (failure instanceof Error && failure.message === 'slot read failed'), String(failure));
  }],
];

describe('Codex watch verdicts (CX19): an overdue watch a later switch superseded', () => {
  async function supersededPair(h: Harness): Promise<CodexWatch> {
    const watch = await committedWatch(h);
    const later = await switchCodex(h.deps({ sleep: async () => { throw new Error('skip foreground checks'); } }), { target: 'a:account', trigger: 'manual' });
    assert.equal(later.outcome, 'ok', JSON.stringify(later));
    openStageOne(h);
    return watch;
  }

  for (const [path, runOverdue] of unobservedOverduePaths) {
    it(`ends superseded, not inconclusive, ${path}`, async () => {
      const h = harness();
      try {
        const watch = await supersededPair(h);
        await runOverdue(h, watch);
        assert.equal(verdictOf(h, watch.switchId), 'superseded');
        assert.deepEqual(latchSets(h), []);
      } finally { close(h); }
    });
  }
});

const committedAtOf = (h: Harness, switchId: number): number =>
  (h.db.prepare('SELECT committed_at FROM switch_log WHERE id = ?').get(switchId) as { committed_at: number }).committed_at;

function laterRow(h: Harness, fromAccount: string, at: number, outcome = 'ok'): number {
  return h.store.recordSwitch({ ts: at, provider: 'openai-codex', fromAccount, toAccount: 'a:account', trigger: 'manual', outcome,
    stepsJson: JSON.stringify({ attempt: `fixture-${at}`, via: outcome === 'ok' ? 'switch' : 'journal' }), publishedAt: at, committedAt: at });
}

/** Later Codex rows that publish but do not switch away from the watched target in its lifecycle. */
const notSupersedingRows: ReadonlyArray<readonly [string, (h: Harness, watch: CodexWatch) => Promise<void>]> = [
  ['a later attempt recovery records failed/target-changed with published_at while B stays live', async (h, watch) => {
    const stopped = await switchCodex(h.deps({ attempt: 'later-attempt', hooks: { beforeRename: () => { throw new Error('stopped before rename'); } } }),
      { target: 'a:account', trigger: 'manual' }).then(() => null, (error: unknown) => error);
    assert.ok(stopped instanceof Error && stopped.message === 'stopped before rename', String(stopped));
    h.slots.writeSlot('a:account', login('a', 'verdict-a-moved'));
    codexWrites(h, h.b);
    await reconcileCodexRecovery(h.deps({ attempt: 'recovery-attempt' }));
    const row = h.db.prepare('SELECT from_account, outcome, detail, published_at FROM switch_log WHERE id > ? ORDER BY id DESC LIMIT 1')
      .get(watch.switchId) as { from_account: string; outcome: string; detail: string | null; published_at: number | null };
    assert.deepEqual({ from: row.from_account, outcome: row.outcome, detail: row.detail, published: row.published_at !== null },
      { from: 'b:account', outcome: 'failed', detail: 'target-changed', published: true });
    assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(h.b));
  }],
  ['an ok publication away from a different slot', async (h, watch) => {
    laterRow(h, 'c:account', committedAtOf(h, watch.switchId) + 10);
  }],
  ['an ok publication away from its target in a later lifecycle', async (h, watch) => {
    const committedAt = committedAtOf(h, watch.switchId);
    h.db.prepare("INSERT INTO lifecycle (state, began_at, closed_at) VALUES ('closed', ?, ?)").run(NOW - 100, committedAt + 3);
    h.db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)").run(committedAt + 5);
    laterRow(h, 'b:account', committedAt + 10);
  }],
  ['another attempt\'s reverted-by-codex row away from its target', async (h, watch) => {
    laterRow(h, 'b:account', committedAtOf(h, watch.switchId) + 10, 'reverted-by-codex');
  }],
];

const activeLogin = (h: Harness): unknown => h.db.prepare("SELECT * FROM active_login WHERE provider = 'openai-codex'").get();
const watchWrittenRows = (h: Harness): unknown[] => h.db.prepare(`SELECT id, outcome FROM switch_log
  WHERE CASE WHEN json_valid(steps_json) THEN json_extract(steps_json, '$.via') END = 'watch'`).all();

/** Every way a watch can end without observing a later row's effect: the two unobserved overdue paths and an observing tick before until. */
const notSupersededPaths: ReadonlyArray<readonly [string, (h: Harness, watch: CodexWatch) => Promise<void>]> = [
  ...unobservedOverduePaths,
  ['on an observing tick', async (h, watch) => { await due(h, watch.until - 1_000); }],
];

describe('Codex watch verdicts (CX19, SAN-340): a later publication that is no ok switch away from its target in its lifecycle', () => {
  for (const [fixture, apply] of notSupersedingRows) {
    for (const [path, run] of notSupersededPaths) {
      it(`${fixture}: ends inconclusive and latches ${path}, writing nothing else`, async () => {
        const h = harness();
        try {
          const watch = await committedWatch(h);
          await apply(h, watch);
          openStageOne(h);
          const loginBefore = activeLogin(h);
          await run(h, watch);
          assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
          assert.ok(latchSets(h).some((event) => event.evidence === `codex_watch_verdicts:${watch.switchId}`), JSON.stringify(latchSets(h)));
          assert.deepEqual(watchWrittenRows(h), []);
          assert.deepEqual(activeLogin(h), loginBefore);
        } finally { close(h); }
      });
    }
  }
});

describe('Codex watch verdicts (SAN-340): an observing tick', () => {
  it('a real later B→A commit: superseded, and the latch stays clear', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const later = await switchCodex(h.deps({ sleep: async () => { throw new Error('skip foreground checks'); } }), { target: 'a:account', trigger: 'manual' });
      assert.equal(later.outcome, 'ok', JSON.stringify(later));
      openStageOne(h);
      await due(h, watch.until - 1_000);
      assert.equal(verdictOf(h, watch.switchId), 'superseded');
      assert.deepEqual(latchSets(h), []);
    } finally { close(h); }
  });

  it('a real B→A commit after the watched lifecycle closed: inconclusive and latched, never a Codex revert of QLB\'s own write', async () => {
    const h = harness();
    try {
      const lifecycleId = Number(h.db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('retired', ?)").run(NOW - 100).lastInsertRowid);
      const watch = await committedWatch(h);
      assert.equal(closeLifecycle(h.store, lifecycleId, 'fixture close', committedAtOf(h, watch.switchId) + 10).ok, true);
      const later = await switchCodex(h.deps({ sleep: async () => { throw new Error('skip foreground checks'); } }), { target: 'a:account', trigger: 'manual' });
      assert.equal(later.outcome, 'ok', JSON.stringify(later));
      openStageOne(h);
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.ok(latchSets(h).some((event) => event.evidence === `codex_watch_verdicts:${watch.switchId}`), JSON.stringify(latchSets(h)));
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
    } finally { close(h); }
  });

  it('Codex writes back A, then QLB switches A→B again: the first watch ends inconclusive and latched, not confirmed', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      codexWrites(h, h.a);
      h.store.setActiveLogin('openai-codex', 'a:account', 'adopt', committedAtOf(h, watch.switchId) + 5);
      const again = await switchCodex(h.deps({ attempt: 'again', sleep: async () => { throw new Error('skip foreground checks'); } }),
        { target: 'b:account', trigger: 'manual' });
      assert.equal(again.outcome, 'ok', JSON.stringify(again));
      openStageOne(h);
      await due(h, watch.until);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.ok(latchSets(h).some((event) => event.evidence === `codex_watch_verdicts:${watch.switchId}`), JSON.stringify(latchSets(h)));
    } finally { close(h); }
  });

  it('another watch\'s unpublished reverted-by-codex row is no publication: the tick observes, and confirms with B live', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      h.store.recordSwitch({ ts: committedAtOf(h, watch.switchId) + 10, provider: 'openai-codex', fromAccount: 'c:account', toAccount: 'a:account',
        trigger: 'manual', outcome: 'reverted-by-codex', stepsJson: JSON.stringify({ attempt: 'other-watch', via: 'watch' }), publishedAt: null });
      openStageOne(h);
      await due(h, watch.until);
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  it('its own fence resolved reverted-by-codex: the tick reports reverted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'reverted-by-codex', accountId: 'a:account' }, attempt: watch.attempt,
        now: watch.publishedAt + 10_000 });
      assert.deepEqual(await codexWatchTick(h.deps({ now: () => watch.publishedAt + 30_000 }), watch), { state: 'reverted' });
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
    } finally { close(h); }
  });

  it('its own fence resolved ok after until: the tick reports quiet', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h);
      const fence = fenceFor(watch);
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'quiet' }, attempt: watch.attempt, now: watch.until + 1 });
      assert.deepEqual(await codexWatchTick(h.deps({ now: () => watch.until + 2 }), watch), { state: 'quiet' });
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });
});

describe('Codex watch supersession (SAN-340): a lifecycle close in the same millisecond as the later commit', () => {
  /**
   * A→B commits inside an open lifecycle; B→A commits on a fixed clock at T; the lifecycle
   * closes at T + `closeAfter` after that commit, or at T before it when `closeAfter` is null.
   */
  async function replay(h: Harness, closeAfter: number | null): Promise<CodexWatch> {
    const lifecycleId = Number(h.db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('retired', ?)").run(NOW - 100).lastInsertRowid);
    const watch = await committedWatch(h);
    const at = committedAtOf(h, watch.switchId) + 1_000;
    const closeAt = (when: number): void => assert.equal(closeLifecycle(h.store, lifecycleId, 'fixture close', when).ok, true);
    if (closeAfter === null) closeAt(at);
    const later = await switchCodex(h.deps({ now: () => at, sleep: async () => { throw new Error('skip foreground checks'); } }),
      { target: 'a:account', trigger: 'manual' });
    assert.equal(later.outcome, 'ok', JSON.stringify(later));
    assert.deepEqual(h.db.prepare("SELECT committed_at FROM switch_log WHERE from_account = 'b:account' AND outcome = 'ok'").all()
      .map((row) => (row as { committed_at: number }).committed_at), [at]);
    if (closeAfter !== null) closeAt(at + closeAfter);
    openStageOne(h);
    return watch;
  }

  for (const closeAfter of [0, 1]) {
    for (const [path, runOverdue] of unobservedOverduePaths) {
      it(`a close ${closeAfter} ms after the later commit, overdue ${path}: superseded, no latch`, async () => {
        const h = harness();
        try {
          const watch = await replay(h, closeAfter);
          await runOverdue(h, watch);
          assert.equal(verdictOf(h, watch.switchId), 'superseded');
          assert.deepEqual(latchSets(h), []);
        } finally { close(h); }
      });
    }

    it(`a close ${closeAfter} ms after the later commit, observing tick: superseded, no latch`, async () => {
      const h = harness();
      try {
        const watch = await replay(h, closeAfter);
        await due(h, watch.until - 1_000);
        assert.equal(verdictOf(h, watch.switchId), 'superseded');
        assert.deepEqual(latchSets(h), []);
      } finally { close(h); }
    });
  }

  for (const [path, runOverdue] of unobservedOverduePaths) {
    it(`a close in the same ms but before the later commit, overdue ${path}: inconclusive, latched`, async () => {
      const h = harness();
      try {
        const watch = await replay(h, null);
        await runOverdue(h, watch);
        assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
        assert.equal(latchSets(h).length, 1, JSON.stringify(latchSets(h)));
      } finally { close(h); }
    });
  }
});

describe('Codex watch verdicts (SAN-340, Sol P1): a watch judges only the auth.json its switch published', () => {
  /** A second Codex home on the same QLB database that still holds Codex's own A login. */
  function otherHome(h: Harness): Partial<CodexSwitchDeps> {
    const home = mkdtempSync(join(h.root, 'other-codex-home-'));
    const authPath = join(home, 'auth.json');
    writeFileSync(authPath, JSON.stringify(login('a', 'a-prime')));
    return { authPath, readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), list: async () => [holderOfA] };
  }

  it('a due pass from another CODEX_HOME holding A writes nothing and leaves the watch for its own home', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      const loginBefore = activeLogin(h);
      const rowsBefore = switchRowCount(h);
      await due(h, watch.until - 1_000, otherHome(h));
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.equal(watchCount(h), 1);
      assert.deepEqual(watchWrittenRows(h), []);
      assert.equal(switchRowCount(h), rowsBefore);
      assert.deepEqual(activeLogin(h), loginBefore);
      assert.deepEqual(latchSets(h), []);
      await due(h, watch.until, { list: async () => [holderOfA] });
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });

  it('overdue from another CODEX_HOME holding A: inconclusive and latched, with no revert row and active_login unchanged', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      const loginBefore = activeLogin(h);
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS, otherHome(h));
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.ok(latchSets(h).some((event) => event.evidence === `codex_watch_verdicts:${watch.switchId}`), JSON.stringify(latchSets(h)));
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
    } finally { close(h); }
  });

  it('a CODEX_HOME removed and recreated at the same path is another file: no revert, active_login unchanged', async () => {
    const h = harness();
    try {
      const home = join(h.root, 'codex-home');
      mkdirSync(home);
      const authPath = join(home, 'auth.json');
      writeFileSync(authPath, JSON.stringify(h.a));
      const inHome: Partial<CodexSwitchDeps> = { authPath, readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), list: async () => [holderOfA] };
      const watch = await committedWatch(h, 'auto', async () => [holderOfA], inHome);
      renameSync(home, join(h.root, 'codex-home-removed'));
      mkdirSync(home);
      writeFileSync(authPath, JSON.stringify(login('a', 'a-prime')));
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000, inHome);
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
    } finally { close(h); }
  });

  it('in its own CODEX_HOME, Codex writing back A is still reverted', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      codexWrites(h, login('a', 'a-prime'));
      await due(h, watch.until - 1_000, { list: async () => [holderOfA] });
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
      assert.ok(latchSets(h).some((event) => event.evidence === `codex_watch_verdicts:${watch.switchId}`), JSON.stringify(latchSets(h)));
    } finally { close(h); }
  });

  it('a watch whose switch recorded no auth.json reads no file: no revert before the overdue line, inconclusive after it', async () => {
    const h = harness();
    try {
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      h.db.prepare("UPDATE switch_log SET steps_json = json_remove(steps_json, '$.watchedAuth') WHERE id = ?").run(watch.switchId);
      codexWrites(h, login('a', 'a-prime'));
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000, { list: async () => [holderOfA] });
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS, { list: async () => [holderOfA] });
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
    } finally { close(h); }
  });
});

describe('Codex watch verdicts (SAN-340, Kimi P1): the watched auth.json is the file publication wrote, from the journal', () => {
  /** A Codex home whose auth.json is a symlink to targets/published.json, holding A. */
  function symlinkedHome(h: Harness): { home: string; authPath: string; targets: string; deps: Partial<CodexSwitchDeps> } {
    const home = join(h.root, 'linked-home');
    const targets = join(h.root, 'targets');
    mkdirSync(home);
    mkdirSync(targets);
    writeFileSync(join(targets, 'published.json'), JSON.stringify(h.a));
    const authPath = join(home, 'auth.json');
    symlinkSync(join(targets, 'published.json'), authPath);
    return { home, authPath, targets,
      deps: { authPath, readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), list: async () => [holderOfA] } };
  }

  it('P1-a: auth.json repointed to another target holding A: no revert, active_login unchanged, the published target still holds B', async () => {
    const h = harness();
    try {
      const linked = symlinkedHome(h);
      const watch = await committedWatch(h, 'auto', async () => [holderOfA], linked.deps);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(join(linked.targets, 'published.json'), 'utf8')) as CodexAuthDocument), codexFingerprint(h.b));
      writeFileSync(join(linked.targets, 'other.json'), JSON.stringify(login('a', 'a-prime')));
      unlinkSync(linked.authPath);
      symlinkSync(join(linked.targets, 'other.json'), linked.authPath);
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000, linked.deps);
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
      assert.deepEqual(latchSets(h), []);
    } finally { close(h); }
  });

  it('P1-a: Codex renaming over a symlinked auth.json replaces the symlink, so the file is another one: no verdict, then inconclusive once overdue', async () => {
    const h = harness();
    try {
      const linked = symlinkedHome(h);
      const watch = await committedWatch(h, 'auto', async () => [holderOfA], linked.deps);
      const temp = join(linked.home, 'auth.json.codex-save');
      writeFileSync(temp, JSON.stringify(login('a', 'a-prime')));
      renameSync(temp, linked.authPath);
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000, linked.deps);
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.deepEqual(watchWrittenRows(h), []);
      await due(h, watch.until + CODEX_WATCH_OVERDUE_MS, linked.deps);
      assert.equal(verdictOf(h, watch.switchId), 'inconclusive');
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
    } finally { close(h); }
  });

  it('P1-a: in a symlinked home, a write-back through the unchanged symlink is still reverted', async () => {
    const h = harness();
    try {
      const linked = symlinkedHome(h);
      const watch = await committedWatch(h, 'auto', async () => [holderOfA], linked.deps);
      writeFileSync(join(linked.targets, 'published.json'), JSON.stringify(login('a', 'a-prime')));
      await due(h, watch.until - 1_000, linked.deps);
      assert.equal(verdictOf(h, watch.switchId), 'reverted');
    } finally { close(h); }
  });

  it('P1-b: recovery from a second home commits the watch on the journal\'s home: no revert from the second home, confirmed in the first', async () => {
    const h = harness();
    try {
      openStageOne(h);
      const crashed = await switchCodex(h.deps({ attempt: 'home-one-switch', list: async () => [holderOfA],
        hooks: { afterRename: () => { throw new Error('crash after publish'); } } }), { target: 'b:account', trigger: 'manual' })
        .then(() => null, (error: unknown) => error);
      assert.ok(crashed instanceof Error && crashed.message === 'crash after publish', String(crashed));
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(h.b));
      const homeTwo = mkdtempSync(join(h.root, 'home-two-'));
      const homeTwoAuth = join(homeTwo, 'auth.json');
      writeFileSync(homeTwoAuth, JSON.stringify(h.b));
      const inHomeTwo: Partial<CodexSwitchDeps> = { authPath: homeTwoAuth,
        readLive: () => readCodexAuthStableWithStat(homeTwoAuth, { delayMs: 0 }), list: async () => [holderOfA] };
      assert.deepEqual(await reconcileCodexRecovery(h.deps({ attempt: 'home-two-recovery', ...inHomeTwo })), { state: 'clear' });
      const watch = loadWatch(h);
      const temp = join(homeTwo, 'auth.json.codex-save');
      writeFileSync(temp, JSON.stringify(login('a', 'a-prime')));
      renameSync(temp, homeTwoAuth);
      const loginBefore = activeLogin(h);
      await due(h, watch.until - 1_000, inHomeTwo);
      assert.equal(verdictOf(h, watch.switchId), null);
      assert.deepEqual(watchWrittenRows(h), []);
      assert.deepEqual(activeLogin(h), loginBefore);
      await due(h, watch.until, { list: async () => [holderOfA] });
      assert.equal(verdictOf(h, watch.switchId), 'confirmed');
    } finally { close(h); }
  });
});
