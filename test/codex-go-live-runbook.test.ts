import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runAuto, type LiveBinding } from '../src/auto';
import { agentTickValue, autoAgentPlistPath, describeAgent } from '../src/auto-agent-control';
import { productionCodexTickBinding } from '../src/auto/openai-codex';
import { AUTO_AGENT_KICKSTART, autoAgentCheck } from '../src/checks/auto-agent';
import { codexFirstSwitchDoctorCheck } from '../src/checks/codex-first-switch';
import { addCodexAccount, productionCodexAddDeps } from '../src/codex-add';
import { codexFingerprint, parseCodexAuth, type CodexAuthDocument } from '../src/codex-auth';
import { codexSpendHeld, consumeCodexSlot } from '../src/codex-consume';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { evaluateStages, type StageSwitchRow } from '../src/codex-stage';
import { readCodexLatch } from '../src/codex-stop';
import { runCodexAddCommand } from '../src/commands/codex-add';
import { consumeUnderCodexLocks, runCodexRefreshCommand } from '../src/commands/codex-refresh';
import { runCodexImportActiveCommand } from '../src/commands/codex-import-active';
import { createCodexStageCommand } from '../src/commands/codex-stage';
import { createSwitchOpenAiCodexCommand } from '../src/commands/switch-openai-codex';
import { MockKeychain } from '../src/keychain';
import { PHASE_RULES } from '../src/lifecycle';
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

      // A dark build cannot start a stage: the restart needs the flag flip merged again.
      const start = qlb(home, ['codex', 'stage', 'start', '--stage', '1']);
      assert.equal(start.status, 3);
      assert.match(start.stderr + start.stdout, /flag-off/);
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
      // (A dark build's start stops at flag-off before its phase check, so close shows the refusal.)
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
 * CX18: the manual-switching runbook (D33 none). Every `| Command | When | Prints | Exit |` row is run
 * against a test home, and each run must print exactly one row's line with that row's exit code.
 */

interface AnswerRow { command: string; when: string; prints: string; exit: number }
interface Answer { command: string; lines: string[]; exit: number }

const ANSWER_HEADER = '| Command | When | Prints | Exit |';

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

function homeContext(h: CodexHome, output: string[]): CommandContext {
  return {
    stdout: (line) => output.push(line), stderr: (line) => output.push(line),
    env: h.ctx.env, config: h.config, loadConfig: () => h.config, home: h.root,
    registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
  };
}

/** `qlb switch openai-codex <target>` in a flag-on build, on the harness's engine deps (its transport counts POSTs in `h.posts`). */
async function switchTo(h: CodexHome, target: string): Promise<Answer> {
  const lines: string[] = [];
  const command = createSwitchOpenAiCodexCommand({ enabled: true, makeSwitchDeps: (_ctx, store) => h.engineDeps(store) });
  const exit = await command.execute!([target], homeContext(h, lines));
  return { command: 'qlb switch openai-codex <slot-id>', lines, exit };
}

/** `qlb codex refresh <account> --force`: the command boundary over the real consume, wired as the production command wires it. */
async function refresh(h: CodexHome, accountId: string): Promise<Answer> {
  const lines: string[] = [];
  const exit = await runCodexRefreshCommand([accountId, '--force'], {
    getConfig: (key) => h.store.getConfig(key),
    isActive: (id) => h.store.getCodexActiveLogin() === id,
    write: (line) => lines.push(line),
    error: (line) => lines.push(line),
    consume: ({ accountId: id, force, allowHeld }) => consumeUnderCodexLocks(h.store.dbPath, id, async (assertHeld) => {
      if (h.store.getCodexActiveLogin() === id) return { status: 'active-slot' as const };
      return consumeCodexSlot({
        accountId: id, snapshot: h.slots.readSlot(id, { fresh: true }).document, trigger: 'force', force, allowHeld,
        slots: h.slots, store: h.store, holders: async () => [], assertHeld, now: () => HOME_NOW,
        transport: async (request) => {
          h.posts.push(request.url);
          throw new Error('no runbook step sends this refresh');
        },
      });
    }),
  });
  return { command: 'qlb codex refresh <slot-id> --force', lines, exit };
}

async function replace(h: CodexHome, keychain: MockKeychain, accountId: string, document: CodexAuthDocument): Promise<Answer> {
  const { code, output } = await codexAdd((lines) => homeContext(h, lines), document, ['--replace', accountId], keychain);
  return { command: 'qlb codex add --replace <slot-id>', lines: output, exit: code };
}

async function stageStart(h: CodexHome): Promise<Answer> {
  const lines: string[] = [];
  const exit = await createCodexStageCommand({ flagEnabled: true }).execute!(['start', '--stage', '1'], homeContext(h, lines));
  return { command: 'qlb codex stage start --stage 1', lines, exit };
}

/** A `node dist/cli.js` run of the shipped build against `h`. */
function shipped(h: CodexHome, command: string, args: string[]): Answer {
  const run = qlb({ env: cliEnv(h.root, h.config.dbPath, join(h.root, '.codex')) }, args);
  return { command, lines: [...run.stdout.split('\n'), ...run.stderr.split('\n')].filter(Boolean), exit: run.status ?? -1 };
}

/** A cutover home with A and B, A live; `keychain` is its slot store. */
function manualHome(): { h: CodexHome; keychain: MockKeychain } {
  const keychain = new MockKeychain();
  return { h: codexHome({ keychain }), keychain };
}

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

describe('Codex go-live runbook, manual switching only (CX18, D33 none)', () => {
  const text = readFileSync(RUNBOOK, 'utf8');

  it('says automatic switching stays off and why, and marks each held section not available', () => {
    const build = section(text, 'What this build does');
    assert.match(build, /automatic switching stays off/i);
    assert.match(build, /D33 none/);
    for (const heading of ['Before Stage 1: the C9 rehearsal', 'An L13 finding or proof-gap', 'Starting a stage']) {
      assert.match(section(text, heading), /Not available in this build \(D33 none\)/, heading);
    }
    // No step runs a command this build cannot complete.
    assert.doesNotMatch(shellLines(text).join('\n'), /verify-l13 --(begin|launch|mark-message|watch|complete)/);
  });

  it('every answer the runbook documents is what the command prints, latched and unlatched, and every answer is documented', async () => {
    const rows = answerRows(text);
    assert.ok(rows.length >= 10, `found only ${rows.length} answer rows`);
    const registry = discoverCommands();
    for (const row of rows) assert.ok(resolveCommand(row.command.split(/\s+/).slice(1), registry) !== null, `not a qlb command: ${row.command}`);

    const answers: Answer[] = [];
    const run = async (fn: (home: ReturnType<typeof manualHome>) => Promise<void>): Promise<void> => {
      const home = manualHome();
      try { await fn(home); } finally { home.h.close(); }
    };
    await run(async ({ h }) => {
      answers.push(await refresh(h, A));
      answers.push(await switchTo(h, B));
      assert.deepEqual(h.posts, []);
    });
    await run(async ({ h }) => {
      latch(h);
      answers.push(await switchTo(h, B));
      answers.push(await refresh(h, B));
      assert.deepEqual(h.posts, []);
    });
    await run(async ({ h, keychain }) => {
      liveOnB(h);
      await holdA(h, false);
      answers.push(await refresh(h, A));
      answers.push(await switchTo(h, A));
      answers.push(await replace(h, keychain, A, homeLogin('a', 'runbook-a-relogin', HOME_NOW + 10 * 3_600_000, HOME_NOW)));
      assert.deepEqual(h.posts, []);
    });
    await run(async ({ h }) => {
      liveOnB(h);
      await holdA(h, true);
      answers.push(await refresh(h, A));
      assert.deepEqual(h.posts, []);
    });
    await run(async ({ h }) => {
      answers.push(await stageStart(h));
      answers.push(shipped(h, 'qlb switch openai-codex <slot-id>', ['switch', 'openai-codex', B]));
      answers.push(shipped(h, 'qlb codex stage start --stage 1', ['codex', 'stage', 'start', '--stage', '1']));
      answers.push(shipped(h, 'qlb codex verify-l13 --watch', ['codex', 'verify-l13', '--watch']));
      answers.push(shipped(h, 'qlb codex verify-l13 --complete', ['codex', 'verify-l13', '--complete']));
    });

    const matches = (row: AnswerRow, answer: Answer): boolean =>
      row.command === answer.command && row.exit === answer.exit && answer.lines.some((line) => documented(row.prints).test(line));
    for (const answer of answers) {
      const matched = rows.filter((row) => matches(row, answer));
      assert.equal(matched.length, 1, `${answer.command} printed ${JSON.stringify(answer.lines)} with exit ${answer.exit}; documented rows matched: ${JSON.stringify(matched)}`);
    }
    for (const row of rows) {
      assert.ok(answers.some((answer) => matches(row, answer)), `no run prints the documented answer: ${JSON.stringify(row)}`);
    }
  });

  it('a spend-held A with a stash recovers through codex refresh with 0 POSTs', async () => {
    const { h } = manualHome();
    try {
      liveOnB(h);
      const successor = await holdA(h, true);
      const recovered = await refresh(h, A);
      assert.equal(recovered.exit, 0, recovered.lines.join('\n'));
      assert.deepEqual(recovered.lines, [`${A}: fresh`]);
      assert.equal(h.slots.readSlot(A, { fresh: true }).fingerprint, codexFingerprint(successor!));
      const switched = await switchTo(h, A);
      assert.equal(switched.exit, 0, switched.lines.join('\n'));
      assert.equal(liveFingerprint(h), codexFingerprint(successor!));
      assert.deepEqual(h.posts, []);
    } finally { h.close(); }
  });

  it('a spend-held A without a stash answers spend-held with 0 POSTs, then add --replace admits a switch to A', async () => {
    const { h, keychain } = manualHome();
    try {
      liveOnB(h);
      await holdA(h, false);
      const held = await refresh(h, A);
      assert.equal(held.exit, 1);
      assert.equal(held.lines[0], `${A}: spend-held`);
      assert.match(held.lines[1]!, new RegExp(`qlb codex add --replace ${A}$`));
      const refused = await switchTo(h, A);
      assert.equal(refused.exit, 3);
      assert.match(refused.lines[0]!, /refused: target-freshen-spend-held$/);
      assert.equal(h.store.getCodexActiveLogin(), B);

      const relogin = homeLogin('a', 'runbook-a-relogin', HOME_NOW + 10 * 3_600_000, HOME_NOW);
      const replaced = await replace(h, keychain, A, relogin);
      assert.equal(replaced.exit, 0, replaced.lines.join('\n'));
      const switched = await switchTo(h, A);
      assert.equal(switched.exit, 0, switched.lines.join('\n'));
      assert.equal(h.store.getCodexActiveLogin(), A);
      assert.equal(liveFingerprint(h), codexFingerprint(relogin));
      assert.deepEqual(h.posts, []);
    } finally { h.close(); }
  });

  it('Install a build stops the agent before it installs and ends on auto:agent', () => {
    const install = section(text, 'Install a build');
    const steps = shellLines(install);
    const label = /gui\/\$\(id -u\)\/([\w.-]+)$/.exec(AUTO_AGENT_KICKSTART)![1]!;
    const service = `gui/$(id -u)/${label}`;
    const plist = autoAgentPlistPath({}, '~');
    const first = (line: string): number => {
      const index = steps.indexOf(line);
      assert.ok(index >= 0, `Install a build has no step: ${line}`);
      return index;
    };
    const order = [
      first(`launchctl kill SIGTERM ${service}`),
      first(`launchctl print ${service}`),
      first(`launchctl bootout ${service}`),
      first('node dist/cli.js release install'),
      first(`launchctl bootstrap gui/$(id -u) ${plist}`),
      // The first `qlb auto ready` notes the old agent's pid; the last waits for the new agent.
      steps.lastIndexOf('qlb auto ready'),
      steps.lastIndexOf('qlb doctor'),
    ];
    assert.deepEqual(order, [...order].sort((x, y) => x - y), `steps out of order: ${JSON.stringify(steps)}`);
    assert.equal(order.at(-1), steps.length - 1, 'Install a build must end on qlb doctor');
    assert.doesNotMatch(steps.join('\n'), /SIGKILL|kill -9|kickstart/);
    assert.match(install, /Run `qlb doctor` and check for `auto:agent` PASS/);
    for (const heading of ['Turning on manual switching', 'Back to dark after a stop']) {
      assert.match(section(text, heading), /"Install a build"/, heading);
    }
  });

  it('the preconditions the flag-flip PR shows failing are the ones the stage report fails', () => {
    const named = /shows ((?:`[a-z0-9-]+`(?:, | and )?)+) as `FAIL`/.exec(section(text, 'Turning on manual switching'));
    assert.ok(named, 'Turning on manual switching names no failing preconditions');
    const documentedFailing = [...named[1]!.matchAll(/`([a-z0-9-]+)`/g)].map((match) => match[1]!).sort();
    const { h } = manualHome();
    try {
      const run = qlb({ env: cliEnv(h.root, h.config.dbPath, join(h.root, '.codex')) }, ['codex', 'stage', 'report', '--json']);
      assert.equal(run.status, 0, run.stderr);
      const report = JSON.parse(run.stdout) as { preconditions: Array<{ name: string; status: string }> };
      assert.deepEqual(report.preconditions.filter((row) => row.status === 'fail').map((row) => row.name).sort(), documentedFailing);
    } finally { h.close(); }
  });

  it('the documented stale-build failure is what doctor prints for a heartbeat from another build', () => {
    const quoted = /`(\[FAIL\] auto:agent: [^`]+)`/.exec(section(text, 'Install a build'));
    assert.ok(quoted, 'Install a build quotes no auto:agent FAIL line');
    assert.match(section(text, 'Install a build'), /`stale-build`/);
    const root = mkdtempSync(join(tmpdir(), 'qlb-runbook-agent-'));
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
      const check = autoAgentCheck(dbPath, { available: true, phase: 'cutover' } as const, HOME_NOW, appDir);
      assert.equal(check.code, 'stale-build');
      assert.match(`[${check.level}] ${check.name}: ${check.message}`, documented(quoted[1]!));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('the documented auto ready line is what qlb auto ready prints for a ready agent', () => {
    const quoted = /`(agent ready: [^`]+)`/.exec(section(text, 'Install a build'));
    assert.ok(quoted, 'Install a build quotes no auto ready line');
    assert.match(describeAgent({ state: 'ready', pid: 4242, tickAt: HOME_NOW }), documented(quoted[1]!));
  });

  it('with the flag on and no stage started, qlb-auto logs the documented maintenance line and sends no request', async () => {
    const quoted = /`(auto: codex\([^`]+\))`/.exec(section(text, 'What qlb-auto does once the flag is on'));
    assert.ok(quoted, 'the section quotes no codex tick line');
    const { h } = manualHome();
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
      h.close();
    }
    assert.ok(lines.includes(quoted[1]!), JSON.stringify(lines));
    assert.equal(requests, 0);
    assert.deepEqual(h.posts, []);
  });

  it('names the receipt-overdue WARN that codex:first-switch keeps giving with the flag on and no receipt', () => {
    const named = /`codex:first-switch` WARN `([a-z-]+)`/.exec(section(text, 'What this build does'));
    assert.ok(named, 'the section names no codex:first-switch WARN code');
    const { h } = manualHome();
    try {
      const check = codexFirstSwitchDoctorCheck(h.config.dbPath, { available: true, phase: 'cutover' } as const, HOME_NOW + 4 * 86_400_000, true);
      assert.deepEqual({ level: check.level, code: check.code }, { level: 'WARN', code: named[1] });
    } finally { h.close(); }
  });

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
