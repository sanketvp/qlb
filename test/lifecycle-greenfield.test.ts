import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { codexFirstSwitchCheck, codexFirstSwitchDoctorCheck } from '../src/checks/codex-first-switch';
import { cswapAgentCheck } from '../src/checks/cswap-agent';
import { lifecyclePhaseCheck } from '../src/checks/lifecycle-phase';
import { defaultConfig } from '../src/config';
import {
  PHASE_RULES, assertAdmitted, lifecycleCheck, phase, transition, type LifecycleOperation,
} from '../src/lifecycle';
import { lifecyclePhase } from '../src/lifecycle-read';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { openCutoverWindow } from '../test-support/drill-facts';

const GREENFIELD_NO_CSWAP = 'greenfield-no-cswap';
const BEGAN_AT = Date.UTC(2026, 11, 1);
const LATER = BEGAN_AT + 30 * 24 * 60 * 60 * 1_000;

interface Fixture { home: string; dbPath: string }

function freshHome(): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'qlb-greenfield-'));
  return { home, dbPath: defaultConfig(home).dbPath };
}

function greenfieldHome(): Fixture {
  const fixture = freshHome();
  openStore(fixture.dbPath).close();
  const db = new DatabaseSync(fixture.dbPath);
  try {
    db.prepare("INSERT INTO lifecycle (state, began_at, note) VALUES ('cutover', ?, 'greenfield')").run(BEGAN_AT);
  } finally { db.close(); }
  return fixture;
}

function macCutoverHome(): Fixture {
  const fixture = freshHome();
  const store = openStore(fixture.dbPath);
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)").run(BEGAN_AT);
    openCutoverWindow(store, BEGAN_AT);
  } finally { store.close(); }
  return fixture;
}

function rawRow(dbPath: string): Record<string, unknown> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM lifecycle ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
  } finally { db.close(); }
}

const EMPTY_SHA256 = createHash('sha256').digest('hex');

function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex'));
    }
  };
  walk(root);
  return files;
}

/**
 * A refusal leaves every file's bytes as they were and adds none, except the WAL index and an empty WAL file
 * that SQLite keeps beside `qlb.db` for any read-only reader of a WAL store.
 */
function assertNothingWritten(before: Map<string, string>, after: Map<string, string>): void {
  const added = [...after.keys()].filter((path) => !before.has(path));
  assert.deepEqual(added.filter((path) => path !== join('.qlb', 'qlb.db-shm') && path !== join('.qlb', 'qlb.db-wal')), []);
  const wal = after.get(join('.qlb', 'qlb.db-wal'));
  assert.ok(wal === undefined || wal === EMPTY_SHA256, 'the WAL holds no frame');
  assert.deepEqual(new Map([...after].filter(([path]) => before.has(path))), before);
}

function context(fixture: Fixture, env: NodeJS.ProcessEnv, stderr: string[], stdout: string[] = []): CommandContext {
  const config = { ...defaultConfig(fixture.home), dbPath: fixture.dbPath };
  return {
    config, env: { QLB_TEST_MODE: '1', QLB_HOME: fixture.home, ...env }, home: fixture.home,
    stdout: (message) => stdout.push(message), stderr: (message) => stderr.push(message),
    loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
}

const FENCED_FORMS: Array<{ argv: string[]; env?: NodeJS.ProcessEnv; mac: 'runs' | 'phase=cutover' }> = [
  { argv: ['import', 'cswap'], mac: 'runs' },
  { argv: ['import', 'cswap', '--dry-run'], mac: 'runs' },
  { argv: ['import', 'cswap', '--replace', '--json'], mac: 'runs' },
  { argv: ['import', 'cswap', '--reconcile'], mac: 'runs' },
  { argv: ['import', 'cswap', '--reconcile', '--preview', '--json'], mac: 'runs' },
  { argv: ['undo', 'cswap'], mac: 'runs' },
  { argv: ['undo', 'cswap', '--resume'], mac: 'phase=cutover' },
  { argv: ['undo', 'cswap', '--dry-run'], mac: 'runs' },
  { argv: ['undo', 'cswap', '--dry-run', '--json'], mac: 'runs' },
  { argv: ['undo', 'cswap', '--dry-run', '--record-drill'], mac: 'runs' },
  { argv: ['undo', 'cswap', '--dry-run', '--record-drill'], env: { QLB_FAULT_INJECTION: '1' }, mac: 'runs' },
  { argv: ['retire', 'cswap'], mac: 'runs' },
  { argv: ['retire', 'cswap', '--json'], mac: 'runs' },
  { argv: ['retire', 'cswap', '--resume'], mac: 'runs' },
  { argv: ['report', 'cutover'], mac: 'runs' },
  { argv: ['report', 'cutover', '--json'], mac: 'runs' },
  { argv: ['cutover', 'begin'], mac: 'phase=cutover' },
  { argv: ['cutover', 'begin', '--dry-run'], mac: 'runs' },
  { argv: ['cutover', 'commit'], mac: 'phase=cutover' },
  { argv: ['cutover', 'abort'], mac: 'phase=cutover' },
  { argv: ['cutover', 'remeasure', '--note', 'why'], mac: 'runs' },
  { argv: ['auto', 'drill-begin'], mac: 'runs' },
  { argv: ['auto', 'drill-begin', '--check', '--json'], mac: 'runs' },
  { argv: ['auto', 'drill-abort', '--note', 'why'], mac: 'runs' },
  { argv: ['lifecycle', 'drill-done'], mac: 'runs' },
  { argv: ['lifecycle', 'drill-done', '--json'], mac: 'runs' },
  { argv: ['keychain', 'authorize', 'cswap'], mac: 'runs' },
  { argv: ['keychain', 'check-launchd', '--live', '--json'], mac: 'runs' },
];

function everyOperation(): LifecycleOperation[] {
  const named = new Set<LifecycleOperation>(Object.values(PHASE_RULES).flatMap((rules) => [...rules]));
  for (const operation of [...named]) if (!operation.endsWith(':dry-run')) named.add(`${operation}:dry-run`);
  return [...named].sort();
}

const FENCED_FAMILIES = [
  'import-cswap', 'undo-cswap', 'retire-cswap', 'report-cutover', 'cutover-begin', 'cutover-commit', 'cutover-abort', 'cutover-remeasure',
  'auto:drill-begin', 'auto:drill-abort', 'lifecycle-drill-done', 'keychain-authorize-cswap', 'keychain-check-launchd-live',
];

function inFencedFamily(operation: string): boolean {
  return FENCED_FAMILIES.some((family) => operation === family || operation.startsWith(`${family}:`));
}

describe('greenfield lifecycle marker (G2a)', () => {
  it('the readers expose greenfield on a marked row and nothing on a Mac row', () => {
    const greenfield = greenfieldHome();
    const mac = macCutoverHome();
    const read = lifecyclePhase(greenfield.dbPath);
    assert.deepEqual(read, { available: true, phase: 'cutover', greenfield: true });
    assert.deepEqual(lifecyclePhase(mac.dbPath), { available: true, phase: 'cutover' });
    const greenfieldStore = openStore(greenfield.dbPath);
    const macStore = openStore(mac.dbPath);
    try {
      assert.equal(Reflect.get(phase(greenfieldStore), 'greenfield'), true);
      assert.equal('greenfield' in phase(macStore), false);
    } finally { greenfieldStore.close(); macStore.close(); }
  });

  it('admission refuses every form of each fenced family on a greenfield row, ahead of the dry-run return', () => {
    const store = openStore(greenfieldHome().dbPath);
    try {
      for (const operation of everyOperation()) {
        const result = assertAdmitted(store, operation);
        if (inFencedFamily(operation)) {
          assert.deepEqual([operation, result.ok, result.code], [operation, false, GREENFIELD_NO_CSWAP]);
        } else {
          assert.notEqual(result.code, GREENFIELD_NO_CSWAP, operation);
          const admitted = PHASE_RULES.cutover.has(operation) || operation.endsWith(':dry-run');
          assert.deepEqual([operation, result.ok], [operation, admitted]);
        }
      }
    } finally { store.close(); }
  });

  it('a Mac cutover row is admitted exactly by PHASE_RULES and never sees the greenfield refusal', () => {
    const store = openStore(macCutoverHome().dbPath);
    try {
      for (const operation of everyOperation()) {
        const result = assertAdmitted(store, operation);
        const admitted = PHASE_RULES.cutover.has(operation) || operation.endsWith(':dry-run');
        assert.deepEqual([operation, result.ok, result.code], [operation, admitted, admitted ? undefined : 'phase=cutover']);
      }
    } finally { store.close(); }
  });

  it('transition() refuses greenfield-no-transition and leaves the row and its marker unchanged', () => {
    const fixture = greenfieldHome();
    const before = rawRow(fixture.dbPath);
    const store = openStore(fixture.dbPath);
    try {
      for (const to of ['undoing', 'retired'] as const) {
        const result = transition(store, to, LATER, null);
        assert.deepEqual([to, result.ok, result.code], [to, false, 'greenfield-no-transition']);
      }
    } finally { store.close(); }
    assert.deepEqual(rawRow(fixture.dbPath), before);
  });

  it('every lifecycle UPDATE in src carries the greenfield write guard', () => {
    const src = join(__dirname, '..', '..', 'src');
    const unguarded: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!name.endsWith('.ts')) continue;
        const text = readFileSync(path, 'utf8');
        for (let at = text.indexOf('UPDATE lifecycle'); at >= 0; at = text.indexOf('UPDATE lifecycle', at + 1)) {
          const statement = text.slice(at, text.indexOf('.run(', at));
          if (!statement.includes('NOT_GREENFIELD')) unguarded.push(`${relative(src, path)}:${text.slice(0, at).split('\n').length}`);
        }
      }
    };
    walk(src);
    assert.deepEqual(unguarded, []);
  });

  for (const form of FENCED_FORMS) {
    const label = `${form.argv.join(' ')}${form.env ? ' (fault injection)' : ''}`;

    it(`qlb ${label} refuses greenfield-no-cswap at command entry and writes nothing`, async () => {
      const fixture = greenfieldHome();
      const journal = join(fixture.home, '.qlb', 'journal', 'retire-cswap.json');
      if (form.argv[0] === 'retire') {
        mkdirSync(dirname(journal), { recursive: true });
        writeFileSync(journal, '{}\n');
      }
      const before = snapshot(fixture.home);
      const match = resolveCommand(form.argv, discoverCommands());
      assert.ok(match, label);
      const stderr: string[] = [];
      const code = await runExecutingCommand(match, context(fixture, form.env ?? {}, stderr));
      assert.equal(code, 3, stderr.join('\n'));
      assert.match(stderr.join('\n'), new RegExp(`refused: ${GREENFIELD_NO_CSWAP}`));
      assertNothingWritten(before, snapshot(fixture.home));
    });

    it(`qlb ${label} on a Mac cutover row is not touched by the greenfield fence`, async () => {
      const fixture = macCutoverHome();
      const resolved = resolveCommand(form.argv, discoverCommands());
      assert.ok(resolved, label);
      let executed = false;
      const stderr: string[] = [];
      const code = await runExecutingCommand({
        command: { name: resolved.command.name, execute: async () => { executed = true; return 0; } },
        args: resolved.args,
      }, context(fixture, form.env ?? {}, stderr));
      assert.doesNotMatch(stderr.join('\n'), /greenfield/);
      if (form.mac === 'runs') assert.deepEqual([code, executed], [0, true], stderr.join('\n'));
      else {
        assert.deepEqual([code, executed], [3, false]);
        assert.match(stderr.join('\n'), /refused: phase=cutover/);
      }
    });
  }

  it('the entry check reads a missing store without creating it', async () => {
    const fixture = freshHome();
    const resolved = resolveCommand(['undo', 'cswap', '--dry-run'], discoverCommands());
    assert.ok(resolved);
    let executed = false;
    const code = await runExecutingCommand({
      command: { name: resolved.command.name, execute: async () => { executed = true; return 0; } },
      args: resolved.args,
    }, context(fixture, {}, []));
    assert.deepEqual([code, executed, existsSync(fixture.dbPath)], [0, true, false]);
  });

  it('lifecycle status shows the marker', async () => {
    const fixture = greenfieldHome();
    const lifecycle = resolveCommand(['lifecycle', 'status'], discoverCommands());
    assert.ok(lifecycle);
    const stderr: string[] = [];
    assert.equal(await runExecutingCommand(lifecycle, context(fixture, {}, stderr)), 0);
    assert.deepEqual(stderr, ['lifecycle: cutover (greenfield)']);
    const json = resolveCommand(['lifecycle', 'status', '--json'], discoverCommands());
    assert.ok(json);
    const stdout: string[] = [];
    assert.equal(await runExecutingCommand(json, context(fixture, {}, [], stdout)), 0);
    const status = JSON.parse(stdout[0]!) as Record<string, unknown>;
    assert.deepEqual([status.state, status.note, status.greenfield, status.window], ['cutover', 'greenfield', true, null]);
  });
});

describe('marker-aware doctor rows (G2a)', () => {
  it('lifecycle:window and lifecycle:drill are N/A on a greenfield row', () => {
    const { dbPath } = greenfieldHome();
    for (const kind of ['window', 'drill'] as const) {
      assert.deepEqual([kind, lifecycleCheck({ dbPath }, kind, LATER).level], [kind, 'N/A']);
    }
  });

  it('cswap:agent is N/A on a greenfield row and never probes launchd', () => {
    const { dbPath } = greenfieldHome();
    let probed = false;
    const result = cswapAgentCheck(lifecyclePhase(dbPath), { status: () => { probed = true; return 'loaded'; } });
    assert.deepEqual([result.level, probed], ['N/A', false]);
  });

  it('codex:first-switch is N/A on a greenfield row until Linux Codex (M2), however long ago began_at was', () => {
    const { dbPath } = greenfieldHome();
    const result = codexFirstSwitchCheck(dbPath, lifecyclePhase(dbPath), LATER);
    assert.equal(result.level, 'N/A');
    assert.equal(result.code, undefined);
  });

  it('the doctor row for codex:first-switch is N/A on a greenfield row with Codex switching dark or on, and a Mac row keeps its dark INFO', () => {
    const greenfield = greenfieldHome();
    const mac = macCutoverHome();
    const level = (fixture: Fixture, flagEnabled: boolean) =>
      codexFirstSwitchDoctorCheck(fixture.dbPath, lifecyclePhase(fixture.dbPath), LATER, flagEnabled).level;
    assert.deepEqual([level(greenfield, false), level(greenfield, true), level(mac, false)], ['N/A', 'N/A', 'INFO']);
  });

  it('lifecycle:phase names the greenfield row', () => {
    const { dbPath } = greenfieldHome();
    const result = lifecyclePhaseCheck(lifecyclePhase(dbPath));
    assert.deepEqual([result.level, result.message], ['PASS', 'phase=cutover (greenfield)']);
  });

  it('qlb doctor on a greenfield home changes only the marker-aware rows, and none of them warns', () => {
    const run = (fixture: Fixture) => {
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], {
        encoding: 'utf8', timeout: 120_000,
        env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: fixture.home, HOME: fixture.home, QLB_DB_PATH: fixture.dbPath },
      });
      assert.ok(result.status === 0 || result.status === 1, result.stderr);
      const report = JSON.parse(result.stdout) as { checks: Array<{ name: string; level: string; message: string }> };
      return new Map(report.checks.map((check) => [check.name, { ...check, message: check.message.replaceAll(fixture.home, '<home>') }]));
    };
    const greenfield = greenfieldHome();
    const unmarked = greenfieldHome();
    const db = new DatabaseSync(unmarked.dbPath);
    try { db.prepare('UPDATE lifecycle SET note = NULL').run(); } finally { db.close(); }
    const marked = run(greenfield);
    const plain = run(unmarked);
    const markerAware = ['lifecycle:window', 'lifecycle:drill', 'cswap:agent', 'codex:first-switch', 'lifecycle:phase'];
    assert.deepEqual([...marked.keys()].sort(), [...plain.keys()].sort());
    for (const [name, check] of marked) {
      if (markerAware.includes(name)) continue;
      const other = plain.get(name)!;
      assert.deepEqual([name, check.level, check.message], [name, other.level, other.message]);
    }
    assert.deepEqual(markerAware.map((name) => [name, marked.get(name)?.level]), [
      ['lifecycle:window', 'N/A'], ['lifecycle:drill', 'N/A'], ['cswap:agent', 'N/A'], ['codex:first-switch', 'N/A'], ['lifecycle:phase', 'PASS'],
    ]);
    assert.deepEqual(markerAware.map((name) => [name, plain.get(name)?.level]), [
      ['lifecycle:window', 'WARN'], ['lifecycle:drill', 'WARN'], ['cswap:agent', 'WARN'], ['codex:first-switch', 'INFO'], ['lifecycle:phase', 'PASS'],
    ]);
  });
});
