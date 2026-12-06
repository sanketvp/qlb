import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, mock } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { runAuto } from '../src/auto';
import { agentTickValue, drillLockPath, type LaunchctlExec } from '../src/auto-agent-control';
import { anthropicBreakerRowsDrill, anthropicTick } from '../src/auto/anthropic';
import { withClaudeSwitchLock } from '../src/cc-locks';
import type { ClaudeSlots } from '../src/cc-slots';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import lifecycleCommand, { createLifecycleCommand } from '../src/commands/lifecycle';
import { defaultConfig } from '../src/config';
import { RETIREMENT_IN_PROGRESS, abortDrill, beginCutover, markDrillBegan, markDrillDone, phase, transition } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';
import { FAIL_STEP_8_STEPS, recordDrillFacts as recordBoundDrillFacts, recordUndoMarker } from '../test-support/drill-facts';
import { freshDrillReadings, seedDrillFailoverReady } from '../test-support/drill-failover';
import { recordSqliteContention } from '../test-support/sqlite-contention';
import { switchLockDir, takeOverSwitchLock } from '../test-support/switch-lock-takeover';
import { recordTimerWaits } from '../test-support/timer-waits';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const WALL0 = Date.now();
const UID = process.getuid?.() ?? 0;
const FIRST_PID = 4242;
const LABEL = 'com.modus.qlb-auto';

type Json = Record<string, any>;

function upsertConfig(dbPath: string, key: string, value: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  } finally { db.close(); }
}

function readConfigValue(dbPath: string, key: string): string | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  } finally { db.close(); }
}

function sql(dbPath: string, statement: string, ...values: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(statement).run(...values);
  } finally { db.close(); }
}

class Machine {
  wall = WALL0;
  mono = 0;
  loaded = true;
  pid: number | null = FIRST_PID;
  nextPid = 5001;
  seq = 1;
  healthy = true;
  usesLock = true;
  holdsLock = true;
  blocked = false;
  spawnedAt = 0;
  nextTickAt = 30 * SECOND;
  lockFreeAt: number | null = null;
  exitHoldsLockMs = 0;
  bootout: 'unload' | 'timeout' | 'stays-loaded' = 'unload';
  timeoutKillsAgent = true;
  bootstrapLoads = true;
  printFails = false;
  oneShot = false;
  bootstrapAt: number | null = null;
  bootoutAt: number | null = null;
  readonly calls: string[] = [];
  readonly events: string[] = [];
  readonly lockPaths: string[] = [];
  readonly locks = new Set<string>();
  onBootout: () => void = () => {};
  onBootstrap: () => void = () => {};
  onLock: (name: string) => Promise<void> | void = () => {};

  constructor(readonly home: string, readonly dbPath: string) {
    this.locks.add(this.autoLock);
    upsertConfig(dbPath, 'auto.agentTick', agentTickValue(FIRST_PID, 1, WALL0 - 30 * SECOND));
  }

  get autoLock(): string { return join(this.home, '.qlb', 'locks', 'auto.lock'); }
  get drillLock(): string { return join(this.home, '.qlb', 'locks', 'drill.lock'); }
  count(verb: string): number { return this.calls.filter((call) => call === verb).length; }

  exec: LaunchctlExec = (file, args) => {
    assert.equal(file, '/bin/launchctl');
    const verb = args[0]!;
    this.calls.push(verb);
    this.events.push(verb);
    if (verb === 'print') {
      assert.deepEqual(args, ['print', `gui/${UID}/${LABEL}`]);
      if (this.printFails) throw Object.assign(new Error('launchctl print failed'), { status: 1 });
      if (!this.loaded) throw Object.assign(new Error('Could not find service'), { status: 113 });
      return `gui/${UID}/${LABEL} = {\n\tactive count = 1\n${this.pid === null ? '' : `\tpid = ${this.pid}\n`}\tstate = running\n}\n`;
    }
    if (verb === 'bootout') {
      assert.deepEqual(args, ['bootout', `gui/${UID}/${LABEL}`]);
      this.bootoutAt = this.mono;
      this.onBootout();
      if (this.bootout === 'unload' || (this.bootout === 'timeout' && this.timeoutKillsAgent)) this.unload();
      if (this.bootout === 'timeout') throw Object.assign(new Error('launchctl timed out'), { code: 'ETIMEDOUT' });
      return '';
    }
    if (verb === 'bootstrap') {
      assert.deepEqual(args, ['bootstrap', `gui/${UID}`, join(this.home, 'Library', 'LaunchAgents', `${LABEL}.plist`)]);
      this.bootstrapAt = this.mono;
      this.onBootstrap();
      if (this.loaded) throw Object.assign(new Error('Bootstrap failed: 5: Input/output error'), { status: 5 });
      if (this.bootstrapLoads) this.spawn();
      return '';
    }
    throw new Error(`unexpected launchctl ${verb}`);
  };

  acquireFlock = async (path: string) => {
    const name = basename(path);
    this.lockPaths.push(path);
    await this.onLock(name);
    if (this.locks.has(path)) {
      this.events.push(`busy ${name}`);
      return null;
    }
    this.locks.add(path);
    this.events.push(`acquire ${name}`);
    return Object.assign(async () => {
      this.locks.delete(path);
      this.events.push(`release ${name}`);
    }, {});
  };

  sleep = async (ms: number): Promise<void> => {
    this.mono += ms;
    this.wall += ms;
    if (this.mono > 30 * MINUTE) throw new Error('fake clock ran past 30 minutes');
    this.step();
  };

  unload(): void {
    this.loaded = false;
    this.pid = null;
    this.blocked = false;
    this.nextTickAt = Number.POSITIVE_INFINITY;
    if (!this.holdsLock) return;
    this.holdsLock = false;
    if (this.exitHoldsLockMs > 0) this.lockFreeAt = this.mono + this.exitHoldsLockMs;
    else this.locks.delete(this.autoLock);
  }

  spawn(): void {
    this.loaded = true;
    this.pid = this.nextPid++;
    this.seq = 0;
    this.spawnedAt = this.mono;
    this.blocked = this.usesLock && this.locks.has(this.autoLock);
    if (this.usesLock && !this.blocked) {
      this.locks.add(this.autoLock);
      this.holdsLock = true;
    }
    this.nextTickAt = this.mono + SECOND;
  }

  step(): void {
    if (this.lockFreeAt !== null && this.mono >= this.lockFreeAt) {
      this.locks.delete(this.autoLock);
      this.lockFreeAt = null;
    }
    if (this.oneShot) upsertConfig(this.dbPath, 'auto.heartbeatAt', String(this.wall));
    if (!this.loaded || this.pid === null) return;
    if (this.blocked) {
      if (this.mono - this.spawnedAt >= MINUTE) this.spawn();
      return;
    }
    if (!this.healthy || this.mono < this.nextTickAt) return;
    this.seq += 1;
    upsertConfig(this.dbPath, 'auto.agentTick', agentTickValue(this.pid, this.seq, this.wall));
    this.nextTickAt = this.mono + MINUTE;
  }
}

interface Fixture {
  root: string;
  home: string;
  dbPath: string;
  machine: Machine;
  ctx: CommandContext;
  stdout: string[];
  stderr: string[];
  deps(): AutoCommandDeps;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-drill-recovery-'));
  const home = join(root, 'home');
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  try {
    beginCutover(store, WALL0 - 2 * DAY);
    assert.equal(transition(store, 'cutover', WALL0 - DAY).ok, true);
    // drill-begin forecasts the drill's failover (T2c), so every fixture starts with one that can happen.
    seedDrillFailoverReady(store, WALL0 - DAY);
  } finally { store.close(); }
  sql(config.dbPath, 'UPDATE lifecycle SET cutover_at = ?, window_end = ?', WALL0 - DAY, WALL0 + 6 * DAY);
  const machine = new Machine(home, config.dbPath);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home }, config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return {
    root, home, dbPath: config.dbPath, machine, ctx, stdout, stderr,
    deps: () => ({
      runAuto: async () => { throw new Error('runAuto is not used by drill commands'); },
      exec: machine.exec, acquireFlock: machine.acquireFlock,
      now: () => machine.wall, monotonicNow: () => machine.mono, sleep: machine.sleep,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Fresh peer readings, as the agent's polls would leave them, so the failover forecast passes. */
function freshen(f: Fixture): void {
  const store = openStore(f.dbPath);
  try { freshDrillReadings(store, f.machine.wall); } finally { store.close(); }
}

const begin = (f: Fixture): Promise<number> => {
  freshen(f);
  return runAutoCommand(['drill-begin', '--json'], f.ctx, f.deps());
};
const abort = (f: Fixture, note = 'rehearsal'): Promise<number> => runAutoCommand(['drill-abort', '--note', note, '--json'], f.ctx, f.deps());
/**
 * `qlb auto resume anthropic` at the machine's wall clock. Resume stamps `lastResumeAt` from `Date.now()`, not the
 * injected clock, and the breaker counts only failovers after it; on the real clock a slow run moves it past failovers
 * the fixture records at `machine.wall`.
 */
const resume = async (f: Fixture): Promise<number> => {
  const wall = mock.method(Date, 'now', () => f.machine.wall);
  try { return await runAutoCommand(['resume', 'anthropic', '--json'], f.ctx, f.deps()); } finally { wall.mock.restore(); }
};
const done = (f: Fixture): Promise<number> => runExecutingCommand({
  command: createLifecycleCommand({
    exec: f.machine.exec, acquireFlock: f.machine.acquireFlock,
    now: () => f.machine.wall, monotonicNow: () => f.machine.mono, sleep: f.machine.sleep,
  }),
  args: ['drill-done', '--json'],
}, f.ctx);

function lastJson(f: Fixture): Json {
  const line = f.stdout.at(-1);
  assert.ok(line, `no stdout; stderr: ${f.stderr.join('\n')}`);
  return JSON.parse(line) as Json;
}

function row(f: Fixture) {
  const store = openStore(f.dbPath);
  try { return phase(store); } finally { store.close(); }
}

function config(f: Fixture, key: string): string | null {
  return readConfigValue(f.dbPath, key);
}

function attempts(f: Fixture): Json[] {
  const raw = config(f, 'drill.attempts');
  return raw === null ? [] : JSON.parse(raw) as Json[];
}

function recordDrillFacts(f: Fixture, ts: number): void {
  const store = openStore(f.dbPath);
  try { recordBoundDrillFacts(store, ts); } finally { store.close(); }
}

async function begun(f: Fixture): Promise<void> {
  assert.equal(await begin(f), 0, f.stderr.join('\n'));
  assert.equal(f.machine.loaded, false);
  f.stdout.length = 0;
}

const fresh = fixture;

/**
 * drill-begin refuses while a suspension is in force (T2c: the drill's failover could not happen), so a test of how the
 * drill's end treats one records it after the begin, as drill-begin captures it.
 */
function suspendedAtBegin(store: Store, value: string): void {
  store.setConfig('auto.anthropic.suspendedUntil', value);
  store.setConfig('drill.preSuspendedUntil', JSON.stringify(value));
}

function assertDrillLockHeldThroughObservation(f: Fixture): void {
  const events = f.machine.events;
  const released = events.lastIndexOf('release drill.lock');
  assert.ok(events.lastIndexOf('acquire drill.lock') < events.lastIndexOf('bootstrap'), events.join(','));
  assert.ok(released > events.lastIndexOf('bootstrap') && released > events.lastIndexOf('print'), events.join(','));
}

function resetCalls(f: Fixture): void {
  f.machine.calls.length = 0;
  f.machine.events.length = 0;
  f.stdout.length = 0;
  f.stderr.length = 0;
}

/** The fixture's two slots, `active` and `next`, as a decision reads them. */
function seedAccounts(store: Store, at: number): ClaudeSlots {
  store.setActiveLogin('anthropic', 'active', 'fixture', at - DAY);
  return { listSlots: () => [{ accountId: 'active', dead: false }, { accountId: 'next', dead: false }] } as unknown as ClaudeSlots;
}

function realFailover(store: Store, at: number): void {
  store.recordSwitch({ ts: at, provider: 'anthropic', fromAccount: 'active', toAccount: 'next', trigger: 'failover', outcome: 'ok', injected: false, committedAt: at });
}

/** One dry tick whose active reading is unknown for the third time in a row, so it decides a failover unless the breaker holds. */
async function breakerHolds(store: Store, slots: ClaudeSlots, now: number): Promise<boolean> {
  freshDrillReadings(store, now);
  store.setConfig('auto.anthropic.unhealthyTicks', '2');
  store.setConfig('auto.anthropic.healthAccount', 'active');
  store.setConfig('auto.anthropic.healthTickAt', String(now));
  const tick = await anthropicTick({ store, slots, now: () => now, dryRun: true, activeUsageUnknown: true });
  return tick.decision.kind === 'stay' && (tick.decision as { reason: string }).reason === 'breaker';
}

/**
 * `qlb auto --once --inject breaker-rows anthropic` on `store`. With `pause`, it waits just before the drill decides and
 * writes, holding an auto.lock lease of its own so the agent a concurrent drill command bootstraps can still tick.
 */
function injectBreakerRows(f: Fixture, store: Store, slots: ClaudeSlots, options: { pause?: () => Promise<void>; ctx?: CommandContext } = {}): Promise<number> {
  const base = options.ctx ?? f.ctx;
  return runAutoCommand(['--once', '--json', '--inject', 'breaker-rows', 'anthropic'], { ...base, env: { ...base.env, QLB_FAULT_INJECTION: '1' } }, {
    ...f.deps(),
    ...(options.pause === undefined ? {} : { acquireFlock: async () => Object.assign(async () => {}, {}) }),
    runAuto: (runOptions, dependencies) => runAuto(runOptions, {
      ...dependencies, listCswapProcesses: () => [],
      makeLiveBinding: () => ({
        store, close: () => {}, reconcile: async () => {}, poll: async () => [],
        tick: async () => { throw new Error('the breaker drill never ticks'); },
        breakerRowsDrill: async (drillAdmittedUnder) => {
          await options.pause?.();
          return anthropicBreakerRowsDrill({ store, slots, now: () => f.machine.wall, drillAdmittedUnder });
        },
      }),
    }),
  });
}

/** Three genuine failovers just before `now`, then a live tick whose third unknown reading trips the breaker. */
async function tripGenuineSuspension(store: Store, slots: ClaudeSlots, now: number): Promise<string | null> {
  for (const offset of [3, 2, 1]) realFailover(store, now - offset);
  freshDrillReadings(store, now);
  store.setConfig('auto.anthropic.unhealthyTicks', '2');
  store.setConfig('auto.anthropic.healthAccount', 'active');
  store.setConfig('auto.anthropic.healthTickAt', String(now));
  const tripped = await anthropicTick({ store, slots, now: () => now, activeUsageUnknown: true });
  assert.equal((tripped.decision as { reason: string }).reason, 'breaker');
  return suspension(store);
}

function suspension(store: Store): string | null {
  const value = store.getConfig('auto.anthropic.suspendedUntil');
  return value === '' ? null : value;
}

describe('T2b drill commands end in an observed agent state', () => {
  it('drill-begin boots out with the exact argv, marks the drill with the service unloaded, and never bootstraps', async () => {
    const f = fresh();
    const options: unknown[] = [];
    const exec = f.machine.exec;
    f.machine.exec = (file, args, opts) => { options.push(opts); return exec(file, args, opts); };
    try {
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, { ...f.deps(), exec: f.machine.exec }), 0);
      assert.deepEqual(f.machine.calls, ['bootout', 'print']);
      for (const opts of options) assert.deepEqual(opts, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
      assert.equal(lastJson(f).drillBeganAt, WALL0);
      assert.equal(row(f).drillBeganAt, WALL0);
      assert.deepEqual(f.machine.lockPaths, [drillLockPath(f.home), f.machine.autoLock]);
      assert.equal(drillLockPath(f.home), join(f.home, '.qlb', 'locks', 'drill.lock'));
      assert.deepEqual(f.machine.events.filter((event) => event.endsWith('.lock')), [
        'acquire drill.lock', 'acquire auto.lock', 'release auto.lock', 'release drill.lock',
      ]);
    } finally { f.cleanup(); }
  });

  it('test 1: an auto lock held past 60 s settles until it frees, bootstraps once, and refuses auto-lock-still-held with the agent ready', async () => {
    const f = fresh();
    f.machine.exitHoldsLockMs = 65 * SECOND;
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'auto-lock-still-held');
      assert.equal(out.agent.state, 'ready');
      assert.equal(out.agent.pid, 5001);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.ok(f.machine.bootstrapAt! - f.machine.bootoutAt! >= 65 * SECOND, `bootstrap at ${f.machine.bootstrapAt}`);
      assert.ok(f.machine.bootstrapAt! - f.machine.bootoutAt! < 75 * SECOND);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 1b: a throwing auto.lock probe counts as held, and recovery still bootstraps after 75 s', async () => {
    const f = fresh();
    const acquire = f.machine.acquireFlock;
    try {
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, {
        ...f.deps(),
        acquireFlock: async (path) => {
          if (basename(path) === 'auto.lock') throw new Error('flock helper failed');
          return acquire(path);
        },
      }), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'auto-lock-still-held');
      assert.equal(out.agent.state, 'ready');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.ok(f.machine.bootstrapAt! - f.machine.bootoutAt! >= 75 * SECOND);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 2: a bootout that times out exits 3 bootout-timeout after one bootstrap', async () => {
    const f = fresh();
    f.machine.bootout = 'timeout';
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'bootout-timeout');
      assert.equal(out.agent.state, 'ready');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 2b: a launchctl spawn failure (ENOENT) on bootout still recovers and names the agent state', async () => {
    const f = fresh();
    f.machine.onBootout = () => { throw Object.assign(new Error('launchctl unavailable'), { code: 'ENOENT' }); };
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'ENOENT');
      assert.equal(out.agent.state, 'ready');
      assert.equal(out.agent.pid, FIRST_PID);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 3: markDrillBegan refused after the bootout bootstraps once', async () => {
    const f = fresh();
    f.machine.onBootout = () => sql(f.dbPath, 'UPDATE lifecycle SET drill_done_at = ?', WALL0);
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'drill-already-done');
      assert.equal(out.agent.state, 'ready');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
      assertDrillLockHeldThroughObservation(f);
    } finally { f.cleanup(); }
  });

  it('test 4: drill-begin with drill_done_at set refuses drill-already-done before any launchctl call', async () => {
    const f = fresh();
    sql(f.dbPath, 'UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ?', WALL0 - 10, WALL0 - 5);
    try {
      assert.equal(await begin(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'drill-already-done' });
      assert.deepEqual(f.machine.calls, []);
      assert.equal(row(f).drillBeganAt, WALL0 - 10);
      assert.equal(row(f).drillDoneAt, WALL0 - 5);
      assert.equal(config(f, 'drill.preSuspendedUntil'), null);
    } finally { f.cleanup(); }
  });

  it('T4b: an invalid window history refuses drill-begin and --check with window-state-invalid before any launchctl call', async () => {
    const f = fresh();
    upsertConfig(f.dbPath, 'cutover.remeasures', '[');
    try {
      assert.equal(await begin(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'window-state-invalid' });
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--check', '--json'], f.ctx, f.deps()), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'window-state-invalid' });
      assert.deepEqual(f.machine.calls, []);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 5: after a crash past the bootout, drill-abort with no active drill bootstraps once and exits 0 aborted:false', async () => {
    const f = fresh();
    f.machine.unload();
    try {
      assert.equal(await abort(f), 0, f.stderr.join('\n'));
      const out = lastJson(f);
      assert.equal(out.ok, true);
      assert.equal(out.aborted, false);
      assert.equal(out.agent.state, 'ready');
      assert.equal(out.agent.pid, 5001);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.deepEqual(attempts(f), []);
    } finally { f.cleanup(); }
  });

  const inForce = String(WALL0 + 3 * 60 * MINUTE);
  for (const [label, before, after] of [
    ['absent', null, null], ['empty', '', null], ['expired', '1700000000000', null], ['in force', inForce, inForce],
    ['non-numeric, which qlb switch reads as breaker-open', 'corrupt', 'corrupt'],
  ] as const) {
    it(`test 6: abort removes the suspension the drill's breaker injection tripped and puts back only a pre-drill suspension still in force (${label})`, async () => {
      const f = fresh();
      const store = openStore(f.dbPath);
      try {
        const slots = seedAccounts(store, WALL0);
        if (before !== null && before !== inForce) store.setConfig('auto.anthropic.suspendedUntil', before);
        await begun(f);
        if (before === inForce) suspendedAtBegin(store, inForce);
        freshDrillReadings(store, f.machine.wall);
        assert.equal(await injectBreakerRows(f, store, slots), 0, f.stderr.join('\n'));
        assert.ok(Number(suspension(store)) > f.machine.wall);
        assert.equal(await abort(f), 0, f.stderr.join('\n'));
        assert.equal(lastJson(f).aborted, true);
        assert.equal(suspension(store), after);
        assert.equal(row(f).drillBeganAt, null);
        const [attempt] = attempts(f);
        assert.deepEqual({ ...attempt, endedAt: undefined }, {
          lifecycleId: row(f).id, generation: 0, beganAt: WALL0, endedAt: undefined, outcome: 'aborted', note: 'rehearsal', factsPresent: ['breaker-rows'],
        });
        assert.ok(typeof attempt!.endedAt === 'number' && attempt!.endedAt >= WALL0);
      } finally {
        store.close();
        f.cleanup();
      }
    });
  }

  it('test 7: a second abort exits 0 aborted:false and leaves drill.attempts unchanged', async () => {
    const f = fresh();
    try {
      await begun(f);
      assert.equal(await abort(f, 'first'), 0);
      assert.equal(lastJson(f).aborted, true);
      const history = config(f, 'drill.attempts');
      assert.equal(JSON.parse(history!).length, 1);
      assert.equal(await abort(f, 'second'), 0);
      assert.equal(lastJson(f).aborted, false);
      assert.equal(lastJson(f).agent.state, 'ready');
      assert.equal(config(f, 'drill.attempts'), history);
    } finally { f.cleanup(); }
  });

  it('test 8: with no tick from the service pid, drill-abort and drill-done each exit 1 agent-not-ready; drill-done still reports drillDoneAt', async () => {
    const f = fresh();
    f.machine.healthy = false;
    try {
      assert.equal(await abort(f), 1);
      assert.equal(lastJson(f).code, 'agent-not-ready');
      assert.equal(lastJson(f).agent.state, 'loaded-unconfirmed');
      assert.equal(lastJson(f).agent.pid, FIRST_PID);
      assertDrillLockHeldThroughObservation(f);

      await begun(f);
      recordDrillFacts(f, f.machine.wall);
      assert.equal(await done(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'agent-not-ready');
      assert.equal(out.agent.state, 'loaded-unconfirmed');
      assert.equal(typeof out.row.drillDoneAt, 'number');
      assert.equal(row(f).drillDoneAt, out.row.drillDoneAt);
      assertDrillLockHeldThroughObservation(f);
    } finally { f.cleanup(); }
  });

  it('test 9: drill-done records a done attempt and bootstraps once, on a file-backed store, without waiting on a lock or a timer', async () => {
    const f = fresh();
    try {
      await begun(f);
      recordDrillFacts(f, f.machine.wall);
      resetCalls(f);
      // A second connection inside drill-done's write transaction (N11) sits out busy_timeout and ends in SQLITE_BUSY.
      // The recorders see that only in this process; the ceiling catches a child process's 5 s wait, and sits above
      // the 2.6 s drill-done takes under full-suite load.
      const contention = recordSqliteContention();
      const waits = recordTimerWaits();
      const started = performance.now();
      let exitCode: number;
      try { exitCode = await done(f); } finally { contention.restore(); waits.restore(); }
      const elapsedMs = performance.now() - started;
      assert.equal(exitCode, 0, f.stderr.join('\n'));
      assert.equal(contention.count(), 0, 'drill-done contended for the store lock');
      assert.equal(waits.waitedMs(), 0, 'drill-done waited on a real timer instead of the injected clock');
      assert.ok(elapsedMs < 4_000, `drill-done took ${Math.round(elapsedMs)} ms, as long as a 5 s busy_timeout wait`);
      const out = lastJson(f);
      assert.equal(out.ok, true);
      assert.equal(out.agent.state, 'ready');
      assert.equal(typeof out.row.drillDoneAt, 'number');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(f.machine.count('bootout'), 0);
      assert.deepEqual(attempts(f).map((attempt) => [attempt.outcome, attempt.factsPresent]), [
        ['done', ['usage-5xx', 'fail-step-8', 'breaker-rows', 'undo-dry-run']],
      ]);
      assert.doesNotMatch([...f.stdout, ...f.stderr].join('\n'), /database is locked/);
      assertDrillLockHeldThroughObservation(f);
    } finally { f.cleanup(); }
  });

  it('test 9c: drill-done with no active drill, after a done or an abort, refuses drill-not-active and makes no launchctl call', async () => {
    const f = fresh();
    try {
      await begun(f);
      recordDrillFacts(f, f.machine.wall);
      assert.equal(await done(f), 0, f.stderr.join('\n'));
      const doneAt = row(f).drillDoneAt;
      await f.machine.sleep(MINUTE);
      resetCalls(f);
      assert.equal(await done(f), 3);
      assert.equal(lastJson(f).code, 'drill-not-active');
      assert.deepEqual(f.machine.calls, []);
      assert.equal(row(f).drillDoneAt, doneAt);
      assert.deepEqual(attempts(f).map((attempt) => attempt.outcome), ['done']);

      const g = fresh();
      try {
        await begun(g);
        recordDrillFacts(g, g.machine.wall);
        assert.equal(await abort(g), 0, g.stderr.join('\n'));
        resetCalls(g);
        assert.equal(await done(g), 3);
        assert.equal(lastJson(g).code, 'drill-not-active');
        assert.deepEqual(g.machine.calls, []);
        assert.equal(row(g).drillDoneAt, null);
        assert.deepEqual(attempts(g).map((attempt) => attempt.outcome), ['aborted']);
      } finally { g.cleanup(); }
    } finally { f.cleanup(); }
  });

  it('test 9d: a store that cannot be opened, or a drill-done that throws, reports the agent as it stands and never bootstraps', async () => {
    const f = fresh();
    try {
      await begun(f);
      const unopenable = join(f.root, 'not-a-store');
      mkdirSync(unopenable);
      const ctx: CommandContext = { ...f.ctx, config: { ...f.ctx.config, dbPath: unopenable } };
      resetCalls(f);
      assert.equal(await runAutoCommand(['drill-abort', '--note', 'x', '--json'], ctx, f.deps()), 1);
      const aborted = lastJson(f);
      assert.equal(aborted.code, 'drill-abort-failed');
      assert.equal(typeof aborted.error, 'string');
      assert.equal(aborted.agent.state, 'probe-failed');
      const lifecycle = createLifecycleCommand({ exec: f.machine.exec, acquireFlock: f.machine.acquireFlock, now: () => f.machine.wall, monotonicNow: () => f.machine.mono, sleep: f.machine.sleep });
      assert.equal(await lifecycle.execute!(['drill-done', '--json'], ctx), 1);
      assert.equal(lastJson(f).code, 'drill-done-failed');
      assert.equal(lastJson(f).agent.state, 'probe-failed');
      assert.equal(f.machine.count('bootstrap'), 0);

      recordDrillFacts(f, f.machine.wall);
      sql(f.dbPath, "CREATE TRIGGER drill_done_fails BEFORE UPDATE OF drill_done_at ON lifecycle BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
      resetCalls(f);
      assert.equal(await lifecycle.execute!(['drill-done', '--json'], f.ctx), 1);
      const failed = lastJson(f);
      assert.equal(failed.code, 'drill-done-failed');
      assert.match(failed.error, /disk I\/O error/);
      assert.deepEqual(failed.agent, { state: 'unloaded' });
      assert.equal(f.machine.count('bootstrap'), 0);
      assert.equal(row(f).drillDoneAt, null);
      assert.equal(row(f).drillBeganAt, WALL0);
      assert.ok(!f.machine.locks.has(f.machine.drillLock));
    } finally { f.cleanup(); }
  });

  it('test 9b: drill-done refused drill-rows-missing makes no launchctl call', async () => {
    const f = fresh();
    try {
      await begun(f);
      resetCalls(f);
      assert.equal(await done(f), 3);
      assert.equal(lastJson(f).code, 'drill-rows-missing');
      assert.deepEqual(f.machine.calls, []);
      assert.equal(row(f).drillDoneAt, null);
    } finally { f.cleanup(); }
  });

  it('test 10: drill-done in test mode without an exec seam refuses exec-seam-required and writes nothing', async () => {
    const f = fresh();
    try {
      await begun(f);
      recordDrillFacts(f, f.machine.wall);
      resetCalls(f);
      assert.equal(await runExecutingCommand({ command: lifecycleCommand, args: ['drill-done', '--json'] }, f.ctx), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'exec-seam-required' });
      assert.equal(await runExecutingCommand({
        command: createLifecycleCommand({ acquireFlock: f.machine.acquireFlock }), args: ['drill-done'],
      }, f.ctx), 3);
      assert.deepEqual(f.stderr, ['lifecycle drill refused: exec-seam-required']);
      assert.equal(row(f).drillDoneAt, null);
      assert.deepEqual(f.machine.calls, []);
      assert.deepEqual(attempts(f), []);
    } finally { f.cleanup(); }
  });

  it('test 11: drill-abort without --note exits 2 with a usage line naming --note', async () => {
    const f = fresh();
    try {
      for (const args of [['drill-abort'], ['drill-abort', '--json'], ['drill-abort', '--note'], ['drill-abort', '--note', ''], ['drill-abort', '--note', 'x', '--bogus']]) {
        f.stderr.length = 0;
        assert.equal(await runAutoCommand(args, f.ctx, f.deps()), 2, args.join(' '));
        assert.match(f.stderr.join('\n'), /--note/);
      }
      assert.deepEqual(f.machine.calls, []);
      assert.deepEqual(f.machine.lockPaths, []);
    } finally { f.cleanup(); }
  });

  it('test 12: drill-abort in undoing exits 3 with no launchctl call', async () => {
    const f = fresh();
    const store = openStore(f.dbPath);
    try { assert.equal(transition(store, 'undoing', WALL0).ok, true); } finally { store.close(); }
    try {
      assert.equal(await abort(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'undo-in-progress' });
      assert.deepEqual(f.machine.calls, []);
    } finally { f.cleanup(); }
  });

  it('test 13: drill-abort of an active drill runs end to end on a file-backed store with no lock error', async () => {
    const f = fresh();
    try {
      await begun(f);
      assert.equal(await abort(f), 0);
      assert.deepEqual(Object.keys(lastJson(f)).sort(), ['aborted', 'agent', 'ok']);
      assert.doesNotMatch([...f.stdout, ...f.stderr].join('\n'), /database is locked|SQLITE_BUSY/);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 15: the old agent\'s last tick, written after the command starts and before the bootstrap, does not count', async () => {
    const f = fresh();
    f.machine.healthy = false;
    f.machine.onLock = (name) => {
      if (name === 'drill.lock') upsertConfig(f.dbPath, 'auto.agentTick', agentTickValue(FIRST_PID, 2, f.machine.wall));
    };
    try {
      assert.equal(await abort(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'agent-not-ready');
      assert.equal(out.agent.state, 'loaded-unconfirmed');
    } finally { f.cleanup(); }
  });

  it('test 16: drill-abort in test mode without a seam refuses before admission and leaves the active drill', async () => {
    const f = fresh();
    try {
      await begun(f);
      resetCalls(f);
      assert.equal(await runAutoCommand(['drill-abort', '--note', 'x', '--json'], f.ctx, { ...f.deps(), exec: undefined }), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'exec-seam-required' });
      assert.equal(row(f).drillBeganAt, WALL0);
      assert.deepEqual(attempts(f), []);
      assert.deepEqual(f.machine.calls, []);
    } finally { f.cleanup(); }
  });

  it('test 17: under the retirement fence each drill command exits 3 retirement-in-progress with no launchctl call', async () => {
    const f = fresh();
    sql(f.dbPath, 'UPDATE lifecycle SET note = ?', RETIREMENT_IN_PROGRESS);
    try {
      assert.equal(await begin(f), 3);
      assert.equal(lastJson(f).code, RETIREMENT_IN_PROGRESS);
      assert.equal(await abort(f), 3);
      assert.equal(lastJson(f).code, RETIREMENT_IN_PROGRESS);
      f.stderr.length = 0;
      assert.equal(await done(f), 3);
      assert.deepEqual(f.stderr, [`qlb lifecycle: refused: ${RETIREMENT_IN_PROGRESS}`]);
      const direct = createLifecycleCommand({ exec: f.machine.exec, acquireFlock: f.machine.acquireFlock });
      assert.equal(await direct.execute!(['drill-done', '--json'], f.ctx), 3);
      assert.equal(lastJson(f).code, RETIREMENT_IN_PROGRESS);
      assert.deepEqual(f.machine.calls, []);
    } finally { f.cleanup(); }
  });

  it('test 18: an agent holding auto.lock and ticking every 60 s satisfies drill-abort and drill-done, and bootout-timeout exits 3', async () => {
    const f = fresh();
    try {
      assert.equal(await abort(f), 0);
      const second = f.machine.mono;
      assert.equal(await abort(f), 0);
      assert.equal(lastJson(f).aborted, false);
      assert.equal(lastJson(f).agent.state, 'ready');
      assert.ok(f.machine.mono - second <= 62 * SECOND, `took ${f.machine.mono - second} ms`);

      const store = openStore(f.dbPath);
      try { assert.equal(markDrillBegan(store, f.machine.wall).ok, true); } finally { store.close(); }
      recordDrillFacts(f, f.machine.wall);
      assert.equal(await done(f), 0, f.stderr.join('\n'));
      assert.equal(lastJson(f).agent.state, 'ready');
    } finally { f.cleanup(); }

    const g = fresh();
    g.machine.bootout = 'timeout';
    g.machine.timeoutKillsAgent = false;
    try {
      assert.equal(await begin(g), 3);
      const out = lastJson(g);
      assert.equal(out.code, 'bootout-timeout');
      assert.equal(out.agent.state, 'ready');
      assert.equal(out.agent.pid, FIRST_PID);
      assert.ok(g.machine.bootstrapAt! - g.machine.bootoutAt! >= 75 * SECOND);
    } finally { g.cleanup(); }
  });

  it('test 19: a thrown mkdirSync after the bootout bootstraps once and exits 1 drill-begin-failed with the agent state', async () => {
    const f = fresh();
    f.machine.onBootout = () => {
      const locks = dirname(f.machine.autoLock);
      rmSync(locks, { recursive: true, force: true });
      writeFileSync(locks, '');
    };
    try {
      assert.equal(await begin(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'drill-begin-failed');
      assert.equal(out.agent.state, 'ready');
      assert.match(out.error, /EEXIST|ENOTDIR/);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 19b: a throw after the drill is marked never bootstraps over the active drill', async () => {
    const f = fresh();
    const ctx: CommandContext = { ...f.ctx, stdout: () => { throw new Error('stdout closed'); } };
    try {
      freshen(f);
      await assert.rejects(runAutoCommand(['drill-begin', '--json'], ctx, f.deps()), /stdout closed/);
      assert.equal(f.machine.count('bootstrap'), 0);
      assert.equal(row(f).drillBeganAt, WALL0);
      assert.ok(!f.machine.locks.has(f.machine.drillLock));
    } finally { f.cleanup(); }
  });

  it('test 20: markDrillBegan throwing SQLITE_BUSY bootstraps once and exits 1 drill-begin-failed', async () => {
    const f = fresh();
    let blocker: DatabaseSync | undefined;
    f.machine.onBootout = () => {
      blocker = new DatabaseSync(f.dbPath);
      blocker.exec('BEGIN IMMEDIATE');
    };
    f.machine.onBootstrap = () => {
      blocker?.exec('ROLLBACK');
      blocker?.close();
      blocker = undefined;
    };
    try {
      assert.equal(await begin(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'drill-begin-failed');
      assert.match(out.error, /locked/);
      assert.equal(out.agent.state, 'ready');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally {
      blocker?.close();
      f.cleanup();
    }
  });

  it('test 21: a held drill.lock makes every drill command exit 3 drill-busy with nothing written and no launchctl call', async () => {
    const f = fresh();
    f.machine.locks.add(f.machine.drillLock);
    const store = openStore(f.dbPath);
    try { assert.equal(markDrillBegan(store, WALL0).ok, true); } finally { store.close(); }
    recordDrillFacts(f, WALL0);
    const before = row(f);
    try {
      assert.equal(await begin(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'drill-busy' });
      assert.equal(await abort(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'drill-busy' });
      assert.equal(await done(f), 3);
      assert.deepEqual(lastJson(f), { ok: false, code: 'drill-busy' });
      assert.deepEqual(f.machine.calls, []);
      assert.deepEqual(row(f), before);
      assert.deepEqual(attempts(f), []);
    } finally { f.cleanup(); }
  });

  it('test 22: a second drill-begin while the first is past its bootout exits 3 drill-busy and never bootstraps', async () => {
    const f = fresh();
    let release!: () => void;
    let paused!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reachedGate = new Promise<void>((resolve) => { paused = resolve; });
    let gated = false;
    f.machine.onLock = async (name) => {
      if (name !== 'auto.lock' || gated) return;
      gated = true;
      paused();
      await gate;
    };
    try {
      const first = begin(f);
      await reachedGate;
      assert.deepEqual(f.machine.calls, ['bootout']);
      const secondOut: string[] = [];
      const second: CommandContext = { ...f.ctx, stdout: (line) => secondOut.push(line), stderr: () => {} };
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], second, f.deps()), 3);
      assert.deepEqual(JSON.parse(secondOut.at(-1)!), { ok: false, code: 'drill-busy' });
      assert.deepEqual(f.machine.calls, ['bootout']);
      release();
      assert.equal(await first, 0, f.stderr.join('\n'));
      assert.equal(f.machine.count('bootstrap'), 0);
      assert.equal(row(f).drillBeganAt, WALL0);
    } finally { f.cleanup(); }
  });

  it('test 23: a failed bootstrap while a one-shot advances auto.heartbeatAt exits 1 agent-not-ready, state unloaded', async () => {
    const f = fresh();
    f.machine.unload();
    f.machine.bootstrapLoads = false;
    f.machine.oneShot = true;
    try {
      assert.equal(await abort(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'agent-not-ready');
      assert.deepEqual(out.agent, { state: 'unloaded' });
      assert.equal(config(f, 'auto.heartbeatAt'), String(f.machine.wall));
    } finally { f.cleanup(); }
  });

  it('test 24: a loaded service whose ticks throw keeps exiting 1 loaded-unconfirmed', async () => {
    const f = fresh();
    f.machine.healthy = false;
    try {
      for (let run = 0; run < 2; run += 1) {
        assert.equal(await abort(f), 1);
        assert.deepEqual(lastJson(f).agent, { state: 'loaded-unconfirmed', pid: FIRST_PID });
      }
    } finally { f.cleanup(); }
  });

  it('test 25: a service still loaded after the bootout refuses agent-still-loaded through recovery', async () => {
    const f = fresh();
    f.machine.bootout = 'stays-loaded';
    f.machine.usesLock = false;
    f.machine.holdsLock = false;
    f.machine.locks.delete(f.machine.autoLock);
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, 'agent-still-loaded');
      assert.equal(out.agent.state, 'ready');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 25b: a failed probe after the bootout is never taken as unloaded: no drill, recovery names probe-failed', async () => {
    const f = fresh();
    f.machine.onBootout = () => { f.machine.printFails = true; };
    try {
      assert.equal(await begin(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'agent-not-ready');
      assert.equal(out.refusal, 'agent-still-loaded');
      assert.equal(out.agent.state, 'probe-failed');
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('test 26: recovery releases drill-begin\'s auto-lock lease before the bootstrap, so the new agent ticks and the refusal exits 3', async () => {
    const f = fresh();
    f.machine.onBootout = () => sql(f.dbPath, 'UPDATE lifecycle SET note = ?', RETIREMENT_IN_PROGRESS);
    try {
      assert.equal(await begin(f), 3);
      const out = lastJson(f);
      assert.equal(out.code, RETIREMENT_IN_PROGRESS);
      assert.equal(out.agent.state, 'ready');
      const events = f.machine.events;
      assert.ok(events.indexOf('release auto.lock') >= 0 && events.indexOf('release auto.lock') < events.indexOf('bootstrap'), events.join(','));
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });
});

describe('T2b test 27: the drill gives the breaker back its pre-drill history', () => {
  for (const finish of ['done', 'abort'] as const) {
    for (const priorResume of [WALL0 - 80 * MINUTE, null] as const) {
      it(`${finish} restores lastResumeAt (${priorResume === null ? 'absent' : 'an hour before the failovers'}) and the breaker counts the real failovers again`, async () => {
        const f = fresh();
        const store = openStore(f.dbPath);
        try {
          const slots = seedAccounts(store, WALL0);
          freshDrillReadings(store, WALL0);
          realFailover(store, WALL0 - 20 * MINUTE);
          realFailover(store, WALL0 - 20 * MINUTE + SECOND);
          if (priorResume !== null) store.setConfig('auto.anthropic.lastResumeAt', String(priorResume));

          await begun(f);

          await f.machine.sleep(MINUTE);
          freshDrillReadings(store, f.machine.wall);
          assert.equal(await injectBreakerRows(f, store, slots), 0, f.stderr.join('\n'));
          assert.equal(store.getConfig('auto.anthropic.suspendedUntil'), String(f.machine.wall + 60 * MINUTE));

          assert.equal(await resume(f), 0);
          assert.equal(JSON.parse(f.stdout.at(-1)!).resumed, true);
          assert.notEqual(store.getConfig('auto.anthropic.lastResumeAt'), priorResume === null ? null : String(priorResume));

          await f.machine.sleep(MINUTE);
          store.recordSwitch({ ts: f.machine.wall, provider: 'anthropic', fromAccount: 'active', toAccount: 'next', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx', committedAt: f.machine.wall });
          if (finish === 'done') {
            store.recordSwitch({ ts: f.machine.wall, provider: 'anthropic', fromAccount: 'next', toAccount: 'active', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', stepsJson: JSON.stringify(FAIL_STEP_8_STEPS) });
            recordUndoMarker(store, f.machine.wall);
            assert.equal(await done(f), 0, f.stderr.join('\n'));
          } else {
            assert.equal(await abort(f), 0, f.stderr.join('\n'));
          }
          assert.equal(lastJson(f).agent.state, 'ready');

          assert.equal(store.getConfig('auto.anthropic.lastResumeAt'), priorResume === null ? null : String(priorResume));
          assert.equal(suspension(store), null);

          const now = f.machine.wall + SECOND;
          realFailover(store, now - 1);
          assert.equal(await breakerHolds(store, slots, now), true);
        } finally {
          store.close();
          f.cleanup();
        }
      });
    }
  }
});

describe('T2b correction: Sol\'s four P1 sequences, driven through the seams', () => {
  /** An auto.lock lease whose release throws and leaves the lock held, like a helper that fails to let go. */
  function throwingAutoLockRelease(f: Fixture): AutoCommandDeps {
    const acquire = f.machine.acquireFlock;
    return {
      ...f.deps(),
      acquireFlock: async (path) => {
        const lease = await acquire(path);
        if (lease === null || basename(path) !== 'auto.lock') return lease;
        return Object.assign(async () => { throw new Error('flock release failed'); }, {});
      },
    };
  }

  function pauseAt(): { reached: Promise<void>; pause: () => Promise<void>; release: () => void } {
    let release!: () => void;
    let reachedPause!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { reachedPause = resolve; });
    return { reached, release, pause: () => { reachedPause(); return gate; } };
  }

  it('P1: a recovery whose settle-lease release throws still bootstraps, observes the agent, and reports the release error', async () => {
    const f = fresh();
    f.machine.bootout = 'timeout';
    try {
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, throwingAutoLockRelease(f)), 1);
      const out = lastJson(f);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(out.code, 'agent-not-ready');
      assert.equal(out.refusal, 'bootout-timeout');
      assert.equal(out.agent.state, 'loaded-unconfirmed');
      assert.match(out.cleanupErrors.join('\n'), /flock release failed/);
      assert.equal(row(f).drillBeganAt, null);
    } finally { f.cleanup(); }
  });

  it('P1b: a lease release that throws after the drill is marked keeps the drill, reports the error, and never bootstraps', async () => {
    const f = fresh();
    try {
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, throwingAutoLockRelease(f)), 0, f.stderr.join('\n'));
      assert.equal(lastJson(f).drillBeganAt, WALL0);
      assert.match(f.stderr.join('\n'), /flock release failed/);
      assert.equal(f.machine.count('bootstrap'), 0);
      assert.equal(row(f).drillBeganAt, WALL0);
    } finally { f.cleanup(); }
  });

  it('P1c: a lifecycle that cannot be read right before the bootstrap skips it and reports drill-state-unknown', async () => {
    const f = fresh();
    f.machine.bootout = 'timeout';
    f.machine.onLock = (name) => { if (name === 'auto.lock') sql(f.dbPath, 'DROP TABLE lifecycle'); };
    try {
      assert.equal(await begin(f), 1);
      const out = lastJson(f);
      assert.equal(out.code, 'drill-state-unknown');
      assert.equal(out.refusal, 'bootout-timeout');
      assert.deepEqual(out.agent, { state: 'unloaded' });
      assert.equal(f.machine.count('bootstrap'), 0);
    } finally { f.cleanup(); }
  });

  it('P2: an expired pre-drill suspension is never put back, so a genuine failover recorded during the drill still counts', async () => {
    const f = fresh();
    const store = openStore(f.dbPath);
    try {
      const slots = seedAccounts(store, WALL0);
      freshDrillReadings(store, WALL0);
      store.setConfig('auto.anthropic.suspendedUntil', String(WALL0 - 5 * MINUTE));
      await begun(f);

      // A one-shot tick during the drill clears the expired suspension.
      await f.machine.sleep(MINUTE);
      freshDrillReadings(store, f.machine.wall);
      assert.equal((await anthropicTick({ store, slots, now: () => f.machine.wall })).decision.kind, 'stay');
      assert.equal(suspension(store), null);

      await f.machine.sleep(MINUTE);
      realFailover(store, f.machine.wall);
      realFailover(store, f.machine.wall + 1);
      assert.equal(await abort(f), 0, f.stderr.join('\n'));
      assert.equal(suspension(store), null);

      // The agent's first tick after the drill, then a third genuine failover.
      await f.machine.sleep(MINUTE);
      freshDrillReadings(store, f.machine.wall);
      assert.equal((await anthropicTick({ store, slots, now: () => f.machine.wall })).decision.kind, 'stay');
      const now = f.machine.wall + SECOND;
      realFailover(store, now - 1);
      assert.equal(await breakerHolds(store, slots, now), true);
    } finally {
      store.close();
      f.cleanup();
    }
  });

  it('P2b: a suspension genuine failovers tripped during the drill survives abort', async () => {
    const f = fresh();
    const store = openStore(f.dbPath);
    try {
      const slots = seedAccounts(store, WALL0);
      await begun(f);
      await f.machine.sleep(MINUTE);
      const genuine = await tripGenuineSuspension(store, slots, f.machine.wall);
      assert.equal(genuine, String(f.machine.wall + 60 * MINUTE));
      assert.equal(await abort(f), 0, f.stderr.join('\n'));
      assert.equal(suspension(store), genuine);
    } finally {
      store.close();
      f.cleanup();
    }
  });

  for (const finish of ['abort', 'done'] as const) {
    it(`P2d: a genuine suspension a later breaker injection echoes survives ${finish}`, async () => {
      const f = fresh();
      const store = openStore(f.dbPath);
      try {
        const slots = seedAccounts(store, WALL0);
        await begun(f);
        await f.machine.sleep(MINUTE);
        const genuine = await tripGenuineSuspension(store, slots, f.machine.wall);
        await f.machine.sleep(MINUTE);
        freshDrillReadings(store, f.machine.wall);
        assert.equal(await injectBreakerRows(f, store, slots), 0, f.stderr.join('\n'));
        assert.equal(suspension(store), genuine);
        if (finish === 'done') recordDrillFacts(f, f.machine.wall);
        assert.equal(await (finish === 'done' ? done(f) : abort(f)), 0, f.stderr.join('\n'));
        assert.equal(suspension(store), genuine);
        assert.equal(await breakerHolds(store, slots, f.machine.wall + 10 * MINUTE), true);
      } finally {
        store.close();
        f.cleanup();
      }
    });
  }

  it('P2c: a pre-drill suspension still in force never shortens a later one genuine failovers tripped during the drill', async () => {
    const f = fresh();
    const store = openStore(f.dbPath);
    try {
      const slots = seedAccounts(store, WALL0);
      const preDrill = String(WALL0 + 30 * MINUTE);
      await begun(f);
      suspendedAtBegin(store, preDrill);
      await f.machine.sleep(MINUTE);
      assert.equal(await resume(f), 0);
      await f.machine.sleep(MINUTE);
      const genuine = await tripGenuineSuspension(store, slots, f.machine.wall);
      assert.ok(Number(genuine) > Number(preDrill));
      assert.equal(await abort(f), 0, f.stderr.join('\n'));
      assert.equal(suspension(store), genuine);
    } finally {
      store.close();
      f.cleanup();
    }
  });

  it('P3: a breaker injection held at its write while abort restores writes nothing and refuses, so no synthetic suspension survives', async () => {
    const f = fresh();
    const store = openStore(f.dbPath);
    try {
      const slots = seedAccounts(store, WALL0);
      await begun(f);
      await f.machine.sleep(MINUTE);
      freshDrillReadings(store, f.machine.wall);
      const held = pauseAt();
      const injectErr: string[] = [];
      const injection = injectBreakerRows(f, store, slots, {
        pause: held.pause, ctx: { ...f.ctx, stdout: () => {}, stderr: (line) => injectErr.push(line) },
      });
      await held.reached;
      assert.equal(await abort(f), 0, f.stderr.join('\n'));
      assert.equal(lastJson(f).aborted, true);
      assert.equal(lastJson(f).agent.state, 'ready');
      held.release();
      assert.equal(await injection, 3);
      assert.match(injectErr.join('\n'), /refused: drill-changed/);
      assert.equal(suspension(store), null);
      const injected = new DatabaseSync(f.dbPath, { readOnly: true });
      try {
        assert.equal((injected.prepare("SELECT COUNT(*) AS n FROM switch_log WHERE detail LIKE 'fault-injection:breaker-rows%'").get() as { n: number }).n, 0);
      } finally { injected.close(); }
    } finally {
      store.close();
      f.cleanup();
    }
  });

  it('P4: a begin that lost drill.lock while it recovered never bootstraps over the drill a second begin started', async () => {
    const f = fresh();
    f.machine.bootout = 'timeout';
    const held = pauseAt();
    let gated = false;
    f.machine.onLock = async (name) => {
      if (name !== 'auto.lock' || gated) return;
      gated = true;
      await held.pause();
    };
    try {
      const first = begin(f);
      await held.reached;
      assert.deepEqual(f.machine.calls, ['bootout']);
      // The first begin's flock helper exits, so drill.lock is free.
      f.machine.locks.delete(f.machine.drillLock);
      f.machine.bootout = 'unload';
      const secondOut: string[] = [];
      const second: CommandContext = { ...f.ctx, stdout: (line) => secondOut.push(line), stderr: () => {} };
      freshen(f);
      assert.equal(await runAutoCommand(['drill-begin', '--json'], second, f.deps()), 0);
      const began = row(f).drillBeganAt;
      assert.equal(typeof began, 'number');
      held.release();
      assert.equal(await first, 1);
      const out = lastJson(f);
      assert.equal(out.code, 'drill-changed');
      assert.equal(out.refusal, 'bootout-timeout');
      assert.deepEqual(out.agent, { state: 'unloaded' });
      assert.equal(f.machine.count('bootstrap'), 0);
      assert.equal(row(f).drillBeganAt, began);
    } finally { f.cleanup(); }
  });
});

describe('T3: drill-begin marks its attempt under the Claude switch lock', () => {
  function recordFailStep8(f: Fixture, ts: number): number {
    const store = openStore(f.dbPath);
    try {
      return store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'next', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: JSON.stringify(FAIL_STEP_8_STEPS) });
    } finally { store.close(); }
  }

  function inStore<R>(f: Fixture, fn: (store: Store) => R): R {
    const store = openStore(f.dbPath);
    try { return fn(store); } finally { store.close(); }
  }

  function storedTs(f: Fixture, id: number): number {
    const db = new DatabaseSync(f.dbPath, { readOnly: true });
    try { return (db.prepare('SELECT ts FROM switch_log WHERE id = ?').get(id) as { ts: number }).ts; } finally { db.close(); }
  }

  function signal(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    return { promise: new Promise<void>((settle) => { resolve = settle; }), resolve };
  }

  it('test 10: a fail-step-8 switch holding the lock across A\'s abort writes its row before B begins, and the row is not B\'s', async () => {
    const f = fresh();
    try {
      inStore(f, (store) => assert.equal(markDrillBegan(store, f.machine.wall).ok, true));
      const holding = signal();
      const finish = signal();
      let rowId = 0;
      const switching = withClaudeSwitchLock(async () => {
        holding.resolve();
        await finish.promise;
        rowId = recordFailStep8(f, f.machine.wall);
        f.machine.wall += SECOND;
      }, { home: f.home });
      await holding.promise;
      inStore(f, (store) => assert.equal(abortDrill(store, 'A', f.machine.wall).aborted, true));
      const waiting = signal();
      const withSwitchLock: typeof withClaudeSwitchLock = (fn, options) => {
        waiting.resolve();
        return withClaudeSwitchLock(fn, options);
      };
      freshen(f);
      const beginB = runAutoCommand(['drill-begin', '--json'], f.ctx, Object.assign(f.deps(), { withSwitchLock }));
      await Promise.race([waiting.promise, beginB]);
      f.machine.wall += 5 * SECOND;
      finish.resolve();
      await switching;
      assert.equal(await beginB, 0, f.stderr.join('\n'));
      assert.ok(row(f).drillBeganAt! > storedTs(f, rowId), 'beganAt is read after the switch lock is acquired');
      assert.ok(inStore(f, (store) => markDrillDone(store, f.machine.wall).missing ?? []).includes('fail-step-8'));
    } finally { f.cleanup(); }
  });

  it('test 12: a switch lock held past its timeout refuses switch-lock-held through recovery, with one bootstrap', async () => {
    const f = fresh();
    try {
      const holding = signal();
      const finish = signal();
      const held = withClaudeSwitchLock(async () => {
        holding.resolve();
        await finish.promise;
      }, { home: f.home });
      await holding.promise;
      const withSwitchLock: typeof withClaudeSwitchLock = (fn, options) => withClaudeSwitchLock(fn, { ...options, timeoutMs: 300 });
      freshen(f);
      try {
        assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, Object.assign(f.deps(), { withSwitchLock })), 3, f.stderr.join('\n'));
      } finally {
        finish.resolve();
        await held;
      }
      const out = lastJson(f);
      assert.deepEqual([out.code, out.agent.state], ['switch-lock-held', 'ready']);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
      assert.equal(config(f, 'drill.attempt'), null);
    } finally { f.cleanup(); }
  });

  it('L1: a drill-begin that lost the switch lock before marking refuses switch-lock-lost through recovery, with nothing marked', async () => {
    const f = fresh();
    try {
      let successor: { release: () => Promise<void> } | undefined;
      const withSwitchLock: typeof withClaudeSwitchLock = (fn, options) => withClaudeSwitchLock(async (held) => {
        successor = await takeOverSwitchLock(f.home);
        return fn(held);
      }, options);
      freshen(f);
      try {
        assert.equal(await runAutoCommand(['drill-begin', '--json'], f.ctx, Object.assign(f.deps(), { withSwitchLock })), 3, f.stderr.join('\n'));
        assert.ok(existsSync(switchLockDir(f.home)), 'the successor\'s lock survives the old holder\'s release');
      } finally {
        await successor?.release();
      }
      const out = lastJson(f);
      assert.deepEqual([out.code, out.agent.state], ['switch-lock-lost', 'ready']);
      assert.equal(f.machine.count('bootstrap'), 1);
      assert.equal(row(f).drillBeganAt, null);
      assert.equal(config(f, 'drill.attempt'), null);
    } finally { f.cleanup(); }
  });

  it('test 13: with the clock held at T, A\'s rollback row written at T before B begins at T is not B\'s', async () => {
    const f = fresh();
    try {
      const T = f.machine.wall;
      inStore(f, (store) => assert.equal(markDrillBegan(store, T).ok, true));
      await withClaudeSwitchLock(() => { recordFailStep8(f, T); }, { home: f.home });
      inStore(f, (store) => assert.equal(abortDrill(store, 'A', T).aborted, true));
      assert.equal(await begin(f), 0, f.stderr.join('\n'));
      assert.equal(row(f).drillBeganAt, T);
      assert.ok(inStore(f, (store) => markDrillDone(store, T).missing ?? []).includes('fail-step-8'));
    } finally { f.cleanup(); }
  });
});
