import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { greenfieldFencedCommand, runExecutingCommand } from '../src/app';
import { defaultConfig } from '../src/config';
import { readLinuxCredentialKeyId, selectBackendKind } from '../src/credential-backends';
import { CREDENTIAL_PIN_KEY, parseCredentialPin } from '../src/credential-pin';
import {
  GREENFIELD_EVIDENCE_KEY, greenfieldEntryDecision, initGreenfield, type GreenfieldEntryFacts, type GreenfieldPass, type GreenfieldStep,
} from '../src/greenfield';
import {
  PHASE_RULES, abortCutoverBegin, admissionRefusal, assertAdmittedInConnection, beginRetirementFence, clearRetirementFence, closeLifecycle,
  completeCutoverBegin, greenfieldFenced, insertGreenfieldRow, transition, type LifecycleOperation, type LifecycleResult, type LifecycleState,
} from '../src/lifecycle';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';
import type { TraceState } from '../src/trace-state';
import { FakeHost, MACHINE_ID } from '../test-support/greenfield-fixtures';

type Note = string | null;
type ModelOpenRow = { state: string; note: Note; preFence: string | null };
type ModelStore = 'missing' | 'unreadable' | {
  open: ModelOpenRow | null; otherRows: number; pin: 'malformed' | { machine: 'this' | 'other'; key: 'this' | 'other' } | null; evidence: boolean;
};
type ModelWorld = { store: ModelStore; key: boolean; credentials: boolean };
type Scenario = {
  platform: 'linux' | 'darwin'; stage: 'dark' | 'm1' | 'm2'; attested: boolean; machineReadable: boolean;
  evidence1: TraceState; credentialsAppear: boolean; evidence2: TraceState; rowAtKeyReady: boolean;
  inject: 'none' | 'plain-row' | 'greenfield-init'; crash: GreenfieldStep | null;
};
type Writer =
  | { kind: 'transition'; to: LifecycleState; note: Note }
  | { kind: 'begin-retirement-fence' | 'clear-retirement-fence' | 'complete-cutover-begin' | 'abort-cutover-begin' | 'close' };

const ROOT = process.cwd();
const fixture = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/linux-greenfield-model-cases.json'), 'utf8')) as {
  decision: { digits: Array<{ name: string; values: unknown[] }>; runs: Array<[string, number]> };
  admission: { ops: string[]; families: string[]; fenced: boolean[]; rows: Array<{ state: LifecycleState; note: Note; refusals: Array<string | null> }> };
  commandEntry: {
    tokens: string[]; maxArgs: number; familyForms: Array<{ family: string; command: string; args: string[] }>;
    commands: Array<{ command: string; runs: Array<[boolean, number]> }>;
  };
  writers: { writers: Writer[]; cases: Array<{ row: ModelOpenRow | null; results: Array<[string | null, string | null]> }> };
  hostBackend: Array<[NodeJS.Platform, string]>;
  init: Array<{ prior: string; before: ModelWorld; scenario: Scenario; outcome: string; world: ModelWorld }>;
};

const OTHER_NOTE = 'an operator note';
const OTHER_MACHINE_ID = 'fedcba9876543210fedcba9876543210';
const OTHER_KEY_ID = 'ab'.repeat(16);
const NOW = Date.UTC(2026, 11, 9);
const MARKERS = ['greenfield', 'cutover-begin-in-progress', 'cswap-restore-pending', 'retirement-in-progress'];

/** The model's `other` note is any text that is not one of the markers. */
const noteValue = (note: Note): Note => note === 'other' ? OTHER_NOTE : note;
const noteName = (note: unknown): string => note === null ? 'null' : MARKERS.includes(note as string) ? note as string : 'other';

function* expand<T>(runs: Array<[T, number]>): Generator<T> {
  for (const [value, count] of runs) for (let i = 0; i < count; i += 1) yield value;
}

/** The single-quoted literals of `export type <name> = ...;` in a source file. */
function literalUnion(file: string, name: string): string[] {
  const source = readFileSync(join(ROOT, 'src', file), 'utf8');
  const match = new RegExp(`export type ${name} =([^;]*);`).exec(source);
  assert.ok(match, `${name} in src/${file}`);
  return [...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Every list of at most `max` tokens: by length, then lexicographically with the first word most significant. */
function argLists(tokens: string[], max: number): string[][] {
  const lists: string[][] = [[]];
  let previous: string[][] = [[]];
  for (let length = 1; length <= max; length += 1) {
    previous = previous.flatMap((list) => tokens.map((token) => [...list, token]));
    lists.push(...previous);
  }
  return lists;
}

describe('greenfield entry rule replay', () => {
  const { digits, runs } = fixture.decision;

  it('models every fact greenfieldEntryDecision reads, over every value the code can give it', () => {
    const factDigits = {
      site: ['platform', 'stage'], attested: ['attested'], backend: ['backend'], machineId: ['machineId'], initialised: ['initialised'],
      passes: ['passes'], key: ['key'], inTransaction: ['inTransaction'],
    } satisfies Record<keyof GreenfieldEntryFacts, string[]>;
    assert.deepEqual(digits.map((d) => d.name), Object.values(factDigits).flat());
    const values = (name: string): string[] => digits.find((d) => d.name === name)!.values.map(String);
    const traces = literalUnion('trace-state.ts', 'TraceState');
    assert.deepEqual(sorted(values('stage')), sorted(literalUnion('linux-stage.ts', 'LinuxPortStage')));
    assert.deepEqual(sorted(values('backend')), sorted(['pending', 'unknown', ...literalUnion('credential-backends.ts', 'CredentialBackendKind')]));
    assert.deepEqual(sorted(values('initialised')), sorted(['pending', 'none', 'unknown', ...literalUnion('credential-pin.ts', 'PinComparison')]));
    assert.deepEqual(sorted(values('inTransaction')), sorted(['pending', ...traces]));
    const passes = digits.find((d) => d.name === 'passes')!.values as string[][];
    assert.deepEqual(sorted(passes.flat()), sorted(traces.flatMap((c) => traces.map((e) => `${c}/${e}`))));
    assert.ok(passes.some((list) => list.length === 0) && passes.some((list) => list.length === 2), 'zero, one and two passes');
  });

  it('agrees with the model on every input', () => {
    const domains = digits.map((d) => d.values);
    const passLists = (domains[6] as string[][]).map((list) => list.map((pass): GreenfieldPass => {
      const [content, evidence] = pass.split('/') as [TraceState, TraceState];
      return { content, evidence };
    }));
    const total = domains.reduce((n, values) => n * values.length, 1);
    assert.equal(runs.reduce((n, [, count]) => n + count, 0), total);
    const expected = expand(runs);
    const index = domains.map(() => 0);
    for (let n = 0; n < total; n += 1) {
      const [platform, stage, attested, backend, machineId, initialised, , key, inTransaction] = index.map((i, d) => domains[d][i]);
      const facts = {
        site: { platform, stage }, attested, backend, machineId, initialised, passes: passLists[index[6]], key, inTransaction,
      } as GreenfieldEntryFacts;
      const decision = greenfieldEntryDecision(facts);
      const name = decision.kind === 'refuse' ? decision.code : decision.kind;
      const want = expected.next().value;
      if (name !== want) assert.fail(`${JSON.stringify(facts)}: code ${name}, model ${want}`);
      for (let d = index.length - 1; d >= 0; d -= 1) {
        index[d] += 1;
        if (index[d] < domains[d].length) break;
        index[d] = 0;
      }
    }
  });
});

describe('greenfield admission replay', () => {
  const { ops, families, fenced, rows } = fixture.admission;
  const lifecycleSource = readFileSync(join(ROOT, 'src/lifecycle.ts'), 'utf8');

  it('models every lifecycle state, operation, operation form and fenced family the code has', () => {
    const operations = literalUnion('lifecycle.ts', 'LifecycleOperation');
    const missing = operations.filter((op) => !ops.includes(op));
    assert.deepEqual(missing, [], 'LifecycleOperation literals the model lacks');
    const bases = new Set(ops.map((op) => op.replace(/:(dry-run|resume|dry-run-record)$/, '')));
    assert.deepEqual([...bases].filter((base) => !operations.includes(base)), [], 'model operations the code lacks');
    for (const rule of Object.values(PHASE_RULES)) for (const op of rule) assert.ok(ops.includes(op), `PHASE_RULES operation ${op}`);
    const states = literalUnion('lifecycle.ts', 'LifecycleState');
    assert.deepEqual(sorted(Object.keys(PHASE_RULES)), sorted(states));
    assert.deepEqual(sorted(rows.map((row) => row.state)), sorted(states));
    const list = /const GREENFIELD_FENCED_FAMILIES[^=]*=\s*\[([^\]]*)\]/.exec(lifecycleSource);
    assert.ok(list, 'GREENFIELD_FENCED_FAMILIES in src/lifecycle.ts');
    assert.deepEqual(sorted([...list[1].matchAll(/'([^']*)'/g)].map((m) => m[1])), sorted(families));
  });

  it('greenfieldFenced fences exactly every form of the fenced families', () => {
    ops.forEach((op, i) => assert.equal(greenfieldFenced(op as LifecycleOperation), fenced[i], op));
  });

  it('admissionRefusal agrees with the model on every row and operation form', () => {
    for (const row of rows) {
      ops.forEach((op, i) => {
        assert.equal(admissionRefusal({ state: row.state, note: noteValue(row.note) }, op as LifecycleOperation), row.refusals[i], `${JSON.stringify(row.note)} ${row.state} ${op}`);
      });
    }
  });

  it('admission from the store agrees with the model for every open row and for no row', () => {
    const dir = mkdtempSync(join(process.env.QLB_HOME!, 'gf-admission-'));
    const dbPath = join(dir, 'qlb.db');
    openStore(dbPath).close();
    const db = new DatabaseSync(dbPath);
    try {
      for (const row of rows.filter((r) => r.state !== 'pre-cutover' || r.note === null)) {
        db.exec('DELETE FROM lifecycle');
        if (row.state !== 'pre-cutover') {
          db.prepare('INSERT INTO lifecycle (id, state, began_at, note) VALUES (1, ?, 1, ?)').run(row.state, noteValue(row.note));
        }
        ops.forEach((op, i) => {
          const result = assertAdmittedInConnection(db, op as LifecycleOperation);
          assert.equal(result.ok ? null : result.code, row.refusals[i], `${JSON.stringify(row.note)} ${row.state} ${op}`);
        });
      }
    } finally { db.close(); }
  });
});

describe('greenfield command-entry replay', () => {
  const { tokens, maxArgs, familyForms, commands } = fixture.commandEntry;
  const registry = discoverCommands().map((command) => command.name);
  const named = new Map(commands.map(({ command, runs }) => [command, runs]));

  it('models every command and word greenfieldFencedCommand names', () => {
    const literals = [...greenfieldFencedCommand.toString().matchAll(/(['"])(.*?)\1/g)].map((m) => m[2]);
    const commandLiterals = literals.filter((literal) => registry.includes(literal));
    const wordLiterals = literals.filter((literal) => !registry.includes(literal));
    assert.deepEqual(commandLiterals.filter((command) => !named.has(command)), [], 'commands the model lacks');
    assert.deepEqual(wordLiterals.filter((word) => !tokens.includes(word)), [], 'argument words the model lacks');
    assert.deepEqual([...named.keys()].filter((command) => command !== 'other' && !registry.includes(command)), [], 'model commands the registry lacks');
  });

  it('agrees with the model for every registry command on every argument list', () => {
    const lists = argLists(tokens, maxArgs);
    for (const name of registry) {
      const expected = [...expand(named.get(name) ?? named.get('other')!)];
      assert.equal(expected.length, lists.length);
      lists.forEach((args, i) => assert.equal(greenfieldFencedCommand(name, args), expected[i], `${name} ${args.join(' ')}`));
    }
  });

  it('refuses each fenced family at command entry on a greenfield row, before the command runs', async () => {
    const home = mkdtempSync(join(process.env.QLB_HOME!, 'gf-entry-'));
    const dbPath = defaultConfig(home).dbPath;
    openStore(dbPath).close();
    const db = new DatabaseSync(dbPath);
    try { insertGreenfieldRow(db, NOW); } finally { db.close(); }
    const config = { ...defaultConfig(home), dbPath };
    for (const { family, command, args } of familyForms) {
      const match = resolveCommand([...command.split(' '), ...args], discoverCommands());
      assert.ok(match, family);
      assert.deepEqual([match.command.name, match.args], [command, args], family);
      let executed = false;
      const stderr: string[] = [];
      const context: CommandContext = {
        config, env: { QLB_TEST_MODE: '1', QLB_HOME: home }, home, stdout: () => {}, stderr: (message) => stderr.push(message),
        loadConfig: () => config, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      };
      const code = await runExecutingCommand({ command: { name: match.command.name, execute: async () => { executed = true; return 0; } }, args }, context);
      assert.deepEqual([code, executed, stderr], [3, false, [`qlb ${command}: refused: greenfield-no-cswap`]], family);
    }
  });
});

describe('greenfield lifecycle writer replay', () => {
  const OWNER = { pid: 4242, lstart: 'Tue Dec  1 00:00:00 2026' };

  function run(store: Store, writer: Writer): LifecycleResult {
    switch (writer.kind) {
      case 'transition': return transition(store, writer.to, NOW, writer.note === 'keep' ? undefined : noteValue(writer.note));
      case 'begin-retirement-fence': return beginRetirementFence(store);
      case 'clear-retirement-fence': return clearRetirementFence(store);
      case 'complete-cutover-begin': return completeCutoverBegin(store, 1, OWNER);
      case 'abort-cutover-begin': return abortCutoverBegin(store, 1, OWNER, 'replay', NOW);
      case 'close': return closeLifecycle(store, 1, OTHER_NOTE, NOW);
    }
  }

  it('every writer on every open row agrees with the model, and none changes a greenfield row', () => {
    const dir = mkdtempSync(join(process.env.QLB_HOME!, 'gf-writers-'));
    const store = openStore(join(dir, 'qlb.db'));
    const db = new DatabaseSync(store.dbPath);
    const stored = (): string | null => {
      const row = db.prepare('SELECT * FROM lifecycle WHERE id = 1').get() as Record<string, unknown> | undefined;
      if (row === undefined) return null;
      const stamp = (field: string): string => row[field] === null ? '0' : '1';
      return `${row.state}|${noteName(row.note)}|${row.pre_fence_state ?? 'null'}|${stamp('undo_began_at')}${stamp('rollback_at')}${stamp('retired_at')}`;
    };
    try {
      for (const { row, results } of fixture.writers.cases) {
        fixture.writers.writers.forEach((writer, i) => {
          db.exec('DELETE FROM lifecycle');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run('cutover.beginOwner', JSON.stringify({ lifecycleId: 1, ...OWNER }));
          if (row !== null) {
            db.prepare('INSERT INTO lifecycle (id, state, began_at, note, pre_fence_state) VALUES (1, ?, 1, ?, ?)')
              .run(row.state, noteValue(row.note), row.preFence);
          }
          const result = run(store, writer);
          assert.deepEqual([result.ok ? null : result.code, stored()], results[i], `${JSON.stringify(writer)} on ${JSON.stringify(row)}`);
        });
      }
    } finally {
      db.close();
      store.close();
    }
  });
});

describe('greenfield init replay', () => {
  it('picks the backend the model picks for each platform', () => {
    for (const [platform, backend] of fixture.hostBackend) assert.equal(selectBackendKind({ platform }), backend, platform);
  });

  class Crash extends Error {
    constructor(readonly step: GreenfieldStep) { super(`crash at ${step}`); }
  }

  interface Home { home: string; qlbDir: string; dbPath: string; host: FakeHost }

  const credentialsFile = (h: Home): string => join(h.qlbDir, 'credentials-linux.json');

  function writeCredentials(h: Home): void {
    mkdirSync(h.qlbDir, { recursive: true, mode: 0o700 });
    writeFileSync(credentialsFile(h), JSON.stringify({ version: 1, algo: 'aes-256-gcm', items: {} }), { mode: 0o600 });
  }

  function withDb(h: Home, fn: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(h.dbPath);
    try { fn(db); } finally { db.close(); }
  }

  function pinValue(h: Home, pin: NonNullable<Exclude<ModelStore, 'missing' | 'unreadable'>['pin']>): string {
    if (pin === 'malformed') return 'not a pin';
    const machineId = pin.machine === 'this' ? MACHINE_ID : OTHER_MACHINE_ID;
    const keyId = pin.key === 'this' ? readLinuxCredentialKeyId(h.qlbDir) : OTHER_KEY_ID;
    return JSON.stringify({ kind: 'linux-file', machineId, keyId });
  }

  function seed(h: Home, world: ModelWorld): void {
    if (world.key) {
      mkdirSync(h.qlbDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(h.qlbDir, '.credkey'), randomBytes(32), { mode: 0o600 });
    }
    if (world.credentials) writeCredentials(h);
    const { store } = world;
    if (store === 'missing') return;
    if (store === 'unreadable') {
      mkdirSync(h.qlbDir, { recursive: true, mode: 0o700 });
      writeFileSync(h.dbPath, 'not a database\n'.repeat(512));
      return;
    }
    openStore(h.dbPath).close();
    withDb(h, (db) => {
      if (store.open !== null) {
        db.prepare('INSERT INTO lifecycle (state, began_at, note, pre_fence_state) VALUES (?, 1, ?, ?)')
          .run(store.open.state, noteValue(store.open.note), store.open.preFence);
      }
      for (let i = 0; i < store.otherRows; i += 1) db.exec("INSERT INTO lifecycle (state, began_at) VALUES ('pre-cutover', 1)");
      if (store.pin !== null) db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(CREDENTIAL_PIN_KEY, pinValue(h, store.pin));
      if (store.evidence) db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(GREENFIELD_EVIDENCE_KEY, '{}');
    });
  }

  /** The world as the model sees it, through a writable open so a rolled-back transaction reads as the next open sees it. */
  function observe(h: Home): ModelWorld {
    const files = { key: existsSync(join(h.qlbDir, '.credkey')), credentials: existsSync(credentialsFile(h)) };
    if (!existsSync(h.dbPath)) return { store: 'missing', ...files };
    let store: ModelStore;
    try {
      const db = new DatabaseSync(h.dbPath);
      try {
        const lifecycle = db.prepare('SELECT state, note, pre_fence_state FROM lifecycle ORDER BY id').all() as Array<Record<string, unknown>>;
        const open = lifecycle.filter((row) => row.state !== 'pre-cutover' && row.state !== 'closed');
        assert.ok(open.length <= 1, 'at most one open row');
        const config = (key: string): string | undefined => (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value;
        const rawPin = config(CREDENTIAL_PIN_KEY);
        const pin = rawPin === undefined ? null : parseCredentialPin(rawPin);
        store = {
          open: open.length === 0 ? null : { state: String(open[0].state), note: open[0].note === null ? null : noteName(open[0].note), preFence: (open[0].pre_fence_state as string | null) ?? null },
          otherRows: lifecycle.length - open.length,
          pin: rawPin === undefined ? null : pin === null ? 'malformed' : {
            machine: pin.machineId === MACHINE_ID ? 'this' : 'other', key: pin.keyId === readLinuxCredentialKeyId(h.qlbDir) ? 'this' : 'other',
          },
          evidence: config(GREENFIELD_EVIDENCE_KEY) !== undefined,
        };
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      store = 'unreadable';
    }
    return { store, ...files };
  }

  function setEvidence(host: FakeHost, trace: TraceState): void {
    host.answers.set('python3', { kind: 'exited', status: 0, stdout: trace === 'present' ? 'present\n' : 'absent\n', stderr: '' });
    host.answers.set('crontab -l', trace === 'unknown' ? { kind: 'failed', reason: 'timed out' } : { kind: 'exited', status: 1, stdout: '', stderr: 'no crontab for u\n' });
  }

  /** Another process's write at a step: a pre-cutover row, or a whole greenfield init when no row is open. */
  function inject(h: Home, kind: 'plain-row' | 'greenfield-init'): void {
    withDb(h, (db) => {
      if (kind === 'plain-row') {
        db.exec("INSERT INTO lifecycle (state, began_at) VALUES ('pre-cutover', 1)");
        return;
      }
      if (db.prepare("SELECT 1 FROM lifecycle WHERE closed_at IS NULL AND state <> 'pre-cutover'").get() !== undefined) return;
      db.exec('BEGIN IMMEDIATE');
      insertGreenfieldRow(db, NOW);
      const pin = JSON.stringify({ kind: 'linux-file', machineId: MACHINE_ID, keyId: readLinuxCredentialKeyId(h.qlbDir) });
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(CREDENTIAL_PIN_KEY, pin);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(GREENFIELD_EVIDENCE_KEY, '{}');
      db.exec('COMMIT');
    });
  }

  function replay(before: ModelWorld, sc: Scenario): { outcome: string; world: ModelWorld } {
    const home = mkdtempSync(join(process.env.QLB_HOME!, 'gf-home-'));
    const root = mkdtempSync(join(process.env.QLB_HOME!, 'gf-root-'));
    const h: Home = { home, qlbDir: join(home, '.qlb'), dbPath: defaultConfig(home).dbPath, host: new FakeHost(root, sc.machineReadable ? MACHINE_ID : null) };
    seed(h, before);
    assert.deepEqual(observe(h), before, 'seeded world');
    setEvidence(h.host, sc.evidence1);
    let pass = 1;
    h.host.onRun = () => {
      if (pass === 1 && sc.credentialsAppear && !existsSync(credentialsFile(h))) writeCredentials(h);
    };
    const onStep = (step: GreenfieldStep): void => {
      if (step === 'first-pass') {
        pass = 2;
        setEvidence(h.host, sc.evidence2);
      }
      if (step === 'key-ready' && sc.rowAtKeyReady) inject(h, 'plain-row');
      if (step === 'second-pass' && sc.inject !== 'none') inject(h, sc.inject);
      if (sc.crash === step) throw new Crash(step);
    };
    let outcome: string;
    try {
      const result = initGreenfield(
        { attested: sc.attested, dbPath: h.dbPath, home, env: { QLB_TEST_MODE: '1', QLB_HOME: home } },
        { ...h.host.deps(), site: { platform: sc.platform, stage: sc.stage }, onStep },
      );
      outcome = result.kind === 'refused' ? result.code : result.kind;
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
      outcome = `crashed:${error.step}`;
    }
    return { outcome, world: observe(h) };
  }

  it('every covered scenario ends with the model outcome and the model world: all of row, pin and evidence, or none', () => {
    for (const { prior, before, scenario, outcome, world } of fixture.init) {
      assert.deepEqual(replay(before, scenario), { outcome, world }, `${prior} ${JSON.stringify(scenario)}`);
    }
  });

  it('only greenfield init writes the credential pin', () => {
    const writers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.ts$/.test(entry.name) && /CREDENTIAL_PIN_KEY|credentials\.backend/.test(readFileSync(path, 'utf8'))) writers.push(path.slice(ROOT.length + 1));
      }
    };
    walk(join(ROOT, 'src'));
    assert.deepEqual(writers.sort(), ['src/credential-pin.ts', 'src/greenfield.ts']);
  });
});
