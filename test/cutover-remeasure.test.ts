import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { agentTickValue, type AcquireFlock, type LaunchctlExec } from '../src/auto-agent-control';
import { withClaudeSwitchLock } from '../src/cc-locks';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { createCutoverCommand, type CutoverCommandDeps } from '../src/commands/cutover';
import lifecycleCommand from '../src/commands/lifecycle';
import { createReportCutoverCommand, type ReportCutoverCommandDeps } from '../src/commands/report-cutover';
import { defaultConfig } from '../src/config';
import {
  RETIREMENT_IN_PROGRESS, beginCutover, cutoverWindow, phase, remeasureWindow, retirementJournalPath, retirementLockPath, transition,
} from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { recordRelogin } from '../src/relogin';
import { openStore } from '../src/store';
import { freshDrillReadings, seedDrillFailoverReady } from '../test-support/drill-failover';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CUTOVER_AT = 1_764_000_000_123;
const PID = 4242;
const OTHER_PID = 5151;
const UID = process.getuid?.() ?? 0;
const LABEL = 'com.modus.qlb-auto';
const NOTE = 'gen0 replaced: AC18 relogin';

type Json = Record<string, any>;

function sql(dbPath: string, statement: string, ...values: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(statement).run(...values);
  } finally { db.close(); }
}

function upsertConfig(dbPath: string, key: string, value: string): void {
  sql(dbPath, 'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

function configValue(dbPath: string, key: string): string | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  } finally { db.close(); }
}

function snapshot(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify([
      db.prepare('SELECT * FROM lifecycle ORDER BY id').all(),
      db.prepare("SELECT key, value FROM config WHERE key NOT IN ('auto.agentTick', 'auto.heartbeatAt') ORDER BY key").all(),
    ]);
  } finally { db.close(); }
}

class Launchd {
  mono = 0;
  loaded = true;
  pid: number | null = PID;
  seq = 1;
  ticking = true;
  terminalLoopPid: number | null = null;
  oneShot = false;
  printFails = false;
  nextTickAt = 20 * SECOND;
  readonly calls: string[] = [];
  /** Runs as launchctl answers the second print after the agent's first new tick: readiness makes the first, the pre-commit probe the second. */
  beforeCommitProbe: () => void = () => {};
  private printsAfterTick = 0;
  private ticked = false;

  constructor(readonly dbPath: string, public wall: number) {
    upsertConfig(dbPath, 'auto.agentTick', agentTickValue(PID, 1, wall - 40 * SECOND));
  }

  exec: LaunchctlExec = (file, args) => {
    assert.equal(file, '/bin/launchctl');
    this.calls.push(args[0]!);
    if (args[0] === 'print') {
      assert.deepEqual(args, ['print', `gui/${UID}/${LABEL}`]);
      if (this.ticked && ++this.printsAfterTick === 2) this.beforeCommitProbe();
      if (this.printFails) throw Object.assign(new Error('launchctl print failed'), { status: 1 });
      if (!this.loaded) throw Object.assign(new Error('Could not find service'), { status: 113 });
      return `gui/${UID}/${LABEL} = {\n${this.pid === null ? '' : `\tpid = ${this.pid}\n`}\tstate = running\n}\n`;
    }
    if (args[0] === 'bootout') {
      this.loaded = false;
      this.pid = null;
      return '';
    }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  };

  sleep = async (ms: number): Promise<void> => {
    this.mono += ms;
    this.wall += ms;
    if (this.mono > HOUR) throw new Error('fake clock ran past an hour');
    if (this.oneShot) upsertConfig(this.dbPath, 'auto.heartbeatAt', String(this.wall));
    if (!this.loaded || this.pid === null || !this.ticking || this.mono < this.nextTickAt) return;
    this.seq += 1;
    this.ticked = true;
    upsertConfig(this.dbPath, 'auto.agentTick', agentTickValue(this.terminalLoopPid ?? this.pid, this.seq, this.wall));
    this.nextTickAt += MINUTE;
  };

  launchctlCalls(): number { return this.calls.length; }
}

/** Opens once both callers wait, or as soon as either leaves, so a caller that returns early never strands the other. */
function pairBarrier(): { wait(): Promise<void>; leave(): void } {
  let arrived = 0;
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { wait: () => { if (++arrived === 2) open(); return opened; }, leave: () => open() };
}

class Locks {
  readonly held = new Set<string>();
  onAcquire: (name: string) => Promise<void> | void = () => {};

  acquire: AcquireFlock = async (path) => {
    await this.onAcquire(basename(path));
    if (this.held.has(path)) return null;
    this.held.add(path);
    return async () => { this.held.delete(path); };
  };
}

interface Subject {
  home: string;
  dbPath: string;
  stateDir: string;
  ctx: CommandContext;
  out: string[];
  err: string[];
  launchd: Launchd;
  locks: Locks;
  end: number;
  deps(extra?: Partial<CutoverCommandDeps>): CutoverCommandDeps;
  cleanup(): void;
}

function subject(options: { extended?: boolean; wall?: number } = {}): Subject {
  const root = mkdtempSync(join(tmpdir(), 'qlb-remeasure-'));
  const home = join(root, 'home');
  const config = defaultConfig(home);
  const end = CUTOVER_AT + (options.extended ? 14 : 7) * DAY;
  const store = openStore(config.dbPath);
  try {
    beginCutover(store, CUTOVER_AT - DAY);
    assert.equal(transition(store, 'cutover', CUTOVER_AT).ok, true);
  } finally { store.close(); }
  sql(config.dbPath, 'UPDATE lifecycle SET cutover_at = ?, window_end = ?, extended_at = ?', CUTOVER_AT, end,
    options.extended ? CUTOVER_AT + 7 * DAY + 5 : null);
  const launchd = new Launchd(config.dbPath, options.wall ?? end + HOUR + 7);
  const locks = new Locks();
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => out.push(line), stderr: (line) => err.push(line),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home }, config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return {
    home, dbPath: config.dbPath, stateDir: join(home, '.qlb'), ctx, out, err, launchd, locks, end,
    deps: (extra = {}) => ({
      exec: launchd.exec, acquireFlock: locks.acquire,
      now: () => launchd.wall, monotonicNow: () => launchd.mono, sleep: launchd.sleep, ...extra,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function boundOutcome(s: Subject, fields: Json = {}): void {
  upsertConfig(s.dbPath, 'report.lastOutcome', JSON.stringify({
    lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: s.end, outcome: 'FAIL',
    windowFailing: ['AC18:relogins'], receiptFailing: ['doctor:S64'], at: s.end + 1, ...fields,
  }));
}

function doctorStub(dbPath: string, at: number, before: () => Promise<void> = async () => {}): ReportCutoverCommandDeps['doctor'] {
  return async () => {
    await before();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const result = db.prepare(`INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json)
        VALUES (?, 'cutover', 'PASS', '[]', '[]')`).run(at);
      return {
        command: 'doctor', overall: 'PASS', checks: [], providers: [],
        s64: { overall: 'PASS', autoAgent: 'PASS' }, healthLogId: Number(result.lastInsertRowid),
      };
    } finally { db.close(); }
  };
}

function report(s: Subject, at: number, doctor = doctorStub(s.dbPath, at)): Promise<number> {
  return runExecutingCommand({ command: createReportCutoverCommand({ now: () => at, doctor }), args: ['--json'] }, s.ctx);
}

async function failedReport(s: Subject): Promise<Json> {
  const store = openStore(s.dbPath);
  try { recordRelogin(store, { ts: CUTOVER_AT + DAY + 17, provider: 'anthropic', accountId: 'claude-a', kind: 'external-login' }); }
  finally { store.close(); }
  assert.equal(await report(s, s.end + 31), 1, s.err.join('\n'));
  s.out.length = 0;
  s.err.length = 0;
  return JSON.parse(configValue(s.dbPath, 'report.lastOutcome')!) as Json;
}

function remeasure(s: Subject, deps = s.deps(), args = ['remeasure', '--note', NOTE, '--json']): Promise<number> {
  return runExecutingCommand({ command: createCutoverCommand(deps), args }, s.ctx);
}

function lastJson(s: Subject): Json {
  const line = s.out.at(-1);
  assert.ok(line, `no stdout; stderr: ${s.err.join('\n')}`);
  return JSON.parse(line) as Json;
}

function history(s: Subject): Json[] {
  const raw = configValue(s.dbPath, 'cutover.remeasures');
  return raw === null ? [] : JSON.parse(raw) as Json[];
}

function reset(s: Subject): void {
  s.out.length = 0;
  s.err.length = 0;
  s.launchd.calls.length = 0;
}

async function assertRefused(s: Subject, code: string, deps = s.deps(), state?: string): Promise<void> {
  reset(s);
  const before = snapshot(s.dbPath);
  assert.equal(await remeasure(s, deps), 3, `${code}: ${s.out.join('\n')} ${s.err.join('\n')}`);
  const result = lastJson(s);
  assert.equal(result.code, code, JSON.stringify(result));
  assert.equal(result.ok, false);
  if (state !== undefined) assert.equal(result.state, state, JSON.stringify(result));
  assert.equal(snapshot(s.dbPath), before, `${code} wrote state`);
}

function holdRetirementLock(s: Subject): void {
  const lock = retirementLockPath(s.stateDir);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'qlb-lock-owner.json'), `${JSON.stringify({ pid: process.pid, token: 'retire' })}\n`);
}

function releaseRetirementLock(s: Subject): void {
  rmSync(retirementLockPath(s.stateDir), { recursive: true, force: true });
}

const bypassRetirementLock: CutoverCommandDeps['withRetirementLock'] = (_path, fn) => fn();

describe('T4d: qlb cutover remeasure', () => {
  it('1 (P5): refuses in the §4.2 order, each refusal writes nothing, and none before readiness calls launchctl', async () => {
    const s = subject();
    try {
      holdRetirementLock(s);
      s.locks.held.add(join(s.home, '.qlb', 'locks', 'drill.lock'));
      sql(s.dbPath, 'UPDATE lifecycle SET note = ?, drill_began_at = ?', RETIREMENT_IN_PROGRESS, CUTOVER_AT + DAY);
      upsertConfig(s.dbPath, 'cutover.remeasures', '[');
      mkdirSync(join(s.stateDir, 'journal'), { recursive: true });
      writeFileSync(retirementJournalPath(s.stateDir), '{}');
      s.launchd.loaded = false;
      s.launchd.pid = null;
      const wall = s.launchd.wall;
      s.launchd.wall = s.end;

      await assertRefused(s, 'retirement-locked');
      releaseRetirementLock(s);
      await assertRefused(s, 'drill-busy');
      s.locks.held.clear();
      await assertRefused(s, RETIREMENT_IN_PROGRESS);
      sql(s.dbPath, 'UPDATE lifecycle SET note = NULL');
      await assertRefused(s, 'window-state-invalid');
      sql(s.dbPath, "DELETE FROM config WHERE key = 'cutover.remeasures'");
      await assertRefused(s, 'drill-active');
      sql(s.dbPath, 'UPDATE lifecycle SET drill_began_at = NULL');
      await assertRefused(s, 'retirement-journal-present');
      rmSync(retirementJournalPath(s.stateDir));
      await assertRefused(s, 'window-not-ended');
      assert.equal(s.launchd.launchctlCalls(), 0);
      s.launchd.wall = wall;
      await assertRefused(s, 'last-outcome-missing');
      boundOutcome(s, { generation: 1 });
      await assertRefused(s, 'last-outcome-missing');
      boundOutcome(s, { end: s.end + 1 });
      await assertRefused(s, 'last-outcome-missing');
      boundOutcome(s, { windowFailing: 'AC18:relogins' });
      await assertRefused(s, 'last-outcome-missing');
      boundOutcome(s, { outcome: 'EXTEND', windowFailing: [] });
      await assertRefused(s, 'last-outcome-not-fail');
      boundOutcome(s, { outcome: 'PASS', windowFailing: [] });
      await assertRefused(s, 'last-outcome-not-fail');
      boundOutcome(s);
      assert.equal(s.launchd.launchctlCalls(), 0);
      await assertRefused(s, 'agent-not-ready', s.deps(), 'unloaded');
      assert.ok(s.launchd.calls.every((call) => call === 'print'), s.launchd.calls.join(','));
      s.launchd.loaded = true;
      s.launchd.pid = PID;
      reset(s);
      assert.equal(await remeasure(s), 0, s.err.join('\n'));
      assert.equal(lastJson(s).generation, 1);

      s.launchd.wall = cutoverWindowOf(s).end + 1;
      await assertRefused(s, 'replacement-used');
    } finally { s.cleanup(); }
  });

  it('2: a success writes the history, window, cleared drill and receipt keys and the floor in one transaction', async () => {
    const s = subject();
    try {
      const outcome = await failedReport(s);
      assert.equal(outcome.outcome, 'FAIL');
      assert.ok(outcome.windowFailing.includes('AC18:relogins'), JSON.stringify(outcome));
      sql(s.dbPath, 'UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ?', CUTOVER_AT + 2 * DAY, CUTOVER_AT + 3 * DAY);
      for (const key of ['report.receiptAt', 'report.receiptHealthLogId', 'report.receiptDeferred']) upsertConfig(s.dbPath, key, '7');
      const started = performance.now();
      assert.equal(await remeasure(s), 0, s.err.join('\n'));
      assert.ok(performance.now() - started < 1_000, 'remeasure took a second or more');
      assert.ok(!s.err.some((line) => line.includes('database is locked')), s.err.join('\n'));
      const replacedAt = s.launchd.wall;
      const entry = {
        lifecycleId: 1, generation: 0, start: CUTOVER_AT, end: s.end, extendedAt: null,
        drillBeganAt: CUTOVER_AT + 2 * DAY, drillDoneAt: CUTOVER_AT + 3 * DAY,
        outcome: 'FAIL', windowFailing: outcome.windowFailing, replacedAt, note: NOTE,
        lastRowIds: { switchLog: 0, healthLog: 1, reloginEvents: 1 },
      };
      assert.deepEqual(history(s), [entry]);
      const result = lastJson(s);
      assert.deepEqual(result, {
        ok: true, generation: 1, window: { generation: 1, start: replacedAt, end: replacedAt + 7 * DAY, extendedAt: null },
        replaced: entry, agent: { state: 'ready', pid: PID, tickAt: replacedAt },
      });
      const row = lifecycleRow(s);
      assert.deepEqual([row.state, row.cutoverAt, row.windowEnd, row.extendedAt, row.drillBeganAt, row.drillDoneAt],
        ['cutover', CUTOVER_AT, replacedAt + 7 * DAY, null, null, null]);
      for (const key of ['report.receiptAt', 'report.receiptHealthLogId', 'report.receiptDeferred']) assert.equal(configValue(s.dbPath, key), '', key);
      assert.equal(configValue(s.dbPath, 'cutover.rowFloor'), String(replacedAt));
      assert.deepEqual(s.launchd.calls.filter((call) => call !== 'print'), []);

      const status: string[] = [];
      const statusCtx = { ...s.ctx, stdout: (line: string) => status.push(line) };
      assert.equal(await runExecutingCommand({ command: lifecycleCommand, args: ['status', '--json'] }, statusCtx), 0);
      const shown = JSON.parse(status[0]!) as Json;
      assert.deepEqual([shown.cutoverAt, shown.windowEnd, shown.window], [CUTOVER_AT, replacedAt + 7 * DAY, result.window]);
      reset(s);
      assert.equal(await report(s, replacedAt + HOUR), 3);
      assert.match(s.err.join('\n'), /report cutover refused: window-not-ended/);
    } finally { s.cleanup(); }
  });

  it('2: the append keeps every entry of another lifecycle exactly as it was', async () => {
    const s = subject();
    try {
      const other = {
        lifecycleId: lifecycleRow(s).id + 1, generation: 0, start: CUTOVER_AT - 30 * DAY, end: CUTOVER_AT - 23 * DAY,
        replacedAt: CUTOVER_AT - 20 * DAY, windowFailing: ['AC18:relogins'], note: 'another lifecycle', extra: { kept: true },
        lastRowIds: { switchLog: 0, healthLog: 0, reloginEvents: 0 },
      };
      upsertConfig(s.dbPath, 'cutover.remeasures', JSON.stringify([other]));
      await failedReport(s);
      assert.equal(await remeasure(s), 0, s.err.join('\n'));
      const [kept, mine, ...rest] = history(s);
      assert.deepEqual(kept, other);
      assert.equal(mine!.lifecycleId, lifecycleRow(s).id);
      assert.deepEqual(rest, []);
    } finally { s.cleanup(); }
  });

  it('2: a fault after the history append rolls the whole transaction back', async () => {
    const s = subject();
    try {
      await failedReport(s);
      sql(s.dbPath, "CREATE TRIGGER remeasure_fault BEFORE UPDATE OF window_end ON lifecycle BEGIN SELECT RAISE(ABORT, 'injected fault'); END");
      const before = snapshot(s.dbPath);
      assert.equal(await remeasure(s), 1);
      assert.match(s.err.join('\n'), /injected fault/);
      assert.equal(snapshot(s.dbPath), before);
      assert.equal(configValue(s.dbPath, 'cutover.remeasures'), null);
    } finally { s.cleanup(); }
  });

  it('3 (HIGH 2): an unloaded agent, failing ticks, or only a one-shot or terminal loop ticking refuses agent-not-ready', async () => {
    const cases: Array<[string, (launchd: Launchd) => void, string]> = [
      ['unloaded', (launchd) => { launchd.loaded = false; launchd.pid = null; }, 'unloaded'],
      ['loaded, ticks failing', (launchd) => { launchd.ticking = false; }, 'loaded-unconfirmed'],
      ['only a one-shot writes the heartbeat', (launchd) => { launchd.ticking = false; launchd.oneShot = true; }, 'loaded-unconfirmed'],
      ['a terminal loop ticks under its own pid', (launchd) => { launchd.terminalLoopPid = OTHER_PID; }, 'loaded-unconfirmed'],
      ['launchctl print fails', (launchd) => { launchd.printFails = true; }, 'probe-failed'],
    ];
    for (const [name, arrange, state] of cases) {
      const s = subject();
      try {
        boundOutcome(s);
        arrange(s.launchd);
        await assertRefused(s, 'agent-not-ready', s.deps(), state);
        assert.ok(s.launchd.mono >= 180 * SECOND, `${name} gave up after ${s.launchd.mono} ms`);
        assert.deepEqual(history(s), [], name);
      } finally { s.cleanup(); }
    }
  });

  it('4: a tick from another pid, or a reused pid that restarted its seq, between readiness and the transaction refuses tick-changed', async () => {
    const cases: Array<[string, (s: Subject) => void]> = [
      ['another pid', (s) => upsertConfig(s.dbPath, 'auto.agentTick', agentTickValue(OTHER_PID, 99, s.launchd.wall))],
      ['the same pid restarted', (s) => upsertConfig(s.dbPath, 'auto.agentTick', agentTickValue(PID, 1, s.launchd.wall))],
    ];
    for (const [name, write] of cases) {
      const s = subject();
      try {
        boundOutcome(s);
        await assertRefused(s, 'agent-not-ready', s.deps({ beforeCommit: () => write(s) }), 'tick-changed');
        assert.deepEqual(history(s), [], name);
      } finally { s.cleanup(); }
    }
  });

  it('4: a later tick from the confirmed pid still commits, however old its wall time reads', async () => {
    const s = subject();
    try {
      boundOutcome(s);
      reset(s);
      const deps = s.deps({ beforeCommit: () => upsertConfig(s.dbPath, 'auto.agentTick', agentTickValue(PID, 3, s.launchd.wall - DAY)) });
      assert.equal(await remeasure(s, deps), 0, s.err.join('\n'));
    } finally { s.cleanup(); }
  });

  it('4: every guard is read again in the transaction, so a change after readiness refuses and writes nothing', async () => {
    const cases: Array<[string, (s: Subject) => void, string]> = [
      ['an undo began', (s) => sql(s.dbPath, "UPDATE lifecycle SET state = 'undoing'"), 'undo-in-progress'],
      ['the retirement fence went up', (s) => sql(s.dbPath, 'UPDATE lifecycle SET note = ?', RETIREMENT_IN_PROGRESS), RETIREMENT_IN_PROGRESS],
      ['a drill began', (s) => sql(s.dbPath, 'UPDATE lifecycle SET drill_began_at = ?', s.launchd.wall), 'drill-active'],
      ['a retirement journal appeared', (s) => {
        mkdirSync(join(s.stateDir, 'journal'), { recursive: true });
        writeFileSync(retirementJournalPath(s.stateDir), '{}');
      }, 'retirement-journal-present'],
      ['a rerun report passed', (s) => boundOutcome(s, { outcome: 'PASS', windowFailing: [] }), 'last-outcome-not-fail'],
      ['a rerun report failed only receipt rows', (s) => boundOutcome(s, { windowFailing: [] }), 'last-outcome-receipt-only'],
    ];
    for (const [name, change, code] of cases) {
      const s = subject();
      try {
        boundOutcome(s);
        let changed = '';
        const deps = s.deps({ beforeCommit: () => { change(s); changed = snapshot(s.dbPath); } });
        assert.equal(await remeasure(s, deps), 3, `${name}: ${s.err.join('\n')}`);
        assert.equal(lastJson(s).code, code, name);
        assert.equal(snapshot(s.dbPath), changed, `${name} wrote state`);
        assert.deepEqual(history(s), [], name);
      } finally { s.cleanup(); }
    }
  });

  it('5 (HIGH 2): a bound FAIL whose only failing rows are receipt rows refuses last-outcome-receipt-only', async () => {
    const s = subject();
    try {
      boundOutcome(s, { windowFailing: [], receiptFailing: ['doctor:S64'] });
      await assertRefused(s, 'last-outcome-receipt-only');
      assert.equal(s.launchd.launchctlCalls(), 0);
    } finally { s.cleanup(); }
  });

  it('6: two remeasures started together on real locks: exactly one commits', async () => {
    const s = subject();
    try {
      boundOutcome(s);
      const { acquireFlock: _fake, ...realLocks } = s.deps();
      const outputs: string[][] = [[], []];
      const run = (index: number) => runExecutingCommand(
        { command: createCutoverCommand(realLocks), args: ['remeasure', '--note', NOTE, '--json'] },
        { ...s.ctx, stdout: (line) => outputs[index]!.push(line), stderr: (line) => outputs[index]!.push(line) },
      );
      const codes = await Promise.all([run(0), run(1)]);
      assert.deepEqual([...codes].sort(), [0, 3], outputs.flat().join('\n'));
      const refused = JSON.parse(outputs[codes.indexOf(3)]!.at(-1)!) as Json;
      assert.ok(['retirement-locked', 'window-not-ended'].includes(refused.code), JSON.stringify(refused));
      assert.equal(history(s).length, 1);
    } finally { s.cleanup(); }
  });

  it('7: with both locks bypassed, two callers interleaved at the readiness wait commit once; the second refuses inside its transaction', async () => {
    const s = subject();
    try {
      boundOutcome(s);
      const pair = pairBarrier();
      const sleep = async (ms: number): Promise<void> => {
        await pair.wait();
        await s.launchd.sleep(ms);
      };
      const deps = s.deps({ withRetirementLock: bypassRetirementLock, acquireFlock: async () => async () => {}, sleep });
      const outputs: string[][] = [[], []];
      const run = (index: number) => runExecutingCommand(
        { command: createCutoverCommand(deps), args: ['remeasure', '--note', NOTE, '--json'] },
        { ...s.ctx, stdout: (line) => outputs[index]!.push(line), stderr: (line) => outputs[index]!.push(line) },
      );
      const codes = await Promise.all([run(0).finally(pair.leave), run(1).finally(pair.leave)]);
      assert.deepEqual([...codes].sort(), [0, 3], outputs.flat().join('\n'));
      assert.equal((JSON.parse(outputs[codes.indexOf(3)]!.at(-1)!) as Json).code, 'window-not-ended');
      assert.equal(history(s).length, 1);
      assert.equal(cutoverWindowOf(s).generation, 1);
    } finally { s.cleanup(); }
  });

  it('8 (4.3 item 1): remeasure holds drill.lock from before readiness to its commit, and drill-begin holds it from before its bootout', async () => {
    const s = subject();
    try {
      boundOutcome(s);
      const store = openStore(s.dbPath);
      try { seedDrillFailoverReady(store, s.launchd.wall); } finally { store.close(); }
      const autoDeps = (extra: Partial<AutoCommandDeps> = {}): AutoCommandDeps => ({
        runAuto: async () => { throw new Error('not used'); },
        exec: s.launchd.exec, acquireFlock: s.locks.acquire,
        now: () => s.launchd.wall, monotonicNow: () => s.launchd.mono, sleep: s.launchd.sleep, ...extra,
      });

      let reached: () => void = () => {};
      const atCommit = new Promise<void>((resolve) => { reached = resolve; });
      let resume: () => void = () => {};
      const resumed = new Promise<void>((resolve) => { resume = resolve; });
      const pending = remeasure(s, s.deps({ beforeCommit: async () => { reached(); await resumed; } }));
      assert.equal(await Promise.race([atCommit.then(() => 'paused'), pending]), 'paused', s.err.join('\n'));
      const callsBefore = s.launchd.launchctlCalls();
      const drillOut: string[] = [];
      const drillCtx = { ...s.ctx, stdout: (line: string) => drillOut.push(line), stderr: (line: string) => drillOut.push(line) };
      assert.equal(await runAutoCommand(['drill-begin', '--json'], drillCtx, autoDeps()), 3);
      assert.equal(JSON.parse(drillOut.at(-1)!).code, 'drill-busy');
      assert.equal(s.launchd.launchctlCalls(), callsBefore);
      resume();
      assert.equal(await pending, 0, s.err.join('\n'));
      assert.equal(history(s).length, 1);
    } finally { s.cleanup(); }

    const r = subject();
    try {
      boundOutcome(r);
      const store = openStore(r.dbPath);
      try { seedDrillFailoverReady(store, r.launchd.wall); freshDrillReadings(store, r.launchd.wall); } finally { store.close(); }
      let reached: () => void = () => {};
      const marking = new Promise<void>((resolve) => { reached = resolve; });
      let resume: () => void = () => {};
      const resumed = new Promise<void>((resolve) => { resume = resolve; });
      const pauseAfterBootout: typeof withClaudeSwitchLock = async (fn, options) => {
        reached();
        await resumed;
        return withClaudeSwitchLock(fn, options);
      };
      const drillOut: string[] = [];
      const drillCtx = { ...r.ctx, stdout: (line: string) => drillOut.push(line), stderr: (line: string) => drillOut.push(line) };
      const drill = runAutoCommand(['drill-begin', '--json'], drillCtx, {
        runAuto: async () => { throw new Error('not used'); },
        exec: r.launchd.exec, acquireFlock: r.locks.acquire, withSwitchLock: pauseAfterBootout,
        now: () => r.launchd.wall, monotonicNow: () => r.launchd.mono, sleep: r.launchd.sleep,
      });
      assert.equal(await Promise.race([marking.then(() => 'paused'), drill]), 'paused', drillOut.join('\n'));
      assert.equal(r.launchd.loaded, false);
      const callsBefore = r.launchd.launchctlCalls();
      await assertRefused(r, 'drill-busy');
      assert.equal(r.launchd.launchctlCalls(), 0);
      resume();
      assert.equal(await drill, 0, drillOut.join('\n'));
      assert.ok(callsBefore > 0);
      assert.deepEqual(history(r), []);
    } finally { r.cleanup(); }
  });

  it('9: a remeasure while report cutover awaits doctor makes the report refuse window-changed and write nothing', async () => {
    const s = subject();
    try {
      const outcome = await failedReport(s);
      const reportAt = s.end + 2 * HOUR;
      let remeasured: number | null = null;
      const doctor = doctorStub(s.dbPath, reportAt, async () => {
        const out: string[] = [];
        remeasured = await runExecutingCommand(
          { command: createCutoverCommand(s.deps()), args: ['remeasure', '--note', NOTE, '--json'] },
          { ...s.ctx, stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
        );
      });
      assert.equal(await report(s, reportAt, doctor), 3);
      assert.equal(remeasured, 0);
      assert.match(s.err.join('\n'), /report cutover refused: window-changed/);
      assert.deepEqual(JSON.parse(configValue(s.dbPath, 'report.lastOutcome')!), outcome);
      assert.equal(configValue(s.dbPath, 'cutover.rowFloor'), String(history(s)[0]!.replacedAt));
      assert.equal(configValue(s.dbPath, 'report.receiptAt'), '');
    } finally { s.cleanup(); }
  });

  it('10: a retirement journal refuses; the retirement fence refuses retirement-in-progress', async () => {
    const s = subject();
    try {
      boundOutcome(s);
      mkdirSync(join(s.stateDir, 'journal'), { recursive: true });
      writeFileSync(retirementJournalPath(s.stateDir), '{}');
      await assertRefused(s, 'retirement-journal-present');
      rmSync(retirementJournalPath(s.stateDir));
      symlinkSync(join(s.stateDir, 'journal', 'missing-target'), retirementJournalPath(s.stateDir));
      await assertRefused(s, 'retirement-journal-present');
      rmSync(retirementJournalPath(s.stateDir));
      sql(s.dbPath, 'UPDATE lifecycle SET note = ?', RETIREMENT_IN_PROGRESS);
      await assertRefused(s, RETIREMENT_IN_PROGRESS);
      assert.equal(s.launchd.launchctlCalls(), 0);
    } finally { s.cleanup(); }
  });

  it('13 (4.3 item 1): the probe just before the transaction must still show the pid readiness observed', async () => {
    const cases: Array<[string, (launchd: Launchd) => void, string]> = [
      ['booted out', (launchd) => { launchd.loaded = false; launchd.pid = null; }, 'unloaded'],
      ['respawned as another pid', (launchd) => { launchd.pid = OTHER_PID; }, 'pid-changed'],
      ['between respawns', (launchd) => { launchd.pid = null; }, 'pid-changed'],
      ['print fails', (launchd) => { launchd.printFails = true; }, 'probe-failed'],
    ];
    for (const [name, change, state] of cases) {
      const s = subject();
      try {
        boundOutcome(s);
        s.launchd.beforeCommitProbe = () => change(s.launchd);
        await assertRefused(s, 'agent-not-ready', s.deps(), state);
        assert.deepEqual(history(s), [], name);
      } finally { s.cleanup(); }
    }
  });
});

function lifecycleRow(s: Subject) {
  const store = openStore(s.dbPath);
  try { return phase(store); } finally { store.close(); }
}

function cutoverWindowOf(s: Subject) {
  const store = openStore(s.dbPath);
  try {
    const window = cutoverWindow((store as unknown as { db: DatabaseSync }).db, phase(store));
    assert.ok(window.ok);
    return window;
  } finally { store.close(); }
}

describe('T4d: remeasure output round-trips through the T4b history validator', () => {
  for (const extended of [false, true]) {
    const width = extended ? 14 : 7;
    it(`a ${width}-day window with a millisecond start is replaced at end + 1 ms, never at end`, () => {
      const s = subject({ extended });
      const store = openStore(s.dbPath);
      try {
        boundOutcome(s);
        const input = { note: NOTE, retirementJournalPath: retirementJournalPath(s.stateDir), agentStillReady: () => true };
        const before = snapshot(s.dbPath);
        assert.deepEqual(remeasureWindow(store, { ...input, nowUnderWriteLock: () => s.end }), { ok: false, code: 'window-not-ended' });
        assert.equal(snapshot(s.dbPath), before);
        const replaced = remeasureWindow(store, { ...input, nowUnderWriteLock: () => s.end + 1 });
        assert.equal(replaced.ok, true, JSON.stringify(replaced));
        const [entry] = history(s);
        assert.deepEqual([entry!.start, entry!.end, entry!.replacedAt, entry!.extendedAt],
          [CUTOVER_AT, CUTOVER_AT + width * DAY, s.end + 1, extended ? CUTOVER_AT + 7 * DAY + 5 : null]);
        const window = cutoverWindow((store as unknown as { db: DatabaseSync }).db, phase(store));
        assert.deepEqual(window, {
          ok: true, generation: 1, start: s.end + 1, end: s.end + 1 + 7 * DAY, extendedAt: null,
          replaced: [{ generation: 0, start: CUTOVER_AT, end: CUTOVER_AT + width * DAY, replacedAt: s.end + 1, windowFailing: ['AC18:relogins'] }],
          rowsAfter: { switchLog: 0, healthLog: 0, reloginEvents: 0 },
        });
      } finally { store.close(); s.cleanup(); }
    });
  }

  it('the generation-1 report reads the history the remeasure wrote', async () => {
    const s = subject();
    try {
      await failedReport(s);
      assert.equal(await remeasure(s), 0, s.err.join('\n'));
      const { end } = cutoverWindowOf(s);
      reset(s);
      assert.equal(await report(s, end + 1), 1, s.err.join('\n'));
      const rows = (lastJson(s).rows as Json[]).filter((row) => row.group === 'history');
      assert.deepEqual(rows.map((row) => [row.name, row.status]), [['history:window-0', 'INFO']]);
      assert.equal(lastJson(s).lifecycle.generation, 1);
    } finally { s.cleanup(); }
  });
});

function insertHealth(s: Subject, ts: number): void {
  sql(s.dbPath, `INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', 'PASS', '[]', '[]')`, ts);
}

function insertAutomaticSwitches(s: Subject, from: number, count: number): void {
  for (let index = 0; index < count; index++) {
    sql(s.dbPath, `INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected) VALUES (?, 'anthropic', ?, 'proactive', 'ok', 0)`,
      from + index, `account-${index}`);
  }
}

/** A done drill of generation 1, bound as drill-begin binds it: after every switch row committed so far. */
function seedDoneDrill(s: Subject, at: number): void {
  const { id } = lifecycleRow(s);
  const db = new DatabaseSync(s.dbPath);
  try {
    const { afterSwitchId } = db.prepare('SELECT COALESCE(MAX(id), 0) AS afterSwitchId FROM switch_log').get() as { afterSwitchId: number };
    db.prepare('UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ? WHERE id = ?').run(at, at + 2 * SECOND, id);
    db.prepare(`INSERT INTO config (key, value) VALUES ('drill.attempt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify({ token: 'gen1', afterSwitchId }));
    const fact = db.prepare(`INSERT INTO switch_log (ts, provider, to_account, trigger, outcome, injected, detail, error, steps_json)
      VALUES (?, 'anthropic', 'drill', ?, ?, 1, ?, ?, ?)`);
    fact.run(at + SECOND, 'failover', 'ok', 'fault-injection:usage-5xx', null, null);
    fact.run(at + SECOND, 'manual', 'rolled-back', 'fault-injection:fail-step-8', 'injected', JSON.stringify({ reversed: ['config', 7], restoreFailures: [] }));
    fact.run(at + SECOND, 'failover', 'refused', 'fault-injection:breaker-rows', 'breaker', null);
    db.prepare(`INSERT INTO config (key, value) VALUES ('drill.undoDryRunAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(`${id}:1:gen1:${at + SECOND}`);
  } finally { db.close(); }
}

function reportRow(s: Subject, name: string): Json {
  const found = (lastJson(s).rows as Json[]).find((row) => row.name === name);
  assert.ok(found, name);
  return found;
}

describe('Sol P1: rows committed before the remeasure never count for generation 1', () => {
  /** Commits a PASS health row and an automatic switch `offset` after the time the remeasure reads, while its pre-commit probe answers. */
  async function remeasureAfterRows(s: Subject, offset: number): Promise<number> {
    await failedReport(s);
    let readAt = 0;
    s.launchd.beforeCommitProbe = () => {
      readAt = s.launchd.wall;
      insertHealth(s, readAt + offset);
      insertAutomaticSwitches(s, readAt + offset, 1);
    };
    assert.equal(await remeasure(s), 0, s.err.join('\n'));
    assert.equal(cutoverWindowOf(s).start, readAt);
    upsertConfig(s.dbPath, 'cutover.piDeferredAt', String(CUTOVER_AT));
    return readAt;
  }

  const cases: Array<[string, number]> = [['at the time the remeasure reads', 0], ['60 s after it, as after a clock stepped back', MINUTE]];
  for (const [name, offset] of cases) {
    it(`a health row and a switch committed ${name} leave generation 1 failing AC21 with 9/10 switches`, async () => {
      const s = subject();
      try {
        const start = await remeasureAfterRows(s, offset);
        insertAutomaticSwitches(s, start + HOUR, 9);
        seedDoneDrill(s, start + 2 * HOUR);
        reset(s);
        assert.equal(await report(s, cutoverWindowOf(s).end + 1), 1, s.err.join('\n'));
        assert.deepEqual([reportRow(s, 'AC21:health-log').status, reportRow(s, 'AC21:health-log').code], ['FAIL', 'no-health-log']);
        assert.match(reportRow(s, 'anthropic:automatic-switches').message, /^9\/10 /);
        assert.equal(reportRow(s, 'drill:four-facts').status, 'PASS');
      } finally { s.cleanup(); }
    });
  }

  it('rows committed after the remeasure count, from the first millisecond of generation 1', async () => {
    const s = subject();
    try {
      const start = await remeasureAfterRows(s, 0);
      insertHealth(s, start);
      insertAutomaticSwitches(s, start, 10);
      seedDoneDrill(s, start + 2 * HOUR);
      reset(s);
      assert.equal(await report(s, cutoverWindowOf(s).end + 1), 0, s.err.join('\n'));
      assert.equal(reportRow(s, 'AC21:health-log').message, '1 health log row(s) in cutover window');
      assert.equal(reportRow(s, 'anthropic:automatic-switches').message, '10 non-injected automatic Anthropic switches');
    } finally { s.cleanup(); }
  });
});

