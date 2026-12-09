import * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { after, afterEach, beforeEach } from 'node:test';
import { Worker } from 'node:worker_threads';

const PROVIDER_HOME_OVERRIDES = [
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'HERMES_HOME',
];

function isStrictlyBelow(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function refuse(reason: string): never {
  throw new Error(
    `QLB tests refuse to run: ${reason}. Run: export QLB_TEST_MODE=1 QLB_HOME="$(mktemp -d)"`,
  );
}

function existing(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

function isolatedRoot(): string {
  if (process.env.QLB_TEST_MODE !== '1') refuse('QLB_TEST_MODE=1 is not set');
  const home = process.env.QLB_HOME ? existing(process.env.QLB_HOME) : null;
  if (home === null) refuse('QLB_HOME is not an existing directory');
  const realHome = realpathSync.native(userInfo().homedir);
  // macOS `mktemp -d` uses /var/folders even when TMPDIR is unset or points elsewhere.
  const tempRoots = [tmpdir(), '/tmp', '/var/folders'].map(existing).filter((root) => root !== null);
  if (tempRoots.includes(home) || !tempRoots.some((root) => isStrictlyBelow(home, root))) refuse('QLB_HOME is not below the OS temp directory');
  for (const [name, path] of [['QLB_HOME', home], ['TMPDIR', existing(tmpdir())]] as const) {
    if (path === realHome || (path !== null && /^\.[^.]/.test(relative(realHome, path)))) {
      refuse(`${name} is inside the account's real state`);
    }
  }
  return home;
}

function pinHome(root: string): void {
  const processHome = mkdtempSync(join(root, 'run-'));
  const osHome = join(processHome, 'os-home');
  mkdirSync(osHome);
  // The Python oracles run under interpreters uv keeps in the real home.
  process.env.UV_PYTHON_INSTALL_DIR ??= join(userInfo().homedir, '.local', 'share', 'uv', 'python');
  for (const key of Object.keys(process.env)) {
    const kept = key === 'QLB_HOME' || key === 'QLB_PI_PACKAGE_ROOT' || key.startsWith('QLB_TEST_');
    if (PROVIDER_HOME_OVERRIDES.includes(key) || (key.startsWith('QLB_') && !kept)) delete process.env[key];
  }
  process.env.QLB_HOME = processHome;
  process.env.HOME = osHome;
  process.env.USERPROFILE = osHome;
}

// Captured now: a test may mock spawnSync before it signals a group.
const spawnSync = childProcess.spawnSync;
let ownGroup: number | undefined;

/** The process group this test file shares with node --test, npm, lockf and the shell that started the suite. */
function ownProcessGroup(): number | undefined {
  if (ownGroup === undefined) {
    const answer = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' });
    const group = Number(answer.stdout?.trim());
    if (answer.status === 0 && Number.isSafeInteger(group) && group > 0) ownGroup = group;
  }
  return ownGroup;
}

const RUNNER_GROUP = "it signals the test runner's process group";

function refusedTarget(pid: number): string | undefined {
  if (pid === 0) return RUNNER_GROUP;
  if (pid === -1) return 'it signals every process this user owns';
  if (pid > 0) return undefined;
  const group = ownProcessGroup();
  if (group === undefined) return 'the test cannot read its own process group';
  return -pid === group ? RUNNER_GROUP : undefined;
}

// A group signal from a test also kills node --test and everything that started it, with no summary or exit code.
const signalProcess = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number) => {
  // Node converts the pid with ToInt32, so '' and '0' from an unread pid file also reach group 0.
  const target = pid | 0;
  const reason = signal === 0 ? undefined : refusedTarget(target);
  if (reason !== undefined) {
    const message = `QLB tests refuse process.kill(${target}, ${signal ?? 'SIGTERM'}): ${reason}`;
    // Fails the file even when the caller swallows the throw.
    process.exitCode = 1;
    process.stderr.write(`${message}\n`);
    throw new Error(message);
  }
  return signalProcess(pid, signal);
}) as typeof process.kill;

/**
 * In-process code never meets the Linux port stage gate in `src/cli.ts`, so a QLB CLI child a test starts runs past
 * it too: this preloads `linux-port-open` into it. A test that names its own stage or platform preload keeps it.
 */
const OPEN_STAGE_PRELOAD = join(__dirname, 'linux-port-open.js');
const STAGE_PRELOAD = /[/\\]test-support[/\\](linux-platform|darwin-platform|linux-port-[\w-]+)\.js$/;

function withOpenLinuxStage(file: unknown, args: unknown): unknown {
  if (file !== process.execPath || !Array.isArray(args)) return args;
  const words = args.filter((arg): arg is string => typeof arg === 'string');
  if (!words.some((arg) => /[/\\]cli\.js$/.test(arg)) || words.some((arg) => STAGE_PRELOAD.test(arg))) return args;
  return ['--require', OPEN_STAGE_PRELOAD, ...args];
}

// The real module object: `import * as` gives a copy under esModuleInterop, and tests read these exports per call.
const childProcessModule = require('node:child_process') as Record<'spawn' | 'spawnSync' | 'execFile' | 'execFileSync', (...args: unknown[]) => unknown>;
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const) {
  const original = childProcessModule[name];
  const wrapped = (file: unknown, args: unknown, ...rest: unknown[]) => original(file, withOpenLinuxStage(file, args), ...rest);
  // Keeps `execFile`'s util.promisify.custom, which src/ promisifies at load.
  childProcessModule[name] = Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
}

const isOptedInKeychainSuite =process.env.QLB_REAL_KEYCHAIN_TESTS === '1'
  && require.main !== undefined && basename(require.main.filename) === 'keychain-real.test.js';

if (!isOptedInKeychainSuite) {
  pinHome(isolatedRoot());
}

/**
 * How long a test file may go without a test starting or finishing (SAN-360): 5x the 60 s the slowest tests can
 * legitimately take (measured 2026-12-06: 44 s locally, 36 s in CI). QLB_TEST_WATCHDOG_MS overrides it.
 */
const WATCHDOG_DEFAULT_MS = 300_000;

function watchdogLimitMs(): number {
  const value = process.env.QLB_TEST_WATCHDOG_MS;
  if (value === undefined) return WATCHDOG_DEFAULT_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`QLB_TEST_WATCHDOG_MS=${value} is not a positive whole number of milliseconds`);
  return ms;
}

/** Kills this test file, naming what was running, when it stops making progress; see hang-watchdog.ts. */
function watchForHangs(file: string): void {
  const watchdog = new Worker(join(__dirname, 'hang-watchdog.js'), { workerData: { file, limitMs: watchdogLimitMs(), pid: process.pid } });
  watchdog.unref();
  const running: string[] = [];
  let idle = 'loading the file';
  const report = (): void => watchdog.postMessage(running.length > 0 ? `running ${running.map((name) => `"${name}"`).join(', ')}` : idle);
  beforeEach((t) => {
    running.push(t.fullName);
    report();
  });
  afterEach((t) => {
    const at = running.indexOf(t.fullName);
    if (at >= 0) running.splice(at, 1);
    idle = `after "${t.fullName}"`;
    report();
  });
  after(() => {
    idle = 'exiting after the last test';
    report();
  });
}

// Only a file `node --test` runs is watched: child scripts a test starts inherit NODE_TEST_CONTEXT and load this
// guard too, and in a plain `node` run the hooks would start node:test's own output.
const testFile = require.main?.filename;
if (process.env.NODE_TEST_CONTEXT && testFile?.endsWith('.test.js')) watchForHangs(testFile);
