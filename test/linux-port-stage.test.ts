import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { LINUX_PORT_STAGE, LINUX_PORT_TEST_STAGE, linuxPortGate, linuxPortRefusal, linuxPortSite, type LinuxPortStage } from '../src/linux-stage';

const REPO = join(__dirname, '..', '..');
/** The release build and the test build of the CLI; neither loads the test runtime guard. */
const CLIS = { dist: join(REPO, 'dist', 'cli.js'), test: join(__dirname, '..', 'src', 'cli.js') };
const preload = (name: string): string => join(__dirname, '..', 'test-support', `${name}.js`);
/** A home the CLI left as it found it. */
const UNTOUCHED = ['plugins', join('plugins', 'marker.js')];
const STAGE_REFUSAL = /linux-port-dark|linux-m2-pending/;

const PLUGIN = [
  "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', 'plugin-ran'), 'ran');",
  "module.exports = { id: 'marker', displayName: 'Marker', async fetchSnapshots() { return []; } };",
].join('\n');

/** One refused form of each gated command, the name its refusal prints and the stage it opens at. */
const GATED: ReadonlyArray<{ form: string[]; name: string; opensAt: 'm1' | 'm2' }> = [
  { form: ['auto', '--once'], name: 'auto', opensAt: 'm1' },
  { form: ['auto', 'install-agent'], name: 'auto', opensAt: 'm1' },
  { form: ['lifecycle', 'init-greenfield'], name: 'lifecycle init-greenfield', opensAt: 'm1' },
  { form: ['migrate', 'status', '--provider', 'xai'], name: 'migrate', opensAt: 'm2' },
  { form: ['pi', 'migrate', 'xai'], name: 'pi migrate', opensAt: 'm2' },
  { form: ['pi', 'rollback', 'xai'], name: 'pi rollback', opensAt: 'm2' },
  { form: ['pi', 'repair', 'xai'], name: 'pi repair', opensAt: 'm2' },
  { form: ['pi', 'pool-inventory', '--against', 'slots', '--record'], name: 'pi pool-inventory', opensAt: 'm2' },
  { form: ['codex', 'add'], name: 'codex add', opensAt: 'm2' },
  { form: ['codex', 'add', '--replace', 'acct'], name: 'codex add', opensAt: 'm2' },
  { form: ['codex', 'import-active'], name: 'codex import-active', opensAt: 'm2' },
  { form: ['codex', 'repair', 'acct'], name: 'codex repair', opensAt: 'm2' },
  { form: ['codex', 'repair', '--check'], name: 'codex repair', opensAt: 'm2' },
  { form: ['codex', 'refresh', 'acct', '--force'], name: 'codex refresh', opensAt: 'm2' },
  { form: ['codex', 'verify-l13'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'verify-l13', '--launch'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'verify-l13', '--begin', '--restart'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'verify-l13', '--mark-message'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'verify-l13', '--watch'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'verify-l13', '--complete', '--pre-switch'], name: 'codex verify-l13', opensAt: 'm2' },
  { form: ['codex', 'stage', 'start', '--stage', '1'], name: 'codex stage start', opensAt: 'm2' },
  { form: ['codex', 'stage', 'close'], name: 'codex stage close', opensAt: 'm2' },
  { form: ['codex', 'latch', 'clear', '--initialize', '--reason', 'why'], name: 'codex latch clear', opensAt: 'm2' },
  { form: ['switch', 'openai-codex'], name: 'switch openai-codex', opensAt: 'm2' },
  { form: ['retire', 'native', 'execute', '--harness', 'codex-cli'], name: 'retire native execute', opensAt: 'm2' },
  { form: ['retire', '--native', 'execute', '--harness', 'codex-cli'], name: 'retire execute', opensAt: 'm2' },
  { form: ['retire', 'native', 'execute', '--harness', '--json', 'codex-cli'], name: 'retire native execute', opensAt: 'm2' },
  ...['openai-codex', 'xai', 'kimi-coding', 'openrouter'].map((provider) => (
    { form: ['native-resync', '--provider', provider, '--account', 'acct'], name: 'native-resync', opensAt: 'm2' as const })),
  { form: ['native-resync', '--provider', '--json', 'openai-codex', '--account', 'acct'], name: 'native-resync', opensAt: 'm2' },
  { form: ['native-resync', '--db', 'x', '--provider', 'openai-codex', '--account', 'anthropic'], name: 'native-resync', opensAt: 'm2' },
  // The Pi token gate: Pi stays native until m2 (Q94).
  ...['anthropic', 'openai-codex', 'xai', 'kimi-coding', 'openrouter'].flatMap((provider) => [
    { form: ['gate', provider], name: 'gate', opensAt: 'm2' as const }, { form: ['gate', provider, '--codex'], name: 'gate', opensAt: 'm2' as const }]),
  // Typed after `gate`, `--codex` reaches the Pi gate (`src/commands/gate.ts`), never the legacy Codex gate, which runs only
  // as `qlb codex gate`; so it is gated like every other Pi gate form (SAN-406).
  { form: ['gate', '--codex'], name: 'gate', opensAt: 'm2' },
];

/** Read-only forms of gated commands and neighbours of them; no stage refuses them. */
const OPEN: string[][] = [
  ['codex', 'verify-l13', '--status'], ['codex', 'verify-l13', '--status', '--json'], ['pi', 'pool-inventory'],
  ['pi', 'pool-inventory', '--json'], ['pi', 'pool-inventory', '--against', 'slots', '--json'], ['codex', 'stage', 'report'],
  ['retire', 'native', 'status', '--harness', 'codex-cli'], ['retire', 'native', 'execute', '--harness', 'claude-code'],
  ['retire', 'native', 'execute', '--harness', 'claude-code', '--db', 'codex-cli'], ['retire', '--native', 'execute', '--json', '--harness', 'claude-code'],
  ['native-resync', '--provider', 'anthropic', '--account', 'openai-codex'], ['native-resync', '--json', '--provider', 'anthropic', '--account', 'acct'],
  ['native-resync', '--db', 'openai-codex', '--provider', 'anthropic', '--account', 'acct'],
  ['retire', 'native', 'execute', '--harness', '--json', 'claude-code'], ['native-resync', '--db', '--provider', '--provider', 'anthropic', '--account', 'acct'],
  ['codex', 'pi-status'], ['codex', 'pi-account', 'show'], ['codex', 'gate'], ['codex', 'probe-claims', '--json'], ['codex', 'gate', '--json'],
  [], ['export', '--cache-only', '--json'], ['why'], ['doctor'], ['status', '--switches'], ['pi', 'deploy'],
  ['lifecycle', 'status'], ['autox'], ['switch', 'anthropic'], ['codex', 'adds'], ['codex', 'latch'],
];

/** `form` with `option` inserted at every position, the end included. */
function interleaved(form: readonly string[], option: string): string[][] {
  return Array.from({ length: form.length + 1 }, (_, i) => [...form.slice(0, i), option, ...form.slice(i)]);
}

/** Each gated form as written and with a boolean option at every position. */
const GATED_FORMS = GATED.flatMap(({ form, name, opensAt }) => [form, ...interleaved(form, '--json'), ...interleaved(form, '--dry-run')]
  .map((args) => ({ args, name, opensAt })));

/** Every auto form, valid or not, and the migrate and pi forms; on a dark Linux build none of them may load QLB. */
const DARK_FORMS: Array<{ args: string[]; name: string }> = [
  ...[['auto'], ['auto', '--once'], ['auto', '--dry-run'], ['auto', '--once', '--inject', 'usage-5xx', 'anthropic'],
    ['auto', 'install-agent'], ['auto', 'ready', '--json'], ['auto', 'scope', 'anthropic', '--json'],
    ['auto', 'resume', 'anthropic', '--json'], ['auto', 'drill-begin'], ['auto', 'drill-begin', '--check', '--json'],
    ['auto', 'drill-abort', '--note', 'why'], ['--db-path', join(tmpdir(), 'qlb-linux-stage-unused', 'qlb.db'), 'auto', '--once']]
    .map((args) => ({ args, name: 'auto' })),
  ...['anthropic', 'xai', 'kimi-coding', 'openai-codex', 'openrouter'].map((provider) => ({ args: ['migrate', 'status', '--provider', provider], name: 'migrate' })),
  { args: ['migrate', 'stage', '--provider', 'xai'], name: 'migrate' }, { args: ['migrate', 'receipt', '--provider', 'anthropic', '--phase', 'stage'], name: 'migrate' },
  ...GATED.map(({ form, name }) => ({ args: form, name })),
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

  it('refuses each gated command until its stage, whatever options sit between or around its words, and only on Linux', () => {
    const gate = (words: string[], stage: LinuxPortStage) => linuxPortGate(words, { platform: 'linux', stage });
    for (const { args, name, opensAt } of GATED_FORMS) {
      const label = args.join(' ');
      assert.deepEqual(gate(args, 'dark'), { command: name, refusal: 'linux-port-dark' }, label);
      assert.deepEqual(gate(args, 'm1'), opensAt === 'm1' ? null : { command: name, refusal: 'linux-m2-pending' }, label);
      assert.equal(gate(args, 'm2'), null, label);
      for (const stage of ['dark', 'm1', 'm2'] as const) assert.equal(linuxPortGate(args, { platform: 'darwin', stage }), null, label);
    }
  });

  it('never refuses a read-only form of a gated command or a command outside the table', () => {
    for (const words of OPEN) {
      for (const stage of ['dark', 'm1', 'm2'] as const) assert.equal(linuxPortGate(words, { platform: 'linux', stage }), null, `${stage}: ${words.join(' ')}`);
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
      for (const { args, name } of DARK_FORMS) {
        inHome((home) => {
          assert.deepEqual(cli(home, args, ['linux-platform'], cliPath), {
            code: 3, stdout: '', stderr: `qlb ${name}: refused: linux-port-dark\n`, tree: UNTOUCHED,
          }, `${build}: ${args.join(' ')}`);
        });
      }
    }
  });

  it('refuses every gated form with every option position before it loads a plugin, opens a store or writes a file', () => {
    for (const { args, name } of GATED_FORMS) {
      inHome((home) => {
        assert.deepEqual(cli(home, args, ['linux-platform']), {
          code: 3, stdout: '', stderr: `qlb ${name}: refused: linux-port-dark\n`, tree: UNTOUCHED,
        }, args.join(' '));
      });
    }
  });
});

describe('the built CLI on a Linux build at m1', () => {
  it('admits auto and refuses migrate and pi migrate with linux-m2-pending', () => {
    inHome((home) => {
      const auto = cli(home, ['auto', '--dry-run'], ['linux-platform', 'linux-port-m1']);
      assert.deepEqual([auto.code, auto.stderr], [3, 'qlb auto: refused: no-store\n']);
    });
  });

  it('refuses every Codex credential command and pi inventory record, with every option position, before any store or file', () => {
    for (const { args, name } of GATED_FORMS.filter(({ opensAt }) => opensAt === 'm2')) {
      inHome((home) => {
        assert.deepEqual(cli(home, args, ['linux-platform', 'linux-port-m1']), {
          code: 3, stdout: '', stderr: `qlb ${name}: refused: linux-m2-pending\n`, tree: UNTOUCHED,
        }, args.join(' '));
      });
    }
  });

  it('runs the read-only forms past the stage gate', () => {
    for (const args of [['codex', 'verify-l13', '--status'], ['codex', 'verify-l13', '--status', '--json'], ['pi', 'pool-inventory', '--json'],
      ['codex', 'stage', 'report'], ['retire', 'native', 'status', '--harness', 'codex-cli']]) {
      inHome((home) => {
        const run = cli(home, args, ['linux-platform', 'linux-port-m1']);
        assert.doesNotMatch(run.stderr, STAGE_REFUSAL, args.join(' '));
        assert.ok(run.tree.includes('plugin-ran'), `${args.join(' ')} loads QLB`);
      });
    }
  });
});

describe('the built CLI on a Linux build at m2', () => {
  it('runs every Codex credential command past the stage gate', () => {
    for (const { form } of GATED.filter(({ opensAt }) => opensAt === 'm2')) {
      const args = [...form, '--bogus'];
      inHome((home) => assert.doesNotMatch(cli(home, args, ['linux-platform', 'linux-port-open']).stderr, STAGE_REFUSAL, args.join(' ')));
    }
  });
});

describe('the built CLI on macOS', () => {
  it('a gated form behaves as it does with the stage open, plugins included', () => {
    for (const args of [['auto', '--dry-run'], ['auto', 'drill-begin'], ['auto', 'drill-begin', '--check', '--json'],
      ['migrate', 'receipt', '--provider', 'anthropic', '--phase', 'stage'], ['migrate', 'status', '--provider', 'xai'], ['pi', 'rollback', 'xai'],
      ...GATED.filter(({ opensAt }) => opensAt === 'm2').map(({ form }) => [...form, '--bogus'])]) {
      const shipped = inHome((home) => cli(home, args, ['darwin-platform']));
      const open = inHome((home) => cli(home, args, ['darwin-platform', 'linux-port-open']));
      assert.deepEqual(shipped, open, args.join(' '));
      assert.doesNotMatch(shipped.stderr, /linux-/, args.join(' '));
      assert.ok(shipped.tree.includes('plugin-ran'), `${args.join(' ')} loads plugins as before`);
    }
  });
});
