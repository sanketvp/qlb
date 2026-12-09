import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { stripConfigArgs } from '../src/config';
import { LINUX_PORT_STAGE, LINUX_PORT_TEST_STAGE, linuxPortGate, linuxPortRefusal, linuxPortSite, type LinuxPortStage } from '../src/linux-stage';

const REPO = join(__dirname, '..', '..');
/** The release build and the test build of the CLI; neither loads the test runtime guard. */
const CLIS = { dist: join(REPO, 'dist', 'cli.js'), test: join(__dirname, '..', 'src', 'cli.js') };
const preload = (name: string): string => join(__dirname, '..', 'test-support', `${name}.js`);

const PLUGIN = [
  "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', 'plugin-ran'), 'ran');",
  "module.exports = { id: 'marker', displayName: 'Marker', async fetchSnapshots() { return []; } };",
].join('\n');

/** Every gated command form, valid or not; on a dark Linux build none of them may load QLB. */
const DARK_FORMS: string[][] = [
  ['auto'], ['auto', '--once'], ['auto', '--dry-run'], ['auto', '--once', '--inject', 'usage-5xx', 'anthropic'],
  ['auto', 'install-agent'], ['auto', 'ready', '--json'], ['auto', 'scope', 'anthropic', '--json'],
  ['auto', 'resume', 'anthropic', '--json'], ['auto', 'drill-begin'], ['auto', 'drill-begin', '--check', '--json'],
  ['auto', 'drill-abort', '--note', 'why'], ['--db-path', join(tmpdir(), 'qlb-linux-stage-unused', 'qlb.db'), 'auto', '--once'],
  ...['anthropic', 'xai', 'kimi-coding', 'openai-codex', 'openrouter'].map((provider) => ['migrate', 'status', '--provider', provider]),
  ['migrate', 'stage', '--provider', 'xai'], ['migrate', 'receipt', '--provider', 'anthropic', '--phase', 'stage'],
  ['pi', 'migrate', 'xai'], ['pi', 'rollback', 'xai'], ['pi', 'repair', 'xai'], ['lifecycle', 'init-greenfield'],
];

interface Run { code: number | null; stdout: string; stderr: string; tree: string[] }

function scratch(): string {
  const home = mkdtempSync(join(tmpdir(), 'qlb-linux-stage-'));
  mkdirSync(join(home, 'plugins'));
  writeFileSync(join(home, 'plugins', 'marker.js'), PLUGIN);
  return home;
}

/** Every path under `home`, with backup timestamps masked so two runs compare equal. */
function tree(home: string): string[] {
  return readdirSync(home, { recursive: true, withFileTypes: true })
    .map((entry) => relative(home, join(entry.parentPath, entry.name)).replace(/db-\d+-\d+/, 'db-<t>'))
    .sort();
}

/** Runs the built CLI with test mode and a temporary home in its environment, and only the named preloads. */
function cli(home: string, args: string[], preloads: string[], cliPath = CLIS.dist): Run {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home,
    QLB_PLUGINS_DIR: join(home, 'plugins'), QLB_FAULT_INJECTION: '1',
  };
  const argv = ['--disable-warning=ExperimentalWarning', ...preloads.flatMap((name) => ['--require', preload(name)]), cliPath, ...args];
  const result = spawnSync(process.execPath, argv, { encoding: 'utf8', env, cwd: home, timeout: 60_000 });
  const scrub = (text: string): string => text.replaceAll(home, '<home>');
  return { code: result.status, stdout: scrub(result.stdout), stderr: scrub(result.stderr), tree: tree(home) };
}

function inHome<T>(run: (home: string) => T): T {
  const home = scratch();
  try {
    return run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const command = (args: string[]): string => {
  const words = stripConfigArgs(['node', 'qlb', ...args]).slice(2);
  return words[0] === 'auto' || words[0] === 'migrate' ? words[0] : words.slice(0, 2).join(' ');
};

describe('LINUX_PORT_STAGE', () => {
  it('ships dark', () => {
    assert.equal(LINUX_PORT_STAGE, 'dark');
  });

  it('refuses on Linux until the stage reaches the one a command opens at, and never elsewhere', () => {
    const expected: Record<LinuxPortStage, Record<'m1' | 'm2', string | null>> = {
      dark: { m1: 'linux-port-dark', m2: 'linux-port-dark' },
      m1: { m1: null, m2: 'linux-m2-pending' },
      m2: { m1: null, m2: null },
    };
    for (const stage of ['dark', 'm1', 'm2'] as const) {
      for (const opensAt of ['m1', 'm2'] as const) {
        assert.equal(linuxPortRefusal({ platform: 'linux', stage }, opensAt), expected[stage][opensAt], `${stage}/${opensAt}`);
        for (const platform of ['darwin', 'win32', 'freebsd'] as const) {
          assert.equal(linuxPortRefusal({ platform, stage }, opensAt), null, `${platform}/${stage}/${opensAt}`);
        }
      }
    }
  });

  it('gates auto and lifecycle init-greenfield at m1, migrate and pi migrate|rollback|repair at m2, and nothing else', () => {
    const gate = (words: string[], stage: LinuxPortStage) => linuxPortGate(words, { platform: 'linux', stage });
    for (const [words, name, opensAt] of [
      [['auto', '--once'], 'auto', 'm1'], [['auto', 'install-agent'], 'auto', 'm1'], [['lifecycle', 'init-greenfield'], 'lifecycle init-greenfield', 'm1'],
      [['migrate', 'receipt'], 'migrate', 'm2'], [['pi', 'migrate', 'xai'], 'pi migrate', 'm2'],
      [['pi', 'rollback', 'xai'], 'pi rollback', 'm2'], [['pi', 'repair', 'xai'], 'pi repair', 'm2'],
    ] as const) {
      assert.deepEqual(gate([...words], 'dark'), { command: name, refusal: 'linux-port-dark' }, words.join(' '));
      assert.deepEqual(gate([...words], 'm1'), opensAt === 'm1' ? null : { command: name, refusal: 'linux-m2-pending' }, words.join(' '));
      assert.equal(gate([...words], 'm2'), null, words.join(' '));
      assert.equal(linuxPortGate([...words], { platform: 'darwin', stage: 'dark' }), null, words.join(' '));
    }
    for (const words of [[], ['export', '--cache-only', '--json'], ['why'], ['doctor'], ['status', '--switches'], ['pi', 'deploy'],
      ['pi', 'pool-inventory', '--record'], ['lifecycle', 'status'], ['autox'], ['--once', 'auto'], ['switch', 'anthropic']]) {
      assert.equal(gate(words, 'dark'), null, words.join(' '));
    }
  });

  it('reads the shipped stage whatever the environment; only a test preload in the process opens it', () => {
    assert.equal(process.env.QLB_TEST_MODE, '1');
    assert.ok(process.env.QLB_HOME);
    assert.deepEqual(linuxPortSite(), { platform: process.platform, stage: LINUX_PORT_STAGE });
    const global = globalThis as Record<symbol, unknown>;
    try {
      global[LINUX_PORT_TEST_STAGE] = 'm1';
      assert.deepEqual(linuxPortSite(), { platform: process.platform, stage: 'm1' });
      global[LINUX_PORT_TEST_STAGE] = 'open';
      assert.deepEqual(linuxPortSite(), { platform: process.platform, stage: LINUX_PORT_STAGE });
    } finally {
      delete global[LINUX_PORT_TEST_STAGE];
    }
  });

  it('nothing in src/ but the stage module names the test stage', () => {
    const src = join(REPO, 'src');
    const named = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => /LINUX_PORT_TEST_STAGE|qlb\.linuxPortStage\.test/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(REPO, path));
    assert.deepEqual(named, [join('src', 'linux-stage.ts')]);
  });
});

describe('the test runtime guard', () => {
  it('opens the stage in a CLI child a test starts, unless the test names its own stage or platform preload', () => {
    inHome((home) => {
      const script = join(home, 'cli.js');
      writeFileSync(script, "process.stdout.write(String(globalThis[Symbol.for('qlb.linuxPortStage.test')]));");
      const stage = (args: string[]): string => spawnSync(process.execPath, args, { encoding: 'utf8' }).stdout;
      assert.equal(stage([script]), 'm2');
      assert.equal(stage(['--require', preload('linux-platform'), script]), 'undefined');
      assert.equal(stage(['--require', preload('linux-port-m1'), script]), 'm1');
      assert.equal(stage(['-e', "process.stdout.write(String(globalThis[Symbol.for('qlb.linuxPortStage.test')]))"]), 'undefined');
    });
  });
});

describe('the built CLI on a dark Linux build', () => {
  it('refuses every gated form before it loads a plugin, opens a store or writes a file, with test mode and a temporary home set', () => {
    for (const [build, cliPath] of Object.entries(CLIS)) {
      for (const args of DARK_FORMS) {
        inHome((home) => {
          assert.deepEqual(cli(home, args, ['linux-platform'], cliPath), {
            code: 3, stdout: '', stderr: `qlb ${command(args)}: refused: linux-port-dark\n`, tree: ['plugins', join('plugins', 'marker.js')],
          }, `${build}: ${args.join(' ')}`);
        });
      }
    }
  });

  it('m1 admits auto and refuses migrate and pi migrate with linux-m2-pending', () => {
    inHome((home) => {
      const auto = cli(home, ['auto', '--dry-run'], ['linux-platform', 'linux-port-m1']);
      assert.deepEqual([auto.code, auto.stderr], [3, 'qlb auto: refused: no-store\n']);
      for (const args of [['migrate', 'status', '--provider', 'xai'], ['pi', 'migrate', 'xai']]) {
        assert.deepEqual(cli(home, args, ['linux-platform', 'linux-port-m1']), {
          code: 3, stdout: '', stderr: `qlb ${command(args)}: refused: linux-m2-pending\n`, tree: auto.tree,
        }, args.join(' '));
      }
    });
  });
});

describe('the built CLI on macOS', () => {
  it('a gated form behaves as it does with the stage open, plugins included', () => {
    for (const args of [['auto', '--dry-run'], ['auto', 'drill-begin'], ['auto', 'drill-begin', '--check', '--json'],
      ['migrate', 'receipt', '--provider', 'anthropic', '--phase', 'stage'], ['migrate', 'status', '--provider', 'xai'], ['pi', 'rollback', 'xai']]) {
      const shipped = inHome((home) => cli(home, args, ['darwin-platform']));
      const open = inHome((home) => cli(home, args, ['darwin-platform', 'linux-port-open']));
      assert.deepEqual(shipped, open, args.join(' '));
      assert.doesNotMatch(shipped.stderr, /linux-/, args.join(' '));
      assert.ok(shipped.tree.includes('plugin-ran'), `${args.join(' ')} loads plugins as before`);
    }
  });
});
