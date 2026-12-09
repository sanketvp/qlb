import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { AGENT_PATH_FIELDS, AGENT_PATH_FLAGS, resolveAgentPaths, type AgentPaths } from '../src/agent-paths';
import { runAuto } from '../src/auto';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import { AGENT_TICK_KEY, agentTickValue, type LaunchctlExec } from '../src/auto-agent-control';
import { probeSystemdAgent, renderAutoSystemdUnit } from '../src/auto-agent-systemd';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { resolveConfig } from '../src/config';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';

const P = 4242;
const Q = 5151;
const START = 1_700_000_000_000;
const UNIT = 'qlb-auto.service';
const SHOW = ['show', '-p', 'LoadState,ActiveState,SubState,MainPID,ExecMainStatus', UNIT];

interface Unit { load: string; active: string; sub: string; pid: number | string; status: number | string }

const NOT_FOUND: Unit = { load: 'not-found', active: 'inactive', sub: 'dead', pid: 0, status: 0 };
const STOPPED: Unit = { load: 'loaded', active: 'inactive', sub: 'dead', pid: 0, status: 0 };
const RESTARTING: Unit = { load: 'loaded', active: 'activating', sub: 'auto-restart', pid: 0, status: 1 };
const REFUSED_78: Unit = { load: 'loaded', active: 'failed', sub: 'failed', pid: 0, status: 78 };
const running = (pid: number): Unit => ({ load: 'loaded', active: 'active', sub: 'running', pid, status: 0 });

/** `systemctl show` prints one `Key=Value` per line, the service's properties before the unit's (systemd 255). */
function showOutput(unit: Unit): string {
  return `MainPID=${unit.pid}\nExecMainStatus=${unit.status}\nLoadState=${unit.load}\nActiveState=${unit.active}\nSubState=${unit.sub}\n`;
}

interface Call { args: string[]; timeout: number }

/** A user manager whose unit reads as `units()` at each `show`; every other verb succeeds unless `fail` names it. */
function systemctl(units: () => Unit, calls: Call[] = [], fail: (args: string[]) => Error | undefined = () => undefined): LaunchctlExec {
  return (file, args, options) => {
    assert.equal(file, '/usr/bin/systemctl');
    assert.deepEqual([args[0], options.encoding, options.stdio], ['--user', 'utf8', ['ignore', 'pipe', 'ignore']]);
    calls.push({ args: args.slice(1), timeout: options.timeout });
    const error = fail(args.slice(1));
    if (error !== undefined) throw error;
    return args[1] === 'show' ? showOutput(units()) : '';
  };
}

const queue = (...units: Unit[]) => () => (units.length > 1 ? units.shift()! : units[0]!);
const exited = (status: number) => Object.assign(new Error(`systemctl exited ${status}`), { status });

function scratchHome(prefix = 'qlb-systemd-'): { root: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  mkdirSync(home);
  return { root, home };
}

interface Out { stdout: string[]; stderr: string[] }

function context(home: string, env: NodeJS.ProcessEnv, out: Out, testMode = true): CommandContext {
  const fullEnv: NodeJS.ProcessEnv = testMode ? { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, ...env } : { ...env };
  const config = resolveConfig({ argv: [], env: fullEnv, home, warn: () => {} });
  return {
    stdout: (line) => out.stdout.push(line), stderr: (line) => out.stderr.push(line), env: fullEnv, config,
    loadConfig: () => config, home, registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
}

const notRun: Pick<AutoCommandDeps, 'runAuto' | 'acquireFlock'> = {
  runAuto: async () => { throw new Error('must not run the agent'); },
  acquireFlock: async () => { throw new Error('must not take the auto lock'); },
};

function defaultPaths(home: string): AgentPaths {
  return {
    qlbHome: home, dbPath: join(home, '.qlb', 'qlb.db'), configPath: join(home, '.qlb', 'config.json'),
    claudeConfigDir: join(home, '.claude'), codexAuthPath: join(home, '.codex', 'auth.json'),
  };
}

const expectArgs = (paths: AgentPaths): string[] => AGENT_PATH_FIELDS.flatMap((field) => [AGENT_PATH_FLAGS[field], paths[field]]);

const unitPath = (home: string): string => join(home, '.config', 'systemd', 'user', UNIT);
const testCli = (home: string): string => join(home, 'app', 'current', 'dist', 'cli.js');

const GOLDEN = `[Unit]
Description=QLB automatic account switching (qlb auto)
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/bin/env -i HOME=/home/owner PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 XDG_RUNTIME_DIR=%t DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus /usr/bin/node /home/owner/.qlb/app/current/dist/cli.js auto --expect-qlb-home /home/owner --expect-db /home/owner/.qlb/qlb.db --expect-config /home/owner/.qlb/config.json --expect-claude-config /home/owner/.claude --expect-codex-auth /home/owner/.codex/auth.json
Restart=on-failure
RestartSec=60
RestartPreventExitStatus=78
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=60
UMask=0077
StandardOutput=append:/home/owner/.qlb/auto.log
StandardError=append:/home/owner/.qlb/auto.log

[Install]
WantedBy=default.target
`;

const OWNER: { nodePath: string; cliPath: string; home: string } = {
  nodePath: '/usr/bin/node', cliPath: '/home/owner/.qlb/app/current/dist/cli.js', home: '/home/owner',
};

describe('the qlb-auto systemd unit (G10)', () => {
  it('renders the golden unit: env -i with an explicit list, the --expect-* paths, on-failure restarts that stop at 78, and [Install]', () => {
    assert.equal(renderAutoSystemdUnit({ ...OWNER, carried: {}, paths: defaultPaths('/home/owner') }), GOLDEN);
  });

  it('carries CLAUDE_CONFIG_DIR and CODEX_HOME into the list only when the install set them', () => {
    const paths = { ...defaultPaths('/home/owner'), claudeConfigDir: '/home/owner/claude-b', codexAuthPath: '/home/owner/codex-b/auth.json' };
    const unit = renderAutoSystemdUnit({ ...OWNER, carried: { CLAUDE_CONFIG_DIR: '/home/owner/claude-b', CODEX_HOME: '/home/owner/codex-b' }, paths });
    const execStart = unit.split('\n').find((line) => line.startsWith('ExecStart='))!;
    assert.match(execStart, / DBUS_SESSION_BUS_ADDRESS=unix:path=%t\/bus CLAUDE_CONFIG_DIR=\/home\/owner\/claude-b CODEX_HOME=\/home\/owner\/codex-b \/usr\/bin\/node /);
    assert.match(execStart, /--expect-claude-config \/home\/owner\/claude-b --expect-codex-auth \/home\/owner\/codex-b\/auth\.json$/);
  });

  it('refuses a value systemd would split, expand or quote, or a relative path', () => {
    for (const home of ['/home/own er', '/home/100%', '/home/$USER', '/home/a"b', '/home/a\\b', 'home/owner', '/home/owner;x']) {
      assert.throws(
        () => renderAutoSystemdUnit({ ...OWNER, home, carried: {}, paths: defaultPaths('/home/owner') }),
        /unit-path-unsafe/, home,
      );
    }
    assert.throws(
      () => renderAutoSystemdUnit({ ...OWNER, carried: { CLAUDE_CONFIG_DIR: '/x y' }, paths: defaultPaths('/home/owner') }),
      /unit-path-unsafe/,
    );
  });
});

describe('probeSystemdAgent (G10)', () => {
  it('runs one read-only systemctl --user show of the unit\'s five properties', () => {
    const calls: Call[] = [];
    probeSystemdAgent(systemctl(() => running(P), calls));
    assert.deepEqual(calls, [{ args: SHOW, timeout: 5_000 }]);
  });

  const TABLE: Array<[string, Unit, unknown]> = [
    ['an unknown unit', NOT_FOUND, { state: 'unloaded' }],
    ['a loaded unit that is stopped', STOPPED, { state: 'unloaded' }],
    ['a unit that refused its paths and will not restart', REFUSED_78, { state: 'unloaded', exitStatus: 78 }],
    ['a failed unknown unit', { ...NOT_FOUND, active: 'failed', sub: 'failed', status: 1 }, { state: 'unloaded', exitStatus: 1 }],
    ['a running unit', running(P), { state: 'loaded', pid: P }],
    ['a unit waiting out RestartSec', RESTARTING, { state: 'loaded', pid: null }],
    ['a unit starting with its pid', { ...running(P), active: 'activating', sub: 'start' }, { state: 'loaded', pid: null }],
    ['a unit stopping', { ...running(P), active: 'deactivating', sub: 'stop-sigterm' }, { state: 'loaded', pid: null }],
    ['an active unit with no main pid', { ...running(P), pid: 0 }, { state: 'probe-failed' }],
    ['an active unit that is not running', { ...running(P), sub: 'exited' }, { state: 'probe-failed' }],
    ['an inactive unit with a main pid', { ...STOPPED, pid: P }, { state: 'probe-failed' }],
    ['a failed unit with a main pid', { ...REFUSED_78, pid: P }, { state: 'probe-failed' }],
    ['an unknown unit still running', { ...running(P), load: 'not-found' }, { state: 'probe-failed' }],
    ['a masked unit', { ...STOPPED, load: 'masked' }, { state: 'probe-failed' }],
    ['a unit with a bad setting', { ...STOPPED, load: 'bad-setting' }, { state: 'probe-failed' }],
    ['a reloading unit', { ...running(P), active: 'reloading', sub: 'reload' }, { state: 'probe-failed' }],
    ['a non-integer pid', { ...running(P), pid: 'x' }, { state: 'probe-failed' }],
    ['a negative pid', { ...running(P), pid: -1 }, { state: 'probe-failed' }],
    ['a non-integer exit status', { ...REFUSED_78, status: '' }, { state: 'probe-failed' }],
  ];
  for (const [name, unit, expected] of TABLE) {
    it(`maps ${name}`, () => assert.deepEqual(probeSystemdAgent(systemctl(() => unit)), expected));
  }

  it('reads the properties in any order, and fails on a missing, repeated or malformed line', () => {
    const exact = (text: string): LaunchctlExec => () => text;
    assert.deepEqual(probeSystemdAgent(exact('LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\nExecMainStatus=0\n')), { state: 'loaded', pid: P });
    for (const text of [
      '', 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\n',
      `${showOutput(running(P))}MainPID=5151\n`, `${showOutput(running(P))}garbage\n`, showOutput(running(P)).replace('MainPID=', 'MainPID '),
    ]) {
      assert.deepEqual(probeSystemdAgent(exact(text)), { state: 'probe-failed' }, JSON.stringify(text));
    }
  });

  it('reads a systemctl that fails, times out or is missing as probe-failed', () => {
    for (const error of [exited(1), Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', status: null }), Object.assign(new Error('ENOENT'), { code: 'ENOENT' })]) {
      assert.deepEqual(probeSystemdAgent(() => { throw error; }), { state: 'probe-failed' });
    }
  });
});

async function install(home: string, exec: LaunchctlExec | undefined, env: NodeJS.ProcessEnv = {}, out: Out = { stdout: [], stderr: [] }): Promise<number> {
  return runAutoCommand(['install-agent'], context(home, env, out), { ...notRun, platform: 'linux', ...(exec === undefined ? {} : { exec }) });
}

describe('qlb auto install-agent on Linux (G10)', () => {
  it('writes the unit, reloads the manager and enables it now; the unit is what the renderer gives for this home', async () => {
    const { root, home } = scratchHome();
    const calls: Call[] = [];
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND, calls), {}, out), 0, out.stderr.join('\n'));
      assert.deepEqual(calls, [
        { args: SHOW, timeout: 5_000 }, { args: ['daemon-reload'], timeout: 30_000 }, { args: ['enable', '--now', UNIT], timeout: 30_000 },
      ]);
      const target = unitPath(home);
      assert.equal(readFileSync(target, 'utf8'), renderAutoSystemdUnit({
        nodePath: process.execPath, cliPath: testCli(home), home, carried: {}, paths: defaultPaths(home),
      }));
      assert.equal(statSync(target).mode & 0o777, 0o600);
      assert.equal(statSync(join(home, '.qlb', 'auto.log')).mode & 0o777, 0o600);
      assert.equal(existsSync(join(home, 'Library')), false, 'no LaunchAgent plist on Linux');
      assert.match(out.stdout.join('\n'), new RegExp(`installed ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(out.stdout.join('\n'), /qlb auto ready/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('is idempotent: an identical reinstall over a running agent neither rewrites the unit nor stops the agent', async () => {
    const { root, home } = scratchHome();
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND)), 0);
      const before = statSync(unitPath(home));
      const calls: Call[] = [];
      assert.equal(await install(home, systemctl(() => running(P), calls)), 0);
      assert.deepEqual(calls.map((call) => call.args), [SHOW, ['daemon-reload'], ['enable', '--now', UNIT]]);
      const after = statSync(unitPath(home));
      assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a changed unit over a running agent stops it and sees MainPID=0 before it writes, then starts the new one', async () => {
    const { root, home } = scratchHome();
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND)), 0);
      const calls: Call[] = [];
      const claude = join(home, 'claude-b');
      assert.equal(await install(home, systemctl(queue(running(P), STOPPED), calls), { CLAUDE_CONFIG_DIR: claude }), 0);
      assert.deepEqual(calls, [
        { args: SHOW, timeout: 5_000 }, { args: ['stop', UNIT], timeout: 90_000 }, { args: SHOW, timeout: 5_000 },
        { args: ['daemon-reload'], timeout: 30_000 }, { args: ['enable', '--now', UNIT], timeout: 30_000 },
      ]);
      assert.match(readFileSync(unitPath(home), 'utf8'), new RegExp(` CLAUDE_CONFIG_DIR=${claude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a changed unit whose old agent still has a main pid after the stop is neither written nor started', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND)), 0);
      const installed = readFileSync(unitPath(home), 'utf8');
      const calls: Call[] = [];
      assert.equal(await install(home, systemctl(() => running(P), calls), { CLAUDE_CONFIG_DIR: join(home, 'b') }, out), 1);
      assert.match(out.stderr.join('\n'), /agent-still-running/);
      assert.deepEqual(calls.map((call) => call.args[0]), ['show', 'stop', 'show']);
      assert.equal(readFileSync(unitPath(home), 'utf8'), installed);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  /**
   * A user manager that tracks what systemd itself holds: the unit bytes of its last daemon-reload, the running main pid,
   * and the bytes that pid was started from. `stop` can be made to leave the pid running, and any verb can be made to fail.
   */
  function userManager(target: string) {
    const state = { pid: null as number | null, startedFrom: null as string | null, loaded: null as string | null, nextPid: 100 };
    const faults = { fail: null as string | null, stopKeepsPid: false };
    const exec: LaunchctlExec = (file, args) => {
      assert.equal(file, '/usr/bin/systemctl');
      const verb = args[1];
      if (verb === faults.fail) throw exited(1);
      if (verb === 'show') {
        if (state.pid !== null) return showOutput(running(state.pid));
        return showOutput(state.loaded === null ? NOT_FOUND : STOPPED);
      }
      if (verb === 'daemon-reload') state.loaded = existsSync(target) ? readFileSync(target, 'utf8') : null;
      if (verb === 'stop' && !faults.stopKeepsPid) state.pid = null;
      if (verb === 'enable' && state.pid === null) {
        if (state.loaded === null) throw exited(5);
        state.pid = state.nextPid;
        state.nextPid += 1;
        state.startedFrom = state.loaded;
      }
      return '';
    };
    return { exec, state, faults };
  }

  it('after any failed step of a changed install, a rerun leaves the running agent on the unit file\'s bytes', async () => {
    for (const fault of ['daemon-reload', 'enable', 'stop-keeps-pid'] as const) {
      const { root, home } = scratchHome();
      const manager = userManager(unitPath(home));
      const changed = { CLAUDE_CONFIG_DIR: join(home, 'claude-b') };
      try {
        assert.equal(await install(home, manager.exec), 0, fault);
        assert.equal(manager.state.startedFrom, readFileSync(unitPath(home), 'utf8'), fault);
        if (fault === 'stop-keeps-pid') manager.faults.stopKeepsPid = true;
        else manager.faults.fail = fault;
        assert.equal(await install(home, manager.exec, changed), 1, fault);
        manager.faults.fail = null;
        manager.faults.stopKeepsPid = false;
        assert.equal(await install(home, manager.exec, changed), 0, fault);
        assert.notEqual(manager.state.pid, null, fault);
        assert.equal(manager.state.startedFrom, readFileSync(unitPath(home), 'utf8'), fault);
        assert.match(manager.state.startedFrom!, / CLAUDE_CONFIG_DIR=/, fault);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it('refuses service-manager-unavailable before it writes anything when systemctl --user cannot reach the manager', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND, [], () => exited(1)), {}, out), 3);
      assert.match(out.stderr.join('\n'), /refused: service-manager-unavailable/);
      assert.deepEqual(readdirSync(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a probe it cannot read before it writes anything', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await install(home, systemctl(() => ({ ...STOPPED, load: 'masked' })), {}, out), 3);
      assert.match(out.stderr.join('\n'), /refused: service-probe-failed/);
      assert.deepEqual(readdirSync(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('in test mode refuses exec-seam-required without a systemctl seam, writing nothing', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await install(home, undefined, {}, out), 3);
      assert.match(out.stderr.join('\n'), /refused: exec-seam-required/);
      assert.deepEqual(readdirSync(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses install-env-mismatch when this shell resolves a path the agent would not, before any systemctl call', async () => {
    for (const [variable, field] of [['QLB_DB_PATH', 'dbPath'], ['QLB_CONFIG_PATH', 'configPath'], ['QLB_CODEX_AUTH_JSON_PATH', 'codexAuthPath']] as const) {
      const { root, home } = scratchHome();
      const out: Out = { stdout: [], stderr: [] };
      const calls: Call[] = [];
      try {
        assert.equal(await install(home, systemctl(() => NOT_FOUND, calls), { [variable]: join(home, 'elsewhere', 'x') }, out), 3, variable);
        assert.match(out.stderr.join('\n'), new RegExp(`refused: install-env-mismatch \\(${field}\\)`), variable);
        assert.deepEqual([calls, readdirSync(home)], [[], []], variable);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it('refuses unit-path-unsafe for a home systemd would split, before any systemctl call', async () => {
    const { root, home } = scratchHome('qlb systemd-');
    const out: Out = { stdout: [], stderr: [] };
    const calls: Call[] = [];
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND, calls), {}, out), 3);
      assert.match(out.stderr.join('\n'), /refused: unit-path-unsafe/);
      assert.deepEqual([calls, readdirSync(home)], [[], []]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('on macOS still writes only the LaunchAgent plist and calls no service manager', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      const exec: LaunchctlExec = () => { throw new Error('install-agent on macOS calls no service manager'); };
      assert.equal(await runAutoCommand(['install-agent'], context(home, {}, out), { ...notRun, platform: 'darwin', exec }), 0);
      assert.equal(out.stdout[0], `installed ${join(home, 'Library', 'LaunchAgents', 'com.modus.qlb-auto.plist')}`);
      assert.equal(existsSync(join(home, '.config')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/** ExecStart as systemd and env(1) run it: `%t` and `%%` expanded, then `-i` clears the inherited environment. */
function execStartChild(unit: string, manager: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; argv: string[] } {
  const line = unit.split('\n').find((text) => text.startsWith('ExecStart='));
  assert.ok(line, 'unit has an ExecStart');
  const words = line.slice('ExecStart='.length).split(' ').map((word) => word.replace(/%(.)/g, (_all, specifier: string) => {
    if (specifier === 't') return manager.XDG_RUNTIME_DIR!;
    if (specifier === '%') return '%';
    return assert.fail(`unexpected specifier %${specifier}`);
  }));
  if (words[0] !== '/usr/bin/env') return { env: { ...manager }, argv: words };
  let index = 1;
  let env: NodeJS.ProcessEnv = { ...manager };
  if (words[index] === '-i') { env = {}; index += 1; }
  for (; /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? ''); index += 1) {
    const word = words[index]!;
    env[word.slice(0, word.indexOf('='))] = word.slice(word.indexOf('=') + 1);
  }
  return { env, argv: words.slice(index) };
}

describe('the agent checks its own paths before it opens a store (G10)', () => {
  it('a manager environment that redirects every path cannot reach the agent the unit starts', async () => {
    const { root, home } = scratchHome();
    const elsewhere = join(root, 'elsewhere');
    try {
      assert.equal(await install(home, systemctl(() => NOT_FOUND)), 0);
      const manager: NodeJS.ProcessEnv = {
        HOME: home, XDG_RUNTIME_DIR: '/run/user/1000', QLB_TEST_MODE: '1', QLB_HOME: elsewhere,
        QLB_DB_PATH: join(elsewhere, 'qlb.db'), QLB_CONFIG_PATH: join(elsewhere, 'config.json'),
        CLAUDE_CONFIG_DIR: join(elsewhere, 'claude'), CODEX_HOME: join(elsewhere, 'codex'), QLB_CODEX_AUTH_JSON_PATH: join(elsewhere, 'auth.json'),
      };
      const child = execStartChild(readFileSync(unitPath(home), 'utf8'), manager);
      assert.deepEqual(child.argv.slice(0, 3), [process.execPath, testCli(home), 'auto']);
      assert.deepEqual(child.env, {
        HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
        XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      });
      const out: Out = { stdout: [], stderr: [] };
      const runs: Array<{ dbPath: string; agentPaths: AgentPaths | undefined }> = [];
      const code = await runAutoCommand(child.argv.slice(3), context(child.env.HOME!, child.env, out, false), {
        platform: 'linux',
        acquireFlock: async () => async () => {},
        runAuto: async (_options, dependencies) => {
          runs.push({ dbPath: dependencies.config!.dbPath, agentPaths: dependencies.agentPaths });
          return { ticks: 1, decisions: [], executed: [] };
        },
      });
      assert.equal(code, 0, out.stderr.join('\n'));
      assert.deepEqual(runs, [{ dbPath: join(home, '.qlb', 'qlb.db'), agentPaths: defaultPaths(home) }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('resolves the five paths the way the agent runs', () => {
    const home = '/home/owner';
    assert.deepEqual(resolveAgentPaths(home, { HOME: home }, resolveConfig({ argv: [], env: { HOME: home }, home, warn: () => {} })), defaultPaths(home));
    const env = { HOME: home, CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x', QLB_DB_PATH: '/d/qlb.db' };
    assert.deepEqual(resolveAgentPaths(home, env, resolveConfig({ argv: [], env, home, warn: () => {} })), {
      ...defaultPaths(home), dbPath: '/d/qlb.db', claudeConfigDir: '/c', codexAuthPath: '/x/auth.json',
    });
  });

  it('the command itself refuses a differing path before any store, lock or loop, for a caller that skips the CLI entry', async () => {
    const { root, home } = scratchHome();
    try {
      const out: Out = { stdout: [], stderr: [] };
      const code = await runAutoCommand(expectArgs(defaultPaths(home)), context(home, { QLB_DB_PATH: join(home, 'moved', 'qlb.db') }, out), {
        ...notRun, platform: 'linux',
      });
      assert.deepEqual([code, out], [78, { stdout: [], stderr: ['qlb auto: refused: agent-env-mismatch (dbPath)'] }]);
      assert.deepEqual(readdirSync(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a partial, repeated or relative --expect-* set as a usage error', async () => {
    const { root, home } = scratchHome();
    try {
      const full = expectArgs(defaultPaths(home));
      for (const args of [full.slice(0, 2), [...full, ...full.slice(0, 2)], [...full.slice(0, 3), 'relative/qlb.db', ...full.slice(4)], [...full.slice(0, -1)]]) {
        const out: Out = { stdout: [], stderr: [] };
        assert.equal(await runAutoCommand(args, context(home, {}, out), { ...notRun, platform: 'linux' }), 2, args.join(' '));
        assert.match(out.stderr.join('\n'), /^usage: qlb auto/);
      }
      assert.deepEqual(readdirSync(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('passes no agent paths to the loop without --expect-* flags', async () => {
    const { root, home } = scratchHome();
    try {
      const seen: Array<AgentPaths | undefined> = [];
      const code = await runAutoCommand([], context(home, {}, { stdout: [], stderr: [] }), {
        platform: 'linux', acquireFlock: async () => async () => {},
        runAuto: async (_options, dependencies) => { seen.push(dependencies.agentPaths); return { ticks: 0, decisions: [], executed: [] }; },
      });
      assert.deepEqual([code, seen], [0, [undefined]]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

const REPO_TEST_CLI = join(__dirname, '..', 'src', 'cli.js');
const preload = (name: string): string => join(__dirname, '..', 'test-support', `${name}.js`);

function tree(home: string): string[] {
  return readdirSync(home, { recursive: true, withFileTypes: true })
    .map((entry) => relative(home, join(entry.parentPath, entry.name))).sort();
}

/** The test build of the CLI as a Linux process at stage m1, with test mode and a temporary home. */
function linuxCli(home: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--require', preload('linux-platform'), '--require', preload('linux-port-m1'), REPO_TEST_CLI, ...args,
  ], { encoding: 'utf8', env: { PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, ...env }, cwd: home, timeout: 60_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr.replaceAll(home, '<home>') };
}

describe('qlb auto --expect-* through the CLI on Linux (G10)', () => {
  it('exits 78 with a fixed message and opens no store, at either path, when the resolved database differs', () => {
    const { root, home } = scratchHome();
    try {
      const before = tree(home);
      const run = linuxCli(home, ['auto', ...expectArgs(defaultPaths(home))], { QLB_DB_PATH: join(home, 'elsewhere', 'qlb.db') });
      assert.deepEqual(run, { code: 78, stdout: '', stderr: 'qlb auto: refused: agent-env-mismatch (dbPath)\n' });
      assert.deepEqual(tree(home), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('exits 78 when config.json moved the database after the install, and creates neither database', () => {
    const { root, home } = scratchHome();
    try {
      mkdirSync(join(home, '.qlb'));
      writeFileSync(join(home, '.qlb', 'config.json'), JSON.stringify({ dbPath: join(home, 'moved', 'qlb.db') }));
      const before = tree(home);
      const run = linuxCli(home, ['auto', ...expectArgs(defaultPaths(home))]);
      assert.deepEqual(run, { code: 78, stdout: '', stderr: 'qlb auto: refused: agent-env-mismatch (dbPath)\n' });
      assert.deepEqual(tree(home), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('exits 78 before any plugin loads: a plugin that opens the configured database at import never runs', () => {
    const { root, home } = scratchHome();
    try {
      const redirected = join(home, 'second', 'qlb.db');
      const marker = join(home, 'plugin-ran');
      mkdirSync(join(home, '.qlb', 'plugins'), { recursive: true });
      writeFileSync(join(home, '.qlb', 'config.json'), JSON.stringify({ dbPath: redirected }));
      writeFileSync(join(home, '.qlb', 'plugins', 'opens-db.js'), [
        "const { mkdirSync, writeFileSync } = require('node:fs');",
        "const { dirname } = require('node:path');",
        "const { DatabaseSync } = require('node:sqlite');",
        `writeFileSync(${JSON.stringify(marker)}, 'ran');`,
        `mkdirSync(dirname(${JSON.stringify(redirected)}), { recursive: true });`,
        `new DatabaseSync(${JSON.stringify(redirected)}).close();`,
      ].join('\n'));
      const before = tree(home);
      const run = linuxCli(home, ['auto', ...expectArgs(defaultPaths(home))]);
      assert.deepEqual({ pluginRan: existsSync(marker), redirectedDb: existsSync(redirected) }, { pluginRan: false, redirectedDb: false });
      assert.deepEqual(run, { code: 78, stdout: '', stderr: 'qlb auto: refused: agent-env-mismatch (dbPath)\n' });
      assert.deepEqual(tree(home), before);

      // Control: with paths that match, the same command loads the plugin, so its absence above is the check's doing.
      linuxCli(home, ['auto', '--dry-run', ...expectArgs({ ...defaultPaths(home), dbPath: redirected })]);
      assert.equal(existsSync(marker), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('names every differing path', () => {
    const { root, home } = scratchHome();
    try {
      const run = linuxCli(home, ['auto', '--once', ...expectArgs(defaultPaths(home))], {
        CLAUDE_CONFIG_DIR: join(home, 'c'), CODEX_HOME: join(home, 'x'), QLB_CONFIG_PATH: join(home, 'cfg.json'),
      });
      assert.deepEqual(run, { code: 78, stdout: '', stderr: 'qlb auto: refused: agent-env-mismatch (configPath, claudeConfigDir, codexAuthPath)\n' });
      assert.deepEqual(tree(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('matching paths pass the check: a dry run then refuses only for the missing store', () => {
    const { root, home } = scratchHome();
    try {
      const run = linuxCli(home, ['auto', '--dry-run', ...expectArgs(defaultPaths(home))]);
      assert.deepEqual(run, { code: 3, stdout: '', stderr: 'qlb auto: refused: no-store\n' });
      assert.deepEqual(tree(home), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('the loop records the paths it checked (G10)', () => {
  const stay: AnthropicTickResult = { decision: { kind: 'stay', reason: 'below-threshold', unhealthyTicks: 0 } };

  async function tickOnce(agentPaths: AgentPaths | undefined): Promise<Record<string, unknown>> {
    const { root, home } = scratchHome();
    const store = openStore(join(home, 'qlb.db'));
    let stop: (() => void) | undefined;
    try {
      await runAuto({}, {
        pid: P, now: () => START, log: () => {}, assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [],
        signals: { on: (_signal, listener) => { stop = listener; }, removeListener: () => { stop = undefined; } },
        ...(agentPaths === undefined ? {} : { agentPaths }),
        makeLiveBinding: () => ({
          store, close: () => {}, reconcile: async () => {}, poll: async () => [],
          tick: async () => { stop?.(); return stay; },
        }),
      });
      return JSON.parse(store.getConfig(AGENT_TICK_KEY)!) as Record<string, unknown>;
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }

  it('adds the verified paths to auto.agentTick, and nothing without them', async () => {
    const paths = defaultPaths('/home/owner');
    assert.deepEqual((await tickOnce(paths)).paths, paths);
    assert.equal('paths' in (await tickOnce(undefined)), false);
  });
});

describe('qlb auto ready on Linux (G10)', () => {
  async function ready(
    home: string, args: string[], units: (now: number) => Unit, whileWaiting: (now: number) => void = () => {},
  ): Promise<{ code: number; out: Out; calls: Call[]; elapsedMs: number }> {
    const out: Out = { stdout: [], stderr: [] };
    const calls: Call[] = [];
    let wall = START;
    let monotonic = 0;
    const code = await runAutoCommand(['ready', ...args], context(home, {}, out), {
      ...notRun, platform: 'linux', exec: systemctl(() => units(wall), calls),
      now: () => wall, monotonicNow: () => monotonic,
      sleep: async (ms) => { wall += ms; monotonic += ms; whileWaiting(wall); },
    });
    return { code, out, calls, elapsedMs: monotonic };
  }

  it('waits through the restart for a tick from the new MainPID, ignoring the old pid\'s ticks', async () => {
    const { root, home } = scratchHome();
    const store = openStore(join(home, '.qlb', 'qlb.db'));
    try {
      store.setConfig(AGENT_TICK_KEY, agentTickValue(P, 7, START - 30_000));
      const run = await ready(home, ['--json'], (now) => (now < START + 4_000 ? RESTARTING : running(Q)), (now) => {
        if (now === START + 2_000) store.setConfig(AGENT_TICK_KEY, agentTickValue(P, 8, now));
        if (now === START + 6_000) store.setConfig(AGENT_TICK_KEY, agentTickValue(Q, 1, now));
      });
      assert.equal(run.code, 0, run.out.stderr.join('\n'));
      assert.deepEqual(run.out.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: Q, tickAt: START + 6_000 }]);
      assert.equal(run.elapsedMs, 6_000);
      assert.ok(run.calls.every((call) => call.args[0] === 'show'), 'ready only reads the manager');
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('a running unit whose ticks all come from another pid is loaded-unconfirmed at 180 s', async () => {
    const { root, home } = scratchHome();
    const store = openStore(join(home, '.qlb', 'qlb.db'));
    try {
      let seq = 0;
      const run = await ready(home, ['--json'], () => running(Q), (now) => store.setConfig(AGENT_TICK_KEY, agentTickValue(P, (seq += 1), now)));
      assert.equal(run.code, 1);
      assert.deepEqual(run.out.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: Q }]);
      assert.equal(run.elapsedMs, 180_000);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('reports a unit that exited 78 with its exit status', async () => {
    const { root, home } = scratchHome();
    try {
      const json = await ready(home, ['--json'], () => REFUSED_78);
      assert.equal(json.code, 1);
      assert.deepEqual(json.out.stdout.map((line) => JSON.parse(line)), [{ state: 'unloaded', exitStatus: 78 }]);
      const text = await ready(home, [], () => REFUSED_78);
      assert.deepEqual(text.out.stdout, ['agent not ready: unloaded (exit status 78)']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('in test mode refuses exec-seam-required without a systemctl seam', async () => {
    const { root, home } = scratchHome();
    const out: Out = { stdout: [], stderr: [] };
    try {
      assert.equal(await runAutoCommand(['ready'], context(home, {}, out), { ...notRun, platform: 'linux' }), 3);
      assert.match(out.stderr.join('\n'), /exec-seam-required/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
