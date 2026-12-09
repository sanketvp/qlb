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
  PHASE_RULES, assertAdmitted, beginCutover, lifecycleCheck, phase, transition, type LifecycleOperation,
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
  { argv: ['pi', 'pool-inventory'], mac: 'runs' },
  { argv: ['pi', 'pool-inventory', '--json'], mac: 'runs' },
  { argv: ['pi', 'pool-inventory', '--against', 'cswap', '--json'], mac: 'runs' },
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

// TypeScript 7 exposes only its token scanner (see test/consume-closure.test.ts).
const tsAst = require('typescript/unstable/ast') as {
  createScanner: (skipTrivia: boolean, languageVariant: number, text: string) => {
    scan(): number;
    getTokenValue(): string;
    getTokenStart(): number;
    getTokenEnd(): number;
    reScanTemplateToken(isTaggedTemplate: boolean): number;
    reScanSlashToken(): number;
  };
  SyntaxKind: Record<string, number>;
};
const KIND = tsAst.SyntaxKind;
const EXPRESSION_END = new Set([
  'Identifier', 'NumericLiteral', 'StringLiteral', 'NoSubstitutionTemplateLiteral', 'TemplateTail', 'RegularExpressionLiteral',
  'CloseParenToken', 'CloseBracketToken', 'CloseBraceToken', 'ThisKeyword', 'SuperKeyword', 'TrueKeyword', 'FalseKeyword', 'NullKeyword',
].map((name) => KIND[name]!));

interface SourceLiteral { line: number; text: string; substitutions: string[] }

/** Every string and template literal in `source`; a template keeps each `${…}` as its source text. Comments are skipped. */
function sourceLiterals(source: string): SourceLiteral[] {
  const scanner = tsAst.createScanner(true, 0, source);
  const literals: SourceLiteral[] = [];
  const open: Array<{ literal: SourceLiteral; from: number } | 'brace'> = [];
  const lineAt = (at: number) => source.slice(0, at).split('\n').length;
  let previous = KIND.Unknown;
  for (let token = scanner.scan(); token !== KIND.EndOfFile; previous = token, token = scanner.scan()) {
    if ((token === KIND.SlashToken || token === KIND.SlashEqualsToken) && !EXPRESSION_END.has(previous)) token = scanner.reScanSlashToken();
    const top = open.at(-1);
    if (token === KIND.CloseBraceToken && top !== undefined && top !== 'brace') {
      open.pop();
      const substitution = source.slice(top.from, scanner.getTokenStart()).trim();
      top.literal.substitutions.push(substitution);
      token = scanner.reScanTemplateToken(false);
      top.literal.text += `\${${substitution}}${scanner.getTokenValue()}`;
      if (token === KIND.TemplateMiddle) open.push({ literal: top.literal, from: scanner.getTokenEnd() });
    } else if (token === KIND.StringLiteral || token === KIND.NoSubstitutionTemplateLiteral || token === KIND.TemplateHead) {
      const literal = { line: lineAt(scanner.getTokenStart()), text: scanner.getTokenValue(), substitutions: [] };
      literals.push(literal);
      if (token === KIND.TemplateHead) open.push({ literal, from: scanner.getTokenEnd() });
    } else if (token === KIND.OpenBraceToken) open.push('brace');
    else if (token === KIND.CloseBraceToken) open.pop();
  }
  return literals;
}

const LIFECYCLE_UPDATE = /\bupdate\s+(?:or\s+\w+\s+)?(?:\w+\s*\.\s*)?["`[]?lifecycle["`\]]?(?![\w.])/i;

/** The guard holds only as a `${NOT_GREENFIELD}` substitution that the WHERE clause ANDs in, with no top-level OR. */
function guardedUpdate(literal: SourceLiteral): boolean {
  if (!literal.substitutions.includes('NOT_GREENFIELD')) return false;
  let flat = literal.text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '');
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, '');
  const where = /\bwhere\b/i.exec(flat);
  if (!where) return false;
  const clause = flat.slice(where.index + where[0].length);
  return /\band\s+\$\{\s*NOT_GREENFIELD\s*\}/i.test(clause) && !/\bor\b/i.test(clause);
}

/** Lines of the SQL literals in `source` that update the lifecycle table without the greenfield guard. */
function unguardedLifecycleUpdates(source: string): number[] {
  return sourceLiterals(source).filter((literal) => LIFECYCLE_UPDATE.test(literal.text) && !guardedUpdate(literal)).map((literal) => literal.line);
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

  it('transition() refuses the greenfield note, which only init-greenfield writes, and leaves the row unchanged', () => {
    const fixture = freshHome();
    const store = openStore(fixture.dbPath);
    try {
      beginCutover(store, BEGAN_AT);
      const before = rawRow(fixture.dbPath);
      for (const to of ['cutover', 'undoing', 'aborted'] as const) {
        const result = transition(store, to, LATER, 'greenfield');
        assert.deepEqual([to, result.ok, result.code], [to, false, 'greenfield-note-reserved']);
        assert.deepEqual(rawRow(fixture.dbPath), before);
      }
      assert.equal(transition(store, 'cutover', LATER, 'not-greenfield').ok, true, 'any other note is still written');
    } finally { store.close(); }
  });

  it('every lifecycle UPDATE in src carries the greenfield write guard', () => {
    const src = join(__dirname, '..', '..', 'src');
    const unguarded: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!name.endsWith('.ts')) continue;
        for (const line of unguardedLifecycleUpdates(readFileSync(path, 'utf8'))) unguarded.push(`${relative(src, path)}:${line}`);
      }
    };
    walk(src);
    assert.deepEqual(unguarded, []);
  });

  it('the lifecycle UPDATE scan flags each bypass of the guard', () => {
    const bypasses: Record<string, string> = {
      'lowercase SQL': 'db.prepare(`update lifecycle set note = ? where id = ?`).run(1, 2);',
      'guard only in a comment': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ?`).run(1, 2); // AND ${NOT_GREENFIELD}',
      'guard outside the SQL literal': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ?`, NOT_GREENFIELD).run(1, 2);',
      'guard as SQL text, not a substitution': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? -- AND NOT_GREENFIELD`).run(1, 2);',
      'single-quoted SQL': "db.prepare('UPDATE lifecycle SET note = NULL').run();",
      'guard in a SQL comment': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? -- AND ${NOT_GREENFIELD}\n`).run(1, 2);',
      'guard joined by OR': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? OR ${NOT_GREENFIELD}`).run(1, 2);',
      'guard behind a top-level OR': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? OR state = ? AND ${NOT_GREENFIELD}`).run(1, 2, 3);',
      'no WHERE clause': 'db.prepare(`UPDATE lifecycle SET note = ${NOT_GREENFIELD}`).run();',
      'a .get( statement before a guarded .run(': [
        'db.prepare(`UPDATE lifecycle SET note = ? RETURNING id`).get(1);',
        'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? AND ${NOT_GREENFIELD}`).run(1, 2);',
      ].join('\n'),
      'quoted table name': 'db.prepare(`UPDATE "lifecycle" SET note = ? WHERE id = ?`).run(1, 2);',
      'UPDATE OR IGNORE': 'db.prepare(`UPDATE OR IGNORE lifecycle SET note = ? WHERE id = ?`).run(1, 2);',
      'schema-qualified table': 'db.prepare(`UPDATE main.lifecycle SET note = ? WHERE id = ?`).run(1, 2);',
    };
    for (const [name, source] of Object.entries(bypasses)) {
      assert.deepEqual([name, unguardedLifecycleUpdates(source)], [name, [1]]);
    }
  });

  it('the lifecycle UPDATE scan accepts guarded statements and ignores other text', () => {
    const accepted: Record<string, string> = {
      'one-line guard': 'db.prepare(`UPDATE lifecycle SET note = ? WHERE id = ? AND ${NOT_GREENFIELD}`).run(1, 2);',
      'multi-line guard': 'db.prepare(`UPDATE lifecycle SET note = ?\n  WHERE id = ?\n  AND ${ NOT_GREENFIELD }`).run(1, 2);',
      'parenthesized OR': "db.prepare(`UPDATE lifecycle SET a = ? WHERE id = ? AND (note IS NULL OR note NOT IN (?, ?)) AND ${NOT_GREENFIELD}`).run(1);",
      'built SET list': "db.prepare(`UPDATE lifecycle SET ${fields.join(', ')} WHERE id = ? AND ${NOT_GREENFIELD}`).run(...values);",
      'regex literal holding a backtick': 'const re = /`/;\ndb.prepare(`UPDATE lifecycle SET a = 1 WHERE id = ? AND ${NOT_GREENFIELD}`).run(1);',
      'nested template in a substitution': 'db.prepare(`UPDATE lifecycle SET a = ${`x${1}`} WHERE id = ? AND ${NOT_GREENFIELD}`).run(1);',
      'comment only': '// UPDATE lifecycle SET note = NULL\n/* update lifecycle */',
      'other table': 'db.prepare(`UPDATE lifecycle_audit SET note = NULL`).run();',
    };
    for (const [name, source] of Object.entries(accepted)) {
      assert.deepEqual([name, unguardedLifecycleUpdates(source)], [name, []]);
    }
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

  it('qlb pi pool-inventory --against slots is not fenced on a greenfield row', async () => {
    for (const argv of [['pi', 'pool-inventory', '--against', 'slots'], ['pi', 'pool-inventory', '--against', 'slots', '--record', '--json']]) {
      const resolved = resolveCommand(argv, discoverCommands());
      assert.ok(resolved);
      let executed = false;
      const stderr: string[] = [];
      const code = await runExecutingCommand({
        command: { name: resolved.command.name, execute: async () => { executed = true; return 0; } },
        args: resolved.args,
      }, context(greenfieldHome(), {}, stderr));
      assert.deepEqual([argv.join(' '), code, executed, stderr], [argv.join(' '), 0, true, []]);
    }
  });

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

/** Runs the built CLI on `fixture`; consume and status are legacy commands that never reach runExecutingCommand. */
function runCli(fixture: Fixture, argv: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), ...argv], {
    encoding: 'utf8', timeout: 60_000,
    env: {
      ...process.env, QLB_TEST_MODE: '1', QLB_HOME: fixture.home, HOME: fixture.home, QLB_DB_PATH: fixture.dbPath,
      QLB_CONFIG_PATH: join(fixture.home, 'config.json'), QLB_PLUGINS_DIR: join(fixture.home, 'plugins'),
      QLB_PI_AUTH_JSON_PATH: join(fixture.home, 'missing-pi-auth.json'),
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function cswapAnthropicState(dbPath: string): unknown {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT state FROM migrations WHERE store = 'cswap-anthropic'").get() as { state?: unknown } | undefined)?.state;
  } finally { db.close(); }
}

describe('greenfield fences on C-swap consume and window readers (SAN-379)', () => {
  const consumeForms = (dbPath: string): string[][] => [
    ['consume', 'enable', '--provider', 'anthropic'],
    ['consume', 'enable', '--provider', 'anthropic', '--json'],
    ['consume', 'enable', '--provider', 'anthropic', '--db', dbPath],
    ['consume', 'disable', '--provider', 'anthropic'],
    ['consume', 'disable', '--provider', 'anthropic', '--json', '--db', dbPath],
  ];

  it('qlb consume enable|disable refuses greenfield-no-cswap on a greenfield row and writes nothing', () => {
    const fixture = greenfieldHome();
    for (const argv of consumeForms(fixture.dbPath)) {
      const before = snapshot(fixture.home);
      const result = runCli(fixture, argv);
      assert.deepEqual([argv.join(' '), result.status], [argv.join(' '), 3], result.stderr);
      assert.match(result.stderr, new RegExp(`^qlb consume ${argv[1]}: refused: ${GREENFIELD_NO_CSWAP}$`, 'm'));
      assertNothingWritten(before, snapshot(fixture.home));
    }
    assert.equal(existsSync(join(dirname(fixture.dbPath), 'consume-anthropic.json')), false);
  });

  it('qlb consume status still answers on a greenfield row', () => {
    const result = runCli(greenfieldHome(), ['consume', 'status', '--provider', 'anthropic', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).state, 'NATIVE');
  });

  it('qlb consume enable and disable on a Mac cutover row are unchanged', () => {
    const fixture = macCutoverHome();
    const marker = join(dirname(fixture.dbPath), 'consume-anthropic.json');
    const enabled = runCli(fixture, ['consume', 'enable', '--provider', 'anthropic', '--json']);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.deepEqual([JSON.parse(enabled.stdout).state, cswapAnthropicState(fixture.dbPath), existsSync(marker)], ['CONSUMED', 'CONSUMED', true]);
    const disabled = runCli(fixture, ['consume', 'disable', '--provider', 'anthropic', '--json']);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.deepEqual([JSON.parse(disabled.stdout).state, cswapAnthropicState(fixture.dbPath), existsSync(marker)], ['NATIVE', 'NATIVE', false]);
  });

  const windowForms = [
    ['status', '--switches', '--window'],
    ['status', '--relogins', '--window', '--json'],
  ];

  it('qlb status --switches|--relogins --window refuses greenfield-no-cswap on a greenfield row', () => {
    const fixture = greenfieldHome();
    for (const argv of windowForms) {
      const before = snapshot(fixture.home);
      const result = runCli(fixture, argv);
      assert.deepEqual([argv.join(' '), result.status, result.stdout], [argv.join(' '), 3, ''], result.stderr);
      assert.match(result.stderr, new RegExp(`^qlb status: refused: ${GREENFIELD_NO_CSWAP}$`, 'm'));
      assertNothingWritten(before, snapshot(fixture.home));
    }
  });

  it('qlb status history without --window still answers on a greenfield row', () => {
    const result = runCli(greenfieldHome(), ['status', '--switches', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { switches: [] });
  });

  it('qlb status --window on a Mac cutover row is unchanged', () => {
    const fixture = macCutoverHome();
    for (const argv of windowForms) {
      const result = runCli(fixture, argv);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /greenfield/);
    }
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
      ['lifecycle:window', 'WARN'], ['lifecycle:drill', 'WARN'], ['cswap:agent', 'WARN'], ['codex:first-switch', 'WARN'], ['lifecycle:phase', 'PASS'],
    ]);
  });
});
