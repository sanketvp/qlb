import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { AGENT_PATH_FIELDS, AGENT_PATH_FLAGS, resolveAgentPaths } from '../src/agent-paths';
import type { LaunchctlExec } from '../src/auto-agent-control';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { defaultConfig, resolveConfig } from '../src/config';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { FakeHost, MACHINE_ID } from '../test-support/greenfield-fixtures';

/**
 * G13a: the Linux port runbook names only commands that exist, and every row of its command tables gives the
 * documented output and exit code on a Linux test home at the documented stage. Every qlb run uses
 * QLB_TEST_MODE=1, a temporary home and a fake Linux host.
 */

const RUNBOOK = join(__dirname, '..', '..', 'docs', 'LINUX-PORT-RUNBOOK.md');
const SOURCE = join(__dirname, '..', '..', 'src');
const CLI = join(__dirname, '..', 'src', 'cli.js');
const ATTEST = '--confirm-no-cswap-history';
/** Commands `src/cli.ts` or `src/app.ts` parse outside the registry. */
const LEGACY = new Set(['doctor', 'export', 'why', 'status']);

type Stage = 'dark' | 'm1';
interface Row { command: string; stage: Stage; when: string; prints: string; exit: number }
interface Outcome { code: number | null; output: string }

function cell(text: string): string {
  return text.trim().replace(/^`(.*)`$/, '$1');
}

/** Every row of the runbook's `| Command | Stage | When | Prints | Exit |` tables. */
function commandRows(text: string): Row[] {
  const rows: Row[] = [];
  for (const table of text.matchAll(/\| Command \| Stage \| When \| Prints \| Exit \|\n\|[-|]+\|\n((?:\|.*\|\n)+)/g)) {
    for (const line of table[1]!.trimEnd().split('\n')) {
      const cells = line.split(' | ').map((part) => part.replace(/^\| ?| ?\|$/g, ''));
      assert.equal(cells.length, 5, `malformed row: ${line}`);
      const [command, stage, when, prints, exit] = cells.map(cell) as [string, string, string, string, string];
      assert.ok(stage === 'dark' || stage === 'm1', `unknown stage in: ${line}`);
      assert.match(exit, /^\d+$/, `exit is not a number in: ${line}`);
      rows.push({ command, stage, when, prints, exit: Number(exit) });
    }
  }
  return rows;
}

/** The `qlb ...` and `node dist/cli.js ...` lines inside the runbook's bash blocks, as qlb argument words. */
function blockCommands(text: string): string[][] {
  const commands: string[][] = [];
  for (const block of text.matchAll(/```bash\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split('\n')) {
      const words = line.trim().split(/\s+/);
      if (words[0] === 'qlb') commands.push(words.slice(1));
      if (words[0] === 'node' && words[1] === 'dist/cli.js') commands.push(words.slice(2));
    }
  }
  return commands;
}

/** A Linux test home and the fake host its claude-swap probes and machine id are read from. */
interface Home { home: string; dbPath: string; host: FakeHost }

function freshHome(machineId: string | null = MACHINE_ID): Home {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'runbook-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'runbook-root-'));
  return { home, dbPath: defaultConfig(home).dbPath, host: new FakeHost(root, machineId) };
}

function childEnv(h: Home): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: h.home, HOME: h.home, QLB_TEST_GREENFIELD_ROOT: h.host.root };
}

/** `node dist/cli.js <args>` as a Linux process at `stage`, through the stage gate in `src/cli.ts`. */
function cli(h: Home, stage: Stage, args: string[]): Outcome {
  const preloads = ['linux-platform', ...(stage === 'm1' ? ['linux-port-m1'] : []), 'greenfield-host'];
  const argv = ['--disable-warning=ExperimentalWarning', ...preloads.flatMap((name) => ['--require', join(__dirname, '..', 'test-support', `${name}.js`)]), CLI, ...args];
  const result = spawnSync(process.execPath, argv, { encoding: 'utf8', cwd: h.home, timeout: 120_000, env: childEnv(h) });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

function initialised(stage: Stage, args: string[]): () => Outcome {
  return () => {
    const h = freshHome();
    const init = cli(h, 'm1', ['lifecycle', 'init-greenfield', ATTEST]);
    assert.equal(init.code, 0, init.output);
    return cli(h, stage, args);
  };
}

/** A user manager whose `show` answers `show`; every other verb succeeds. */
function systemctl(show: string): LaunchctlExec {
  return (_file, args) => (args[1] === 'show' ? show : '');
}

const STOPPED = 'MainPID=0\nExecMainStatus=0\nLoadState=loaded\nActiveState=inactive\nSubState=dead\n';
const NOT_FOUND = 'MainPID=0\nExecMainStatus=0\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n';

/** `qlb auto <args>` in process with `platform: 'linux'`, a fake `systemctl` and a clock that never waits. */
async function auto(args: string[], exec: LaunchctlExec): Promise<Outcome> {
  const h = freshHome();
  openStore(h.dbPath).close();
  const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', QLB_HOME: h.home, HOME: h.home };
  const config = resolveConfig({ argv: [], env, home: h.home, warn: () => {} });
  const lines: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => lines.push(line), stderr: (line) => lines.push(line), env, config, loadConfig: () => config, home: h.home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  let clock = 0;
  const deps: AutoCommandDeps = {
    runAuto: async () => { throw new Error('must not run the agent'); },
    acquireFlock: async () => { throw new Error('must not take the auto lock'); },
    platform: 'linux', exec, now: () => clock, monotonicNow: () => clock, sleep: async (ms) => { clock += ms; },
  };
  const code = await runAutoCommand(args, ctx, deps);
  return { code, output: lines.join('\n') };
}

/** The agent's `--expect-*` flags as its unit would pass them, with the database moved elsewhere. */
function movedDatabase(): Outcome {
  const h = freshHome();
  const env = childEnv(h);
  const paths = { ...resolveAgentPaths(h.home, env, resolveConfig({ argv: [], env, home: h.home, warn: () => {} })), dbPath: join(h.home, 'elsewhere.db') };
  return cli(h, 'm1', ['auto', ...AGENT_PATH_FIELDS.flatMap((field) => [AGENT_PATH_FLAGS[field], paths[field]])]);
}

const INIT = `qlb lifecycle init-greenfield ${ATTEST}`;

/** How the test reaches each documented row: `<command> | <stage> | <when>`. */
const SCENARIOS: Record<string, () => Outcome | Promise<Outcome>> = {
  [`${INIT} | dark | Any host`]: () => cli(freshHome(), 'dark', ['lifecycle', 'init-greenfield', ATTEST]),
  [`${INIT} | m1 | An empty home`]: () => cli(freshHome(), 'm1', ['lifecycle', 'init-greenfield', ATTEST]),
  [`${INIT} | m1 | This host is already initialised`]: initialised('m1', ['lifecycle', 'init-greenfield', ATTEST]),
  ['qlb lifecycle init-greenfield | m1 | The attestation flag is missing']: () => cli(freshHome(), 'm1', ['lifecycle', 'init-greenfield']),
  [`${INIT} | m1 | \`~/.qlb\` still holds an old store`]: () => {
    const h = freshHome();
    const store = openStore(h.dbPath);
    store.close();
    const db = new DatabaseSync(h.dbPath);
    try { db.exec("INSERT INTO lifecycle (state, began_at, closed_at) VALUES ('rolled-back', 1, 2)"); } finally { db.close(); }
    return cli(h, 'm1', ['lifecycle', 'init-greenfield', ATTEST]);
  },
  [`${INIT} | m1 | A claude-swap trace is present`]: () => {
    const h = freshHome();
    h.host.write('/home/u/.local/share/claude-swap/state.json', '{}');
    return cli(h, 'm1', ['lifecycle', 'init-greenfield', ATTEST]);
  },
  [`${INIT} | m1 | A claude-swap surface cannot be read`]: () => {
    const h = freshHome();
    h.host.write('/home/u/.config/systemd/user/sync.service', '[Service]\nEnvironment=XDG_DATA_HOME=%Z/data\nExecStart=/bin/true\n');
    return cli(h, 'm1', ['lifecycle', 'init-greenfield', ATTEST]);
  },
  [`${INIT} | m1 | No machine id can be read`]: () => cli(freshHome(null), 'm1', ['lifecycle', 'init-greenfield', ATTEST]),
  ['qlb lifecycle status | m1 | After S4']: initialised('m1', ['lifecycle', 'status']),
  ['qlb cutover begin | m1 | After S4']: initialised('m1', ['cutover', 'begin']),
  ['qlb import cswap | m1 | After S4']: initialised('m1', ['import', 'cswap']),
  ['qlb auto install-agent | dark | Any host']: () => cli(freshHome(), 'dark', ['auto', 'install-agent']),
  ['qlb auto ready | dark | Any host']: () => cli(freshHome(), 'dark', ['auto', 'ready']),
  // In process: `src/cli.ts`'s gate is the dark rows above; these show what the command does once past it.
  ['qlb auto install-agent | m1 | The user manager answers']: () => auto(['install-agent'], systemctl(NOT_FOUND)),
  ['qlb auto install-agent | m1 | No user manager answers']: () => auto(['install-agent'], () => { throw new Error('Failed to connect to bus'); }),
  ['qlb auto ready | m1 | The agent is stopped']: () => auto(['ready'], systemctl(STOPPED)),
  ["qlb auto <the unit's --expect-* flags> | m1 | The agent resolves another database than its unit names"]: movedDatabase,
  ['qlb codex add | m1 | Any host']: () => cli(freshHome(), 'm1', ['codex', 'add']),
  ['qlb pi migrate | m1 | Any host']: () => cli(freshHome(), 'm1', ['pi', 'migrate']),
};

/** Doctor table rows: `| Row | When | Level | Code |`. */
function doctorRows(text: string): Array<{ row: string; level: string; code: string }> {
  const match = /\| Row \| When \| Level \| Code \|\n\|[-|]+\|\n((?:\|.*\|\n)+)/.exec(text);
  assert.ok(match, 'runbook has no doctor table');
  return match[1]!.trimEnd().split('\n').map((line) => {
    const cells = line.split(' | ').map((part) => part.replace(/^\| ?| ?\|$/g, ''));
    assert.equal(cells.length, 4, `malformed doctor row: ${line}`);
    return { row: cell(cells[0]!), level: cell(cells[2]!), code: cell(cells[3]!) };
  });
}

/** The check module that registers `row`, and the source of the modules it imports from `src/`. */
function checkSources(row: string): string[] {
  const dir = join(SOURCE, 'checks');
  const file = readdirSync(dir).find((name) => name.endsWith('.ts') && readFileSync(join(dir, name), 'utf8').includes(`check('${row}')`));
  assert.ok(file, `no check module registers ${row}`);
  const text = readFileSync(join(dir, file), 'utf8');
  const imported = [...text.matchAll(/from '(\.\.?\/[^']+)'/g)]
    .map((found) => join(dir, `${found[1]}.ts`))
    .filter((path) => existsSync(path));
  return [text, ...imported.map((path) => readFileSync(path, 'utf8'))];
}

describe('Linux port runbook (G13a)', () => {
  const text = readFileSync(RUNBOOK, 'utf8');
  const rows = commandRows(text);

  it('every qlb command in its bash blocks is a registered or legacy command', () => {
    const commands = blockCommands(text);
    assert.ok(commands.length >= 12, `found only ${commands.length} qlb commands`);
    const registry = discoverCommands();
    for (const words of commands) {
      assert.ok(resolveCommand(words, registry) !== null || LEGACY.has(words[0]!), `not a qlb command: qlb ${words.join(' ')}`);
    }
    for (const name of ['release install', 'lifecycle init-greenfield', 'lifecycle status', 'claude add', 'switch anthropic', 'auto install-agent', 'auto ready', 'doctor', 'export', 'why']) {
      assert.ok(commands.some((words) => words.join(' ').startsWith(name)), `runbook does not run qlb ${name}`);
    }
  });

  it('documents a row for every scenario, and the test reaches every documented row', () => {
    const documented = rows.map((row) => `${row.command} | ${row.stage} | ${row.when}`);
    assert.deepEqual([...documented].sort(), Object.keys(SCENARIOS).sort());
  });

  for (const row of rows) {
    it(`${row.command} at ${row.stage}, ${row.when}: exit ${row.exit}`, async () => {
      const scenario = SCENARIOS[`${row.command} | ${row.stage} | ${row.when}`];
      assert.ok(scenario, 'no scenario reaches this row');
      const outcome = await scenario();
      assert.ok(outcome.output.split('\n').some((line) => line.trim() === row.prints), `expected the line ${JSON.stringify(row.prints)} in:\n${outcome.output}`);
      assert.equal(outcome.code, row.exit, outcome.output);
    });
  }

  it('every doctor row it names exists, at a level and with a code its check emits', () => {
    const manifest = new Set(readdirSync(join(__dirname, '..', '..', 'test', 'wiring', 'checks.d')));
    const documented = doctorRows(text);
    assert.ok(documented.length >= 10);
    for (const { row, level, code } of documented) {
      assert.ok(manifest.has(row), `${row} is not a discovered doctor check`);
      assert.ok(['PASS', 'WARN', 'FAIL', 'N/A'].includes(level), `${row}: unknown level ${level}`);
      const sources = checkSources(row);
      assert.ok(sources[0]!.includes(`level: '${level}'`), `${row} never reports ${level}`);
      if (code !== '') assert.ok(sources.some((source) => source.includes(`'${code}'`)), `${row} never reports code ${code}`);
    }
  });
});
