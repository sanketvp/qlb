import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { agentTickValue, type AcquireFlock, type LaunchctlExec } from '../src/auto-agent-control';
import { withClaudeSwitchLock } from '../src/cc-locks';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { createCutoverCommand } from '../src/commands/cutover';
import { createLifecycleCommand } from '../src/commands/lifecycle';
import { buildCutoverReport, createReportCutoverCommand, type CutoverReportRow } from '../src/commands/report-cutover';
import { runUndoCswapCommand } from '../src/commands/undo-cswap';
import { defaultConfig } from '../src/config';
import type { DoctorReport } from '../src/diagnostics';
import { appendHealthLog } from '../src/health-log';
import { MockKeychain } from '../src/keychain';
import {
  RETIREMENT_IN_PROGRESS, abortDrill, beginCutover, beginRetirementFence, cutoverWindow, markDrillDone, phase, recordedDrillFacts,
  retirementJournalPath, transition,
} from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { recordRelogin } from '../src/relogin';
import { raiseRowFloorInConnection } from '../src/row-floor';
import { openStore, type Store } from '../src/store';
import { FAIL_STEP_8_STEPS } from '../test-support/drill-facts';
import { freshDrillReadings, seedDrillFailoverReady } from '../test-support/drill-failover';

type Json = Record<string, any>;
type RowKind = 'usage-5xx' | 'fail-step-8' | 'breaker-rows' | 'auto' | 'bad' | 'relogin' | 'health';
type ModelEvent =
  | { e: 'advance'; ms: number }
  | { e: 'write'; kind: RowKind; n: number; captured: number }
  | { e: 'tick'; source: 'service' | 'terminal' | 'restart' }
  | { e: 'mode'; mode: Mode }
  | { e: 'print-fails' | 'bootstrap-loads'; on: boolean }
  | { e: 'unload' | 'lock-drill' | 'unlock-drill' | 'journal' | 'fence' | 'undo' | 'rollback' | 'retire' }
  | { e: 'drill-begin'; hold: boolean }
  | { e: 'drill-begin-behind-switch' | 'drill-abort' | 'drill-done' | 'resume' }
  | { e: 'undo-dry-run'; hold: boolean }
  | { e: 'remeasure'; hold: boolean; probeChange: ProbeChange | null }
  | { e: 'remeasure-wait' }
  | { e: 'report'; hold: boolean; doctorFails: boolean }
  | { e: 'switch-hold'; kind: RowKind };
type Out = {
  exit: number; code: string | null; bootouts: number; bootstraps: number; probed: boolean; agent: string | null;
  missing: string[]; aborted: boolean | null;
};
type RowIds = { switchLog: number; healthLog: number; reloginEvents: number };
type ModelRow = { table: 'switch_log' | 'health_log' | 'relogin_events'; id: number; ts: number };
type Attempt = { generation: number | null; beganAt: number | null; endedAt: number; outcome: string; factsPresent: string[] };
type Capture = { kind: RowKind; captured: number };
type Final = {
  phase: string; fenced: boolean; generation: number; start: number; end: number; extendedAt: number | null;
  drillBeganAt: number | null; drillDoneAt: number | null; afterSwitchId: number | null;
  marker: { generation: number; at: number; current: boolean } | null; floor: number;
  bound: { generation: number; end: number; outcome: string; windowFailing: string[] } | null;
  receipt: boolean; history: Array<{ start: number; end: number; replacedAt: number; lastRowIds: RowIds }>; attempts: Attempt[];
  rows: ModelRow[];
};
type TraceCase = { family: 'trace'; name: string; events: ModelEvent[]; expected: { outs: Array<Out | null>; final: Final } };
type MembershipCase = {
  family: 'membership';
  input: { generation: number; floor: number; committedBeforeRemeasure: Capture[]; writes: Capture[]; replacedAt: number };
  expected: { start: number; end: number; rows: ModelRow[]; counted: { relogin: number[]; bad: number[]; health: number; auto: number } };
};
type FactCase = {
  family: 'facts';
  input: {
    decision: 'report' | 'done' | 'abort'; cutoff: number; before: Capture[]; after: Capture[]; floor: number; late: Capture[];
    marker: { current: boolean; at: number } | null;
  };
  expected: { rows: ModelRow[]; code: string | null; missing: string[] | null; factsPresent: string[] | null };
};
type Mode = 'service' | 'throwing' | 'one-shot' | 'terminal';
type ProbeChange = 'unload' | 'respawn' | 'print-fails';

const cases = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/cutover-window-model-cases.json'), 'utf8')) as Array<TraceCase | MembershipCase | FactCase>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const CUTOVER_AT = 1_764_000_000_000;
const DRILL_BEGAN_AT = CUTOVER_AT + DAY;
const UID = process.getuid?.() ?? 0;
const LABEL = 'com.modus.qlb-auto';
const PID_BASE = 4_000;
const OTHER_PID = 9_999;
const PROBE_PRINT_AFTER_TICK = 2;
const NOTE = 'model replay';
const EMPTY_PLAN = { slots: [], deleteEnc: [], skippedDead: [], activeAccountNumber: null };
const SWITCH_LOCK_TIMEOUT_MS = 2_000;

function sql(dbPath: string, statement: string, ...values: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(statement).run(...values);
  } finally { db.close(); }
}

function readOnly<R>(dbPath: string, fn: (db: DatabaseSync) => R): R {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}

function configValue(dbPath: string, key: string): string | null {
  return readOnly(dbPath, (db) => (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null);
}

function inStore<R>(dbPath: string, fn: (store: Store) => R): R {
  const store = openStore(dbPath);
  try { return fn(store); } finally { store.close(); }
}

class FakeLaunchd {
  wall = CUTOVER_AT + DAY;
  mono = 0;
  loaded = true;
  pid = PID_BASE + 1;
  seq = 1;
  otherSeq = 0;
  mode: Mode = 'service';
  printFails = false;
  bootstrapLoads = true;
  drillLockExternal = false;
  readonly held = new Set<string>();
  autoLockLease = false;
  nextTickAt = 20 * SECOND;
  readonly calls: string[] = [];
  private reprobe: ProbeChange | null = null;
  private printsSinceTick: number | null = null;
  private sleepPause: { reached: () => void; gate: Promise<void> } | null = null;

  constructor(readonly dbPath: string) {
    this.writeTick(this.pid, 1);
  }

  writeTick(pid: number, seq: number): void {
    sql(this.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'auto.agentTick', agentTickValue(pid, seq, this.wall));
  }

  armReprobe(change: ProbeChange | null): void {
    this.reprobe = change;
    this.printsSinceTick = null;
  }

  pauseNextSleep(pause: { reached: () => void; gate: Promise<void> } | null): void {
    this.sleepPause = pause;
  }

  private applyChange(change: ProbeChange): void {
    if (change === 'unload') this.loaded = false;
    else if (change === 'respawn') { this.pid += 1; this.seq = 0; }
    else this.printFails = true;
  }

  exec: LaunchctlExec = (file, args) => {
    assert.equal(file, '/bin/launchctl');
    const verb = args[0]!;
    this.calls.push(verb);
    if (verb === 'print') {
      assert.deepEqual(args, ['print', `gui/${UID}/${LABEL}`]);
      if (this.reprobe !== null && this.printsSinceTick !== null && ++this.printsSinceTick === PROBE_PRINT_AFTER_TICK) {
        this.applyChange(this.reprobe);
        this.reprobe = null;
      }
      if (this.printFails) throw Object.assign(new Error('launchctl print failed'), { status: 1 });
      if (!this.loaded) throw Object.assign(new Error('Could not find service'), { status: 113 });
      return `gui/${UID}/${LABEL} = {\n\tactive count = 1\n\tpid = ${this.pid}\n\tstate = running\n}\n`;
    }
    if (verb === 'bootout') {
      this.loaded = false;
      return '';
    }
    if (verb === 'bootstrap') {
      if (this.loaded) throw Object.assign(new Error('Bootstrap failed: 5: Input/output error'), { status: 5 });
      if (this.bootstrapLoads) {
        this.loaded = true;
        this.pid += 1;
        this.seq = 0;
      }
      return '';
    }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  };

  sleep = async (ms: number): Promise<void> => {
    const pause = this.sleepPause;
    if (pause !== null) {
      this.sleepPause = null;
      pause.reached();
      await pause.gate;
    }
    this.mono += ms;
    if (this.mono < this.nextTickAt) return;
    this.nextTickAt = this.mono + MINUTE;
    if (this.mode === 'service' && this.loaded) {
      this.seq += 1;
      this.writeTick(this.pid, this.seq);
      if (this.reprobe !== null) this.printsSinceTick = 0;
    } else if (this.mode === 'terminal') {
      this.otherSeq += 1;
      this.writeTick(OTHER_PID, this.otherSeq);
    } else if (this.mode === 'one-shot') {
      sql(this.dbPath, 'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'auto.heartbeatAt', String(this.wall));
    }
  };

  acquireFlock: AcquireFlock = async (path) => {
    const name = basename(path);
    if (name === 'drill.lock') {
      if (this.drillLockExternal || this.held.has(path)) return null;
      this.held.add(path);
      return async () => { this.held.delete(path); };
    }
    assert.equal(name, 'auto.lock');
    if (this.mode === 'terminal' || this.loaded || this.autoLockLease) return null;
    this.autoLockLease = true;
    return async () => { this.autoLockLease = false; };
  };

  clock() {
    return { now: () => this.wall, monotonicNow: () => this.mono, sleep: this.sleep };
  }
}

function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((settle) => { resolve = settle; }), resolve };
}

interface Running {
  kind: string;
  done: Promise<number>;
  release: () => void;
  out: string[];
  err: string[];
  callsBefore: number;
  callsBeforePause: string[] | null;
}

class Replay {
  readonly root = mkdtempSync(join(tmpdir(), 'qlb-cutover-model-'));
  readonly home = join(this.root, 'home');
  readonly config = defaultConfig(this.home);
  readonly dbPath = this.config.dbPath;
  readonly launchd: FakeLaunchd;
  pending: Running | null = null;
  switchHolder: { release: () => void; done: Promise<void> } | null = null;

  constructor() {
    inStore(this.dbPath, (store) => {
      beginCutover(store, CUTOVER_AT - DAY);
      assert.equal(transition(store, 'cutover', CUTOVER_AT).ok, true);
      store.setConfig('cutover.piDeferredAt', String(CUTOVER_AT));
    });
    sql(this.dbPath, 'UPDATE lifecycle SET cutover_at = ?, window_end = ?', CUTOVER_AT, CUTOVER_AT + 7 * DAY);
    this.launchd = new FakeLaunchd(this.dbPath);
    inStore(this.dbPath, (store) => seedDrillFailoverReady(store, this.launchd.wall));
  }

  ctx(out: string[], err: string[]): CommandContext {
    return {
      stdout: (line) => out.push(line), stderr: (line) => err.push(line),
      env: { QLB_TEST_MODE: '1', QLB_HOME: this.home, HOME: this.home, QLB_FAULT_INJECTION: '1' },
      config: this.config, loadConfig: () => this.config, home: this.home,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
  }

  freshen(): void {
    inStore(this.dbPath, (store) => freshDrillReadings(store, this.launchd.wall));
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  write(kind: RowKind, captured: number): void {
    if (kind === 'health') {
      appendHealthLog(this.dbPath, { ts: captured, phase: 'cutover', overall: 'PASS', failing: [], deadSlots: [] });
      return;
    }
    inStore(this.dbPath, (store) => {
      if (kind === 'relogin') {
        recordRelogin(store, { ts: captured, provider: 'anthropic', accountId: 'claude-a', kind: 'external-login' });
        return;
      }
      const base = { ts: captured, provider: 'anthropic', toAccount: 'next' };
      if (kind === 'auto') store.recordSwitch({ ...base, fromAccount: 'active', trigger: 'proactive', outcome: 'ok', injected: false });
      else if (kind === 'bad') store.recordSwitch({ ...base, fromAccount: 'active', trigger: 'manual', outcome: 'rolled-back', injected: false });
      else if (kind === 'usage-5xx') store.recordSwitch({ ...base, trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
      else if (kind === 'fail-step-8') {
        store.recordSwitch({ ...base, trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8', error: 'injected', stepsJson: JSON.stringify(FAIL_STEP_8_STEPS) });
      } else store.recordSwitch({ ...base, trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
    });
  }

  async start(kind: string, run: (out: string[], err: string[], reached: () => void, gate: Promise<void>) => Promise<number>, hold: boolean): Promise<Running> {
    const out: string[] = [];
    const err: string[] = [];
    const reached = signal();
    const gate = signal();
    const callsBefore = this.launchd.calls.length;
    const done = run(out, err, reached.resolve, hold ? gate.promise : Promise.resolve());
    const running: Running = { kind, done, release: gate.resolve, out, err, callsBefore, callsBeforePause: null };
    if (hold && await Promise.race([reached.promise.then(() => true), done.then(() => false, () => false)])) {
      running.callsBeforePause = this.launchd.calls.slice(callsBefore);
      this.pending = running;
    }
    return running;
  }

  async finish(running: Running): Promise<Out> {
    const resumedAt = this.launchd.calls.length;
    const exit = await running.done;
    if (running.kind === 'remeasure') this.launchd.armReprobe(null);
    const calls = running.callsBeforePause === null
      ? this.launchd.calls.slice(running.callsBefore)
      : [...running.callsBeforePause, ...this.launchd.calls.slice(resumedAt)];
    return output(running.kind, exit, running.out, running.err, calls);
  }

  autoDeps(reached: () => void, gate: Promise<void>, onQueued: () => Promise<void>): AutoCommandDeps {
    const withSwitchLock: typeof withClaudeSwitchLock = async (fn, options) => {
      reached();
      await gate;
      this.freshen();
      const marking = withClaudeSwitchLock(fn, { ...options, timeoutMs: SWITCH_LOCK_TIMEOUT_MS });
      await onQueued();
      return marking;
    };
    return {
      runAuto: async () => { throw new Error('runAuto is not part of the replay'); },
      exec: this.launchd.exec, acquireFlock: this.launchd.acquireFlock, withSwitchLock, ...this.launchd.clock(),
    };
  }

  async releaseSwitch(): Promise<void> {
    const holder = this.switchHolder;
    if (holder === null) return;
    this.switchHolder = null;
    holder.release();
    await holder.done;
  }

  async event(event: ModelEvent): Promise<Out | null> {
    const launchd = this.launchd;
    switch (event.e) {
      case 'advance': launchd.wall += event.ms; return null;
      case 'write': for (let index = 0; index < event.n; index++) this.write(event.kind, event.captured); return null;
      case 'tick':
        if (event.source === 'service') {
          if (launchd.loaded) launchd.writeTick(launchd.pid, ++launchd.seq);
        } else if (event.source === 'terminal') launchd.writeTick(OTHER_PID, ++launchd.otherSeq);
        else launchd.writeTick(launchd.pid, 0);
        return null;
      case 'mode': launchd.mode = event.mode; return null;
      case 'print-fails': launchd.printFails = event.on; return null;
      case 'bootstrap-loads': launchd.bootstrapLoads = event.on; return null;
      case 'unload': launchd.loaded = false; return null;
      case 'lock-drill': launchd.drillLockExternal = true; return null;
      case 'unlock-drill': launchd.drillLockExternal = false; return null;
      case 'journal': {
        const path = retirementJournalPath(join(this.home, '.qlb'));
        mkdirSync(join(this.home, '.qlb', 'journal'), { recursive: true });
        writeFileSync(path, '{}');
        return null;
      }
      case 'fence': inStore(this.dbPath, (store) => beginRetirementFence(store)); return null;
      case 'undo': inStore(this.dbPath, (store) => transition(store, 'undoing', launchd.wall)); return null;
      case 'rollback': inStore(this.dbPath, (store) => transition(store, 'rolled-back', launchd.wall)); return null;
      case 'retire': inStore(this.dbPath, (store) => transition(store, 'retired', launchd.wall)); return null;
      case 'switch-hold': {
        if (this.pending !== null || this.switchHolder !== null) { this.write(event.kind, launchd.wall); return null; }
        const holding = signal();
        const release = signal();
        const done = withClaudeSwitchLock(async () => {
          holding.resolve();
          await release.promise;
          this.write(event.kind, launchd.wall);
        }, { home: this.home });
        await holding.promise;
        this.switchHolder = { release: release.resolve, done };
        return null;
      }
      case 'resume': {
        if (this.switchHolder !== null && this.pending === null) {
          await this.releaseSwitch();
          return null;
        }
        const running = this.pending;
        assert.ok(running, 'resume with nothing paused');
        running.release();
        const out = await this.finish(running);
        this.pending = null;
        return out;
      }
      default: return this.command(event);
    }
  }

  async command(event: ModelEvent): Promise<Out | null> {
    const hold = (event.e === 'remeasure-wait' || ('hold' in event && event.hold)) && this.pending === null && this.switchHolder === null;
    let running: Running;
    switch (event.e) {
      case 'drill-begin':
      case 'drill-begin-behind-switch': {
        const onQueued = event.e === 'drill-begin-behind-switch' && this.switchHolder !== null ? () => this.releaseSwitch() : async () => {};
        this.freshen();
        running = await this.start('drill-begin', (out, err, reached, gate) =>
          runAutoCommand(['drill-begin', '--json'], this.ctx(out, err), this.autoDeps(reached, gate, onQueued)), hold);
        break;
      }
      case 'drill-abort':
        running = await this.start('drill-abort', (out, err) =>
          runAutoCommand(['drill-abort', '--note', NOTE, '--json'], this.ctx(out, err), this.autoDeps(() => {}, Promise.resolve(), async () => {})), false);
        break;
      case 'drill-done':
        running = await this.start('drill-done', (out, err) => runExecutingCommand(
          { command: createLifecycleCommand({ exec: this.launchd.exec, acquireFlock: this.launchd.acquireFlock, ...this.launchd.clock() }), args: ['drill-done', '--json'] },
          this.ctx(out, err)), false);
        break;
      case 'undo-dry-run':
        running = await this.start('undo-dry-run', (out, err, reached, gate) => runExecutingCommand({
          command: {
            name: 'undo cswap',
            execute: (args, ctx) => runUndoCswapCommand(args, ctx, {
              keychain: new MockKeychain(), backupDir: join(this.home, 'cswap'), now: () => this.launchd.wall,
              validateActiveSequence: async () => {},
              plan: async () => {
                reached();
                await gate;
                return EMPTY_PLAN;
              },
            }),
          },
          args: ['--dry-run', '--record-drill', '--json'],
        }, this.ctx(out, err)), hold);
        break;
      case 'remeasure':
        this.launchd.armReprobe(event.probeChange);
        running = await this.start('remeasure', (out, err, reached, gate) => runExecutingCommand({
          command: createCutoverCommand({
            exec: this.launchd.exec, acquireFlock: this.launchd.acquireFlock, ...this.launchd.clock(),
            beforeCommit: async () => { reached(); await gate; },
          }),
          args: ['remeasure', '--note', NOTE, '--json'],
        }, this.ctx(out, err)), hold);
        break;
      case 'remeasure-wait':
        this.launchd.armReprobe(null);
        running = await this.start('remeasure', (out, err, reached, gate) => {
          this.launchd.pauseNextSleep({ reached, gate });
          return runExecutingCommand({
            command: createCutoverCommand({ exec: this.launchd.exec, acquireFlock: this.launchd.acquireFlock, ...this.launchd.clock() }),
            args: ['remeasure', '--note', NOTE, '--json'],
          }, this.ctx(out, err));
        }, hold);
        this.launchd.pauseNextSleep(null);
        break;
      case 'report': {
        const doctorFails = event.doctorFails;
        const dbPath = this.dbPath;
        running = await this.start('report', (out, err, reached, gate) => runExecutingCommand({
          command: createReportCutoverCommand({
            now: () => this.launchd.wall,
            doctor: async (_config, options) => {
              const healthLogId = appendHealthLog(dbPath, { ts: options!.now!(), phase: 'cutover', overall: 'PASS', failing: [], deadSlots: [] });
              reached();
              await gate;
              return {
                command: 'doctor', overall: doctorFails ? 'FAIL' : 'PASS', checks: [], providers: [],
                s64: { overall: doctorFails ? 'FAIL' : 'PASS', autoAgent: 'PASS' }, healthLogId,
              } as unknown as DoctorReport;
            },
          }),
          args: ['--json'],
        }, this.ctx(out, err)), hold);
        break;
      }
      default: throw new Error(`not a command: ${JSON.stringify(event)}`);
    }
    if (this.pending === running) return null;
    return this.finish(running);
  }

  final(): Final {
    const store = openStore(this.dbPath);
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const row = phase(store);
      const window = cutoverWindow(db, row);
      assert.ok(window.ok, 'the replayed window must stay valid');
      const attempt = configValue(this.dbPath, 'drill.attempt');
      const binding = attempt === null ? null : JSON.parse(attempt) as { token: string; afterSwitchId: number };
      const rawMarker = configValue(this.dbPath, 'drill.undoDryRunAt');
      let marker: Final['marker'] = null;
      if (rawMarker !== null) {
        const [lifecycleId, generation, token, at] = rawMarker.split(':');
        assert.equal(Number(lifecycleId), row.id);
        marker = { generation: Number(generation), at: Number(at), current: binding?.token === token };
      }
      const rawBound = configValue(this.dbPath, 'report.lastOutcome');
      const bound = rawBound === null ? null : (({ generation, end, outcome, windowFailing }) => ({ generation, end, outcome, windowFailing }))(JSON.parse(rawBound) as Json);
      const history = JSON.parse(configValue(this.dbPath, 'cutover.remeasures') ?? '[]') as Json[];
      const attempts = JSON.parse(configValue(this.dbPath, 'drill.attempts') ?? '[]') as Json[];
      return {
        phase: row.state, fenced: row.note === RETIREMENT_IN_PROGRESS, generation: window.generation, start: window.start, end: window.end,
        extendedAt: window.extendedAt, drillBeganAt: row.drillBeganAt, drillDoneAt: row.drillDoneAt,
        afterSwitchId: binding?.afterSwitchId ?? null, marker, floor: Number(configValue(this.dbPath, 'cutover.rowFloor') ?? 0), bound,
        receipt: (configValue(this.dbPath, 'report.receiptAt') ?? '') !== '',
        history: history.filter((entry) => entry.lifecycleId === row.id)
          .map(({ start, end, replacedAt, lastRowIds }) => ({ start, end, replacedAt, lastRowIds })),
        attempts: attempts.map(({ generation, beganAt, endedAt, outcome, factsPresent }) => ({ generation, beganAt, endedAt, outcome, factsPresent })),
        rows: storedRows(this.dbPath),
      };
    } finally { store.close(); }
  }
}

function storedRows(dbPath: string): ModelRow[] {
  return readOnly(dbPath, (db) => (['switch_log', 'health_log', 'relogin_events'] as const).flatMap((table) =>
    (db.prepare(`SELECT id, ts FROM ${table} ORDER BY id`).all() as Array<{ id: number; ts: number }>).map(({ id, ts }) => ({ table, id, ts }))));
}

function byTable(rows: ModelRow[]): ModelRow[] {
  const order = ['switch_log', 'health_log', 'relogin_events'];
  return [...rows].sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table) || a.id - b.id);
}

function lastJson(out: string[]): Json | null {
  for (const line of [...out].reverse()) {
    try { return JSON.parse(line) as Json; } catch {}
  }
  return null;
}

function refusalCode(err: string[]): string | undefined {
  return err.map((line) => /^(?:qlb [a-z ]+: refused|report cutover refused): ([^;]+)/.exec(line)?.[1]).find((value) => value !== undefined);
}

function output(kind: string, exit: number, out: string[], err: string[], calls: string[]): Out {
  const json = lastJson(out);
  const code = refusalCode(err) ?? (json !== null && json.ok === false && typeof json.code === 'string' ? json.code : null);
  const agent = json?.agent?.state ?? (kind === 'remeasure' && typeof json?.state === 'string' ? json.state : null);
  return {
    exit, code, bootouts: calls.filter((call) => call === 'bootout').length, bootstraps: calls.filter((call) => call === 'bootstrap').length,
    probed: calls.includes('print'), agent: kind === 'report' || kind === 'undo-dry-run' ? null : agent,
    missing: Array.isArray(json?.missing) ? json!.missing as string[] : [],
    aborted: kind === 'drill-abort' && typeof json?.aborted === 'boolean' ? json.aborted as boolean : null,
  };
}

function countedFromReport(rows: CutoverReportRow[]): MembershipCase['expected']['counted'] {
  const find = (name: string) => rows.find((value) => value.name === name)!;
  const ids = (row: CutoverReportRow, pattern: RegExp) => row.status === 'FAIL' ? [...row.message.matchAll(pattern)].map((match) => Number(match[1])) : [];
  const health = find('AC21:health-log');
  return {
    relogin: ids(find('AC18:relogins'), /#(\d+)@/g),
    bad: ids(find('AC19:anthropic-switches'), /#(\d+)/g),
    health: health.status === 'FAIL' ? 0 : Number(/^(\d+) health log row/.exec(health.message)![1]),
    auto: Number(/^(\d+)/.exec(find('anthropic:automatic-switches').message)![1]),
  };
}

function replayMembership(c: MembershipCase): void {
  const replay = new Replay();
  try {
    const { generation, floor, committedBeforeRemeasure, writes, replacedAt } = c.input;
    for (const { kind, captured } of committedBeforeRemeasure) replay.write(kind, captured);
    if (generation === 1) {
      const lastRowIds = readOnly(replay.dbPath, (db) => {
        const last = (table: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
        return { switchLog: last('switch_log'), healthLog: last('health_log'), reloginEvents: last('relogin_events') };
      });
      inStore(replay.dbPath, (store) => store.setConfig('cutover.remeasures', JSON.stringify([{
        lifecycleId: phase(store).id, generation: 0, start: CUTOVER_AT, end: CUTOVER_AT + 7 * DAY, extendedAt: null,
        drillBeganAt: null, drillDoneAt: null, outcome: 'FAIL', windowFailing: ['AC18:relogins'], replacedAt, note: NOTE, lastRowIds,
      }])));
      sql(replay.dbPath, 'UPDATE lifecycle SET window_end = ?', replacedAt + 7 * DAY);
    }
    inStore(replay.dbPath, (store) => raiseRowFloorInConnection((store as unknown as { db: DatabaseSync }).db, floor));
    for (const { kind, captured } of writes) replay.write(kind, captured);
    assert.deepEqual(byTable(storedRows(replay.dbPath)), byTable(c.expected.rows), 'stored ts');
    inStore(replay.dbPath, (store) => {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const row = phase(store);
      const window = cutoverWindow(db, row);
      assert.ok(window.ok);
      assert.deepEqual([window.start, window.end], [c.expected.start, c.expected.end]);
      const report = buildCutoverReport(db, row, window, window.end + 1, []);
      assert.deepEqual(countedFromReport(report.rows), c.expected.counted);
    });
  } finally { replay.cleanup(); }
}

function decideFacts(c: FactCase, dbPath: string): Omit<FactCase['expected'], 'rows'> {
  const { decision, cutoff } = c.input;
  if (decision === 'report') {
    sql(dbPath, 'UPDATE lifecycle SET drill_done_at = ?', cutoff);
    const facts = inStore(dbPath, (store) => recordedDrillFacts((store as unknown as { db: DatabaseSync }).db, phase(store)));
    return facts.ok ? { code: null, missing: [], factsPresent: null } : { code: facts.code, missing: facts.missing, factsPresent: null };
  }
  if (decision === 'done') {
    const done = inStore(dbPath, (store) => markDrillDone(store, cutoff));
    return { code: done.ok ? null : done.code ?? null, missing: done.missing ?? [], factsPresent: null };
  }
  assert.equal(inStore(dbPath, (store) => abortDrill(store, NOTE, cutoff)).aborted, true);
  const attempts = JSON.parse(configValue(dbPath, 'drill.attempts')!) as Attempt[];
  return { code: null, missing: null, factsPresent: attempts.at(-1)!.factsPresent };
}

function replayFacts(c: FactCase): void {
  const replay = new Replay();
  try {
    const { before, after, floor, late, marker } = c.input;
    for (const { kind, captured } of before) replay.write(kind, captured);
    const afterSwitchId = readOnly(replay.dbPath, (db) => (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM switch_log').get() as { id: number }).id);
    inStore(replay.dbPath, (store) => store.setConfig('drill.attempt', JSON.stringify({ token: 'attempt-1', afterSwitchId })));
    sql(replay.dbPath, 'UPDATE lifecycle SET drill_began_at = ?', DRILL_BEGAN_AT);
    for (const { kind, captured } of after) replay.write(kind, captured);
    inStore(replay.dbPath, (store) => raiseRowFloorInConnection((store as unknown as { db: DatabaseSync }).db, floor));
    for (const { kind, captured } of late) replay.write(kind, captured);
    if (marker !== null) {
      inStore(replay.dbPath, (store) => store.setConfig('drill.undoDryRunAt', `${phase(store).id}:0:attempt-${marker.current ? 1 : 2}:${marker.at}`));
    }
    assert.deepEqual(byTable(storedRows(replay.dbPath)), byTable(c.expected.rows), 'stored ts');
    const { code, missing, factsPresent } = c.expected;
    assert.deepEqual(decideFacts(c, replay.dbPath), { code, missing, factsPresent });
  } finally { replay.cleanup(); }
}

async function replayTrace(c: TraceCase): Promise<void> {
  const replay = new Replay();
  try {
    for (const [index, event] of c.events.entries()) {
      const out = await replay.event(event);
      assert.deepEqual(out, c.expected.outs[index], `event ${index} ${JSON.stringify(event)}`);
    }
    assert.equal(replay.pending, null, 'a trace ends with nothing paused');
    assert.equal(replay.switchHolder, null, 'a trace ends with no switch holding the lock');
    const final = replay.final();
    assert.deepEqual({ ...final, rows: byTable(final.rows) }, { ...c.expected.final, rows: byTable(c.expected.final.rows) }, 'final state');
  } finally {
    if (replay.pending !== null) { replay.pending.release(); await replay.pending.done.catch(() => {}); }
    await replay.releaseSwitch().catch(() => {});
    replay.cleanup();
  }
}

describe('cutover window Lean model replay', () => {
  it('the fixture holds every family', () => {
    for (const family of ['trace', 'membership', 'facts']) assert.ok(cases.some((c) => c.family === family), family);
  });

  for (const c of cases) {
    if (c.family === 'trace') it(`trace: ${c.name}`, () => replayTrace(c));
  }

  cases.filter((c): c is MembershipCase => c.family === 'membership').forEach((c, index) => {
    it(`membership ${index}: generation ${c.input.generation}, floor ${c.input.floor}, ${c.input.writes.length} write(s)`, () => replayMembership(c));
  });

  cases.filter((c): c is FactCase => c.family === 'facts').forEach((c, index) => {
    it(`drill facts ${index}: ${c.input.decision} at ${c.input.cutoff - CUTOVER_AT} ms after the cutover`, () => replayFacts(c));
  });
});
