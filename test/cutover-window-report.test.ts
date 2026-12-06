import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { buildCutoverReport, createReportCutoverCommand, type CutoverReport, type CutoverReportRow } from '../src/commands/report-cutover';
import { defaultConfig } from '../src/config';
import type { DoctorReport } from '../src/diagnostics';
import { appendHealthLog } from '../src/health-log';
import { PI_PROVIDERS, beginCutover, cutoverWindow, phase, remeasureWindow, retirementJournalPath, transition } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { raiseRowFloorInConnection } from '../src/row-floor';
import { openStore, type Store } from '../src/store';
import { byTable, storedRows, writeModelRow, type ModelRow, type RowKind } from '../test-support/cutover-window-rows';

type RowIds = { switchLog: number; healthLog: number; reloginEvents: number };
type Capture = { kind: RowKind; captured: number };
type Entry = { own: boolean; generation: number; start: number; end: number; replacedAt: number; lastRowIds: RowIds };
type Drill = { afterSwitchId: number; beganAt: number; factsAt: number; facts: RowKind[]; markerAt: number; doneAt: number };
type ReportEvent =
  | { e: 'advance'; ms: number }
  | { e: 'write'; kind: RowKind; n: number; captured: number }
  | { e: 'report'; hold: boolean; doctorFails: boolean }
  | { e: 'remeasure'; hold: boolean; probeChange: null }
  | { e: 'resume' };
type Verdict = { rows: Record<string, string>; history: number[]; receiptFails: boolean; outcome: 'PASS' | 'FAIL' | 'EXTEND' };
type Out = { exit: number; code: string | null; receipt: boolean; verdict: Verdict | null };
type Final = {
  window: { generation: number; start: number; end: number; extendedAt: number | null } | null;
  floor: number; receipt: boolean;
  bound: { generation: number; end: number; outcome: string; windowFailing: string[] } | null;
  rows: ModelRow[];
};
type ReportCase = {
  family: 'report';
  name: string;
  input: {
    history: Entry[]; windowEnd: number; pre: Capture[]; floor: number; drill: Drill | null; writes: Capture[]; now: number;
    events: ReportEvent[];
  };
  expected: { outs: Array<Out | null>; final: Final };
};
type Observed = { exit: number; code: string | null; receipt: boolean; report: CutoverReport | null; helper: CutoverReportRow[] | null };

const cases = (JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/cutover-window-model-cases.json'), 'utf8')) as Array<{ family: string }>)
  .filter((c): c is ReportCase => c.family === 'report');

const DAY = 24 * 60 * 60 * 1_000;
const CUTOVER_AT = 1_764_000_000_000;
const NOTE = 'report replay';
const TOKEN = 'attempt-1';
/** The rows the model decides, in `reportRows` order; `codex:L13-switch` sits between coverage and the drill. */
const MODEL_ROWS = ['AC19:anthropic-switches', 'AC21:health-log', 'AC21:dead-slots', 'AC18:relogins', 'anthropic:automatic-switches',
  'drill:four-facts', 'injected:switches'];

function sql(dbPath: string, statement: string, ...values: Array<string | number | null>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(statement).run(...values);
  } finally { db.close(); }
}

function inStore<R>(dbPath: string, fn: (store: Store, db: DatabaseSync) => R): R {
  const store = openStore(dbPath);
  try { return fn(store, (store as unknown as { db: DatabaseSync }).db); } finally { store.close(); }
}

function configValue(dbPath: string, key: string): string | null {
  return inStore(dbPath, (store) => store.getConfig(key));
}

function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((settle) => { resolve = settle; }), resolve };
}

/** The rows a finished report prints: the model's window rows, then the rows this replay's environment fixes (Codex and
 * Pi deferred at `cutover_at`, the doctor stub's receipt rows), then one INFO row per replaced window. */
function expectedRows(verdict: Verdict): { window: Array<[string, string]>; all: Array<[string, string]> } {
  assert.deepEqual(Object.keys(verdict.rows).sort(), [...MODEL_ROWS].sort(), 'the model decides every window row');
  const model = (name: string): [string, string] => [name, verdict.rows[name]!];
  const window: Array<[string, string]> = [
    ...MODEL_ROWS.slice(0, 5).map(model), ['codex:L13-switch', 'DEFERRED'], model('drill:four-facts'), model('injected:switches'),
    ...PI_PROVIDERS.map((provider): [string, string] => [`pi:${provider}`, 'DEFERRED']),
    ...verdict.history.map((generation): [string, string] => [`history:window-${generation}`, 'INFO']),
  ];
  const receipt: Array<[string, string]> = [
    ['health:final-24h', 'PASS'], ['doctor:S64', verdict.receiptFails ? 'FAIL' : 'PASS'], ['doctor:auto-agent', 'PASS'],
  ];
  return { window, all: [...window, ...receipt] };
}

function statuses(rows: CutoverReportRow[]): Array<[string, string]> {
  return rows.map((row) => [row.name, row.status]);
}

class ReportReplay {
  readonly root = mkdtempSync(join(tmpdir(), 'qlb-cutover-report-'));
  readonly home = join(this.root, 'home');
  readonly config = defaultConfig(this.home);
  readonly dbPath = this.config.dbPath;
  wall: number;
  pending: { release: () => void; done: Promise<Observed> } | null = null;

  constructor(input: ReportCase['input']) {
    const { dbPath } = this;
    const id = inStore(dbPath, (store) => {
      beginCutover(store, CUTOVER_AT - DAY);
      assert.equal(transition(store, 'cutover', CUTOVER_AT).ok, true);
      store.setConfig('cutover.piDeferredAt', String(CUTOVER_AT));
      return phase(store).id;
    });
    sql(dbPath, 'UPDATE lifecycle SET cutover_at = ?, window_end = ?', CUTOVER_AT, CUTOVER_AT + 7 * DAY);
    for (const { kind, captured } of input.pre) writeModelRow(dbPath, kind, captured);
    if (input.history.length > 0) {
      inStore(dbPath, (store) => store.setConfig('cutover.remeasures', JSON.stringify(input.history.map((entry) => ({
        lifecycleId: entry.own ? id : id + 1, generation: entry.generation, start: entry.start, end: entry.end, extendedAt: null,
        drillBeganAt: null, drillDoneAt: null, outcome: 'FAIL', windowFailing: ['AC18:relogins'], replacedAt: entry.replacedAt, note: NOTE,
        lastRowIds: entry.lastRowIds,
      })))));
    }
    sql(dbPath, 'UPDATE lifecycle SET window_end = ?', input.windowEnd);
    inStore(dbPath, (_store, db) => raiseRowFloorInConnection(db, input.floor));
    const { drill } = input;
    if (drill !== null) {
      const generation = input.history.filter((entry) => entry.own).length;
      inStore(dbPath, (store) => store.setConfig('drill.attempt', JSON.stringify({ token: TOKEN, afterSwitchId: drill.afterSwitchId })));
      for (const kind of drill.facts) writeModelRow(dbPath, kind, drill.factsAt);
      inStore(dbPath, (store) => store.setConfig('drill.undoDryRunAt', `${id}:${generation}:${TOKEN}:${drill.markerAt}`));
      sql(dbPath, 'UPDATE lifecycle SET drill_began_at = ?, drill_done_at = ?', drill.beganAt, drill.doneAt);
    }
    for (const { kind, captured } of input.writes) writeModelRow(dbPath, kind, captured);
    this.wall = input.now;
  }

  ctx(out: string[], err: string[]): CommandContext {
    return {
      stdout: (line) => out.push(line), stderr: (line) => err.push(line),
      env: { QLB_TEST_MODE: '1', QLB_HOME: this.home, HOME: this.home },
      config: this.config, loadConfig: () => this.config, home: this.home,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
  }

  receipt(): boolean {
    return (configValue(this.dbPath, 'report.receiptAt') ?? '') !== '';
  }

  /** `buildCutoverReport` over the state the command's finalize reads: after the doctor's health row, before the commit. */
  helperRows(now: number): CutoverReportRow[] | null {
    return inStore(this.dbPath, (store, db) => {
      const row = phase(store);
      const window = cutoverWindow(db, row);
      return window.ok ? buildCutoverReport(db, row, window, now, []).rows : null;
    });
  }

  /** Runs `qlb report cutover --json` through the command executor with a doctor stub that appends its health row at the
   * report's now and, when held, waits for the gate before answering. */
  async report(doctorFails: boolean, hold: boolean): Promise<Observed | null> {
    const out: string[] = [];
    const err: string[] = [];
    const reached = signal();
    const gate = signal();
    let helper: CutoverReportRow[] | null = null;
    const exit = runExecutingCommand({
      command: createReportCutoverCommand({
        now: () => this.wall,
        doctor: async (_config, options) => {
          const now = options!.now!();
          const healthLogId = appendHealthLog(this.dbPath, { ts: now, phase: 'cutover', overall: 'PASS', failing: [], deadSlots: [] });
          reached.resolve();
          if (hold) await gate.promise;
          helper = this.helperRows(now);
          return {
            command: 'doctor', overall: doctorFails ? 'FAIL' : 'PASS', checks: [], providers: [],
            s64: { overall: doctorFails ? 'FAIL' : 'PASS', autoAgent: 'PASS' }, healthLogId,
          } as unknown as DoctorReport;
        },
      }),
      args: ['--json'],
    }, this.ctx(out, err));
    const done = exit.then((code) => this.observe(code, out, err, helper));
    if (hold && await Promise.race([reached.promise.then(() => true), exit.then(() => false, () => false)])) {
      this.pending = { release: gate.resolve, done };
      return null;
    }
    return done;
  }

  observe(exit: number, out: string[], err: string[], helper: CutoverReportRow[] | null): Observed {
    const code = err.map((line) => /^report cutover refused: ([^;]+)/.exec(line)?.[1]).find((value) => value !== undefined) ?? null;
    const report = out.length === 0 ? null : JSON.parse(out.at(-1)!) as CutoverReport;
    return { exit, code, receipt: this.receipt(), report, helper };
  }

  remeasure(): Observed {
    const result = inStore(this.dbPath, (store) => remeasureWindow(store, {
      note: NOTE, nowUnderWriteLock: () => this.wall, retirementJournalPath: retirementJournalPath(join(this.home, '.qlb')),
      agentStillReady: () => true,
    }));
    return { exit: result.ok ? 0 : 3, code: result.ok ? null : result.code, receipt: this.receipt(), report: null, helper: null };
  }

  async event(event: ReportEvent): Promise<Observed | null> {
    switch (event.e) {
      case 'advance': this.wall += event.ms; return null;
      case 'write': for (let index = 0; index < event.n; index++) writeModelRow(this.dbPath, event.kind, event.captured); return null;
      case 'report': return this.report(event.doctorFails, event.hold && this.pending === null);
      case 'remeasure': return this.remeasure();
      case 'resume': {
        const pending = this.pending;
        assert.ok(pending, 'resume with no report paused');
        this.pending = null;
        pending.release();
        return pending.done;
      }
    }
  }

  final(): Final {
    return inStore(this.dbPath, (store, db) => {
      const window = cutoverWindow(db, phase(store));
      const rawBound = store.getConfig('report.lastOutcome');
      const bound = rawBound === null ? null
        : (({ generation, end, outcome, windowFailing }) => ({ generation, end, outcome, windowFailing }))(JSON.parse(rawBound) as Record<string, any>);
      return {
        window: window.ok ? { generation: window.generation, start: window.start, end: window.end, extendedAt: window.extendedAt } : null,
        floor: Number(store.getConfig('cutover.rowFloor') ?? 0), receipt: this.receipt(), bound, rows: storedRows(this.dbPath),
      };
    });
  }

  async cleanup(): Promise<void> {
    if (this.pending !== null) { this.pending.release(); await this.pending.done.catch(() => {}); }
    rmSync(this.root, { recursive: true, force: true });
  }
}

function compare(observed: Observed, expected: Out, where: string): void {
  assert.deepEqual({ exit: observed.exit, code: observed.code, receipt: observed.receipt },
    { exit: expected.exit, code: expected.code, receipt: expected.receipt }, `${where}: exit, refusal and receipt`);
  if (expected.verdict === null) {
    assert.equal(observed.report, null, `${where}: a refused report prints no verdict`);
    return;
  }
  const rows = expectedRows(expected.verdict);
  assert.ok(observed.report, `${where}: the report prints its verdict`);
  assert.deepEqual(statuses(observed.report.rows), rows.all, `${where}: report cutover rows`);
  assert.equal(observed.report.ok, expected.verdict.outcome === 'PASS', `${where}: overall verdict`);
  assert.ok(observed.helper, `${where}: buildCutoverReport ran`);
  assert.deepEqual(statuses(observed.helper), rows.window, `${where}: buildCutoverReport rows`);
}

async function replay(c: ReportCase): Promise<void> {
  const replay = new ReportReplay(c.input);
  try {
    for (const [index, event] of c.input.events.entries()) {
      const observed = await replay.event(event);
      const expected = c.expected.outs[index]!;
      const where = `event ${index} ${JSON.stringify(event)}`;
      if (expected === null) assert.equal(observed, null, `${where}: no output`);
      else {
        assert.ok(observed, `${where}: output expected`);
        compare(observed, expected, where);
      }
    }
    assert.equal(replay.pending, null, 'a case ends with no report paused');
    const final = replay.final();
    assert.deepEqual({ ...final, rows: byTable(final.rows) }, { ...c.expected.final, rows: byTable(c.expected.final.rows) }, 'final state');
  } finally { await replay.cleanup(); }
}

describe('cutover window report-level replay of the Lean model', () => {
  it('the fixture covers every outcome and both refusals', () => {
    const outs = cases.flatMap((c) => c.expected.outs).filter((out): out is Out => out !== null);
    for (const outcome of ['PASS', 'FAIL', 'EXTEND']) assert.ok(outs.some((out) => out.verdict?.outcome === outcome), outcome);
    for (const code of ['window-state-invalid', 'window-changed']) assert.ok(outs.some((out) => out.code === code), code);
    assert.ok(outs.some((out) => out.verdict?.outcome === 'PASS' && out.receipt), 'a PASS writes a receipt');
  });

  for (const c of cases) it(`report: ${c.name}`, () => replay(c));
});
