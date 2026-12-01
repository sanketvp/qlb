import './support/test-runtime';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, parse, relative } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const ROOT = join(__dirname, '..', '..');
const GUARD = join(__dirname, 'support', 'test-runtime.js');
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

  it('refuses a state directory of the real home even when TMPDIR makes it look temporary', () => {
    const stateDir = join(fakeHome, '.qlb');
    mkdirSync(stateDir);
    const result = launch([
      '-e',
      `const os = require('node:os'); os.userInfo = () => ({ homedir: ${JSON.stringify(fakeHome)} }); require(${JSON.stringify(GUARD)});`,
    ], { QLB_TEST_MODE: '1', QLB_HOME: stateDir });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /refuse to run: QLB_HOME is inside the account's real state/);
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
    assert.match(relative(home, pinned), /^[^.]/);
  });

  it('exempts only the opted-in real-Keychain suite', () => {
    const body = guarded("process.stdout.write(require('node:os').homedir());");
    const optIn = { QLB_REAL_KEYCHAIN_TESTS: '1' };
    assert.deepEqual(launch([fixture(body, `${REAL_KEYCHAIN_SUITE}.js`)], optIn), { status: 0, output: fakeHome });
    assert.notEqual(launch([fixture(body, `${REAL_KEYCHAIN_SUITE}.js`)]).status, 0);
    assert.notEqual(launch([fixture(body, 'other.test.js')], optIn).status, 0);
  });
});

describe('source refusal in a test process', () => {
  const homeProbe = `process.stdout.write(require(${JSON.stringify(HOME_MODULE)}).qlbHomeDir());`;
  const realHome = userInfo().homedir;

  it('never returns the real home to a test file that skipped the guard', () => {
    const launches: Record<string, string>[] = [{ HOME: realHome }, { HOME: `${realHome}/.` }, { HOME: realHome, QLB_TEST_MODE: '1', QLB_HOME: realHome }];
    for (const env of launches) {
      const result = launch(['--test', fixture(homeProbe)], env);
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, /REAL_HOME_IN_TEST/);
    }
    const compiledForTests = homeProbe.replace(JSON.stringify(HOME_MODULE), JSON.stringify(join(ROOT, 'dist-test', 'src', 'home.js')));
    assert.match(launch([fixture(compiledForTests)], { HOME: realHome }).output, /REAL_HOME_IN_TEST/);
  });

  it('still resolves the real home outside a test process', () => {
    assert.deepEqual(launch([fixture(homeProbe, 'probe.js')], { HOME: realHome }), { status: 0, output: realHome });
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

describe('test runtime wiring', () => {
  const testFiles = readdirSync(join(ROOT, 'test'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.test\.[cm]?[jt]s$/.test(file) && !file.startsWith('fixtures'));

  it('loads the guard as the first statement of every test file', () => {
    assert.ok(testFiles.length > 200);
    const unguarded = testFiles.filter((file) => {
      const source = readFileSync(join(ROOT, 'test', file), 'utf8');
      const firstStatement = source.replace(/^(?:\s+|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '');
      return !firstStatement.startsWith("import './support/test-runtime';");
    });
    assert.deepEqual(unguarded, []);
  });

  it('keeps tests from looking up the account home, which ignores the pinned HOME', () => {
    const lookups = testFiles.filter((file) => file !== 'test-runtime.test.ts'
      && /userInfo\(\)\s*\.homedir/.test(readFileSync(join(ROOT, 'test', file), 'utf8')));
    assert.deepEqual(lookups, []);
  });
});
