import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, parse, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sightProcess, startTime } from '../src/process-sighting';
import { descendantsIn, killVerified, outputHolders, parsePs, type Sighted } from '../test-support/hang-watchdog';

const ROOT = join(__dirname, '..', '..');
const GUARD = join(__dirname, '..', 'test-support', 'runtime-guard.js');
const HOME_MODULE = join(ROOT, 'dist', 'home.js');
const KEYCHAIN_CLIENT_MODULE = join(ROOT, 'dist', 'keychain-client.js');
const REAL_KEYCHAIN_SUITE = 'keychain-real.test';
const CANARY_BODY = `
const { homedir } = require('node:os');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
require('node:test')('writes into the home it was given', () => {
  mkdirSync(join(homedir(), '.qlb'), { recursive: true });
  writeFileSync(join(homedir(), '.qlb', 'canary'), 'x');
});
`;

let dir: string;
let fakeHome: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qlb-test-runtime-'));
  fakeHome = join(dir, 'home');
  mkdirSync(fakeHome);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture(body: string, name = 'fixture.test.js'): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

function guarded(body: string): string {
  return `require(${JSON.stringify(GUARD)});\n${body}`;
}

function launch(args: string[], env: Record<string, string> = {}): { status: number | null; output: string } {
  const child = spawnSync(process.execPath, args, {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: fakeHome, USERPROFILE: fakeHome, ...env },
  });
  return { status: child.status, output: `${child.stdout}${child.stderr}` };
}

function isolatedHome(): string {
  const home = join(dir, 'qlb-home');
  mkdirSync(home);
  return home;
}

describe('test runtime guard', () => {
  for (const [label, flags] of [['node --test', ['--test']], ['plain node', []]] as const) {
    it(`fails before touching the home when ${label} runs one file with no environment`, () => {
      const unguarded = launch([...flags, fixture(CANARY_BODY)]);
      assert.equal(unguarded.status, 0, unguarded.output);
      assert.deepEqual(readdirSync(fakeHome), ['.qlb'], 'the fixture does write to an unguarded home');
      rmSync(join(fakeHome, '.qlb'), { recursive: true });

      const result = launch([...flags, fixture(guarded(CANARY_BODY))]);
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, /refuse to run: QLB_TEST_MODE=1 is not set/);
      assert.deepEqual(readdirSync(fakeHome), []);
    });
  }

  it('refuses an isolated QLB_HOME without test mode', () => {
    const result = launch(['--test', fixture(guarded(CANARY_BODY))], { QLB_HOME: isolatedHome() });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /refuse to run: QLB_TEST_MODE=1 is not set/);
  });

  it('refuses test mode without an isolated QLB_HOME', () => {
    const file = fixture(guarded(CANARY_BODY));
    for (const home of [undefined, '', parse(ROOT).root, tmpdir(), join(dir, 'absent')]) {
      const result = launch(['--test', file], { QLB_TEST_MODE: '1', ...(home === undefined ? {} : { QLB_HOME: home }) });
      assert.notEqual(result.status, 0, `QLB_HOME=${home}`);
      assert.match(result.output, /refuse to run: QLB_HOME is not/);
    }
    assert.deepEqual(readdirSync(fakeHome), []);
  });

  it('refuses to put tests in a state directory of the real home, however it is spelled', () => {
    const stateDir = join(fakeHome, '.qlb');
    mkdirSync(stateDir);
    const home = isolatedHome();
    const launches: [string, Record<string, string>][] = [
      ['QLB_HOME', { QLB_HOME: stateDir }],
      ['TMPDIR', { QLB_HOME: home, TMPDIR: stateDir }],
    ];
    const otherCase = join(dir, 'HOME', '.qlb');
    if (existsSync(otherCase)) launches.push(['QLB_HOME', { QLB_HOME: otherCase }]);
    for (const [name, env] of launches) {
      const result = launch([
        '-e',
        `const os = require('node:os'); os.userInfo = () => ({ homedir: ${JSON.stringify(fakeHome)} }); require(${JSON.stringify(GUARD)});`,
      ], { QLB_TEST_MODE: '1', ...env });
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, new RegExp(`refuse to run: ${name} is inside the account's real state`));
    }
    assert.deepEqual(readdirSync(stateDir), []);
  });

  it('gives an accepted run a home below QLB_HOME and no inherited paths to real state', () => {
    const home = isolatedHome();
    const canary = launch(['--test', fixture(guarded(CANARY_BODY))], { QLB_TEST_MODE: '1', QLB_HOME: home });
    assert.equal(canary.status, 0, canary.output);
    assert.deepEqual(readdirSync(fakeHome), []);

    const inherited = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'PI_CODING_AGENT_DIR',
      'HERMES_HOME', 'QLB_DB_PATH', 'QLB_CONFIG_PATH', 'QLB_PLUGINS_DIR', 'QLB_CLI', 'QLB_REAL_KEYCHAIN_TESTS'];
    const report = launch([fixture(guarded(
      `process.stdout.write(JSON.stringify({ home: require('node:os').homedir(), kept: ${JSON.stringify(inherited)}.filter((key) => key in process.env) }));`,
    ))], { QLB_TEST_MODE: '1', QLB_HOME: home, ...Object.fromEntries(inherited.map((key) => [key, join(fakeHome, 'real')])) });
    const { home: pinned, kept } = JSON.parse(report.output) as { home: string; kept: string[] };
    assert.deepEqual(kept, []);
    assert.match(relative(realpathSync(home), pinned), /^[^.]/);
  });

  it('gives each test file its own QLB home, so parallel files never share a lock directory', () => {
    const report = join(dir, 'homes');
    const body = guarded(`require('node:test')('reports its home', () => require('node:fs').appendFileSync(${JSON.stringify(report)}, require(${JSON.stringify(HOME_MODULE)}).qlbHomeDir() + '\\n'));`);
    const run = launch(['--test', fixture(body, 'a.test.js'), fixture(body, 'b.test.js')], { QLB_TEST_MODE: '1', QLB_HOME: isolatedHome() });
    assert.equal(run.status, 0, run.output);
    const homes = readFileSync(report, 'utf8').trim().split('\n');
    assert.equal(homes.length, 2);
    assert.notEqual(homes[0], homes[1]);
  });

  it('cannot be redirected by symlinks planted below QLB_HOME', () => {
    const home = isolatedHome();
    const names = ['os-home', '.qlb', '.pi', '.claude', '.codex'];
    for (const name of names) symlinkSync(fakeHome, join(home, name), 'dir');
    const result = launch(['--test', fixture(guarded(`
      const { mkdirSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      require('node:test')('writes into every state directory it was given', () => {
        for (const root of [require('node:os').homedir(), process.env.QLB_HOME]) {
          for (const name of ['.qlb', '.pi', '.claude', '.codex']) {
            mkdirSync(join(root, name), { recursive: true });
            writeFileSync(join(root, name, 'canary'), 'x');
          }
        }
      });
    `))], { QLB_TEST_MODE: '1', QLB_HOME: home });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(readdirSync(fakeHome), []);
  });

  it('exempts only the opted-in real-Keychain suite', () => {
    const body = guarded("process.stdout.write(require('node:os').homedir());");
    const optIn = { QLB_REAL_KEYCHAIN_TESTS: '1' };
    assert.deepEqual(launch([fixture(body, `${REAL_KEYCHAIN_SUITE}.js`)], optIn), { status: 0, output: fakeHome });
    assert.notEqual(launch([fixture(body, `${REAL_KEYCHAIN_SUITE}.js`)]).status, 0);
    assert.notEqual(launch([fixture(body, 'other.test.js')], optIn).status, 0);
  });
});

describe('hang watchdog (SAN-360)', () => {
  const LIMIT_MS = 2000;
  const pidFile = (): string => join(dir, 'reader.pid');
  const prelude = (): string => `const test = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const FIFO = ${JSON.stringify(join(dir, 'fifo'))};
const PID_FILE = ${JSON.stringify(pidFile())};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
`;

  // Output goes to a file: a pipe held open by a stray grandchild would block spawnSync even after its timeout.
  function runFixture(body: string): { status: number | null; output: string; elapsedMs: number } {
    const log = join(dir, 'run.log');
    const out = openSync(log, 'w');
    const started = performance.now();
    try {
      const child = spawnSync(process.execPath, ['--test', fixture(guarded(prelude() + body))], {
        cwd: dir,
        stdio: ['ignore', out, out],
        timeout: 30_000,
        killSignal: 'SIGKILL',
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: fakeHome, USERPROFILE: fakeHome,
          QLB_TEST_MODE: '1', QLB_HOME: isolatedHome(), QLB_TEST_WATCHDOG_MS: String(LIMIT_MS) },
      });
      return { status: child.status, output: readFileSync(log, 'utf8'), elapsedMs: performance.now() - started };
    } finally {
      closeSync(out);
    }
  }

  function assertKilledFast(body: string, doing: string): void {
    const run = runFixture(body);
    assert.notEqual(run.status, 0, run.output);
    assert.ok(run.elapsedMs < 15_000, `took ${run.elapsedMs} ms`);
    assert.ok(run.output.includes(`fixture.test.js made no progress for 2 s while ${doing};`), run.output);
  }

  const isAlive = (pid: number): boolean => {
    try { return process.kill(pid, 0); } catch { return false; }
  };

  function assertGone(pid: number): void {
    const deadline = performance.now() + 5000;
    while (isAlive(pid) && performance.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.equal(isAlive(pid), false, `process ${pid} survived`);
  }

  /** `ps` lstart (C locale, UTC) of a moment. */
  function lstartAt(ms: number): string {
    const [weekday, day, month, year, time] = new Date(ms).toUTCString().replace(',', '').split(' ');
    return `${weekday} ${month} ${Number(day)} ${time} ${year}`;
  }

  it('fails a file whose test blocks on a FIFO nobody opens, naming that test', () => {
    assertKilledFast(`test('finishes', () => {});
test('reads a FIFO nobody writes', () => { execFileSync('mkfifo', [FIFO]); readFileSync(FIFO); });
`, 'running "reads a FIFO nobody writes"');
  });

  it('kills a blocked child that holds the runner output open, and the file with it', () => {
    assertKilledFast(`test('waits on a child blocked on a FIFO', async () => {
  execFileSync('mkfifo', [FIFO]);
  const child = spawn(process.execPath, ['-e', 'require("fs").readFileSync(process.argv[1])', FIFO], { stdio: 'inherit' });
  writeFileSync(PID_FILE, String(child.pid));
  await new Promise((resolve) => child.on('close', resolve));
});
`, 'running "waits on a child blocked on a FIFO"');
    assertGone(Number(readFileSync(pidFile(), 'utf8')));
  });

  it('kills a grandchild that left the file\'s process tree but still holds the runner output open', () => {
    const helper = "const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], "
      + "{ detached: true, stdio: 'inherit' }); require('node:fs').writeFileSync(process.argv[1], String(g.pid)); g.unref();";
    assertKilledFast(`test('leaves a detached grandchild holding its output', async () => {
  const helper = spawn(process.execPath, ['-e', ${JSON.stringify(helper)}, PID_FILE], { stdio: 'inherit' });
  await new Promise((resolve) => helper.on('exit', resolve));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
`, 'running "leaves a detached grandchild holding its output"');
    assertGone(Number(readFileSync(pidFile(), 'utf8')));
  });

  it('finds the processes sharing the file\'s output end by lsof inode, or by address where there is none', () => {
    const lsof = (rows: string[][]): string => rows.map(([pid, ...fds]) => [`p${pid}`, ...fds.flatMap((fd) => fd.split(' '))].join('\n')).join('\n');
    const zero = 'd0x0000000000000000';
    const linux = lsof([
      ['100', `f1 tunix ${zero} i5551`, `f2 tunix ${zero} i5552`, `f3 tunix ${zero} i9`],
      ['200', `f20 tunix ${zero} i5550`],
      ['300', `f1 tunix ${zero} i5551`],
      ['400', `f2 tunix ${zero} i5552`, 'f5 tREG d0x1000004 i5551'],
      ['500', `f3 tunix ${zero}`, `f4 tunix ${zero} i9`],
    ]);
    assert.deepEqual(outputHolders(linux, 100), [300, 400]);
    const macos = lsof([
      ['100', 'f1 tunix d0x8a49', 'f2 tPIPE d0x35c9'],
      ['200', 'f30 tunix d0xacd6'],
      ['300', 'f1 tunix d0x8a49', 'f2 tunix d0x0'],
      ['400', 'f9 tPIPE d0x35c9'],
    ]);
    assert.deepEqual(outputHolders(macos, 100), [300, 400]);
    assert.deepEqual(outputHolders(lsof([['100', 'f1 tunix d0x0'], ['300', 'f1 tunix d0x0']]), 100), []);
  });

  it('never kills a process that a stale ps row names', async () => {
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const pid = sibling.pid!;
      const seen = await sightProcess(pid);
      assert.equal(seen.state, 'running');
      const { lstart } = seen as { lstart: string };
      const listedAsChild = (start: string): Sighted[] => descendantsIn(parsePs(`${pid} ${process.pid} ${start}\n`), process.pid);
      assert.deepEqual(await killVerified(listedAsChild(lstartAt(startTime(lstart)! - 60_000))), []);
      assert.equal(isAlive(pid), true, 'the process a stale row named was killed');
      const exited = once(sibling, 'exit');
      assert.deepEqual(await killVerified(listedAsChild(lstart)), [{ pid, lstart }]);
      await exited;
    } finally {
      sibling.kill('SIGKILL');
    }
  });

  it('fails a file that stays alive after its last test', () => {
    assertKilledFast("test('leaves a timer running', () => { setInterval(() => {}, 1000); });\n", 'exiting after the last test');
  });

  it('lets a file run past the limit while each test finishes within it', () => {
    const run = runFixture(`for (const n of [1, 2, 3]) test(\`sleeps \${n}\`, () => sleep(${LIMIT_MS * 0.4}));\n`);
    assert.equal(run.status, 0, run.output);
    assert.ok(run.elapsedMs > LIMIT_MS, `took ${run.elapsedMs} ms`);
    assert.doesNotMatch(run.output, /test watchdog/);
  });
});

describe('source refusal in a test process', () => {
  const COMPILED_FOR_TESTS = join(ROOT, 'dist-test', 'src', 'home.js');
  const homeProbe = (module = HOME_MODULE): string => `process.stdout.write(require(${JSON.stringify(module)}).qlbHomeDir());`;
  const realHome = userInfo().homedir;

  it('never returns the real home to a test file that skipped the guard', () => {
    const launches: Record<string, string>[] = [{ HOME: realHome }, { HOME: `${realHome}/.` }, { HOME: realHome, QLB_TEST_MODE: '1', QLB_HOME: realHome }];
    for (const env of launches) {
      const result = launch(['--test', fixture(homeProbe())], env);
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, /REAL_HOME_IN_TEST/);
    }
    assert.match(launch([fixture(homeProbe(COMPILED_FOR_TESTS))], { HOME: realHome }).output, /REAL_HOME_IN_TEST/);
  });

  it('still resolves the real home outside a test process', () => {
    assert.deepEqual(launch([fixture(homeProbe(), 'probe.js')], { HOME: realHome }), { status: 0, output: realHome });
  });

  it('needs a marker that Node sets for a test process', () => {
    const probe = (module: string): string => fixture(
      `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(fakeHome)} });\n${homeProbe(module)}`,
      'probe.js',
    );
    const resolved = { status: 0, output: fakeHome };
    assert.deepEqual(launch([probe(HOME_MODULE)], { NODE_TEST_CONTEXT: '' }), resolved);
    const stashProbe = fixture(`process.stdout.write(require(${JSON.stringify(join(ROOT, 'dist', 'single-stash.js'))}).resolveQlbHome());`, 'stash.js');
    assert.deepEqual(launch(['--no-warnings', stashProbe], { NODE_TEST_CONTEXT: '' }), resolved);
    assert.match(launch(['--no-warnings', stashProbe], { NODE_TEST_CONTEXT: 'child-v8' }).output, /an explicit home is required/);
    assert.match(launch([probe(HOME_MODULE)], { NODE_TEST_CONTEXT: 'child-v8' }).output, /REAL_HOME_IN_TEST/);

    const installed = join(dir, 'dist-test', 'dist');
    mkdirSync(installed, { recursive: true });
    copyFileSync(HOME_MODULE, join(installed, 'home.js'));
    assert.deepEqual(launch([probe(join(installed, 'home.js'))]), resolved);
  });

  it('names the cause and the way to run QLB normally', () => {
    const account = join(dir, 'account.cjs');
    writeFileSync(account, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(fakeHome)} });`);
    const cli = ['--no-warnings', '--require', account, join(ROOT, 'dist', 'cli.js')];
    for (const command of [['why'], ['export', '--cache-only', '--json']]) {
      const refused = launch([...cli, ...command], { NODE_TEST_CONTEXT: 'child-v8' });
      assert.equal(refused.status, 2, refused.output);
      assert.match(refused.output, /^qlb: refusing the real home: NODE_TEST_CONTEXT is set, .*env -u NODE_TEST_CONTEXT qlb/);
    }
    assert.deepEqual(readdirSync(fakeHome), []);

    const compiledRefusal = launch(['--require', account, fixture(homeProbe(COMPILED_FOR_TESTS))]).output;
    assert.match(compiledRefusal, /refusing the real home: this code was compiled for tests \(dist-test\/src\)/);
    assert.doesNotMatch(compiledRefusal, /NODE_TEST_CONTEXT/);
  });

  it('refuses the real Keychain client without test mode unless the suite opts in', () => {
    const probe = fixture(
      `require(${JSON.stringify(KEYCHAIN_CLIENT_MODULE)}).assertKeychainClientAllowed('/usr/bin/security', 'security');`,
    );
    const refused = launch(['--test', probe]);
    assert.notEqual(refused.status, 0, refused.output);
    assert.match(refused.output, /EQLBKEYCHAINDISABLED/);
    assert.equal(launch(['--test', probe], { QLB_REAL_KEYCHAIN_TESTS: '1' }).status, 0);
    assert.equal(launch([probe]).status, 0);
  });
});

describe('direct Keychain CLI calls', () => {
  it('are refused in test mode and in a test process that skipped the guard', () => {
    const probe = fixture(
      `require(${JSON.stringify(join(ROOT, 'dist', 'credential-backends.js'))}).execFileUtf8('/usr/bin/security', ['help']);`,
    );
    for (const result of [launch(['--test', probe]), launch([probe], { QLB_TEST_MODE: '1', QLB_HOME: isolatedHome() })]) {
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, /NATIVE_KEYCHAIN_DISABLED/);
    }
  });
});

// What a bare `node --test` runs: kDefaultPattern in Node 22's lib/internal/test_runner/utils.js.
// https://nodejs.org/docs/latest-v22.x/api/test.html#running-tests-from-the-command-line
const NODE_TEST_PATTERN = `**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs${process.features.typescript ? ',ts,mts,cts' : ''}}`;

function discoverTestFiles(root: string, pattern = NODE_TEST_PATTERN): string[] {
  return globSync(pattern, { cwd: root, exclude: (name) => name === 'node_modules' })
    .map((file) => file.split(sep).join('/')).sort();
}

// With no QLB environment the guard's refusal escapes a guarded file before it loads anything else.
// A source Node cannot parse runs nothing; the check on its compiled file covers it.
const GUARD_PROBE = `
const Module = require('node:module');
const { appendFileSync } = require('node:fs');
const [guard, report, ...files] = process.argv.slice(1);
const load = Module._load;
let loaded;
Module._load = function (request, parent, isMain) {
  loaded.push(Module._resolveFilename(request, parent, isMain));
  return load.apply(this, arguments);
};
for (const file of files) {
  loaded = [];
  let failure;
  try { require(file); } catch (error) { failure = error; }
  const firstImport = loaded[1];
  const refused = firstImport === guard && /^QLB tests refuse to run:/.test(failure?.message);
  const unparsable = firstImport === undefined && failure instanceof SyntaxError;
  if (refused || unparsable) appendFileSync(report, file + '\\n');
}
process.exit();
`;

function filesThatLoadUnguarded(root: string, files: string[]): string[] {
  const realRoot = realpathSync(root);
  const guard = join(realRoot, 'dist-test', 'test-support', 'runtime-guard.js');
  const report = join(dir, 'stopped.log');
  writeFileSync(report, '');
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'qlb'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  launch(['-e', GUARD_PROBE, guard, report, ...files.map((file) => join(realRoot, file))], { PATH: bin });
  const stopped = new Set(readFileSync(report, 'utf8').split('\n'));
  return files.filter((file) => !stopped.has(join(realRoot, file)));
}

function assertCoversWhatNodeRuns(root: string, executed: string[], pattern = NODE_TEST_PATTERN): void {
  assert.deepEqual(filesThatLoadUnguarded(root, discoverTestFiles(root, pattern)), executed);
}

describe('test runtime wiring', () => {
  it('runs the guard first in every file a bare `node --test` would run as a test', () => {
    const discovered = discoverTestFiles(ROOT);
    const compiled = globSync('test/**/*.ts', { cwd: ROOT }).map((file) => `dist-test/${file.split(sep).join('/').replace(/ts$/, 'js')}`);
    assert.deepEqual(compiled.filter((file) => !discovered.includes(file)), []);
    assert.deepEqual(filesThatLoadUnguarded(ROOT, discovered), []);
    assert.deepEqual(readdirSync(fakeHome), []);
  });

  it('flags a file that loads without running the guard first, whatever its text says', () => {
    const load = 'require("../test-support/runtime-guard");';
    const planted: Record<string, string> = {
      'guarded.test.js': `${load}\n${CANARY_BODY}`,
      'line-comment.test.js': `// ${load}\n${CANARY_BODY}`,
      'block-comment.test.js': `/* ${load} */\n${CANARY_BODY}`,
      'string.test.js': `'${load}';\n${CANARY_BODY}`,
      'never-called.test.js': `() => { ${load} };\n${CANARY_BODY}`,
      'swallowed.test.js': `try { ${load} } catch {}\n${CANARY_BODY}`,
      'late.test.js': `require('node:test');\n${load}\n${CANARY_BODY}`,
      'syntax-error-later.test.js': `${CANARY_BODY}\nJSON.parse('{');`,
    };
    const tests = join(dir, 'dist-test', 'test');
    mkdirSync(join(dir, 'dist-test', 'test-support'), { recursive: true });
    mkdirSync(tests);
    copyFileSync(GUARD, join(dir, 'dist-test', 'test-support', 'runtime-guard.js'));
    for (const [name, source] of Object.entries(planted)) writeFileSync(join(tests, name), source);

    const commentedOut = launch(['--test', join(tests, 'line-comment.test.js')]);
    assert.equal(commentedOut.status, 0, commentedOut.output);
    assert.deepEqual(readdirSync(fakeHome), ['.qlb'], 'the commented-out guard does not protect the home');
    rmSync(join(fakeHome, '.qlb'), { recursive: true });

    const unguarded = Object.keys(planted).filter((name) => name !== 'guarded.test.js').map((name) => `dist-test/test/${name}`);
    assert.deepEqual(filesThatLoadUnguarded(dir, discoverTestFiles(dir)), unguarded.sort());
  });

  it('covers exactly the files Node executes', () => {
    const planted = ['test.mjs', 'test-a.cjs', 'a-test.js', 'a_test.js', 'a.test.js', 'sub/a.test.ts', 'test/a.ts',
      'test/support/probe.test.cjs', 'test/support/plain.cjs', 'test/fixtures/plain.cjs', 'dist-test/test/a.test.js',
      'dist-test/test/support/plain.js', 'test-support/probe.test.cjs',
      'node_modules/a.test.js', 'test-support/plain.cjs', 'test-support/fixtures/plain.js', 'dist-test/test-support/plain.js'];
    for (const name of planted) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), "import('node:fs').then(({ appendFileSync }) => appendFileSync(process.env.EXECUTED, `${process.argv[1]}\n`));\n");
    }
    const log = join(dir, 'executed.log');
    const run = launch(['--test'], { EXECUTED: log });
    assert.equal(run.status, 0, run.output);
    const executed = readFileSync(log, 'utf8').trim().split('\n').map((file) => relative(realpathSync(dir), realpathSync(file)).split(sep).join('/')).sort();
    assertCoversWhatNodeRuns(dir, executed);
    for (const [pattern, misjudged] of [['**/*.test.*', /'test\/support\/plain\.cjs'/], ['**/*.{js,mjs,cjs,ts}', /'test-support\/plain\.cjs'/]] as const) {
      assert.throws(() => assertCoversWhatNodeRuns(dir, executed, pattern), { code: 'ERR_ASSERTION', message: misjudged });
    }
  });

  it('keeps tests from looking up the account home, which ignores the pinned HOME', () => {
    const lookups = globSync('test/**/*.test.ts', { cwd: ROOT }).filter((file) => file !== join('test', 'test-runtime.test.ts')
      && /userInfo\(\)\s*\.homedir/.test(readFileSync(join(ROOT, file), 'utf8')));
    assert.deepEqual(lookups, []);
  });
});
