import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { agentTickValue, drillLockPath, type LaunchctlExec } from '../src/auto-agent-control';
import { anthropicBreakerRowsDrill, anthropicTick, pollAnthropic, type AnthropicPollDeps } from '../src/auto/anthropic';
import { withClaudeSwitchLock } from '../src/cc-locks';
import { readClaudeSlots, SqliteClaudeSlotRepository, type ClaudeSlot, type ClaudeSlots } from '../src/cc-slots';
import { targetOauthAccount, type ClaudeSwitchResult } from '../src/cc-switch';
import { CLAUDE_LOGIN_EXPIRED_KEY } from '../src/claude-login-expiry';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { productionTryAcquireLock } from '../src/cswap-agent';
import { defaultConfig } from '../src/config';
import { beginCutover, phase, transition } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';
import { openCutoverWindow } from '../test-support/drill-facts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const WALL0 = Date.now();
const UID = process.getuid?.() ?? 0;
const LABEL = 'com.modus.qlb-auto';

type Json = Record<string, any>;

function oauthConfig(accountId: string, field: 'accountUuid' | 'account_id' = 'accountUuid'): string {
  return JSON.stringify({ oauthAccount: { [field]: accountId, emailAddress: `${accountId}@example.invalid` } });
}

/** A fake launchd and agent: every launchctl call is recorded, and a bootstrap starts an agent that ticks at once. */
class Launchd {
  wall = WALL0;
  mono = 0;
  loaded = true;
  pid = 4242;
  nextPid = 5001;
  readonly calls: string[] = [];
  readonly held = new Set<string>();
  onBootout: () => void = () => {};

  constructor(readonly dbPath: string) {}

  exec: LaunchctlExec = (_file, args) => {
    const verb = args[0]!;
    this.calls.push(verb);
    if (verb === 'print') {
      if (!this.loaded) throw Object.assign(new Error('Could not find service'), { status: 113 });
      return `gui/${UID}/${LABEL} = {\n\tpid = ${this.pid}\n}\n`;
    }
    if (verb === 'bootout') {
      this.onBootout();
      this.loaded = false;
      return '';
    }
    if (verb === 'bootstrap') {
      this.loaded = true;
      this.pid = this.nextPid++;
      sql(this.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'auto.agentTick', agentTickValue(this.pid, 1, this.wall));
      return '';
    }
    throw new Error(`unexpected launchctl ${verb}`);
  };

  acquireFlock = async (path: string) => {
    if (this.held.has(basename(path))) return null;
    this.held.add(basename(path));
    return Object.assign(async () => { this.held.delete(basename(path)); }, {});
  };

  sleep = async (ms: number): Promise<void> => {
    this.mono += ms;
    this.wall += ms;
    if (this.mono > 30 * MINUTE) throw new Error('fake clock ran past 30 minutes');
  };
}

function sql(dbPath: string, statement: string, ...values: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(statement).run(...values);
  } finally { db.close(); }
}

/** Every table the precheck could write, as one comparable string. */
function dump(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify(['config', 'lifecycle', 'switch_log', 'usage_polls', 'snapshots', 'claude_slots', 'active_login'].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  } finally { db.close(); }
}

interface Fixture {
  root: string;
  dbPath: string;
  launchd: Launchd;
  ctx: CommandContext;
  stdout: string[];
  stderr: string[];
  store(): Store;
  slots(store: Store): ClaudeSlots;
  deps(exec?: boolean): AutoCommandDeps;
  cleanup(): void;
}

interface Account { id: string; pct?: number; ageMs?: number; resetInMs?: number; config?: string; buckets?: Record<string, number> }

/**
 * A cutover with the active account `a0` and peers, every reading fresh. Every account is scheduled not due, so an
 * injected one-shot polls only the active account.
 */
function fixture(peers: Account[] = [{ id: 'c1', pct: 10 }], active: Account = { id: 'a0', pct: 20 }): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-drill-preflight-'));
  const home = join(root, 'home');
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  try {
    beginCutover(store, WALL0 - 2 * DAY);
    assert.equal(transition(store, 'cutover', WALL0 - DAY).ok, true);
    openCutoverWindow(store, WALL0 - DAY);
    store.setActiveLogin('anthropic', active.id, 'fixture', WALL0 - DAY);
    const repository = SqliteClaudeSlotRepository.open(config.dbPath);
    try {
      [active, ...peers].forEach((account, index) => {
        repository.createSlot({ accountId: account.id, slotNum: index + 1, email: null, alias: null, orgUuid: null,
          configJson: account.config ?? oauthConfig(account.id), fingerprint: `fp-${account.id}`, prevFingerprint: null,
          threshold: null, dead: false, deadReason: null, deadAt: null, healedAt: null, addedAt: WALL0 - DAY,
          lastActiveAt: null, source: 'fixture', archivedAt: null } satisfies ClaudeSlot);
      });
    } finally { repository.close(); }
    for (const account of [active, ...peers]) {
      const fetchedAt = WALL0 - (account.ageMs ?? MINUTE);
      for (const [label, usedPct] of Object.entries(account.buckets ?? (account.pct === undefined ? {} : { '5h': account.pct }))) {
        store.upsertSnapshot(account.id, label, { usedPct, fetchedAt, source: 'provider-poll', confidence: 'authoritative',
          ...(account.resetInMs === undefined ? {} : { resetAt: WALL0 + account.resetInMs }) });
      }
    }
    const nowS = Math.floor(WALL0 / 1000);
    // The active account too: once a test switches away from it, it is a peer the injected tick must not find due.
    store.writeUsagePollPlans('anthropic', Object.fromEntries([active, ...peers].map((account) => [account.id, { nextDueAt: nowS + 600, pollIntervalS: 600 }])));
  } finally { store.close(); }
  const launchd = new Launchd(config.dbPath);
  sql(config.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', 'auto.agentTick', agentTickValue(launchd.pid, 1, WALL0 - 30 * SECOND));
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home }, config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return {
    root, dbPath: config.dbPath, launchd, ctx, stdout, stderr,
    store: () => openStore(config.dbPath),
    slots: (s) => ({ listSlots: () => readClaudeSlots((s as unknown as { db: DatabaseSync }).db) }) as unknown as ClaudeSlots,
    deps: (exec = true) => ({
      runAuto: async () => { throw new Error('runAuto is not used by drill-begin'); },
      ...(exec ? { exec: launchd.exec } : {}), acquireFlock: launchd.acquireFlock,
      now: () => launchd.wall, monotonicNow: () => launchd.mono, sleep: launchd.sleep,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function run(f: Fixture, args: string[], exec = true): Promise<{ code: number; json: Json }> {
  f.stdout.length = 0;
  const code = await runAutoCommand(['drill-begin', ...args, '--json'], f.ctx, f.deps(exec));
  const line = f.stdout.at(-1);
  assert.ok(line, `no stdout; stderr: ${f.stderr.join('\n')}`);
  return { code, json: JSON.parse(line) as Json };
}

const check = (f: Fixture, exec = true) => run(f, ['--check'], exec);
const begin = (f: Fixture) => run(f, []);

function withStore<T>(f: Fixture, fn: (store: Store) => T): T {
  const store = f.store();
  try { return fn(store); } finally { store.close(); }
}

async function withStoreAsync<T>(f: Fixture, fn: (store: Store) => Promise<T>): Promise<T> {
  const store = f.store();
  try { return await fn(store); } finally { store.close(); }
}

function drillBeganAt(f: Fixture): number | null {
  return withStore(f, (store) => phase(store).drillBeganAt ?? null);
}

/** The forecast refuses at both `--check` and drill-begin, before any launchctl call and with nothing written. */
async function assertRefused(f: Fixture, step: string, reason: string): Promise<void> {
  const before = dump(f.dbPath);
  const checked = await check(f);
  assert.equal(checked.code, 3);
  assert.deepEqual(checked.json, { ok: false, code: 'drill-failover-not-ready', step, reason });
  const begun = await begin(f);
  assert.equal(begun.code, 3);
  assert.deepEqual(begun.json, { ok: false, code: 'drill-failover-not-ready', step, reason });
  assert.deepEqual(f.launchd.calls, []);
  assert.equal(drillBeganAt(f), null);
  assert.equal(dump(f.dbPath), before);
}

/** One `qlb auto --once --inject usage-5xx anthropic` tick on the store, with the switch itself stubbed. */
async function injectedTick(f: Fixture, store: Store, nowMs: number): Promise<{ kind: string; reason: string; to?: string }> {
  const slots = f.slots(store);
  const models = ['all'];
  await pollAnthropic({
    store, slots, now: () => Math.floor(nowMs / 1000), models, injectUsage5xx: true,
    fetchActiveDeps: { live: {} }, resyncDeps: {}, consumeDeps: {}, getUsage: async () => { throw new Error('no usage fetch'); },
  } as unknown as AnthropicPollDeps);
  let switchedTo: string | undefined;
  const tick = await anthropicTick({
    store, slots, now: () => nowMs, models, activeUsageUnknown: true, injected: true,
    makeSwitchDeps: async () => ({}) as never,
    switchClaude: async (_deps, input) => {
      switchedTo = input.to;
      return { outcome: 'ok', to: input.to } as ClaudeSwitchResult;
    },
  });
  const decision = tick.decision;
  return decision.kind === 'switch'
    ? { kind: 'switch', reason: decision.reason, to: switchedTo }
    : { kind: decision.kind, reason: decision.kind === 'stay' ? decision.reason : 'parked' };
}

describe('qlb auto drill-begin failover preflight (T2c)', () => {
  it('test 1: with autoswitch.unhealthyTicks = 4 the forecast says four injections, and the fourth real injected tick fails over to the forecast target', async () => {
    const f = fixture([{ id: 'c1', pct: 40 }, { id: 'c2', pct: 5 }, { id: 'c3', pct: 30 }]);
    try {
      sql(f.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', 'autoswitch.unhealthyTicks', '4');
      const checked = await check(f);
      assert.equal(checked.code, 0, JSON.stringify(checked.json));
      assert.deepEqual(checked.json, { ok: true, failover: { from: 'a0', to: 'c2', injectionsMax: 4 } });
      await withStoreAsync(f, async (store) => {
        const results = [];
        for (let i = 0; i < 4; i += 1) results.push(await injectedTick(f, store, WALL0 + i * MINUTE));
        assert.deepEqual(results.slice(0, 3), Array(3).fill({ kind: 'stay', reason: 'unknown' }));
        assert.deepEqual(results[3], { kind: 'switch', reason: 'failover', to: checked.json.failover.to });
      });
    } finally { f.cleanup(); }
  });

  it('one eligible target admits: drill-begin marks the drill and prints the failover it forecast after the bootout', async () => {
    const f = fixture();
    try {
      const begun = await begin(f);
      assert.equal(begun.code, 0, f.stderr.join('\n'));
      assert.deepEqual(begun.json.failover, { from: 'a0', to: 'c1', injectionsMax: 3 });
      assert.equal(typeof begun.json.drillBeganAt, 'number');
      assert.deepEqual(f.launchd.calls, ['bootout', 'print']);
      assert.notEqual(drillBeganAt(f), null);
    } finally { f.cleanup(); }
  });

  it('test 2: no peer has a measured reading → no-comparison, with no launchctl call', async () => {
    const f = fixture([{ id: 'c1' }]);
    try { await assertRefused(f, 'a', 'no-comparison'); } finally { f.cleanup(); }
  });

  it('test 3: every peer is spent → no-qualifying-candidate', async () => {
    const f = fixture([{ id: 'c1', pct: 100 }, { id: 'c2', pct: 100 }]);
    try { await assertRefused(f, 'a', 'no-qualifying-candidate'); } finally { f.cleanup(); }
  });

  it('test 4: three automatic failovers in the last hour → breaker', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        for (const ago of [50, 30, 10]) {
          store.recordSwitch({ ts: WALL0 - ago * MINUTE, provider: 'anthropic', fromAccount: 'c1', toAccount: 'a0', trigger: 'failover',
            outcome: 'ok', injected: false, committedAt: WALL0 - ago * MINUTE });
        }
      });
      await assertRefused(f, 'a', 'breaker');
    } finally { f.cleanup(); }
  });

  it('test 5: a dead or archived active slot cannot be rolled back to', async () => {
    for (const column of ['dead', 'archived_at']) {
      const f = fixture();
      try {
        sql(f.dbPath, `UPDATE claude_slots SET ${column} = ? WHERE account_id = 'a0'`, column === 'dead' ? 1 : WALL0 - MINUTE);
        await assertRefused(f, 'b', 'rollback-target-unusable');
      } finally { f.cleanup(); }
    }
  });

  it('a peer whose recorded login expired is not a target, as the agent excludes it', async () => {
    const f = fixture();
    try {
      sql(f.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', CLAUDE_LOGIN_EXPIRED_KEY,
        JSON.stringify([{ accountId: 'c1', fingerprint: 'fp-c1', expiresAt: new Date(WALL0 - DAY).toISOString() }]));
      await assertRefused(f, 'a', 'no-candidates');
    } finally { f.cleanup(); }
  });

  it('a peer held by an unresolved refresh spend is not a target', async () => {
    const f = fixture();
    try {
      sql(f.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', 'claude.spend.c1', 'unreadable');
      await assertRefused(f, 'a', 'no-comparison');
    } finally { f.cleanup(); }
  });

  it('tests 6 and 7: --check needs no exec seam or drill lock, makes no launchctl call and writes nothing', async () => {
    const f = fixture();
    try {
      f.launchd.held.add(basename(drillLockPath(f.ctx.home)));
      const before = dump(f.dbPath);
      const checked = await check(f, false);
      assert.equal(checked.code, 0, f.stderr.join('\n'));
      assert.deepEqual(checked.json, { ok: true, failover: { from: 'a0', to: 'c1', injectionsMax: 3 } });
      assert.deepEqual(f.launchd.calls, []);
      assert.equal(dump(f.dbPath), before);
      assert.equal(drillBeganAt(f), null);
    } finally { f.cleanup(); }
  });

  it('test 8 (characterization): run right after drill-begin, the breaker drill reaches breaker; run after a failover, it cannot', async () => {
    const ready = fixture();
    try {
      assert.equal((await check(ready)).code, 0);
      withStore(ready, (store) => {
        const drill = anthropicBreakerRowsDrill({ store, slots: ready.slots(store), now: () => WALL0, models: ['all'], drillAdmittedUnder: null });
        assert.equal(drill.decision.kind === 'stay' && drill.decision.reason, 'breaker');
      });
    } finally { ready.cleanup(); }
    const afterFailover = fixture();
    try {
      await withStoreAsync(afterFailover, async (store) => {
        for (let i = 0; i < 3; i += 1) await injectedTick(afterFailover, store, WALL0 + i * SECOND);
        store.setActiveLogin('anthropic', 'c1', 'fixture', WALL0 + 3 * SECOND);
        const drill = anthropicBreakerRowsDrill({ store, slots: afterFailover.slots(store), now: () => WALL0 + 4 * SECOND, models: ['all'], drillAdmittedUnder: null });
        assert.equal(drill.decision.kind === 'stay' && drill.decision.reason, 'no-comparison');
      });
    } finally { afterFailover.cleanup(); }
  });

  it('tests 9 and 12: a stored token-expired inside the idle hold passes step (a) but refuses step (c), as the breaker drill would', async () => {
    const f = fixture();
    try {
      withStore(f, (store) => {
        store.recordUsagePollResult('anthropic', 'a0', { attemptedAt: Math.floor(WALL0 / 1000) - 5, status: 'token-expired', versionBeforeFetch: null });
        const drill = anthropicBreakerRowsDrill({ store, slots: f.slots(store), now: () => WALL0, models: ['all'], drillAdmittedUnder: null });
        assert.equal(drill.decision.kind === 'stay' && drill.decision.reason, 'active-idle');
      });
      await assertRefused(f, 'c', 'active-idle');
    } finally { f.cleanup(); }
  });

  it('test 10: a peer reading fresh now but stale in 120 s is refused; a 1-minute-old reading is ready', async () => {
    const stale = fixture([{ id: 'c1', pct: 10, ageMs: 4 * MINUTE }]);
    try { await assertRefused(stale, 'a', 'no-comparison'); } finally { stale.cleanup(); }
    const fresh = fixture([{ id: 'c1', pct: 10, ageMs: MINUTE }]);
    try { assert.equal((await check(fresh)).code, 0); } finally { fresh.cleanup(); }
  });

  it('test 11: with a model scope set, a peer spent only on the scoped bucket is not a target', async () => {
    const f = fixture([{ id: 'c1', buckets: { '5h': 10, '7d:Fable': 100 } }]);
    try {
      sql(f.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', 'auto.anthropic.models', 'fable');
      await assertRefused(f, 'a', 'no-qualifying-candidate');
    } finally { f.cleanup(); }
  });

  it('test 13: the agent switches between the precheck and the bootout; the post-bootout forecast names the new active account', async () => {
    const f = fixture([{ id: 'c1', pct: 10 }], { id: 'a0', pct: 20 });
    try {
      f.launchd.onBootout = () => withStore(f, (store) => store.setActiveLogin('anthropic', 'c1', 'fixture', f.launchd.wall));
      const begun = await begin(f);
      assert.equal(begun.code, 0, f.stderr.join('\n'));
      assert.deepEqual(begun.json.failover, { from: 'c1', to: 'a0', injectionsMax: 3 });
    } finally { f.cleanup(); }
  });

  it('a switch holding the Claude switch lock when drill-begin reaches it lands first; the forecast under the lock names its account', async () => {
    const f = fixture([{ id: 'c1', pct: 10 }], { id: 'a0', pct: 20 });
    try {
      let reached!: () => void;
      const lockReached = new Promise<void>((resolve) => { reached = resolve; });
      let holding!: () => void;
      const held = new Promise<void>((resolve) => { holding = resolve; });
      const switching = withClaudeSwitchLock(async () => {
        holding();
        await lockReached;
        withStore(f, (store) => store.setActiveLogin('anthropic', 'c1', 'fixture', f.launchd.wall));
      }, { home: f.ctx.home });
      await held;
      const withSwitchLock: typeof withClaudeSwitchLock = (fn, options) => {
        reached();
        return withClaudeSwitchLock(fn, options);
      };
      f.stdout.length = 0;
      const code = await runAutoCommand(['drill-begin', '--json'], f.ctx, Object.assign(f.deps(), { withSwitchLock }));
      await switching;
      assert.equal(code, 0, f.stderr.join('\n'));
      assert.deepEqual(JSON.parse(f.stdout.at(-1)!).failover, { from: 'c1', to: 'a0', injectionsMax: 3 });
    } finally { f.cleanup(); }
  });

  it('test 13: a refusal after the bootout goes through recovery with one bootstrap', async () => {
    const f = fixture();
    try {
      f.launchd.onBootout = () => sql(f.dbPath, "UPDATE claude_slots SET dead = 1 WHERE account_id = 'c1'");
      const begun = await begin(f);
      assert.equal(begun.code, 3, f.stderr.join('\n'));
      assert.equal(begun.json.code, 'drill-failover-not-ready');
      assert.equal(begun.json.step, 'a');
      assert.equal(begun.json.reason, 'no-candidates');
      assert.equal(begun.json.agent.state, 'ready');
      assert.equal(f.launchd.calls.filter((call) => call === 'bootstrap').length, 1);
      assert.equal(drillBeganAt(f), null);
    } finally { f.cleanup(); }
  });

  it('test 15: after a done drill, --check still forecasts; drill-begin still refuses drill-already-done', async () => {
    const f = fixture();
    try {
      sql(f.dbPath, 'UPDATE lifecycle SET drill_done_at = ?', WALL0 - MINUTE);
      const checked = await check(f);
      assert.equal(checked.code, 0);
      assert.deepEqual(checked.json, { ok: true, drillAlreadyDone: true, failover: { from: 'a0', to: 'c1', injectionsMax: 3 } });
      const begun = await begin(f);
      assert.equal(begun.code, 3);
      assert.deepEqual(begun.json, { ok: false, code: 'drill-already-done' });
      assert.deepEqual(f.launchd.calls, []);
    } finally { f.cleanup(); }
  });

  it('test 16: a target or rollback slot whose config has account_id but no accountUuid fails the switch\'s own check', async () => {
    const importedShape = oauthConfig('c1', 'account_id');
    assert.equal(targetOauthAccount(importedShape, 'c1'), null);
    const peer = fixture([{ id: 'c1', pct: 10, config: importedShape }]);
    try { await assertRefused(peer, 'a', 'target-invalid'); } finally { peer.cleanup(); }
    const rollback = fixture([{ id: 'c1', pct: 10 }], { id: 'a0', pct: 20, config: oauthConfig('a0', 'account_id') });
    try { await assertRefused(rollback, 'b', 'rollback-target-unusable'); } finally { rollback.cleanup(); }
  });

  it('a target that changes within the 120 s margin refuses target-changes, as the injected ticks could switch to either', async () => {
    const f = fixture([{ id: 'c1', pct: 5, resetInMs: MINUTE }, { id: 'c2', pct: 40 }]);
    try { await assertRefused(f, 'a', 'target-changes'); } finally { f.cleanup(); }
  });

  it('--check with no store refuses no-store and creates nothing', async () => {
    const f = fixture();
    try {
      rmSync(f.dbPath);
      const checked = await check(f, false);
      assert.equal(checked.code, 3);
      assert.deepEqual(checked.json, { ok: false, code: 'no-store' });
      assert.equal(existsSync(f.dbPath), false);
    } finally { f.cleanup(); }
  });

  it('a usage error names --check', async () => {
    const f = fixture();
    try {
      assert.equal(await runAutoCommand(['drill-begin', '--check', '--bogus'], f.ctx, f.deps()), 2);
      assert.deepEqual(f.stderr, ['usage: qlb auto drill-begin [--check] [--json]']);
    } finally { f.cleanup(); }
  });
});

/** The store file as the OS sees it: permission bits, journal mode, schema version and every byte. */
function storeState(dbPath: string): { mode: number; journal: string; version: number; bytes: string; wal: boolean } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let journal: string;
  let version: number;
  try {
    journal = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally { db.close(); }
  return { mode: statSync(dbPath).mode & 0o777, journal, version, bytes: readFileSync(dbPath).toString('base64'), wal: existsSync(`${dbPath}-wal`) };
}

/** Leave the fixture store in rollback-journal mode with group-readable bits, as an older release could. */
function asOlderStore(f: Fixture): void {
  const db = new DatabaseSync(f.dbPath);
  try { db.exec('PRAGMA journal_mode = DELETE'); } finally { db.close(); }
  chmodSync(f.dbPath, 0o644);
}

/** One injected tick whose real poll of a due peer gets `peerStatus` from Anthropic. */
async function injectedTickWithPeerStatus(f: Fixture, store: Store, nowMs: number, peerStatus: number): Promise<{ kind: string; reason: string }> {
  const slots = { ...f.slots(store), readSlot: async () => ({ credential: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-token', expiresAt: nowMs + DAY } }) }) } as unknown as ClaudeSlots;
  await pollAnthropic({
    store, slots, now: () => Math.floor(nowMs / 1000), models: ['all'], injectUsage5xx: true,
    fetchActiveDeps: { live: {} }, resyncDeps: {}, consumeDeps: {}, getUsage: async () => ({ status: peerStatus, body: '' }),
  } as unknown as AnthropicPollDeps);
  const tick = await anthropicTick({
    store, slots, now: () => nowMs, models: ['all'], activeUsageUnknown: true, injected: true,
    makeSwitchDeps: async () => ({}) as never,
    switchClaude: async (_deps, input) => ({ outcome: 'ok', to: input.to }) as ClaudeSwitchResult,
  });
  const decision = tick.decision;
  return { kind: decision.kind, reason: decision.kind === 'parked' ? 'parked' : decision.reason };
}

describe('qlb auto drill-begin --check and forecast hardening (SAN-320)', () => {
  it('--check on a rollback-journal, 0644 store leaves its mode, journal mode, schema version and bytes unchanged', async () => {
    const f = fixture();
    try {
      asOlderStore(f);
      const before = storeState(f.dbPath);
      assert.deepEqual({ mode: before.mode, journal: before.journal }, { mode: 0o644, journal: 'delete' });
      const checked = await check(f, false);
      assert.equal(checked.code, 0, JSON.stringify(checked.json));
      assert.deepEqual(storeState(f.dbPath), before);
    } finally { f.cleanup(); }
  });

  it('--check on a store that needs a migration refuses schema-migration-required and leaves it unchanged', async () => {
    const f = fixture();
    try {
      const db = new DatabaseSync(f.dbPath);
      try { db.exec(`PRAGMA user_version = ${storeState(f.dbPath).version - 1}`); } finally { db.close(); }
      asOlderStore(f);
      const before = storeState(f.dbPath);
      const checked = await check(f, false);
      assert.deepEqual({ code: checked.code, json: checked.json }, { code: 3, json: { ok: false, code: 'schema-migration-required' } });
      assert.deepEqual(storeState(f.dbPath), before);
    } finally { f.cleanup(); }
  });

  it('a drill-begin refused by its precheck removes the drill.lock it created', async () => {
    const f = fixture([{ id: 'c1' }]);
    try {
      const code = await runAutoCommand(['drill-begin', '--json'], f.ctx, { ...f.deps(), acquireFlock: productionTryAcquireLock });
      assert.equal(code, 3);
      assert.equal(JSON.parse(f.stdout.at(-1)!).reason, 'no-comparison');
      assert.equal(existsSync(drillLockPath(f.ctx.home)), false);
    } finally { f.cleanup(); }
  });

  it('a drill-begin refused after the bootout removes the drill.lock it created', async () => {
    const f = fixture();
    try {
      f.launchd.onBootout = () => sql(f.dbPath, "UPDATE claude_slots SET dead = 1 WHERE account_id = 'c1'");
      const code = await runAutoCommand(['drill-begin', '--json'], f.ctx, { ...f.deps(), acquireFlock: productionTryAcquireLock });
      assert.equal(code, 3, f.stderr.join('\n'));
      assert.equal(JSON.parse(f.stdout.at(-1)!).reason, 'no-candidates');
      assert.equal(existsSync(drillLockPath(f.ctx.home)), false);
    } finally { f.cleanup(); }
  });

  it('a refused drill-begin keeps a drill.lock that existed before it ran', async () => {
    const f = fixture([{ id: 'c1' }]);
    try {
      mkdirSync(dirname(drillLockPath(f.ctx.home)), { recursive: true });
      writeFileSync(drillLockPath(f.ctx.home), '');
      const code = await runAutoCommand(['drill-begin', '--json'], f.ctx, { ...f.deps(), acquireFlock: productionTryAcquireLock });
      assert.equal(code, 3);
      assert.equal(existsSync(drillLockPath(f.ctx.home)), true);
    } finally { f.cleanup(); }
  });

  it('a refused drill-begin keeps the drill.lock it created when its lease cannot confirm it still holds it', async () => {
    const f = fixture([{ id: 'c1' }]);
    try {
      const acquireFlock = async (path: string) => {
        writeFileSync(path, '');
        return Object.assign(async () => {}, { confirmHeld: async () => undefined });
      };
      const code = await runAutoCommand(['drill-begin', '--json'], f.ctx, { ...f.deps(), acquireFlock });
      assert.equal(code, 3);
      assert.equal(existsSync(drillLockPath(f.ctx.home)), true);
    } finally { f.cleanup(); }
  });

  it('a target that holds at both ends of the window but changes inside it refuses target-changes', async () => {
    const f = fixture([{ id: 'c1' }, { id: 'c2', pct: 30 }]);
    try {
      withStore(f, (store) => {
        for (const [label, usedPct, resetIn] of [['5h', 60, 30 * SECOND], ['7d', 10, 90 * SECOND]] as const) {
          store.upsertSnapshot('c1', label, { usedPct, fetchedAt: WALL0 - MINUTE, source: 'provider-poll', confidence: 'authoritative', resetAt: WALL0 + resetIn });
        }
      });
      await assertRefused(f, 'a', 'target-changes');
    } finally { f.cleanup(); }
  });

  it('under consume-first, a target that changes between two weekly resets inside one second refuses target-changes', async () => {
    const f = fixture([{ id: 'c1', pct: 10 }, { id: 'c2', pct: 20 }]);
    try {
      // Weekly resets 100 ms and 200 ms into a second 30 s ahead: c1 ranks first before both and after both, c2 between.
      const second = Math.ceil(WALL0 / SECOND) * SECOND + 30 * SECOND;
      sql(f.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?)', 'autoswitch.strategy', 'consume-first');
      withStore(f, (store) => {
        for (const [id, resetAt] of [['c1', second + 100], ['c2', second + 200]] as const) {
          store.upsertSnapshot(id, '7d', { usedPct: 30, fetchedAt: WALL0 - MINUTE, source: 'provider-poll', confidence: 'authoritative', resetAt });
        }
      });
      await assertRefused(f, 'a', 'target-changes');
    } finally { f.cleanup(); }
  });

  it('the only fresh peer is due, so a real injected tick polls it: a 500 there leaves no-comparison, and the forecast refuses', async () => {
    const onlyPeerDue = (): Fixture => {
      const f = fixture([{ id: 'c1', pct: 10 }]);
      withStore(f, (store) => store.writeUsagePollPlans('anthropic', { c1: { nextDueAt: Math.floor(WALL0 / 1000) - 1, pollIntervalS: 600 } }));
      return f;
    };
    const ticked = onlyPeerDue();
    try {
      await withStoreAsync(ticked, async (store) => {
        const results = [];
        for (let i = 0; i < 3; i += 1) results.push(await injectedTickWithPeerStatus(ticked, store, WALL0 + i * SECOND, 500));
        assert.deepEqual(results[2], { kind: 'stay', reason: 'no-comparison' });
      });
    } finally { ticked.cleanup(); }
    const f = onlyPeerDue();
    try { await assertRefused(f, 'a', 'no-comparison'); } finally { f.cleanup(); }
  });

  it('a due peer that is not the target does not change the forecast', async () => {
    const f = fixture([{ id: 'c1', pct: 10 }, { id: 'c2', pct: 40 }]);
    try {
      const nowS = Math.floor(WALL0 / 1000);
      withStore(f, (store) => store.writeUsagePollPlans('anthropic', { c2: { nextDueAt: nowS - 1, pollIntervalS: 600 } }));
      const checked = await check(f);
      assert.equal(checked.code, 0, JSON.stringify(checked.json));
      assert.deepEqual(checked.json.failover, { from: 'a0', to: 'c1', injectionsMax: 3 });
    } finally { f.cleanup(); }
  });
});
