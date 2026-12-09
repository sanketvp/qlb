import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, mock } from 'node:test';

import { parseArgs, prepareCommandArgv, runExecutingCommand, runMigrate } from '../src/app';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { config, resolveConfig } from '../src/config';
import { LINUX_PORT_STAGE, linuxPortRefusal, processLinuxPortSite, type LinuxPortSite, type LinuxPortStage } from '../src/linux-stage';
import type { CommandContext } from '../src/registry';

mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });

const LINUX_DARK: LinuxPortSite = { platform: 'linux', stage: 'dark' };
const LINUX_M1: LinuxPortSite = { platform: 'linux', stage: 'm1' };
const LINUX_M2: LinuxPortSite = { platform: 'linux', stage: 'm2' };
const DARWIN_DARK: LinuxPortSite = { platform: 'darwin', stage: 'dark' };

/** Every `qlb auto` form, valid or not; the stage guard runs before any of them is parsed. */
const AUTO_FORMS: string[][] = [
  [], ['--once'], ['--dry-run'], ['--once', '--dry-run', '--json'],
  ['--once', '--inject', 'usage-5xx', 'anthropic'], ['--once', '--inject', 'breaker-rows', 'anthropic'],
  ['install-agent'], ['resume', 'anthropic', '--json'], ['scope', 'anthropic', '--json'], ['scope', 'anthropic', 'all'],
  ['drill-begin'], ['drill-begin', '--check', '--json'], ['drill-abort', '--note', 'why'], ['ready', '--json'], ['bogus'],
];

const RECEIPT = '{"ticks":1,"decisions":[],"executed":[]}';
const MIGRATE_PROVIDERS = ['anthropic', 'xai', 'kimi-coding', 'openai-codex', 'openrouter'];
const MIGRATE_SUBS = ['stage', 'rehearse', 'commit', 'rollback', 'resume', 'status'];

/** Every path under `root`, with backup timestamps masked so two runs compare equal. */
function tree(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length).replace(/db-\d+-\d+/, 'db-<t>'))
    .sort();
}

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function forbidden(what: string): () => never {
  return () => { throw new Error(`${what} ran before the stage guard`); };
}

/** Deps that fail any `auto` path the guard should have stopped first. */
const UNREACHABLE: AutoCommandDeps = {
  runAuto: forbidden('runAuto'), acquireFlock: forbidden('acquireFlock'), openStore: forbidden('openStore'),
  withSwitchLock: forbidden('withSwitchLock'), exec: forbidden('launchctl'), sleep: forbidden('sleep'),
};

/** Deps for a run the guard admits: a fake tick, a free lock, no launchctl, and a clock that sleeping advances. */
function admitted(): AutoCommandDeps {
  let clock = 1_000_000;
  return {
    runAuto: async () => ({ ticks: 1, decisions: [], executed: [] }),
    acquireFlock: async () => () => {},
    exec: () => { throw Object.assign(new Error('launchctl unavailable in tests'), { status: 1 }); },
    now: () => clock, monotonicNow: () => clock, sleep: async (ms) => { clock += ms; },
  };
}

interface Outcome { code: number; stdout: string[]; stderr: string[]; tree: string[] }

async function runAuto(home: string, args: string[], site: LinuxPortSite, deps: AutoCommandDeps): Promise<Outcome> {
  const env: NodeJS.ProcessEnv = { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, QLB_FAULT_INJECTION: '1' };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => stdout.push(line.replaceAll(home, '<home>')), stderr: (line) => stderr.push(line.replaceAll(home, '<home>')), env,
    config: resolveConfig({ env, home, argv: [], warn: () => {} }), loadConfig: () => { throw new Error('not used'); }, home,
    registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    linuxPortSite: site,
  };
  const code = await runExecutingCommand({ command: { name: 'auto', execute: (a, c) => runAutoCommand(a, c, deps) }, args }, ctx);
  return { code, stdout, stderr, tree: tree(home) };
}

function migrateArgv(dir: string, sub: string, provider: string): string[] {
  return ['migrate', sub, '--provider', provider, '--json', '--db', join(dir, 'qlb.db'),
    '--pool-file', join(dir, 'pool.json'), '--owner-file', join(dir, 'owner.json'), '--auth-json', join(dir, 'auth.json')];
}

async function runMigrateCli(argv: string[], site: LinuxPortSite): Promise<{ code: number | string; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = mock.method(console, 'log', (...parts: unknown[]) => { out.push(parts.join(' ')); });
  const error = mock.method(console, 'error', (...parts: unknown[]) => { err.push(parts.join(' ')); });
  const saved = process.argv;
  process.argv = ['node', 'qlb', ...argv];
  try {
    const opts = parseArgs(prepareCommandArgv(['node', 'qlb', ...argv])) as Parameters<typeof runMigrate>[0];
    const code = await runMigrate(opts, site).catch((thrown: unknown) => `threw ${(thrown as Error).message}`);
    return { code, out, err };
  } finally {
    process.argv = saved;
    log.mock.restore();
    error.mock.restore();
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

  it('production reads only the constant; a test process with its own home runs at the last stage', () => {
    const home = scratch('qlb-linux-site-');
    try {
      for (const env of [{}, { QLB_HOME: home }, { QLB_TEST_MODE: '1' }, { QLB_TEST_MODE: '1', QLB_HOME: '' }, { QLB_TEST_MODE: 'true', QLB_HOME: home }]) {
        assert.deepEqual(processLinuxPortSite(env), { platform: process.platform, stage: LINUX_PORT_STAGE }, JSON.stringify(env));
      }
      assert.deepEqual(processLinuxPortSite({ QLB_TEST_MODE: '1', QLB_HOME: home }), { platform: process.platform, stage: 'm2' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('qlb auto on a dark Linux build', () => {
  it('refuses every form with linux-port-dark, exit 3, before any store, lock or launchctl', async () => {
    for (const args of AUTO_FORMS) {
      const home = scratch('qlb-linux-dark-auto-');
      try {
        const result = await runAuto(home, args, LINUX_DARK, UNREACHABLE);
        assert.deepEqual(result, { code: 3, stdout: [], stderr: ['qlb auto: refused: linux-port-dark'], tree: [] }, args.join(' '));
        assert.equal(existsSync(join(home, '.qlb', 'qlb.db')), false);
        assert.equal(existsSync(join(home, '.qlb', 'backups')), false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('is admitted from m1 on', async () => {
    for (const site of [LINUX_M1, LINUX_M2]) {
      const home = scratch('qlb-linux-open-auto-');
      try {
        assert.deepEqual(await runAuto(home, ['--dry-run', '--json'], site, admitted()),
          { code: 0, stdout: [RECEIPT], stderr: [], tree: [] }, site.stage);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});

describe('qlb auto on macOS', () => {
  it('every form behaves as it does with the guard open, whatever the stage', async () => {
    for (const args of AUTO_FORMS.filter((form) => form[0] !== 'drill-begin' || form.includes('--check'))) {
      const darwinHome = scratch('qlb-darwin-auto-');
      const openHome = scratch('qlb-darwin-auto-');
      try {
        const darwin = await runAuto(darwinHome, args, DARWIN_DARK, admitted());
        const open = await runAuto(openHome, args, LINUX_M2, admitted());
        assert.deepEqual(darwin, open, args.join(' '));
        assert.doesNotMatch(darwin.stderr.join('\n'), /linux-/, args.join(' '));
      } finally {
        rmSync(darwinHome, { recursive: true, force: true });
        rmSync(openHome, { recursive: true, force: true });
      }
    }
  });

  it('the guard opens no store: a dry run reaches its tick and creates nothing', async () => {
    const home = scratch('qlb-darwin-auto-');
    try {
      assert.deepEqual(await runAuto(home, ['--dry-run', '--json'], DARWIN_DARK, admitted()),
        { code: 0, stdout: [RECEIPT], stderr: [], tree: [] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('qlb migrate on Linux', () => {
  it('refuses every provider and subcommand with linux-port-dark while dark, before path admission or a store', async () => {
    for (const provider of MIGRATE_PROVIDERS) {
      for (const sub of MIGRATE_SUBS) {
        const dir = scratch('qlb-linux-dark-migrate-');
        const home = process.env.QLB_HOME!;
        const before = tree(home);
        try {
          const result = await runMigrateCli(migrateArgv(dir, sub, provider), LINUX_DARK);
          assert.deepEqual(result, { code: 3, out: [], err: [`qlb migrate ${sub}: refused: linux-port-dark`] }, `${sub} ${provider}`);
          assert.deepEqual(tree(dir), []);
          assert.deepEqual(tree(home), before);
          assert.equal(existsSync(config.dbPath), false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });

  it('refuses linux-m2-pending at m1', async () => {
    for (const provider of MIGRATE_PROVIDERS) {
      const dir = scratch('qlb-linux-m1-migrate-');
      try {
        const result = await runMigrateCli(migrateArgv(dir, 'stage', provider), LINUX_M1);
        assert.deepEqual(result, { code: 3, out: [], err: ['qlb migrate stage: refused: linux-m2-pending'] }, provider);
        assert.deepEqual(tree(dir), []);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('qlb migrate on macOS', () => {
  it('every provider behaves as it does with the guard open, whatever the stage', async () => {
    for (const provider of MIGRATE_PROVIDERS) {
      const darwinDir = scratch('qlb-darwin-migrate-');
      const openDir = scratch('qlb-darwin-migrate-');
      try {
        const darwin = await runMigrateCli(migrateArgv(darwinDir, 'status', provider), DARWIN_DARK);
        const open = await runMigrateCli(migrateArgv(openDir, 'status', provider), LINUX_M2);
        const scrub = (lines: string[], dir: string) => lines.map((line) => line.replaceAll(dir, '<dir>'));
        assert.deepEqual(
          { code: darwin.code, out: scrub(darwin.out, darwinDir), err: scrub(darwin.err, darwinDir), tree: tree(darwinDir) },
          { code: open.code, out: scrub(open.out, openDir), err: scrub(open.err, openDir), tree: tree(openDir) },
          provider,
        );
        assert.doesNotMatch(darwin.err.join('\n'), /linux-/, provider);
      } finally {
        rmSync(darwinDir, { recursive: true, force: true });
        rmSync(openDir, { recursive: true, force: true });
      }
    }
  });
});
