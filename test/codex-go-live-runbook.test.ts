import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { AutoAdmissionRefused, runAuto, type LiveBinding } from '../src/auto';
import { agentTickValue, AUTO_AGENT_SERVICE, autoAgentPlistPath, describeAgent, probeAutoService, type ServiceProbe } from '../src/auto-agent-control';
import { productionCodexTickBinding } from '../src/auto/openai-codex';
import { autoAgentCheck } from '../src/checks/auto-agent';
import { codexFirstSwitchDoctorCheck } from '../src/checks/codex-first-switch';
import { LIFECYCLE_STATES, type LifecyclePhaseResult } from '../src/checks/lifecycle-phase';
import { addCodexAccount, productionCodexAddDeps } from '../src/codex-add';
import { codexFingerprint, codexIdentity, parseCodexAuth, readCodexAuthStable, writeCodexAuthAtomic, type CodexAuthDocument } from '../src/codex-auth';
import { codexSpendHeld, codexSpendHeldSlots, consumeCodexSlot } from '../src/codex-consume';
import { readCodexSwitchHistory, renewers, type CodexProcess } from '../src/codex-sessions';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { evaluateStages, type StageSwitchRow } from '../src/codex-stage';
import { readCodexLatch } from '../src/codex-stop';
import { runCodexAddCommand } from '../src/commands/codex-add';
import { consumeUnderCodexLocks, runCodexRefreshCommand } from '../src/commands/codex-refresh';
import { runCodexImportActiveCommand } from '../src/commands/codex-import-active';
import { createCodexStageCommand } from '../src/commands/codex-stage';
import { runReleaseCommand } from '../src/commands/release';
import { createSwitchOpenAiCodexCommand } from '../src/commands/switch-openai-codex';
import { MockKeychain } from '../src/keychain';
import { assertAdmitted, PHASE_RULES } from '../src/lifecycle';
import { startTime } from '../src/process-sighting';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { A, B, codexHome, login as homeLogin, NOW as HOME_NOW, type CodexHome } from '../test-support/codex-auto-home';

/**
 * U15: the back-to-dark runbook names only commands that exist, and the ones it
 * runs while a stop is latched are admitted and succeed against a latched test
 * home. Every qlb run here uses QLB_TEST_MODE=1 and a temporary home.
 */

const RUNBOOK = join(__dirname, '..', '..', 'docs', 'CODEX-GO-LIVE-RUNBOOK.md');
const CLI = join(__dirname, '..', 'src', 'cli.js');
const NOW = Date.now();
const PROVIDER = 'openai-codex';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.fixture`;
}

function login(user: string, refresh: string, expiresAt = NOW + 3_600_000): CodexAuthDocument {
  const parsed = parseCodexAuth(JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'fixture-account' } }),
      access_token: jwt({ exp: Math.floor(expiresAt / 1_000), sub: `${refresh}-access` }),
      refresh_token: refresh,
      account_id: 'fixture-account',
    },
    last_refresh: new Date(NOW - 86_400_000).toISOString(),
  }));
  if (!parsed.ok) throw new Error('fixture document must parse');
  return parsed.doc;
}

/** The `qlb ...` lines inside the runbook's bash blocks. */
function runbookCommands(text: string): string[] {
  const commands: string[] = [];
  for (const block of text.matchAll(/```bash\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('qlb ')) commands.push(trimmed);
    }
  }
  return commands;
}

/** The runbook section under `heading`, up to the next `## ` heading. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `runbook has no "## ${heading}" section`);
  const end = text.indexOf('\n## ', start + 1);
  return end < 0 ? text.slice(start) : text.slice(start, end);
}

interface Home {
  root: string;
  dbPath: string;
  env: NodeJS.ProcessEnv;
  stopId: number;
}

/** A test home in `phase` with a Stage 1 start and one recorded stop (a wiped login), and a native login in CODEX_HOME. */
function latchedHome(phase: 'cutover' | 'retired'): Home {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-runbook-'));
  const dbPath = join(root, 'qlb.db');
  mkdirSync(join(root, 'plugins'));
  mkdirSync(join(root, 'codex'));
  writeFileSync(join(root, 'codex', 'auth.json'), JSON.stringify(login('native', 'runbook-native')), { mode: 0o600 });
  const store = openStore(dbPath);
  let stopId: number;
  try {
    (store as unknown as { db: DatabaseSync }).db
      .prepare('INSERT INTO lifecycle (state, began_at, cutover_at, window_end) VALUES (?, ?, ?, ?)').run(phase, NOW - 10_000_000, NOW - 9_000_000, NOW + 9_000_000);
    store.appendCodexStageEvent({ kind: 'stage-start', now: NOW - 5_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true, stage: 1, detail: { allow: [] } });
    store.recordRelogin({ ts: NOW - 4_000, provider: PROVIDER, accountId: 'fixture-user:fixture-account', kind: 'wiped' });
    const reloginId = ((store as unknown as { db: DatabaseSync }).db.prepare('SELECT MAX(id) AS id FROM relogin_events').get() as { id: number }).id;
    const id = store.appendCodexStageEvent({ kind: 'latch-set', now: NOW - 3_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true,
      evidence: `relogin_events:${reloginId}`, detail: { rule: 'forced-relogin' } });
    assert.ok(id !== null);
    stopId = id;
    assert.equal(readCodexLatch(store).state, 'set');
  } finally {
    store.close();
  }
  return { root, dbPath, env: cliEnv(root, dbPath, join(root, 'codex')), stopId };
}

/** The environment of a `node dist/cli.js` run against the test home at `root`. */
function cliEnv(root: string, dbPath: string, codexHomeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root, QLB_DB_PATH: dbPath, CODEX_HOME: codexHomeDir,
    QLB_PLUGINS_DIR: join(root, 'plugins'), QLB_CONFIG_PATH: join(root, 'config.json'),
    QLB_ANTHROPIC_POOL_PATH: join(root, 'missing-anthropic.json'), QLB_PI_AUTH_JSON_PATH: join(root, 'missing-pi-auth.json'),
    QLB_CODEX_AUTH_JSON_PATH: join(codexHomeDir, 'auth.json'), QLB_KIMI_CREDENTIALS_FILE: join(root, 'missing-kimi.md'),
    QLB_CLAUDE_CODE_CREDENTIALS_PATH: join(root, 'missing-claude-credentials'),
    QLB_CSWAP_SEQUENCE_PATH: join(root, 'cswap', 'sequence.json'), QLB_CSWAP_USAGE_PATH: join(root, 'missing-usage.json'),
  };
}

function qlb(home: Pick<Home, 'env'>, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { encoding: 'utf8', env: home.env, timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function count(home: Home, sql: string): number {
  const db = new DatabaseSync(home.dbPath, { readOnly: true });
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

const stageEvents = (home: Home, kind: string): number => count(home, `SELECT COUNT(*) AS n FROM codex_stage_events WHERE kind = '${kind}'`);

function latchState(home: Home): string {
  const store = openStore(home.dbPath);
  try {
    return readCodexLatch(store).state;
  } finally {
    store.close();
  }
}

function addContext(home: Home, output: string[]): CommandContext {
  return {
    stdout: (line) => output.push(line), stderr: (line) => output.push(`stderr:${line}`),
    env: home.env, config: { dbPath: home.dbPath, codexAuthJsonPath: join(home.root, 'codex', 'auth.json') } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); }, home: home.root,
    registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
  };
}

/** `qlb codex add`, with the isolated native `codex login` replaced by one that writes `added`. */
async function codexAdd(
  context: (output: string[]) => CommandContext, added: CodexAuthDocument, args: string[] = [], keychain = new MockKeychain(),
): Promise<{ code: number; output: string[] }> {
  const output: string[] = [];
  const code = await runCodexAddCommand(args, context(output), {
    openStore,
    add: addCodexAccount,
    productionDeps: (store, _platformKeychain, env) => {
      const deps = productionCodexAddDeps(store, keychain, env);
      deps.login = async (options) => {
        writeFileSync(join(options.cwd, 'auth.json'), JSON.stringify(added), { mode: 0o600 });
        return 0;
      };
      return deps;
    },
  });
  return { code, output };
}

describe('Codex go-live runbook (U15)', () => {
  const text = readFileSync(RUNBOOK, 'utf8');

  it('every qlb command the runbook names is a registered command', () => {
    const commands = runbookCommands(text);
    assert.ok(commands.length >= 8, `found only ${commands.length} qlb commands`);
    const registry = discoverCommands();
    for (const line of commands) {
      const words = line.split(/\s+/).slice(1);
      // `doctor` is parsed by the older argument parser in app.ts, not the registry.
      assert.ok(resolveCommand(words, registry) !== null || words[0] === 'doctor', `not a qlb command: ${line}`);
    }
    for (const name of ['codex import-active', 'codex latch clear', 'codex latch clear --through', 'codex latch clear --initialize',
      'codex stage report', 'codex stage start', 'codex stage close', 'codex add', 'codex repair --check', 'codex repair']) {
      assert.ok(commands.some((line) => line.startsWith(`qlb ${name}`)), `runbook does not name qlb ${name}`);
    }
  });

  it('never installs an older release, and the back-to-dark steps use no command the latch refuses', () => {
    assert.doesNotMatch(text, /--sha\b/);
    for (const heading of ['Back to dark after a stop', 'Back to dark in the retired phase']) {
      const steps = runbookCommands(section(text, heading)).join('\n');
      assert.doesNotMatch(steps, /^qlb (switch|codex refresh|codex stage start)\b/m, heading);
    }
  });

  it('the repair steps use only commands the retired phase admits, and never import-active', () => {
    const repair = runbookCommands(section(text, "A Codex slot's Keychain copy is missing or malformed"));
    assert.deepEqual(repair, ['qlb codex repair --check', 'qlb codex repair <slot-id>', 'qlb codex latch clear']);
    for (const operation of ['codex-repair', 'codex-latch-clear'] as const) assert.equal(PHASE_RULES.retired.has(operation), true, operation);
    assert.match(section(text, 'Back to dark in the retired phase'), /does not admit `qlb codex import-active`/);
  });

  it('states the R16 rule: a Stage 2 stop whose fix touches switch, watch or refresh code restarts at Stage 1', () => {
    const restart = section(text, 'Restarting after the fix');
    assert.match(restart, /When the fix touches switch, watch or refresh code, the restart is at Stage 1/);
    assert.match(restart, /restarts at Stage 2 only if the fix left the Codex switch, watch or refresh code alone/);
  });

  it('names the doctor-gate stop with the rule, evidence and refusal the switch writes', () => {
    const stops = section(text, 'How a stop reaches you');
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'codex-switch.ts'), 'utf8');
    assert.match(source, /rule: 'doctor-not-allowed'/);
    assert.match(source, /'codex-doctor-gate-unavailable'/);
    assert.match(stops, /`doctor-not-allowed`/);
    assert.match(stops, /`doctor:<check>:<code>@<stage-start id>`/);
    assert.match(stops, /`codex-doctor-gate-unavailable`/);
    assert.match(stops, /`codex:slots` and `codex:first-switch`/);
  });

  it('cutover: the back-to-dark commands succeed while latched, and only the owner\'s clear lifts the latch', () => {
    const home = latchedHome('cutover');
    try {
      const imported = qlb(home, ['codex', 'import-active']);
      assert.equal(imported.status, 0, imported.stderr);
      assert.equal(latchState(home), 'set');

      const probe = qlb(home, ['codex', 'latch', 'clear']);
      assert.equal(probe.status, 0, probe.stderr);
      assert.match(probe.stdout, new RegExp(`codex latch: latched, newest stop ${home.stopId}`));
      assert.equal(stageEvents(home, 'latch-clear'), 0);

      const report = qlb(home, ['codex', 'stage', 'report']);
      assert.equal(report.status, 0, report.stderr);
      assert.match(report.stdout, /Latch: latched/);

      const close = qlb(home, ['codex', 'stage', 'close']);
      assert.equal(close.status, 0, close.stderr);
      assert.equal(stageEvents(home, 'stage-close'), 1);

      const cleared = qlb(home, ['codex', 'latch', 'clear', '--through', String(home.stopId), '--reason', 'reviewed the wiped login']);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(stageEvents(home, 'latch-clear'), 1);
      assert.equal(latchState(home), 'clear');

      // The shipped flag-on build still cannot start a stage: no build writes the L13 receipt.
      const start = qlb(home, ['codex', 'stage', 'start', '--stage', '1']);
      assert.equal(start.status, 3);
      assert.match(start.stderr, /^codex stage start refused: precondition-failing: codex-first-switch-pass, l13-receipt$/m);
      assert.equal(stageEvents(home, 'stage-start'), 1);
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('retired: the owner\'s import is refused, and every command the retired path names is admitted and succeeds while latched', async () => {
    const home = latchedHome('retired');
    try {
      const imported = qlb(home, ['codex', 'import-active']);
      assert.notEqual(imported.status, 0);
      assert.match(imported.stderr, /phase=retired/);

      const keychain = new MockKeychain();
      const added = await codexAdd((output) => addContext(home, output), login('native', 'runbook-retired-add'), [], keychain);
      assert.equal(added.code, 0, added.output.join('\n'));
      assert.deepEqual(added.output, ['added native:fixture-account']);
      assert.equal(latchState(home), 'set');
      // A replace records an identity-replaced relogin, which the probe's sweep records as a newer stop.
      const replaced = await codexAdd((output) => addContext(home, output), login('native', 'runbook-retired-replace'), ['--replace', 'native:fixture-account'], keychain);
      assert.equal(replaced.code, 0, replaced.output.join('\n'));
      assert.match(replaced.output[0]!, /^replaced native:fixture-account/);

      const probe = qlb(home, ['codex', 'latch', 'clear']);
      assert.equal(probe.status, 0, probe.stderr);
      const newest = Number(/newest stop (\d+)/.exec(probe.stdout)?.[1]);
      assert.ok(newest > home.stopId, probe.stdout);
      const older = qlb(home, ['codex', 'latch', 'clear', '--through', String(home.stopId), '--reason', 'reviewed the wiped login']);
      assert.equal(older.status, 3);
      assert.match(older.stderr, new RegExp(`newer-stop: ${newest}`));
      const report = qlb(home, ['codex', 'stage', 'report']);
      assert.equal(report.status, 0, report.stderr);
      const doctor = qlb(home, ['doctor']);
      assert.ok(doctor.status === 0 || doctor.status === 1, doctor.stderr);
      assert.match(doctor.stdout, /codex:stop-latch/);

      const cleared = qlb(home, ['codex', 'latch', 'clear', '--through', String(newest), '--reason', 'reviewed the wiped login and the replace']);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(latchState(home), 'clear');

      // The stages cannot restart in retired: the markers are admitted only in cutover.
      const start = qlb(home, ['codex', 'stage', 'start', '--stage', '1']);
      assert.equal(start.status, 3);
      assert.match(start.stderr + start.stdout, /phase=retired/);
      const close = qlb(home, ['codex', 'stage', 'close']);
      assert.equal(close.status, 3);
      assert.match(close.stderr + close.stdout, /phase=retired/);
      for (const operation of ['codex-stage-start', 'codex-stage-close'] as const) {
        assert.equal(PHASE_RULES.retired.has(operation), false, operation);
        assert.equal(PHASE_RULES.cutover.has(operation), true, operation);
      }
      assert.equal(PHASE_RULES['cutting-over'].has('codex-import-active'), true);
      assert.equal(PHASE_RULES['cutting-over'].has('codex-latch-clear'), true);
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('cutover: importing the live login over an existing slot succeeds while latched', async () => {
    const home = latchedHome('cutover');
    try {
      const keychain = new MockKeychain();
      const live = login('native', 'runbook-existing');
      const seed = openStore(home.dbPath);
      try {
        importActiveCodexSlot(live, { store: seed, keychain, now: () => NOW - 100 });
      } finally {
        seed.close();
      }
      const output: string[] = [];
      const code = await runCodexImportActiveCommand([], addContext(home, output), {
        keychain,
        readAuth: async () => ({ status: 'ok', doc: live }),
        writeAuth: async () => 1,
        withAuthLock: async (_options, fn) => fn({ assertNotCompromised: () => undefined }),
      });
      assert.equal(code, 0, output.join('\n'));
      assert.equal(latchState(home), 'set');
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('one time: --initialize clears initialize-required on a home with Codex switch history, then reports not-required', () => {
    const home = latchedHome('cutover');
    try {
      const seed = openStore(home.dbPath);
      try {
        seed.recordSwitch({ ts: NOW - 50_000, provider: PROVIDER, fromAccount: 'a:account', toAccount: 'b:account', trigger: 'manual', outcome: 'ok', publishedAt: NOW - 50_000 });
        // As before this feature: the stage tables do not exist yet.
        (seed as unknown as { db: DatabaseSync }).db.exec('DROP TABLE codex_stage_events; DROP TABLE codex_watch_verdicts;');
      } finally {
        seed.close();
      }
      assert.equal(latchState(home), 'unreadable');
      const init = qlb(home, ['codex', 'latch', 'clear', '--initialize', '--reason', 'first install of the stop latch']);
      assert.equal(init.status, 0, init.stderr);
      assert.match(init.stdout, /^codex stage log initialized \(event \d+\)$/m);
      assert.equal(latchState(home), 'clear');
      const again = qlb(home, ['codex', 'latch', 'clear', '--initialize', '--reason', 'again']);
      assert.equal(again.status, 3);
      assert.match(again.stderr, /not-required/);
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('cutover: qlb codex add succeeds while latched', async () => {
    const home = latchedHome('cutover');
    try {
      const added = await codexAdd((output) => addContext(home, output), login('second', 'runbook-cutover-add'));
      assert.equal(added.code, 0, added.output.join('\n'));
      assert.match(added.output[0]!, /^added second:fixture-account/);
      assert.equal(latchState(home), 'set');
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('a successor adoption completes while latched, with no refresh request', async () => {
    const home = latchedHome('cutover');
    const store = openStore(home.dbPath);
    try {
      const keychain = new MockKeychain();
      const initial = login('native', 'runbook-adopt-a', NOW + 60_000);
      const plan = importActiveCodexSlot(initial, { store, keychain, now: () => NOW - 1 });
      const slots = new CodexSlots({ keychain, stashDir: join(home.root, 'unclaimed'), now: () => NOW });
      const successor = login('native', 'runbook-adopt-successor');
      await slots.stashUnclaimedDurably('runbook-stash', successor, codexFingerprint(initial), plan.slotId);
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: plan.slotId, snapshot: initial, trigger: 'scheduled', force: false, slots, store, holders: async () => [], now: () => NOW,
        transport: async () => { posts += 1; throw new Error('a latched consume must not send a refresh request'); },
      });
      assert.equal(result.status, 'fresh');
      assert.equal(posts, 0);
      assert.deepEqual(slots.readSlot(plan.slotId, { fresh: true }).document, successor);
      assert.equal(readCodexLatch(store).state, 'set');
    } finally {
      store.close();
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('while latched, the report leaves the database byte-identical, and doctor adds only its health_log row', () => {
    const home = latchedHome('cutover');
    try {
      const before = readFileSync(home.dbPath);
      const report = qlb(home, ['codex', 'stage', 'report', '--json']);
      assert.equal(report.status, 0, report.stderr);
      assert.ok(readFileSync(home.dbPath).equals(before), 'the report changed the database');
      assert.equal(existsSync(`${home.dbPath}-wal`) && readFileSync(`${home.dbPath}-wal`).length > 0, false, 'the report left a WAL');

      const tables = ['codex_stage_events', 'codex_watch_verdicts', 'switch_log', 'relogin_events', 'health_log'];
      const counts = () => Object.fromEntries(tables.map((table) => [table, count(home, `SELECT COUNT(*) AS n FROM ${table}`)]));
      const ahead = counts();
      const doctor = qlb(home, ['doctor']);
      assert.ok(doctor.status === 0 || doctor.status === 1, doctor.stderr);
      assert.deepEqual(counts(), { ...ahead, health_log: ahead.health_log! + 1 });
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });
});

/**
 * CX18: the manual-switching runbook (D33 none). Each `| Command | When | Prints | Exit |` row names the scenario
 * its When describes. The test builds that scenario, runs the row's command with its flags, and the row's line and
 * exit code must be what the command prints.
 */

interface AnswerRow { command: string; when: string; prints: string; exit: number }
interface Answer { lines: string[]; exit: number }

const ANSWER_HEADER = '| Command | When | Prints | Exit |';

/** launchctl's exit status when it has no such service loaded. */
const LAUNCHCTL_NO_SUCH_SERVICE = 113;

/** The rows of every answer table in `text`. */
function answerRows(text: string): AnswerRow[] {
  const lines = text.split('\n');
  const rows: AnswerRow[] = [];
  const code = (cell: string): string => {
    const match = /^`([^`]+)`$/.exec(cell);
    assert.ok(match, `answer cell is not one code span: ${cell}`);
    return match[1]!;
  };
  lines.forEach((line, index) => {
    if (line.trim() !== ANSWER_HEADER) return;
    for (let row = index + 2; row < lines.length && lines[row]!.startsWith('|'); row += 1) {
      const cells = lines[row]!.slice(1, -1).split(' | ').map((cell) => cell.trim());
      assert.equal(cells.length, 4, lines[row]);
      rows.push({ command: code(cells[0]!), when: cells[1]!, prints: code(cells[2]!), exit: Number(code(cells[3]!)) });
    }
  });
  return rows;
}

/** A documented line with `<placeholder>`s, as a whole-line pattern. */
function documented(line: string): RegExp {
  return new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[a-z-]+>/g, '\\S+')}$`);
}

/** The lines inside the bash blocks of `text`, trimmed. */
function shellLines(text: string): string[] {
  return [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((block) => block[1]!.split('\n').map((line) => line.trim()).filter(Boolean));
}

/** The `### heading` part of a section, up to the next heading. */
function subsection(text: string, heading: string): string {
  const start = text.indexOf(`\n### ${heading}\n`);
  assert.ok(start >= 0, `runbook has no "### ${heading}" part`);
  const next = text.slice(start + 1).search(/\n##/);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

/** The numbered steps of `text`, in order. */
function steps(text: string): Map<number, string> {
  return new Map([...text.matchAll(/^(\d+)\. (.+)$/gm)].map((match) => [Number(match[1]), match[2]!]));
}

/** Where `fragment` appears in `text`, which must hold it exactly once. */
function only(text: string, fragment: string): number {
  const at = text.indexOf(fragment);
  assert.ok(at >= 0 && text.indexOf(fragment, at + 1) < 0, `expected exactly one ${fragment}`);
  return at;
}

/** The one line of `lines` that starts with `prefix`. */
function lineStarting(lines: string[], prefix: string): string {
  const found = lines.filter((line) => line.startsWith(prefix));
  assert.equal(found.length, 1, `lines starting ${prefix}: ${JSON.stringify(found)}`);
  return found[0]!;
}

/** The `phase` names a sentence lists as code spans. */
const phasesIn = (list: string): string[] => [...list.matchAll(/`([a-z-]+)`/g)].map((match) => match[1]!).sort();
const admittedPhases = (operation: string): string[] =>
  Object.entries(PHASE_RULES).filter(([, operations]) => operations.has(operation as never)).map(([phase]) => phase).sort();

interface Manual { h: CodexHome; keychain: MockKeychain; sessions: CodexProcess[] }

/** A cutover home with A and B, A live and no Codex session open; no runbook step may send a refresh in it. */
async function inManualHome<T>(fn: (m: Manual) => Promise<T>, { aExpiresAt }: { aExpiresAt?: number } = {}): Promise<T> {
  const keychain = new MockKeychain();
  const m: Manual = { h: codexHome({ keychain, activeExpiresAt: aExpiresAt }), keychain, sessions: [] };
  try {
    const result = await fn(m);
    assert.deepEqual(m.h.posts, [], 'a runbook step sent a refresh');
    return result;
  } finally { m.h.close(); }
}

function homeContext(h: CodexHome, output: string[]): CommandContext {
  return {
    stdout: (line) => output.push(line), stderr: (line) => output.push(line),
    env: h.ctx.env, config: h.config, loadConfig: () => h.config, home: h.root,
    registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
  };
}

/** `qlb codex refresh` wired as the production command wires it: open sessions decide the holders, and the transport counts POSTs. */
function refreshCommand(m: Manual, args: string[], lines: string[]): Promise<number> {
  const { h } = m;
  return runCodexRefreshCommand(args, {
    getConfig: (key) => h.store.getConfig(key),
    isActive: (id) => h.store.getCodexActiveLogin() === id,
    write: (line) => lines.push(line),
    error: (line) => lines.push(line),
    consume: ({ accountId, force, allowHeld }) => consumeUnderCodexLocks(h.store.dbPath, accountId, async (assertHeld) => {
      if (h.store.getCodexActiveLogin() === accountId) return { status: 'active-slot' as const };
      return consumeCodexSlot({
        accountId, snapshot: h.slots.readSlot(accountId, { fresh: true }).document, trigger: 'force', force, allowHeld,
        slots: h.slots, store: h.store, assertHeld, now: () => HOME_NOW,
        holders: async (document) => {
          const identity = codexIdentity(document);
          assert.ok(identity);
          const history = readCodexSwitchHistory(h.store.dbPath, { journalDir: h.journalDir });
          return renewers(identity, m.sessions, history.rows, history.observations);
        },
        transport: async (request) => {
          h.posts.push(request.url);
          throw new Error('no runbook step sends this refresh');
        },
      });
    }),
  });
}

/** Runs a documented `qlb` line in-process, as a flag-on build, with `<slot-id>` as `slot`; `codex add` logs in as `relogin`. */
async function runLine(m: Manual, line: string, slot: string, relogin?: CodexAuthDocument): Promise<Answer> {
  const argv = line.split(/\s+/).map((word) => (word === '<slot-id>' ? slot : word));
  assert.equal(argv[0], 'qlb', line);
  const lines: string[] = [];
  const ctx = homeContext(m.h, lines);
  const args = argv.slice(3);
  switch (argv.slice(1, 3).join(' ')) {
    case 'switch openai-codex': {
      const command = createSwitchOpenAiCodexCommand({ enabled: true, makeSwitchDeps: (_ctx, store) => m.h.engineDeps(store, { list: async () => m.sessions }) });
      return { lines, exit: await command.execute!(args, ctx) };
    }
    case 'codex refresh':
      return { lines, exit: await refreshCommand(m, args, lines) };
    case 'codex add': {
      assert.ok(relogin, `${line} needs the login it adds`);
      const added = await codexAdd((output) => homeContext(m.h, output), relogin, args, m.keychain);
      return { lines: added.output, exit: added.code };
    }
    case 'codex import-active':
      return { lines, exit: await runCodexImportActiveCommand(args, ctx, {
        keychain: m.keychain,
        readAuth: (path) => readCodexAuthStable(path, { intervalMs: 0 }),
        writeAuth: writeCodexAuthAtomic,
        withAuthLock: async (_options, fn) => fn({ assertNotCompromised: () => undefined }),
      }) };
    case 'codex stage':
      return { lines, exit: await createCodexStageCommand({ flagEnabled: true }).execute!(args, ctx) };
    default:
      return assert.fail(`no in-process runner for ${line}`);
  }
}

/** Runs a documented `qlb` line in-process as a dark build (the flag reverted), with `<slot-id>` as `slot`. */
async function runDark(m: Manual, line: string, slot: string): Promise<Answer> {
  const argv = line.split(/\s+/).map((word) => (word === '<slot-id>' ? slot : word));
  const lines: string[] = [];
  const ctx = homeContext(m.h, lines);
  const args = argv.slice(3);
  switch (argv.slice(1, 3).join(' ')) {
    case 'switch openai-codex':
      return { lines, exit: await createSwitchOpenAiCodexCommand({ enabled: false }).execute!(args, ctx) };
    case 'codex stage':
      return { lines, exit: await createCodexStageCommand({ flagEnabled: false }).execute!(args, ctx) };
    default:
      return assert.fail(`no dark runner for ${line}`);
  }
}

/** Runs a documented `qlb` line with the shipped build, `node dist/cli.js`, against `h`. */
function shipped(h: CodexHome, line: string, slot: string): Answer {
  const args = line.split(/\s+/).slice(1).map((word) => (word === '<slot-id>' ? slot : word));
  const run = qlb({ env: cliEnv(h.root, h.config.dbPath, join(h.root, '.codex')) }, args);
  return { lines: [...run.stdout.split('\n'), ...run.stderr.split('\n')].filter(Boolean), exit: run.status ?? -1 };
}

const setPhase = (h: CodexHome, phase: string): void => { h.db.prepare('UPDATE lifecycle SET state = ?').run(phase); };

/** Makes B the live login, so A is an inactive slot. */
function liveOnB(h: CodexHome): void {
  writeFileSync(h.authPath, JSON.stringify(h.slots.readSlot(B, { fresh: true }).document));
  h.store.setActiveLogin('openai-codex', B, 'import', HOME_NOW);
}

/** Holds A's current refresh token, as an earlier POST whose answer was lost leaves it; with `stash`, a successor waits. */
async function holdA(h: CodexHome, stash: boolean): Promise<CodexAuthDocument | null> {
  const fingerprint = h.slots.readSlot(A, { fresh: true }).fingerprint;
  h.store.setConfig(`codex.spend.${A}.${fingerprint}`, String(HOME_NOW - 1_000));
  assert.equal(codexSpendHeld((key) => h.store.getConfig(key), A, fingerprint), true);
  if (!stash) return null;
  const successor = homeLogin('a', 'runbook-a-successor', HOME_NOW + 10 * 3_600_000, HOME_NOW);
  await h.slots.stashUnclaimedDurably('runbook-a-stash', successor, fingerprint, A);
  return successor;
}

/** A Codex session started a minute before the harness clock, while A was live. */
const SESSION_STARTED = 'Tue Nov 14 22:12:20 2023';

/** A spend-held A that a session started while A was live still holds; B is live through a real switch. With `stash`, a successor waits. */
async function heldBySession(m: Manual, stash = false): Promise<CodexAuthDocument | null> {
  assert.equal(startTime(SESSION_STARTED), HOME_NOW - 60_000);
  m.sessions.push({ pid: 4242, lstart: SESSION_STARTED, host: 'codex' });
  const away = await runLine(m, 'qlb switch openai-codex <slot-id>', B);
  assert.equal(away.exit, 0, away.lines.join('\n'));
  return holdA(m.h, stash);
}

/** Codex renewing the live login on use, or a native `codex login`: a new grant of A in auth.json. */
function renewLive(h: CodexHome): CodexAuthDocument {
  const renewed = homeLogin('a', 'runbook-a-renewed', HOME_NOW + 10 * 3_600_000, HOME_NOW);
  writeFileSync(h.authPath, JSON.stringify(renewed));
  return renewed;
}

const relogin = (): CodexAuthDocument => homeLogin('a', 'runbook-a-relogin', HOME_NOW + 10 * 3_600_000, HOME_NOW);

/** Records a stage start and one stop, so the latch is set. */
function latch(h: CodexHome): void {
  h.store.appendCodexStageEvent({ kind: 'stage-start', now: HOME_NOW - 5_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true, stage: 1, detail: { allow: [] } });
  h.store.recordRelogin({ ts: HOME_NOW - 4_000, provider: 'openai-codex', accountId: B, kind: 'wiped' });
  const reloginId = (h.db.prepare('SELECT MAX(id) AS id FROM relogin_events').get() as { id: number }).id;
  h.store.appendCodexStageEvent({ kind: 'latch-set', now: HOME_NOW - 3_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true,
    evidence: `relogin_events:${reloginId}`, detail: { rule: 'forced-relogin' } });
  assert.equal(readCodexLatch(h.store).state, 'set');
}

const liveFingerprint = (h: CodexHome): string => codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument);

const shippedIn = (line: string, slot: string): Promise<Answer> => inManualHome(async ({ h }) => shipped(h, line, slot));

/** Each answer row's scenario, keyed `<command> | <when>`: it builds the state the When names, then runs the row's command. */
const SCENARIOS: Record<string, (line: string) => Promise<Answer>> = {
  'qlb switch openai-codex <slot-id> | The switch commits': (line) => inManualHome((m) => runLine(m, line, B)),
  'qlb switch openai-codex <slot-id> | The stop latch is set': (line) => inManualHome((m) => {
    latch(m.h);
    return runLine(m, line, B);
  }),
  'qlb switch openai-codex <slot-id> | The target\'s refresh token is held and no successor is stashed': (line) => inManualHome(async (m) => {
    liveOnB(m.h);
    await holdA(m.h, false);
    return runLine(m, line, A);
  }),
  'qlb switch openai-codex <slot-id> | A dark build is installed': (line) => inManualHome((m) => runDark(m, line, B)),
  'qlb codex refresh <slot-id> --force | The slot is the live login': (line) => inManualHome((m) => runLine(m, line, A)),
  'qlb codex refresh <slot-id> --force | The stop latch is set and no successor is stashed': (line) => inManualHome((m) => {
    latch(m.h);
    return runLine(m, line, B);
  }),
  'qlb codex refresh <slot-id> --force | The refresh token is held and a successor is stashed': (line) => inManualHome(async (m) => {
    liveOnB(m.h);
    await holdA(m.h, true);
    return runLine(m, line, A);
  }),
  'qlb codex refresh <slot-id> --force | The refresh token is held, no successor is stashed and a Codex session that started while the slot was live is still open': (line) => inManualHome(async (m) => {
    await heldBySession(m);
    return runLine(m, line, A);
  }),
  'qlb codex refresh <slot-id> --force | The refresh token is held, no successor is stashed and no Codex session holds it': (line) => inManualHome(async (m) => {
    liveOnB(m.h);
    await holdA(m.h, false);
    return runLine(m, line, A);
  }),
  'qlb codex add --replace <slot-id> | The new login is the same account': (line) => inManualHome(async (m) => {
    liveOnB(m.h);
    await holdA(m.h, false);
    return runLine(m, line, A, relogin());
  }),
  'qlb codex import-active | The live login is a renewed login of the active slot': (line) => inManualHome(async (m) => {
    await holdA(m.h, false);
    renewLive(m.h);
    return runLine(m, line, A);
  }),
  'qlb codex import-active | The lifecycle phase is `retired`': (line) => inManualHome(async (m) => {
    setPhase(m.h, 'retired');
    renewLive(m.h);
    return runLine(m, line, A);
  }),
  'qlb codex verify-l13 --watch | Any build without D33 evidence': (line) => shippedIn(line, B),
  'qlb codex verify-l13 --complete | Any build without D33 evidence': (line) => shippedIn(line, B),
  'qlb codex stage start --stage 1 | A flag-on build with no L13 receipt': (line) => shippedIn(line, B),
  'qlb codex stage start --stage 1 | A dark build is installed': (line) => inManualHome((m) => runDark(m, line, B)),
};

describe('Codex go-live runbook, manual switching only (CX18, D33 none)', () => {
  const text = readFileSync(RUNBOOK, 'utf8');
  const spendHeld = section(text, 'A spend-held account');

  it('says automatic switching stays off and why, and marks each held section not available', () => {
    const build = section(text, 'What this build does');
    assert.match(build, /automatic switching stays off/i);
    assert.match(build, /D33 none/);
    for (const heading of ['Before Stage 1: the C9 rehearsal', 'An L13 finding or proof-gap', 'Starting a stage']) {
      assert.match(section(text, heading), /Not available in this build \(D33 none\)/, heading);
    }
    assert.doesNotMatch(shellLines(text).join('\n'), /verify-l13 --(begin|launch|mark-message|watch|complete)/);
  });

  it('every answer row is what its command prints in the scenario its When names', async () => {
    const rows = answerRows(text);
    const registry = discoverCommands();
    assert.deepEqual(rows.map((row) => `${row.command} | ${row.when}`).sort(), Object.keys(SCENARIOS).sort(),
      'each answer row needs the scenario its When names, and each scenario its row');
    for (const row of rows) {
      assert.ok(resolveCommand(row.command.split(/\s+/).slice(1), registry) !== null, `not a qlb command: ${row.command}`);
      const answer = await SCENARIOS[`${row.command} | ${row.when}`]!(row.command);
      const prints = (candidate: AnswerRow): boolean => candidate.command === row.command && candidate.exit === answer.exit
        && answer.lines.some((line) => documented(candidate.prints).test(line));
      assert.deepEqual(rows.filter(prints), [row], `${row.command} when ${row.when} printed ${JSON.stringify(answer.lines)} with exit ${answer.exit}`);
    }
  });

  it('a spend-held A with a stash recovers through codex refresh with 0 POSTs', () => inManualHome(async (m) => {
    const block = shellLines(subsection(spendHeld, 'Not the live login'));
    liveOnB(m.h);
    const successor = await holdA(m.h, true);
    const recovered = await runLine(m, lineStarting(block, 'qlb codex refresh '), A);
    assert.equal(recovered.exit, 0, recovered.lines.join('\n'));
    assert.deepEqual(recovered.lines, [`${A}: fresh`]);
    assert.equal(m.h.slots.readSlot(A, { fresh: true }).fingerprint, codexFingerprint(successor!));
    const switched = await runLine(m, lineStarting(block, 'qlb switch openai-codex '), A);
    assert.equal(switched.exit, 0, switched.lines.join('\n'));
    assert.equal(liveFingerprint(m.h), codexFingerprint(successor!));
  }));

  it('a spend-held A without a stash answers spend-held with 0 POSTs, then add --replace admits a switch to A', () => inManualHome(async (m) => {
    const block = shellLines(subsection(spendHeld, 'Not the live login'));
    liveOnB(m.h);
    await holdA(m.h, false);
    const held = await runLine(m, lineStarting(block, 'qlb codex refresh '), A);
    assert.equal(held.exit, 1);
    assert.equal(held.lines[0], `${A}: spend-held`);
    assert.match(held.lines[1]!, new RegExp(`qlb codex add --replace ${A}$`));
    const refused = await runLine(m, lineStarting(block, 'qlb switch openai-codex '), A);
    assert.equal(refused.exit, 3);
    assert.match(refused.lines[0]!, /refused: target-freshen-spend-held$/);
    assert.equal(m.h.store.getCodexActiveLogin(), B);

    const login = relogin();
    const replaced = await runLine(m, lineStarting(block, 'qlb codex add '), A, login);
    assert.equal(replaced.exit, 0, replaced.lines.join('\n'));
    const switched = await runLine(m, lineStarting(block, 'qlb switch openai-codex '), A);
    assert.equal(switched.exit, 0, switched.lines.join('\n'));
    assert.equal(m.h.store.getCodexActiveLogin(), A);
    assert.equal(liveFingerprint(m.h), codexFingerprint(login));
  }));

  it('a spend-held A that an open Codex session holds answers held with 0 POSTs until that session is closed', () => inManualHome(async (m) => {
    const part = subsection(spendHeld, 'Not the live login');
    const numbered = [...steps(part).values()].join('\n');
    assert.ok(only(numbered, '`<slot-id>: held`') < only(numbered, 'Close every Codex session'), 'the held step says to close the sessions');
    await heldBySession(m);
    const refresh = lineStarting(shellLines(part), 'qlb codex refresh ');
    const held = await runLine(m, refresh, A);
    assert.deepEqual(held, { lines: [`${A}: held`], exit: 1 });
    m.sessions.length = 0;
    const unheld = await runLine(m, refresh, A);
    assert.equal(unheld.lines[0], `${A}: spend-held`);
  }));

  it('a switch to a spend-held A that an open Codex session holds refuses target-freshen-spend-held with 0 POSTs, however long A lasts', async () => {
    for (const aExpiresAt of [HOME_NOW + 10 * 3_600_000, HOME_NOW + 4 * 60_000]) {
      await inManualHome(async (m) => {
        await heldBySession(m);
        const refused = await runLine(m, lineStarting(shellLines(subsection(spendHeld, 'Not the live login')), 'qlb switch openai-codex '), A);
        assert.deepEqual(refused, { lines: [`Codex switch ${B} → ${A}: refused: target-freshen-spend-held`], exit: 3 }, `A expires in ${aExpiresAt - HOME_NOW} ms`);
        assert.equal(m.h.store.getCodexActiveLogin(), B);
        assert.equal(liveFingerprint(m.h), m.h.slots.readSlot(B, { fresh: true }).fingerprint);
      }, { aExpiresAt });
    }
  });

  it('a switch to a spend-held A that an open Codex session holds adopts its stashed successor and publishes it with 0 POSTs', () => inManualHome(async (m) => {
    const successor = await heldBySession(m, true);
    const switched = await runLine(m, lineStarting(shellLines(subsection(spendHeld, 'Not the live login')), 'qlb switch openai-codex '), A);
    assert.equal(switched.exit, 0, switched.lines.join('\n'));
    assert.equal(switched.lines[0], `Codex switch ${B} → ${A}: ok`);
    assert.equal(m.h.store.getCodexActiveLogin(), A);
    assert.equal(liveFingerprint(m.h), codexFingerprint(successor!));
    assert.deepEqual(codexSpendHeldSlots(m.h.db), []);
  }));

  it('a spend-held live A ends its hold through import-active where the lifecycle admits it, never through codex refresh', () => inManualHome(async (m) => {
    const part = subsection(spendHeld, 'The live login');
    const block = shellLines(part);
    await holdA(m.h, false);
    const refused = await runLine(m, lineStarting(shellLines(subsection(spendHeld, 'Not the live login')), 'qlb codex refresh '), A);
    assert.deepEqual(refused, { lines: ['codex refresh refused: active-slot'], exit: 3 });
    assert.match(part, /`active-slot`/);
    assert.ok(block.includes('codex login'), 'the live-login steps name a native codex login');
    const admitted = /In ((?:`[a-z-]+`(?:, | or | and )?)+), run `qlb codex import-active`/.exec(part);
    assert.ok(admitted, 'the live-login steps name no phase for import-active');
    assert.deepEqual(phasesIn(admitted[1]!), admittedPhases('codex-import-active'));

    const renewed = renewLive(m.h);
    const imported = await runLine(m, lineStarting(block, 'qlb codex import-active'), A);
    assert.equal(imported.exit, 0, imported.lines.join('\n'));
    assert.equal(m.h.slots.readSlot(A, { fresh: true }).fingerprint, codexFingerprint(renewed));
    assert.deepEqual(codexSpendHeldSlots(m.h.db), []);
    assert.doesNotMatch(block.join('\n'), /qlb codex (add|refresh)/);
  }));

  it('in retired, the next switch away from a spend-held live A records its renewed login and ends the hold', () => inManualHome(async (m) => {
    const part = subsection(spendHeld, 'The live login');
    assert.match(part, /In `retired`, `qlb codex import-active` is refused/);
    assert.ok(!admittedPhases('codex-import-active').includes('retired'));
    setPhase(m.h, 'retired');
    await holdA(m.h, false);
    const renewed = renewLive(m.h);
    const away = await runLine(m, 'qlb switch openai-codex <slot-id>', B);
    assert.equal(away.exit, 0, away.lines.join('\n'));
    assert.equal(m.h.slots.readSlot(A, { fresh: true }).fingerprint, codexFingerprint(renewed));
    assert.deepEqual(codexSpendHeldSlots(m.h.db), []);
  }));

  it('Install a build stops the agent before it installs and ends on auto:agent', () => {
    const install = section(text, 'Install a build');
    const shell = shellLines(install);
    const service = AUTO_AGENT_SERVICE;
    const plist = autoAgentPlistPath({}, '~');
    const at = (line: string): number => {
      assert.equal(shell.filter((candidate) => candidate === line).length, 1, `Install a build needs exactly one: ${line}`);
      return shell.indexOf(line);
    };
    const prints = shell.flatMap((line, index) => (line === `launchctl print ${service}` ? [index] : []));
    assert.equal(prints.length, 2, 'Install a build waits twice with launchctl print');
    const order = [
      at(`launchctl kill SIGTERM ${service}`), prints[0]!, at(`launchctl bootout ${service}`),
      at('node dist/cli.js release install'), prints[1]!, at(`launchctl bootstrap gui/$(id -u) ${plist}`),
      shell.lastIndexOf('qlb auto ready'), at('qlb codex stage report'), at('qlb doctor'),
    ];
    assert.deepEqual(order, [...order].sort((x, y) => x - y), `shell steps out of order: ${JSON.stringify(shell)}`);
    assert.equal(order.at(-1), shell.length - 1, 'Install a build must end on qlb doctor');
    assert.doesNotMatch(shell.join('\n'), /SIGKILL|kill -9|kickstart/);

    const prose = [...steps(install).values()].join('\n');
    const proseOrder = [
      only(prose, '`launchctl kill SIGTERM`'), only(prose, 'Wait until `launchctl print` shows no `pid =` line'), only(prose, '`launchctl bootout`'),
      only(prose, '`node dist/cli.js release install`'), only(prose, 'Wait until `launchctl print` fails'), only(prose, '`launchctl bootstrap`'),
      only(prose, '`qlb codex stage report`'), only(prose, 'Run `qlb doctor` and check for `auto:agent` PASS'),
    ];
    assert.deepEqual(proseOrder, [...proseOrder].sort((x, y) => x - y), 'Install a build steps out of order');

    // The two waits are the two states the agent probe reads from `launchctl print`.
    const pidToken = /shows no `([^`]+)` line/.exec(prose)![1]!;
    const probe = (output: string): ServiceProbe => probeAutoService(() => output, 501);
    assert.deepEqual(probe(`state = running\n\t${pidToken} 4242\n`), { state: 'loaded', pid: 4242 });
    assert.deepEqual(probe('state = not running\n'), { state: 'loaded', pid: null });
    const gone = Object.assign(new Error('Could not find service'), { status: LAUNCHCTL_NO_SUCH_SERVICE });
    assert.deepEqual(probeAutoService(() => { throw gone; }, 501), { state: 'unloaded' });

    for (const heading of ['Turning on manual switching', 'Back to dark after a stop']) {
      assert.match(section(text, heading), /"Install a build"/, heading);
    }
  });

  it('release install prints the Install a build steps of the current phase, never a forced restart', async () => {
    const shell = shellLines(section(text, 'Install a build'));
    const afterBuild = shell.slice(shell.indexOf(`launchctl kill SIGTERM ${AUTO_AGENT_SERVICE}`));
    // The runbook's own cutting-over rule: skip the agent steps, which the test above pins to steps 2, 3, 4, 5, 7 and 8.
    const withoutAgent = afterBuild.filter((line) => !/^launchctl |^qlb auto ready$/.test(line));
    const commands = (lines: string[]): string[] =>
      lines.map((line) => line.replace(/\s+#.*$/, '').trim()).filter((line) => /^(launchctl|node|qlb) /.test(line));
    const install = async (phase: string | null): Promise<string[]> => {
      const qlbHome = mkdtempSync(join(tmpdir(), 'qlb-runbook-release-'));
      try {
        if (phase !== null) {
          const store = openStore(join(qlbHome, 'qlb.db'));
          try {
            if (phase !== 'pre-cutover') {
              (store as unknown as { db: DatabaseSync }).db.prepare('INSERT INTO lifecycle (state, began_at) VALUES (?, ?)').run(phase, HOME_NOW);
            }
          } finally { store.close(); }
        }
        const output: string[] = [];
        const ctx = {
          stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line),
          env: { QLB_TEST_MODE: '1', QLB_HOME: qlbHome }, home: '~', config: { dbPath: 'unused.db' },
        } as unknown as CommandContext;
        const exit = await runReleaseCommand(['install', '--sha', 'rel-new'], ctx, {
          sourceDir: 'unused', shaForSource: () => 'unused', prune: () => {}, platform: 'darwin',
          install: async () => ({ releaseDir: 'app/rel-new' }) as Awaited<ReturnType<NonNullable<Parameters<typeof runReleaseCommand>[2]>['install']>>,
        });
        assert.equal(exit, 0, output.join('\n'));
        assert.equal(output[0], 'installed rel-new at app/rel-new');
        assert.doesNotMatch(output.join('\n'), /kickstart|SIGKILL|kill -9/);
        assert.match(output.join('\n'), /"Install a build" in docs\/CODEX-GO-LIVE-RUNBOOK\.md/);
        assert.ok(output.some((line) => line.includes('qlb codex stage report') && line.includes('build rel-new')), output.join('\n'));
        return output.slice(1);
      } finally { rmSync(qlbHome, { recursive: true, force: true }); }
    };

    const agentPhases = admittedPhases('auto');
    assert.deepEqual(agentPhases, ['cutover', 'retired']);
    for (const phase of LIFECYCLE_STATES) {
      const output = await install(phase);
      assert.deepEqual(commands(output), agentPhases.includes(phase) ? afterBuild : withoutAgent, phase);
      assert.match(output[0]!, new RegExp(`phase=${phase}`), phase);
    }

    const unknown = await install(null);
    const split = unknown.findIndex((line) => line.startsWith('In any other phase'));
    assert.ok(split > 0, unknown.join('\n'));
    assert.match(unknown[0]!, /lifecycle phase unavailable/);
    assert.deepEqual(commands(unknown.slice(0, split)), afterBuild);
    assert.deepEqual(commands(unknown.slice(split)), withoutAgent);

    const root = mkdtempSync(join(tmpdir(), 'qlb-runbook-restart-'));
    try {
      const appDir = join(root, 'app');
      for (const sha of ['rel-old', 'rel-new']) mkdirSync(join(appDir, sha, 'dist'), { recursive: true });
      symlinkSync('rel-new', join(appDir, 'current'));
      const dbPath = join(root, 'qlb.db');
      const store = openStore(dbPath);
      try {
        (store as unknown as { db: DatabaseSync }).db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)").run(HOME_NOW);
        store.setConfig('auto.heartbeatAt', String(HOME_NOW));
        store.setConfig('auto.agentTick', agentTickValue(4242, 3, HOME_NOW, { sha: 'rel-old', dist: realpathSync(join(appDir, 'rel-old', 'dist')) }));
      } finally { store.close(); }
      const stale = autoAgentCheck(dbPath, { available: true, phase: 'cutover' }, HOME_NOW, appDir, 'darwin');
      assert.equal(stale.code, 'stale-build');
      assert.doesNotMatch(stale.message, /kickstart|SIGKILL|kill -9/);
      assert.match(stale.message, /launchctl kill SIGTERM /);
      assert.match(stale.message, /"Install a build", docs\/CODEX-GO-LIVE-RUNBOOK\.md/);
      for (const phase of LIFECYCLE_STATES.filter((state) => !agentPhases.includes(state))) {
        assert.equal(autoAgentCheck(dbPath, { available: true, phase }, HOME_NOW, appDir, 'darwin').level, 'N/A', `auto:agent shows no restart advice in ${phase}`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('in cutting-over, Install a build skips exactly the agent steps and finishes on the stage report, with no agent running', () => inManualHome(async ({ h }) => {
    const install = section(text, 'Install a build');
    const numbered = steps(install);
    const every = /In ((?:`[a-z-]+`(?:, | and )?)+), run every step/.exec(install);
    assert.ok(every, 'Install a build names no phase that runs every step');
    assert.deepEqual(phasesIn(every[1]!), admittedPhases('switch:auto'));
    const skip = /In `cutting-over`, skip steps ((?:\d+(?:, | and )?)+)/.exec(install);
    assert.ok(skip, 'Install a build names no steps to skip in cutting-over');
    const agentSteps = [...numbered].filter(([, step]) => /`qlb auto ready`|`launchctl (kill|print|bootout|bootstrap)/.test(step)).map(([number]) => number);
    assert.deepEqual([...skip[1]!.matchAll(/\d+/g)].map(Number), agentSteps);
    assert.match(section(text, 'Back to dark after a stop'), /In `cutting-over`, the install is complete once `qlb codex stage report` shows `flag off`/);

    setPhase(h, 'cutting-over');
    const writes: string[] = [];
    const lines: string[] = [];
    const live = {
      store: { setConfig: (key: string) => { writes.push(key); } }, close: () => undefined,
      reconcile: async () => undefined, poll: async () => [],
      tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
    } as unknown as LiveBinding;
    await assert.rejects(runAuto({ once: true }, {
      assertAdmitted: (_store, operation) => assertAdmitted(h.store, operation), listCswapProcesses: () => [],
      now: () => HOME_NOW, log: (line) => lines.push(line), makeLiveBinding: () => live, codexFlagEnabled: true,
      makeCodexBinding: () => productionCodexTickBinding(h.ctx, {
        now: () => HOME_NOW, flagEnabled: true, makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
      }),
    }), (error) => error instanceof AutoAdmissionRefused);
    assert.deepEqual(writes, [], 'a refused agent records no heartbeat or tick');
    assert.ok(!lines.some((line) => line.startsWith('auto: codex')), JSON.stringify(lines));

    const na = /`(\[N\/A\] auto:agent: [^`]+)`/.exec(install);
    assert.ok(na, 'Install a build quotes no auto:agent N/A line');
    const check = autoAgentCheck(h.config.dbPath, { available: true, phase: 'cutting-over' } as const, HOME_NOW);
    assert.match(`[${check.level}] ${check.name}: ${check.message}`, documented(na[1]!));

    const reportLine = /`(codex stage report \(build [^`]+)`/.exec(install);
    assert.ok(reportLine, 'Install a build quotes no stage report line');
    const report = shipped(h, 'qlb codex stage report', B);
    assert.equal(report.exit, 0, report.lines.join('\n'));
    assert.match(report.lines[0]!, documented(reportLine[1]!));
  }));

  it('the preconditions the flag-flip PR shows failing are the ones the stage report fails', () => inManualHome(async ({ h }) => {
    const named = /shows ((?:`[a-z0-9-]+`(?:, | and )?)+) as `FAIL`/.exec(section(text, 'Turning on manual switching'));
    assert.ok(named, 'Turning on manual switching names no failing preconditions');
    const documentedFailing = [...named[1]!.matchAll(/`([a-z0-9-]+)`/g)].map((match) => match[1]!).sort();
    const run = qlb({ env: cliEnv(h.root, h.config.dbPath, join(h.root, '.codex')) }, ['codex', 'stage', 'report', '--json']);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout) as { preconditions: Array<{ name: string; status: string }> };
    assert.deepEqual(report.preconditions.filter((row) => row.status === 'fail').map((row) => row.name).sort(), documentedFailing);
  }));

  it('the documented stale-build and build-unknown failures are what doctor prints', () => {
    const install = section(text, 'Install a build');
    const quoted = /`(\[FAIL\] auto:agent: [^`]+)`/.exec(install);
    assert.ok(quoted, 'Install a build quotes no auto:agent FAIL line');
    assert.match(install, /`stale-build`/);
    const noDist = /`build-unknown` and says `([^`]+)`/.exec(install);
    assert.ok(noDist, 'Install a build names no build-unknown reason');
    const root = mkdtempSync(join(tmpdir(), 'qlb-runbook-agent-'));
    try {
      const appDir = join(root, 'app');
      for (const sha of ['rel-old', 'rel-new']) mkdirSync(join(appDir, sha), { recursive: true });
      mkdirSync(join(appDir, 'rel-old', 'dist'));
      symlinkSync('rel-new', join(appDir, 'current'));
      const dbPath = join(root, 'qlb.db');
      const store = openStore(dbPath);
      try {
        (store as unknown as { db: DatabaseSync }).db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)").run(HOME_NOW);
        store.setConfig('auto.heartbeatAt', String(HOME_NOW));
        store.setConfig('auto.agentTick', agentTickValue(4242, 3, HOME_NOW, { sha: 'rel-old', dist: realpathSync(join(appDir, 'rel-old', 'dist')) }));
      } finally { store.close(); }
      const cutover = { available: true, phase: 'cutover' } as const;
      const missing = autoAgentCheck(dbPath, cutover, HOME_NOW, appDir, 'darwin');
      assert.equal(missing.code, 'build-unknown');
      assert.ok(missing.message.includes(noDist[1]!), missing.message);
      mkdirSync(join(appDir, 'rel-new', 'dist'));
      const stale = autoAgentCheck(dbPath, cutover, HOME_NOW, appDir, 'darwin');
      assert.equal(stale.code, 'stale-build');
      assert.match(`[${stale.level}] ${stale.name}: ${stale.message}`, documented(quoted[1]!));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('the documented auto ready line is what qlb auto ready prints for a ready agent', () => {
    const quoted = /`(agent ready: [^`]+)`/.exec(section(text, 'Install a build'));
    assert.ok(quoted, 'Install a build quotes no auto ready line');
    assert.match(describeAgent({ state: 'ready', pid: 4242, tickAt: HOME_NOW }), documented(quoted[1]!));
  });

  it('with the flag on and no stage started, qlb-auto logs the documented maintenance line and sends no request', () => inManualHome(async ({ h }) => {
    const quoted = /`(auto: codex\([^`]+\))`/.exec(section(text, 'What qlb-auto does once the flag is on'));
    assert.ok(quoted, 'the section quotes no codex tick line');
    const lines: string[] = [];
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => { requests += 1; throw new Error('no usage request before a stage start'); }) as typeof fetch;
    try {
      const live = {
        store: { setConfig: () => undefined }, close: () => undefined,
        reconcile: async () => undefined, poll: async () => [],
        tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
      } as unknown as LiveBinding;
      await runAuto({ once: true }, {
        assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], now: () => HOME_NOW, log: (line) => lines.push(line),
        makeLiveBinding: () => live,
        codexFlagEnabled: true,
        makeCodexBinding: () => productionCodexTickBinding(h.ctx, {
          now: () => HOME_NOW, flagEnabled: true, makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
        }),
      });
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(lines.includes(quoted[1]!), JSON.stringify(lines));
    assert.equal(requests, 0);
  }));

  it('names the phase where codex:first-switch keeps giving receipt-overdue with the flag on and no receipt', () => inManualHome(async ({ h }) => {
    const named = /flag on in ((?:`[a-z-]+`(?:, | and )?)+), `codex:first-switch` WARN `([a-z-]+)`/.exec(section(text, 'What this build does'));
    assert.ok(named, 'the section names no phase and codex:first-switch WARN code');
    const overdue = Object.keys(PHASE_RULES).filter((phase) => {
      const check = codexFirstSwitchDoctorCheck(h.config.dbPath, { available: true, phase } as LifecyclePhaseResult, HOME_NOW + 4 * 86_400_000, true);
      return check.level === 'WARN' && check.code === named[2];
    });
    assert.deepEqual(phasesIn(named[1]!), overdue.sort());
    const dark = codexFirstSwitchDoctorCheck(h.config.dbPath, { available: true, phase: 'cutover' } as const, HOME_NOW + 4 * 86_400_000, false);
    assert.equal(dark.level, 'INFO');
  }));

  it('the report section says a late verdict does not count toward a stage bar', () => {
    assert.match(section(text, 'Reading the stage report'), /`late`/);
    const late: StageSwitchRow = { id: 2, ts: HOME_NOW + 1_000, committedAt: HOME_NOW + 1_000, trigger: 'manual', outcome: 'ok', detail: null, toAccount: B };
    const result = evaluateStages({
      events: [{ id: 1, kind: 'stage-start', recordedAt: HOME_NOW, stage: 1, throughId: null, frozenStatus: null }],
      switches: [late], relogins: [], lineage: [], rules: { namedRefusals: new Set<string>() },
      verdicts: [{ switchId: late.id, verdict: 'late', recordedAt: HOME_NOW + 400_000 }],
    });
    assert.deepEqual(result.stage1.confirmed, []);
  });
});
