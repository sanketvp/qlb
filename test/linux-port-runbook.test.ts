import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { AGENT_PATH_FIELDS, AGENT_PATH_FLAGS, resolveAgentPaths } from '../src/agent-paths';
import type { LaunchctlExec } from '../src/auto-agent-control';
import { renderAutoSystemdUnit } from '../src/auto-agent-systemd';
import type { LinuxDoctorHost } from '../src/checks/_linux-host';
import type { HealthCheck } from '../src/checks/claude-slots';
import { codexCredentialStoreCheck } from '../src/checks/codex-credential-store';
import { linuxAgentEnvCheck } from '../src/checks/linux-agent-env';
import { linuxCredentialPinCheck } from '../src/checks/linux-credential-pin';
import { linuxDepsCheck } from '../src/checks/linux-deps';
import { linuxServiceCheck } from '../src/checks/linux-service';
import { piRpcGuardCheck } from '../src/checks/pi-rpc-guard';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { runReleaseCommand } from '../src/commands/release';
import { defaultConfig, resolveConfig, type QlbConfig } from '../src/config';
import { CredentialPinRefused } from '../src/credential-pin';
import { doctorQlb } from '../src/diagnostics';
import { initGreenfield } from '../src/greenfield';
import { lifecyclePhase } from '../src/lifecycle-read';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { FakeHost, MACHINE_ID } from '../test-support/greenfield-fixtures';

/**
 * G13a: the Linux port runbook names only commands that exist, and every row of its command tables gives the
 * documented output and exit code on a Linux test home at the documented stage, and every row of its doctor table
 * gives the documented level and code under its condition. Every qlb run uses QLB_TEST_MODE=1, a temporary home and
 * a fake Linux host.
 */

const RUNBOOK = join(__dirname, '..', '..', 'docs', 'LINUX-PORT-RUNBOOK.md');

type ReleaseInstall = NonNullable<Parameters<typeof runReleaseCommand>[2]>['install'];

/** The numbered steps under the `### <heading>` procedure, one string per step. */
function procedureSteps(text: string, heading: string): string[] {
  const start = text.indexOf(`\n### ${heading}\n`);
  assert.ok(start !== -1, `no procedure "${heading}"`);
  const body = text.slice(start + heading.length + 6);
  const end = body.search(/\n#{2,3} /);
  return (end === -1 ? body : body.slice(0, end)).split('\n').filter((line) => /^\d+\. /.test(line));
}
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

/** The `qlb ...` and `<node> <...>/dist/cli.js ...` lines inside the runbook's bash blocks, as qlb argument words. */
function blockCommands(text: string): string[][] {
  const commands: string[][] = [];
  for (const block of text.matchAll(/```bash\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split('\n')) {
      const words = line.trim().split(/\s+/);
      if (words[0] === 'qlb') commands.push(words.slice(1));
      if (/(^|\/)node$/.test(words[0]!) && /(^|\/)dist\/cli\.js$/.test(words[1] ?? '')) commands.push(words.slice(2));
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
  ['qlb gate anthropic | m1 | Any host']: () => cli(freshHome(), 'm1', ['gate', 'anthropic']),
};

/** Doctor table rows: `| Row | When | Level | Code |`. */
function doctorRows(text: string): Array<{ row: string; when: string; level: string; code: string }> {
  const match = /\| Row \| When \| Level \| Code \|\n\|[-|]+\|\n((?:\|.*\|\n)+)/.exec(text);
  assert.ok(match, 'runbook has no doctor table');
  return match[1]!.trimEnd().split('\n').map((line) => {
    const cells = line.split(' | ').map((part) => part.replace(/^\| ?| ?\|$/g, ''));
    assert.equal(cells.length, 4, `malformed doctor row: ${line}`);
    return { row: cell(cells[0]!), when: cells[1]!.trim(), level: cell(cells[2]!), code: cell(cells[3]!) };
  });
}

/** A Linux host for the doctor rows: a home, its config, and a fake root with a machine id. */
interface DoctorSite { home: string; config: QlbConfig; fake: FakeHost; env: NodeJS.ProcessEnv }

function doctorSite(): DoctorSite {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'runbook-doctor-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'runbook-doctor-root-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  return { home, env, fake: new FakeHost(root), config: resolveConfig({ argv: [], env, home, warn: () => {} }) };
}

/** A site after S4: one greenfield row and its pin. */
function pinnedSite(): DoctorSite {
  const s = doctorSite();
  const outcome = initGreenfield({ attested: true, dbPath: s.config.dbPath, home: s.home, env: s.env }, { ...s.fake.deps(), site: { platform: 'linux', stage: 'm1' } });
  assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
  return s;
}

function setPin(s: DoctorSite, change: (pin: Record<string, string>) => Record<string, string> | null): void {
  const db = new DatabaseSync(s.config.dbPath);
  try {
    const pin = JSON.parse((db.prepare("SELECT value FROM config WHERE key = 'credentials.backend'").get() as { value: string }).value);
    const next = change(pin);
    if (next === null) db.prepare("DELETE FROM config WHERE key = 'credentials.backend'").run();
    else db.prepare("UPDATE config SET value = ? WHERE key = 'credentials.backend'").run(JSON.stringify(next));
  } finally { db.close(); }
}

interface Manager { unit: 'running' | 'not-found'; enabled: string; linger: string }

/** `systemctl --user` and `loginctl` as a user manager in `manager`'s state answers them. */
function managerExec(manager: Manager): LaunchctlExec {
  return (file, args) => {
    if (file === '/usr/bin/loginctl') return `${manager.linger}\n`;
    if (args[1] === 'show' && args.includes('UnitFileState')) return `${manager.enabled}\n`;
    if (args[1] === 'show') return manager.unit === 'running' ? `MainPID=4242\nExecMainStatus=0\nLoadState=loaded\nActiveState=active\nSubState=running\n` : NOT_FOUND;
    throw new Error(`unexpected ${file} ${args.join(' ')}`);
  };
}

const HEALTHY: Manager = { unit: 'running', enabled: 'enabled', linger: 'yes' };

function doctorHost(s: DoctorSite, manager: Manager = HEALTHY): LinuxDoctorHost {
  return { exec: managerExec(manager), uid: 1000, home: s.home, env: s.env, root: s.fake.root, execPath: '/usr/bin/node', stage: 'm1' };
}

function unitFile(s: DoctorSite): string {
  return join(s.home, '.config', 'systemd', 'user', 'qlb-auto.service');
}

/** The unit `install-agent` writes for this site, linked into `default.target.wants`, optionally with another database. */
function installUnit(s: DoctorSite, dbPath?: string): string {
  const env = { HOME: s.home };
  const paths = { ...resolveAgentPaths(s.home, env, resolveConfig({ argv: [], env, home: s.home, warn: () => {} })), ...(dbPath === undefined ? {} : { dbPath }) };
  const text = renderAutoSystemdUnit({ nodePath: '/usr/bin/node', cliPath: join(s.home, '.qlb', 'app', 'current', 'dist', 'cli.js'), home: s.home, carried: {}, paths });
  mkdirSync(dirname(unitFile(s)), { recursive: true });
  writeFileSync(unitFile(s), text);
  mkdirSync(join(dirname(unitFile(s)), 'default.target.wants'), { recursive: true });
  symlinkSync(unitFile(s), join(dirname(unitFile(s)), 'default.target.wants', 'qlb-auto.service'));
  return text;
}

const BINARIES = ['/usr/bin/node', '/usr/bin/env', '/usr/bin/systemctl', '/usr/bin/python3', '/bin/cat', '/usr/bin/git'];

function installBinaries(s: DoctorSite, paths: readonly string[]): void {
  for (const path of paths) {
    s.fake.write(path, '#!/bin/sh\n');
    chmodSync(s.fake.real(path), 0o755);
  }
}

function pinRow(s: DoctorSite): HealthCheck {
  return linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), doctorHost(s));
}

/** The row `qlb doctor` reports when a credential read on an unpinned store is refused, as on a host before S4. */
async function unpinnedReportRow(): Promise<HealthCheck> {
  const s = doctorSite();
  installBinaries(s, BINARIES);
  const refused = new CredentialPinRefused('credential-backend-unpinned', 'no pin in this store');
  const command = (_file: string, args: string[]): string => {
    if (args[0] === 'find-generic-password') throw refused;
    return '';
  };
  const report = await doctorQlb(s.config, { command, hostCommand: () => '', hostPlatform: 'linux', linuxHost: doctorHost(s) });
  assert.equal(report.pinRefusal, 'credential-backend-unpinned');
  const row = report.checks.find((check) => check.name === 'doctor:credential-rows');
  assert.ok(row, JSON.stringify(report.checks));
  return row as HealthCheck;
}

/** How the test puts the host in each documented doctor condition: `<row> | <when>`. */
const DOCTOR_SCENARIOS: Record<string, () => HealthCheck | Promise<HealthCheck>> = {
  'linux:credential-pin | Before S4': () => {
    const s = doctorSite();
    return linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), doctorHost(s));
  },
  'linux:credential-pin | After S4, on the host and key it pinned': () => pinRow(pinnedSite()),
  'linux:credential-pin | A greenfield row whose pin is gone': () => {
    const s = pinnedSite();
    setPin(s, () => null);
    return pinRow(s);
  },
  'linux:credential-pin | The pin names another backend, or does not parse': () => {
    const s = pinnedSite();
    setPin(s, (pin) => ({ ...pin, kind: 'linux-libsecret' }));
    return pinRow(s);
  },
  'linux:credential-pin | The store was pinned on another host': () => {
    const s = pinnedSite();
    setPin(s, (pin) => ({ ...pin, machineId: 'fedcba9876543210fedcba9876543210' }));
    return pinRow(s);
  },
  'linux:credential-pin | `.credkey` is not the key the pin names': () => {
    const s = pinnedSite();
    writeFileSync(join(s.home, '.qlb', '.credkey'), Buffer.alloc(32, 7));
    return pinRow(s);
  },
  'linux:service | Before S7': () => linuxServiceCheck(doctorHost(doctorSite(), { unit: 'not-found', enabled: '', linger: 'yes' })),
  'linux:service | After S7: manager reachable, linger on, unit enabled, linked into `default.target` and running': () => {
    const s = doctorSite();
    installUnit(s);
    return linuxServiceCheck(doctorHost(s));
  },
  'linux:service | Any of those fails; the message names which': () => {
    const s = doctorSite();
    installUnit(s);
    return linuxServiceCheck(doctorHost(s, { ...HEALTHY, linger: 'no' }));
  },
  'linux:agent-env | No unit installed': () => {
    const s = doctorSite();
    return linuxAgentEnvCheck(s.config, doctorHost(s));
  },
  "linux:agent-env | The unit's `--expect-*` paths equal this shell's": () => {
    const s = doctorSite();
    installUnit(s);
    return linuxAgentEnvCheck(s.config, doctorHost(s));
  },
  'linux:agent-env | They differ; the agent refuses to start (exit 78)': () => {
    const s = doctorSite();
    installUnit(s, join(s.home, 'elsewhere.db'));
    return linuxAgentEnvCheck(s.config, doctorHost(s));
  },
  'linux:agent-env | The unit has no `env -i` `ExecStart` with the full `--expect-*` set': () => {
    const s = doctorSite();
    writeFileSync(unitFile(s), installUnit(s).replace(/ --expect-.*$/m, ''));
    return linuxAgentEnvCheck(s.config, doctorHost(s));
  },
  'linux:deps | `node`, `env`, `systemctl`, `python3`, `cat` and `git` are present and executable': () => {
    const s = doctorSite();
    installBinaries(s, BINARIES);
    return linuxDepsCheck(doctorHost(s));
  },
  'linux:deps | One is missing or not executable': () => {
    const s = doctorSite();
    installBinaries(s, BINARIES.filter((path) => path !== '/usr/bin/git'));
    return linuxDepsCheck(doctorHost(s));
  },
  'codex:credential-store | Stage `m1`': () => {
    const s = doctorSite();
    return codexCredentialStoreCheck(s.config, doctorHost(s));
  },
  'pi:rpc-guard | Stage `m1`': () => piRpcGuardCheck(doctorHost(doctorSite())),
  'doctor:credential-rows | Before S4: a row reached the credential store, which has no pin': unpinnedReportRow,
};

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

  it('documents a row for every doctor scenario, and the test reaches every documented doctor row', () => {
    const documented = doctorRows(text).map(({ row, when }) => `${row} | ${when}`);
    assert.deepEqual([...documented].sort(), Object.keys(DOCTOR_SCENARIOS).sort());
  });

  it('release install on Linux prints the steps of Install a build later, in order (SAN-398)', async () => {
    const output: string[] = [];
    const qlbHome = mkdtempSync(join(tmpdir(), 'qlb-runbook-release-'));
    try {
      const ctx = {
        stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(`ERR:${line}`),
        env: { QLB_TEST_MODE: '1', QLB_HOME: qlbHome }, home: '~', config: { dbPath: 'unused.db' },
      } as unknown as CommandContext;
      const exit = await runReleaseCommand(['install', '--sha', 'rel-new'], ctx, {
        sourceDir: 'unused', shaForSource: () => 'unused', prune: () => {}, platform: 'linux',
        install: (async () => ({ releaseDir: 'app/rel-new' })) as unknown as ReleaseInstall,
      });
      assert.equal(exit, 0, output.join('\n'));
    } finally { rmSync(qlbHome, { recursive: true, force: true }); }
    const heading = /"([^"]+)" in docs\/LINUX-PORT-RUNBOOK\.md/.exec(output[1] ?? '')?.[1];
    assert.ok(heading, output.join('\n'));
    const steps = procedureSteps(text, heading);
    assert.ok(steps.length >= 5, `found only ${steps.length} steps under ${heading}`);
    const runbookCommands = steps.flatMap((step) => [...step.matchAll(/`([^`]+)`/g)].map((match) => match[1]!))
      .filter((span) => /^(systemctl|node|qlb) /.test(span));
    const advice = output.slice(2);
    const printedCommands = advice.map((line) => line.replace(/\s+#.*$/, '').trim());
    assert.deepEqual(printedCommands, runbookCommands);
    // Each wait and check the steps name is in the printed hint of the same command.
    const hint = (command: string): string => advice.find((line) => line.trim().startsWith(command)) ?? '';
    const awaited = /prints `([^`]+)`/.exec(steps.find((step) => step.includes('MainPID'))!)?.[1];
    assert.match(hint('systemctl --user show'), new RegExp(`until it prints ${awaited}$`));
    assert.ok(steps.some((step) => step.includes('must name a new pid')));
    assert.match(hint('qlb auto ready'), /must name a new pid/);
    for (const word of ['`auto:agent` PASS', '`stale-build` FAIL']) {
      assert.ok(steps.some((step) => step.includes(word)), word);
      assert.match(hint('qlb doctor'), new RegExp(word.replace(/`/g, '')));
    }
  });

  for (const { row, when, level, code } of doctorRows(text)) {
    it(`doctor ${row} when ${when}: ${level}${code === '' ? '' : ` ${code}`}`, async () => {
      const scenario = DOCTOR_SCENARIOS[`${row} | ${when}`];
      assert.ok(scenario, 'no scenario reaches this doctor row');
      const check = await scenario();
      assert.deepEqual([check.name, check.level, check.code ?? ''], [row, level, code], check.message);
    });
  }
});
