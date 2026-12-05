import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { parseArgs, prepareCommandArgv } from '../src/app';
import { runPiSignalsCommand } from '../src/commands/pi-signals';
import { runUsageProbe } from '../src/commands/usage-probe';
import { listCheckNames } from '../src/diagnostics';
import { appendHealthLog } from '../src/health-log';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { createSingleGrantMigration } from '../src/migration';
import { discoverCommands, resolveCommand, type CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import {
  DRILL_PROVIDERS,
  PLACEHOLDER,
  ROLLBACK_SCENARIOS,
  createDrillFixture,
  cutOver,
  dropQlbRestoreSources,
  gate,
  nativeGrant,
  readJson,
  refusal,
  stageAndRehearse,
  statusJson,
  type DrillFixture,
  type DrillProvider,
  type OAuthProvider,
  type RollbackScenario,
  writeAuthEntry,
} from '../test-support/pi-rollback-scenarios';

const RUNBOOK = join(__dirname, '..', '..', 'docs', 'PI-PROVIDERS-CUTOVER-RUNBOOK.md');
const CLI = join(__dirname, '..', 'src', 'cli.js');
const text = readFileSync(RUNBOOK, 'utf8');

type Vars = Record<string, string>;

function shellSegments(line: string, vars: Vars = {}): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let dropNext = false;
  let quote: string | null = null;
  let i = 0;
  const endWord = (): void => {
    if (inWord) {
      if (dropNext) dropNext = false;
      else words.push(word);
    }
    word = '';
    inWord = false;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  const expand = (): void => {
    if (line[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === '(') depth++;
        else if (line[j] === ')' && --depth === 0) break;
      }
      word += line.slice(i, j + 1);
      i = j + 1;
      return;
    }
    const match = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*|\?))/.exec(line.slice(i));
    if (!match) {
      word += '$';
      i++;
      return;
    }
    word += vars[match[1] ?? match[2]!] ?? match[0];
    i += match[0].length;
  };
  while (i < line.length) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      i++;
    } else if (quote === '"') {
      if (c === '"') {
        quote = null;
        i++;
      } else if (c === '$') {
        expand();
      } else {
        word += c;
        i++;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
      i++;
    } else if (c === '#' && !inWord) {
      break;
    } else if (c === '|' || c === ';' || c === '&') {
      endSegment();
      i += line[i + 1] === c ? 2 : 1;
    } else if (c === '>' || c === '<') {
      if (inWord && /^\d$/.test(word)) {
        word = '';
        inWord = false;
      } else {
        endWord();
      }
      i++;
      if (line[i] === '>') i++;
      if (line[i] === '&') {
        i++;
        while (/\d/.test(line[i] ?? '')) i++;
      } else {
        dropNext = true;
      }
    } else if (c === '$') {
      inWord = true;
      expand();
    } else {
      inWord = true;
      word += c;
      i++;
    }
  }
  assert.equal(quote, null, `unterminated quote: ${line}`);
  endSegment();
  return segments;
}

function command(words: string[]): string[] {
  let start = 0;
  while (start < words.length && /^[A-Za-z_]\w*=/.test(words[start]!)) start++;
  return words.slice(start);
}

function shLines(source: string): string[] {
  const lines: string[] = [];
  for (const block of source.matchAll(/```sh\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split('\n')) if (line.trim() !== '') lines.push(line.trim());
  }
  return lines;
}

function section(heading: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{2,3} /.test(line) && line.replace(/^#+ /, '') === heading);
  assert.ok(start >= 0, `runbook has no "${heading}" section`);
  const level = lines[start]!.indexOf(' ');
  let end = start + 1;
  while (end < lines.length && !(/^#+ /.test(lines[end]!) && lines[end]!.indexOf(' ') <= level)) end++;
  return lines.slice(start, end).join('\n');
}

function qlbCommands(source: string, vars: Vars = {}): string[][] {
  return shLines(source).flatMap((line) => shellSegments(line, vars).map(command).filter((words) => words[0] === 'qlb'));
}

function statusFilters(source: string, vars: Vars): string[][] {
  const filters: string[][] = [];
  for (const line of shLines(source)) {
    const segments = shellSegments(line, vars).map(command);
    segments.forEach((words, index) => {
      const next = segments[index + 1];
      if (words.slice(0, 3).join(' ') === 'qlb migrate status' && next?.[0] === 'jq') filters.push(next.slice(1));
    });
  }
  return filters;
}

function doctorFilters(source: string, vars: Vars): string[][] {
  return shLines(source)
    .flatMap((line) => shellSegments(line, vars).map(command))
    .filter((words) => words[0] === 'jq' && words[words.length - 1] === '$d')
    .map((words) => words.slice(1, -1));
}

function piSignals(dbPath: string, words: string[]): unknown {
  assert.deepEqual(words.slice(0, 3), ['qlb', 'pi', 'signals']);
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line), config: { dbPath } } as unknown as CommandContext;
  assert.equal(runPiSignalsCommand(words.slice(3), ctx), 0, err.join('\n'));
  return JSON.parse(out.join('\n'));
}

function jq(args: string[], input: unknown): { status: number | null; stdout: string } {
  const result = spawnSync('jq', args, { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(result.error, undefined, 'jq must be installed to check the runbook filters');
  assert.equal(result.stderr, '', `jq ${args.join(' ')}: ${result.stderr}`);
  return { status: result.status, stdout: result.stdout };
}

function parse(args: string[]): Record<string, unknown> {
  const { exit } = process;
  const { error, log } = console;
  const output: string[] = [];
  process.exit = ((code?: number) => { throw new Error(`exit ${code}: ${output.join(' ')}`); }) as typeof process.exit;
  console.error = (...parts: unknown[]) => { output.push(parts.join(' ')); };
  console.log = (...parts: unknown[]) => { output.push(parts.join(' ')); };
  try {
    return parseArgs(prepareCommandArgv(['node', 'qlb', ...args])) as unknown as Record<string, unknown>;
  } finally {
    process.exit = exit;
    console.error = error;
    console.log = log;
  }
}

interface CliHome { root: string; env: NodeJS.ProcessEnv }

function cliHome(): CliHome {
  const root = mkdtempSync(join(tmpdir(), 'qlb-pi-runbook-'));
  const agent = join(root, '.pi', 'agent');
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, 'auth.json'), '{}\n', { mode: 0o600 });
  const dbPath = join(root, 'qlb.db');
  const store = openStore(dbPath);
  try {
    beginCutover(store);
  } finally {
    store.close();
  }
  mkdirSync(join(root, 'plugins'));
  return {
    root,
    env: {
      PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root, QLB_DB_PATH: dbPath,
      QLB_PLUGINS_DIR: join(root, 'plugins'), QLB_CONFIG_PATH: join(root, 'config.json'),
      QLB_PI_AUTH_JSON_PATH: join(agent, 'auth.json'), QLB_ANTHROPIC_POOL_PATH: join(agent, 'anthropic-pool.json'),
      QLB_CODEX_AUTH_JSON_PATH: join(root, 'missing-codex.json'), QLB_KIMI_CREDENTIALS_FILE: join(root, 'missing-kimi.md'),
      QLB_CLAUDE_CODE_CREDENTIALS_PATH: join(root, 'missing-claude-credentials'),
    },
  };
}

function qlb(home: CliHome, args: string[], extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    encoding: 'utf8', env: { ...home.env, ...extraEnv }, timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const MUTATIONS = new Set(['stage', 'rehearse', 'commit', 'rollback', 'resume']);

const INVENTORY = [
  'qlb doctor --json',
  'qlb gate $p --json',
  'qlb migrate commit --provider $p --confirm-real-cutover',
  'qlb migrate rehearse --provider $p --confirm-real-cutover',
  'qlb migrate resume --provider $p --confirm-real-cutover',
  'qlb migrate rollback --provider $p --confirm-real-cutover',
  'qlb migrate stage --provider $p --confirm-real-cutover',
  'qlb migrate status --provider $p --json',
  'qlb pi repair kimi-coding',
  'qlb pi repair xai',
  'qlb pi signals --provider $p --since $T1 --json',
  'qlb pi signals --since $T0 --json',
  'qlb usage probe kimi-coding --json --source pi-auth',
];

type Route = 'stop' | 'log in, then retry' | 'retry';

/** The route each stage-guard refusal must take. Any other route is unsafe or misleading. */
const STAGE_GUARD_ROUTES: Record<string, Route> = {
  'destination-occupied': 'stop',
  'kept-copy-stash-occupied': 'stop',
  'pi-login-missing': 'log in, then retry',
  'kept-copy-stash-unverified': 'retry',
  'keychain-unavailable': 'retry',
};

function refusalRoute(cause: string): Route | 'other' {
  const routing = text.slice(text.indexOf('What to do after a refusal'), text.indexOf('## Before the first sitting'));
  const bullets = routing.split('\n').filter((line) => line.startsWith('- **') && line.includes(`\`${cause}\``));
  assert.equal(bullets.length, 1, `exactly one refusal bullet names ${cause}`);
  const bullet = bullets[0]!;
  const retryAt = bullet.indexOf('run the same command once more');
  if (retryAt < 0) return /\bStop the sitting\b/.test(bullet) && /\bDo not delete\b/.test(bullet) ? 'stop' : 'other';
  const loginAt = bullet.indexOf('/login');
  if (/\bDo not log in\b/.test(bullet) || loginAt < 0) return 'retry';
  return loginAt < retryAt ? 'log in, then retry' : 'other';
}

type Build = (fx: DrillFixture, provider: DrillProvider) => Promise<Record<string, unknown>>;

const native: Build = async (fx, provider) => statusJson(fx.migration(provider));
const staged: Build = async (fx, provider) => {
  const migration = fx.migration(provider);
  migration.stage();
  return statusJson(migration);
};
const validated: Build = async (fx, provider) => {
  const migration = fx.migration(provider);
  await stageAndRehearse(migration);
  return statusJson(migration);
};
const owned: Build = async (fx, provider) => {
  await cutOver(fx, provider);
  return statusJson(fx.migration(provider));
};
const qlbItem = (provider: DrillProvider): string | null => {
  try {
    return platformKeychain.getSync(qlbKeychainService(provider, 'default'), QLB_KEYCHAIN_ACCOUNT);
  } catch {
    return null;
  }
};
const rolledBack = (relogin: boolean): Build => async (fx, provider) => {
  await cutOver(fx, provider);
  if (relogin) writeAuthEntry(fx, provider as OAuthProvider, nativeGrant(provider as OAuthProvider, 'relogin'));
  fx.migration(provider).rollback();
  assert.equal(qlbItem(provider) !== null, relogin, `${provider}: the QLB item is kept only after a newer native login`);
  return statusJson(fx.migration(provider));
};
interface StatusCheck {
  heading: string;
  cases: Array<{ provider: DrillProvider; build: Build; pass: boolean; name: string }>;
}

const each = (build: Build, pass: boolean, name: string, providers: readonly DrillProvider[] = DRILL_PROVIDERS) =>
  providers.map((provider) => ({ provider, build, pass, name }));
const branch = (name: RollbackScenario['branch'], pass: boolean) => ROLLBACK_SCENARIOS
  .filter((scenario) => scenario.branch === name)
  .map((scenario) => ({ provider: scenario.provider, build: (fx: DrillFixture) => scenario.run(fx), pass, name }));

const STATUS_CHECKS: StatusCheck[] = [
  {
    heading: 'Pre-flight checks',
    cases: [
      ...each(native, true, 'fresh NATIVE'),
      ...each(rolledBack(true), true, 'rolled back after a re-login', ['xai', 'kimi-coding']),
      ...branch('post-commit-single-grant', true),
      ...branch('post-commit-openrouter', true),
      ...branch('pre-commit', true),
      ...each(staged, false, 'MIRRORED'),
      ...each(owned, false, 'QLB_OWNED'),
      ...branch('refusal', false),
    ],
  },
  { heading: 'Step 3: Stage', cases: [...each(staged, true, 'MIRRORED'), ...each(native, false, 'NATIVE'), ...each(validated, false, 'VALIDATED')] },
  { heading: 'Step 4: Rehearse', cases: [...each(validated, true, 'VALIDATED'), ...each(staged, false, 'MIRRORED')] },
  { heading: 'Step 5: Commit', cases: [...each(owned, true, 'QLB_OWNED'), ...each(validated, false, 'VALIDATED')] },
  {
    heading: 'End state: xai or kimi-coding after commit',
    cases: [...branch('post-commit-single-grant', true), ...each(owned, false, 'QLB_OWNED', ['xai', 'kimi-coding']), ...branch('pre-commit', false).filter((c) => c.provider !== 'openrouter')],
  },
  {
    heading: 'End state: openrouter after commit',
    cases: [...branch('post-commit-openrouter', true), ...each(owned, false, 'QLB_OWNED', ['openrouter']), ...each(validated, false, 'staged VALIDATED', ['openrouter'])],
  },
  {
    heading: 'End state: before commit',
    cases: [...branch('pre-commit', true), ...each(native, true, 'stopped before stage'), ...each(staged, false, 'MIRRORED'), ...each(validated, false, 'VALIDATED'), ...each(owned, false, 'QLB_OWNED')],
  },
];

function doctorReport(overrides: Record<string, string>, extra: Array<{ name: string; level: string }> = []): Record<string, unknown> {
  const levels: Record<string, string> = {
    'lifecycle:phase': 'PASS', 'cswap:processes': 'PASS', 'pi:extension-drift': 'PASS',
    'pi:placeholder:xai': 'PASS', 'pi:placeholder:kimi-coding': 'PASS', ...overrides,
  };
  const checks = [
    ...Object.entries(levels).filter(([, level]) => level !== 'absent').map(([name, level]) => ({
      name, level, message: name === 'lifecycle:phase' ? 'phase=cutover' : 'fixture',
    })),
    ...extra.map((check) => ({ ...check, message: 'fixture' })),
  ];
  const overall = checks.some((check) => check.level === 'FAIL') ? 'FAIL' : checks.some((check) => check.level === 'WARN') ? 'WARN' : 'PASS';
  return { overall, checks, providers: [] };
}

describe('Pi providers cutover runbook (TB-A3)', () => {
  it('lists exactly the expected qlb commands, every one in a fenced sh block', () => {
    const found = [...new Set(qlbCommands(text).map((words) => words.join(' ')))].sort();
    assert.deepEqual(found, INVENTORY);
    for (const line of text.split('\n')) {
      if (line.startsWith('```')) continue;
      assert.doesNotMatch(line, /`[^`]*\bqlb [^`]*(--provider|--confirm-real-cutover|--json)[^`]*`/, `runnable qlb command outside a sh block: ${line}`);
    }
  });

  it('every migrate and doctor line parses through the production parser', () => {
    for (const provider of DRILL_PROVIDERS) {
      for (const words of qlbCommands(text, { p: provider })) {
        if (words[1] === 'migrate') {
          const opts = parse(words.slice(1));
          assert.equal(opts.cmd, 'migrate', words.join(' '));
          assert.equal(opts.sub, words[2], words.join(' '));
          assert.equal(opts.provider, provider, words.join(' '));
          if (MUTATIONS.has(words[2]!)) assert.equal(opts.confirmRealCutover, true, words.join(' '));
          if (words[2] === 'status') assert.equal(opts.json, true, words.join(' '));
        } else if (words[1] === 'doctor') {
          assert.deepEqual(parse(words.slice(1)), { cmd: 'doctor', json: true, live: false });
        } else {
          assert.ok(resolveCommand(words.slice(1), discoverCommands()), `not a registered command: ${words.join(' ')}`);
        }
      }
    }
  });

  it('each live mutation without --confirm-real-cutover is refused by path admission (exit 2)', () => {
    const home = cliHome();
    try {
      for (const provider of DRILL_PROVIDERS) {
        for (const words of qlbCommands(text, { p: provider }).filter((w) => w[1] === 'migrate' && MUTATIONS.has(w[2]!))) {
          const args = words.slice(1).filter((word) => word !== '--confirm-real-cutover');
          const result = qlb(home, args);
          assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
          assert.match(result.stderr, /REAL Pi credential cutover/);
        }
      }
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('the S30 line reaches token-call-refused (exit 3) with empty stdout for every provider', () => {
    const lines = shLines(text).filter((line) => /\bqlb gate\b/.test(line));
    assert.deepEqual(lines, ['QLB_PI_TOKEN_CALL=1 qlb gate "$p" --json </dev/null >"$o" 2>"$e"; echo "exit $?"']);
    const home = cliHome();
    try {
      for (const provider of DRILL_PROVIDERS) {
        const words = command(shellSegments(lines[0]!, { p: provider })[0]!);
        const result = qlb(home, words.slice(1), { QLB_PI_TOKEN_CALL: '1' });
        assert.equal(result.status, 3, `${provider}: ${result.stderr}`);
        assert.equal(result.stdout, '');
        assert.equal(result.stderr, 'token-call-refused\n');
      }
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('the pi repair lines are accepted by the command (not a usage error)', () => {
    const home = cliHome();
    try {
      for (const words of qlbCommands(text).filter((w) => w[1] === 'pi' && w[2] === 'repair')) {
        const result = qlb(home, words.slice(1));
        assert.notEqual(result.status, 2, `${words.join(' ')}: ${result.stderr}`);
        assert.doesNotMatch(result.stderr, /usage:/);
      }
    } finally {
      rmSync(home.root, { recursive: true, force: true });
    }
  });

  it('the P5-live probe line runs the pi-auth probe and its jq check reads the output', async () => {
    const probeLines = shLines(text).filter((line) => line.includes('qlb usage probe'));
    assert.equal(probeLines.length, 1);
    const [probe, check] = shellSegments(probeLines[0]!).map(command);
    const output: string[] = [];
    const code = await runUsageProbe(probe!.slice(3), {
      kimiProbe: async (options) => {
        assert.equal(options?.credentialSource, 'pi-auth');
        return { status: 200, source: 'kimi-api', keys: ['usage'] };
      },
      write: (line) => output.push(line),
      error: (line) => output.push(line),
    });
    assert.equal(code, 0);
    assert.equal(check![0], 'jq');
    assert.equal(jq(check!.slice(1), JSON.parse(output[0]!)).status, 0);
    assert.notEqual(jq(check!.slice(1), { status: 401, source: 'kimi-api', credentialSource: 'pi-auth', keys: [] }).status, 0);
    assert.notEqual(jq(check!.slice(1), { status: 200, source: 'kimi-api', keys: [] }).status, 0, 'the default (QLB copy) probe must not pass');
  });

  describe('status checks run on the real status() objects', () => {
    let fx: DrillFixture;
    beforeEach(() => { fx = createDrillFixture(); });
    afterEach(() => { fx.close(); });

    for (const check of STATUS_CHECKS) {
      it(check.heading, async () => {
        for (const testCase of check.cases) {
          fx.close();
          fx = createDrillFixture();
          const status = await testCase.build(fx, testCase.provider);
          const filters = statusFilters(section(check.heading), { p: testCase.provider });
          assert.ok(filters.length > 0, `${check.heading} has no status check`);
          for (const filter of filters) {
            assert.ok(filter.includes('-e'), `${check.heading}: status checks use jq -e`);
            const result = jq(filter, status);
            assert.equal(result.status === 0, testCase.pass, `${check.heading} / ${testCase.provider} / ${testCase.name}: jq ${filter.join(' ')} → ${result.status} ${result.stdout}`);
          }
        }
      });
    }

    it('the refusal record prints the journaled intent, and the rollback decision when one was made', async () => {
      const [scenario] = ROLLBACK_SCENARIOS.filter((s) => s.branch === 'refusal');
      const filters = statusFilters(section('A rollback refusal'), { p: scenario!.provider });
      assert.equal(filters.length, 1);
      const record = (status: Record<string, unknown>) => JSON.parse(jq(filters[0]!, status).stdout) as Record<string, unknown>;
      const missing = record(await scenario!.run(fx));
      assert.equal(missing.intent, 'rollback');
      assert.ok(missing.rollbackDecision);

      fx.close();
      fx = createDrillFixture();
      await cutOver(fx, 'xai');
      dropQlbRestoreSources(fx, 'xai');
      assert.match(refusal(() => fx.migration('xai').rollback()).message, /^no-restore-source: /);
      const noSource = record(statusJson(fx.migration('xai')));
      assert.equal(noSource.intent, 'rollback');
      assert.equal(noSource.rollbackDecision, null);
    });

    it('stage sets a kept item aside at the stash Step 3 names, so the runbook has no manual Keychain check', async () => {
      assert.ok(section('Step 3: Stage').includes("`qlb:<provider>:kept:<time>`, where `<time>` is that rollback's `cleanedAt` as an ISO time"));
      assert.doesNotMatch(text, /security (?:find|delete)-generic-password/, 'stage reads the destination itself');
      for (const provider of ['xai', 'kimi-coding'] as const) {
        fx.close();
        fx = createDrillFixture();
        const status = await rolledBack(true)(fx, provider);
        const kept = qlbItem(provider);
        const { cleanedAt } = (status.detail as { lastRollback: { cleanedAt: number } }).lastRollback;
        assert.equal(fx.migration(provider).stage().state, 'MIRRORED', provider);
        const stash = qlbKeychainService(provider, `kept:${new Date(cleanedAt).toISOString()}`);
        assert.equal(platformKeychain.getSync(stash, QLB_KEYCHAIN_ACCOUNT), kept, `${provider}: the kept copy is set aside byte-identical`);
        assert.notEqual(qlbItem(provider), kept, `${provider}: stage then wrote Pi's current login`);
      }
    });

    it('a commit drift rolls back at once only while Pi holds a login; a missing login is a stop that logs in first', async () => {
      const body = section('Step 5: Commit');
      assert.deepEqual(shLines(body).filter((line) => !line.startsWith('qlb ')), [], 'the commit message names the case, so there is no auth.json check');
      const outcomes = body.split('\n').filter((line) => line.startsWith('- **`'));
      assert.equal(outcomes.length, 2);
      const outcomeFor = (message: string): string => {
        const matches = outcomes.filter((line) => message.startsWith(/^- \*\*`([^`]+)`/.exec(line)![1]!));
        assert.equal(matches.length, 1, `exactly one outcome matches: ${message}`);
        return matches[0]!;
      };
      const login = (provider: OAuthProvider): unknown => (readJson(fx.authJsonPath)[provider] as { refresh?: unknown } | undefined)?.refresh;
      const { refresh: _dropped, ...noRefresh } = nativeGrant('xai');
      const drifts: Array<{ name: string; entry: (provider: OAuthProvider) => unknown; stop: boolean }> = [
        { name: 'Pi refreshed its login', entry: (provider) => nativeGrant(provider, 'refreshed'), stop: false },
        { name: 'entry removed', entry: () => undefined, stop: true },
        { name: 'refresh removed', entry: () => noRefresh, stop: true },
        { name: 'placeholder', entry: () => PLACEHOLDER, stop: true },
      ];
      for (const provider of ['xai', 'kimi-coding'] as const) {
        for (const drift of drifts) {
          const label = `${provider} / ${drift.name}`;
          fx.close();
          fx = createDrillFixture();
          await stageAndRehearse(fx.migration(provider));
          const staged = qlbItem(provider);
          assert.notEqual(staged, null, label);
          writeAuthEntry(fx, provider, drift.entry(provider));
          const outcome = outcomeFor(refusal(() => fx.migration(provider).commit()).message);
          const loginAt = outcome.indexOf('/login');
          const rollbackAt = outcome.search(/\broll back\b/i);
          assert.ok(rollbackAt >= 0, `${label}: ${outcome}`);
          if (!drift.stop) {
            assert.equal(loginAt, -1, `${label}: a usable login needs no new one`);
            assert.ok(outcome.includes('repeat from [Step 1: Native turn](#step-1-native-turn)'), label);
            assert.equal(fx.migration(provider).rollback().state, 'NATIVE', label);
            assert.equal(login(provider), `${provider}-refreshed-refresh`, `${label}: Pi keeps the login the rollback relies on`);
            continue;
          }
          assert.match(outcome, /^- \*\*`[^`]+`:\*\* stop\./, label);
          assert.ok(loginAt >= 0 && loginAt < rollbackAt, `${label}: the login comes before the rollback`);
          assert.doesNotMatch(outcome, /repeat from/, `${label}: the sitting ends`);
          const early = refusal(() => fx.migration(provider).rollback());
          assert.match(early.message, /^pi-login-missing: /, label);
          assert.equal(early.exitCode, 3, label);
          assert.equal(qlbItem(provider), staged, `${label}: a rollback before the login keeps the only copy`);
          writeAuthEntry(fx, provider, nativeGrant(provider, 'relogin'));
          assert.equal(fx.migration(provider).rollback().state, 'NATIVE', label);
          assert.equal(login(provider), `${provider}-relogin-refresh`, `${label}: Pi holds the new login`);
        }
      }
    });

    it('each stage-guard refusal takes its route in the runbook, and the route is safe on the real code', async () => {
      const fresh = (): void => {
        fx.close();
        fx = createDrillFixture();
      };
      const keychainWith = (overrides: Partial<Pick<KeychainBackend, 'getSync' | 'setSync'>>): KeychainBackend =>
        Object.assign(Object.create(platformKeychain) as KeychainBackend, overrides);
      const xai = (keychain: KeychainBackend = platformKeychain) =>
        createSingleGrantMigration(fx.store, keychain, 'xai', fx.authJsonPath, fx.ownerPath, 'xai');
      const item = (service: string): string | null => {
        try {
          return platformKeychain.getSync(service, QLB_KEYCHAIN_ACCOUNT);
        } catch {
          return null;
        }
      };
      const keptCopy = async (): Promise<{ kept: string | null; stash: string }> => {
        const status = await rolledBack(true)(fx, 'xai');
        const { cleanedAt } = (status.detail as { lastRollback: { cleanedAt: number } }).lastRollback;
        return { kept: qlbItem('xai'), stash: qlbKeychainService('xai', `kept:${new Date(cleanedAt).toISOString()}`) };
      };
      const routed = (refused: { message: string; exitCode: unknown }, cause: string): void => {
        assert.equal(refused.message.slice(0, refused.message.indexOf(':')), cause, refused.message);
        assert.equal(refused.exitCode, 3, cause);
        assert.equal(refusalRoute(cause), STAGE_GUARD_ROUTES[cause], `${cause}: runbook route`);
      };
      const destination = qlbKeychainService('xai', 'default');
      const seen = new Set<string>();

      fresh();
      const foreign = JSON.stringify({ foreign: 'item' });
      platformKeychain.setSync(destination, QLB_KEYCHAIN_ACCOUNT, foreign);
      routed(refusal(() => xai().stage()), 'destination-occupied');
      assert.equal(qlbItem('xai'), foreign, 'destination-occupied keeps the item');
      assert.equal(fx.store.getMigration('pi-xai'), null, 'destination-occupied stages nothing');
      seen.add('destination-occupied');

      fresh();
      const occupied = await keptCopy();
      const other = JSON.stringify({ other: 'stash' });
      platformKeychain.setSync(occupied.stash, QLB_KEYCHAIN_ACCOUNT, other);
      routed(refusal(() => xai().stage()), 'kept-copy-stash-occupied');
      assert.equal(qlbItem('xai'), occupied.kept, 'kept-copy-stash-occupied keeps the kept copy');
      assert.equal(item(occupied.stash), other, 'kept-copy-stash-occupied keeps the stash');
      seen.add('kept-copy-stash-occupied');

      fresh();
      const torn = await keptCopy();
      const tearing = keychainWith({
        setSync: (service, account, value) => platformKeychain.setSync(service, account, service === torn.stash ? 'torn' : value),
      });
      routed(refusal(() => xai(tearing).stage()), 'kept-copy-stash-unverified');
      assert.equal(qlbItem('xai'), torn.kept, 'kept-copy-stash-unverified keeps the kept copy');
      assert.equal(xai().stage().state, 'MIRRORED', 'the one retry stages');
      assert.equal(item(torn.stash), torn.kept, 'the retry set the kept copy aside');
      seen.add('kept-copy-stash-unverified');

      fresh();
      const locked = keychainWith({
        getSync: (service, account) => {
          if (service === destination) throw new Error('keychain locked');
          return platformKeychain.getSync(service, account);
        },
      });
      routed(refusal(() => xai(locked).stage()), 'keychain-unavailable');
      assert.equal(fx.store.getMigration('pi-xai'), null, 'keychain-unavailable stages nothing');
      assert.equal(xai().stage().state, 'MIRRORED', 'the one retry stages');
      seen.add('keychain-unavailable');

      fresh();
      writeAuthEntry(fx, 'xai', undefined);
      routed(refusal(() => xai().stage()), 'pi-login-missing');
      assert.equal(fx.store.getMigration('pi-xai'), null, 'pi-login-missing stages nothing');
      assert.match(refusal(() => xai().stage()).message, /^pi-login-missing: /, 'a retry without the login refuses again');
      writeAuthEntry(fx, 'xai', nativeGrant('xai', 'relogin'));
      assert.equal(xai().stage().state, 'MIRRORED', 'after the login the retry stages');

      fresh();
      await stageAndRehearse(xai());
      const staged = qlbItem('xai');
      writeAuthEntry(fx, 'xai', PLACEHOLDER);
      routed(refusal(() => xai().rollback()), 'pi-login-missing');
      assert.equal(qlbItem('xai'), staged, 'a rollback refusal keeps the only copy');
      writeAuthEntry(fx, 'xai', nativeGrant('xai', 'relogin'));
      assert.equal(xai().rollback().state, 'NATIVE', 'after the login the retry rolls back');
      seen.add('pi-login-missing');

      assert.deepEqual([...seen].sort(), Object.keys(STAGE_GUARD_ROUTES).sort());
    });

    it('the evidence-gap count reads only this provider\'s lines after T1', () => {
      const lines = shLines(section('Step 6: Smoke')).filter((line) => line.startsWith('awk '));
      assert.equal(lines.length, 1);
      const home = mkdtempSync(join(tmpdir(), 'qlb-pi-runbook-gap-'));
      try {
        mkdirSync(join(home, '.qlb'));
        writeFileSync(join(home, '.qlb', 'auto.log'), [
          'pi:evidence-gap provider=xai at=1000',
          'pi:evidence-gap provider=kimi-coding at=3000',
          'pi:evidence-gap provider=xai at=3000',
          'pi:evidence-gap provider=xai at=4000',
          'other line provider=xai at=5000',
        ].join('\n') + '\n');
        const count = (p: string, t1: string) => spawnSync('bash', ['-c', lines[0]!], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, p, T1: t1 } }).stdout.trim();
        assert.equal(count('xai', '2000'), '2');
        assert.equal(count('xai', '4000'), '0');
        assert.equal(count('kimi-coding', '2000'), '1');
        assert.equal(count('openrouter', '0'), '0');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('the smoke check sees the gate\'s lastServedAt advance past T1', async () => {
      const lines = shLines(section('Step 6: Smoke')).filter((line) => line.startsWith('qlb pi signals '));
      assert.equal(lines.length, 1);
      for (const provider of DRILL_PROVIDERS) {
        fx.close();
        fx = createDrillFixture();
        await cutOver(fx, provider);
        const t1 = String(Date.now() - 1_000);
        const [words, check] = shellSegments(lines[0]!, { p: provider, T1: t1 }).map(command);
        assert.equal(check![0], 'jq');
        const smoke = () => jq(check!.slice(1), piSignals(fx.dbPath, words!));
        assert.deepEqual(smoke(), { status: 1, stdout: 'false\n' }, `${provider}: before the turn there is no serve`);
        const served = await gate(fx, provider);
        assert.equal(served.code, 0, served.stderr.join('\n'));
        assert.deepEqual(smoke(), { status: 0, stdout: 'true\n' }, provider);
        for (const unknown of [{ providers: [{ servedAfterSince: null }] }, { providers: [] }, {}]) {
          assert.notEqual(jq(check!.slice(1), unknown).status, 0, `an unknown result fails: ${JSON.stringify(unknown)}`);
        }
      }
    });

    it('the L4 count reads only the health_log rows written after T0', () => {
      const lines = shLines(section('L4: observation day')).filter((line) => line.startsWith('qlb pi signals '));
      assert.equal(lines.length, 1);
      const t0 = Date.now() + 60_000;
      for (const [ts, overall] of [[t0 - 1, 'PASS'], [t0, 'PASS'], [t0 + 1, 'WARN'], [t0 + 2, 'FAIL']] as const) {
        appendHealthLog(fx.dbPath, { ts, phase: 'cutover', overall, failing: [], deadSlots: [] });
      }
      const [words, check] = shellSegments(lines[0]!, { T0: String(t0) }).map(command);
      assert.equal(check![0], 'jq');
      assert.equal(jq(check!.slice(1), piSignals(fx.dbPath, words!)).stdout, '2\n');
    });
  });

  it('the doctor checks name real checks and stop on any FAIL, a missing PASS or a wrong phase', () => {
    const names = new Set(listCheckNames());
    for (const heading of ['Pre-flight checks', 'Step 8: Finish']) {
      for (const provider of DRILL_PROVIDERS) {
        const filters = doctorFilters(section(heading), { p: provider });
        assert.equal(filters.length, 1, heading);
        const filter = filters[0]!;
        assert.ok(filter.includes('-e'), `${heading}: doctor checks use jq -e`);
        for (const match of filter.join(' ').matchAll(/\.name == "([^"]+)"/g)) assert.ok(names.has(match[1]!), `${heading}: unknown check ${match[1]}`);
        const run = (report: Record<string, unknown>) => jq(filter, report).status;
        assert.equal(run(doctorReport({})), 0, `${heading} / ${provider}: a clean report passes`);
        assert.notEqual(run(doctorReport({}, [{ name: 'auto:agent', level: 'FAIL' }])), 0, `${heading}: an unrelated FAIL stops`);
        assert.notEqual(run(doctorReport({ 'cswap:processes': 'WARN' })), 0, `${heading}: cswap:processes must PASS`);
        assert.notEqual(run(doctorReport({ 'pi:extension-drift': 'absent' })), 0, `${heading}: pi:extension-drift must PASS`);
        const wrongPhase = doctorReport({});
        (wrongPhase.checks as Array<{ name: string; message: string }>)[0]!.message = 'phase=rolled-back';
        assert.notEqual(run(wrongPhase), 0, `${heading}: a phase that does not admit the gate stops`);
      }
    }
    for (const provider of ['xai', 'kimi-coding'] as const) {
      const [filter] = doctorFilters(section('Step 8: Finish'), { p: provider });
      assert.notEqual(jq(filter!, doctorReport({ [`pi:placeholder:${provider}`]: 'absent' })).status, 0, `${provider}: Finish needs its placeholder row`);
    }
    assert.ok(names.has('pi:placeholder'));
  });

  it('every path to stage re-enters at the native turn', () => {
    const stageLines = shLines(text).filter((line) => line.startsWith('qlb migrate stage '));
    assert.equal(stageLines.length, 1);
    assert.ok(section('Step 3: Stage').includes(stageLines[0]!));
    const order = ['Step 1: Native turn', 'Step 2: Drain', 'Step 3: Stage'].map((heading) => text.indexOf(`### ${heading}\n`));
    assert.ok(order[0]! >= 0);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.doesNotMatch(text, /\b(?:repeat|re-?run|run) steps? \d|\bsteps? \d(?:, \d)*(?: and \d)? again\b/i, 'a retry never jumps straight back to a numbered step');
    assert.equal((text.match(/repeat from \[Step 1: Native turn\]\(#step-1-native-turn\)/g) ?? []).length, 2, 'the expired-token and commit-drift retries');
    assert.doesNotMatch(text, /keychainDisposition|spare|old copy/i, 'a kept item is never described as safe to replace');
  });

  it('routes refusals by the cause after "qlb migrate <sub>: ", and names only causes the code throws', () => {
    const routing = text.slice(text.indexOf('What to do after a refusal'), text.indexOf('## Before the first sitting'));
    assert.match(routing, /`qlb migrate <sub>: `/);
    assert.doesNotMatch(text, /first word/);
    const causes = [...routing.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((match) => match[1]!);
    for (const expected of ['no-restore-source', 'native-entry-missing', 'native-entry-invalid', 'pi-auth-locked', 'keychain-unavailable', ...Object.keys(STAGE_GUARD_ROUTES)]) assert.ok(causes.includes(expected), expected);
    const source = ['migration.ts', 'pi-migrate.ts'].map((file) => readFileSync(join(__dirname, '..', '..', 'src', file), 'utf8')).join('\n');
    for (const cause of causes) assert.match(source, new RegExp(`(?:new Error|stageRefusal|refusalWithNext)\\(\\s*['\`]${cause}['\`:]`), `${cause} is not a cause the code throws`);
  });

  it('keeps shell commands macOS-safe and value-free', () => {
    const lines = shLines(text);
    for (const line of lines) {
      assert.doesNotMatch(line, /\\$/, `no line continuations: ${line}`);
      assert.doesNotMatch(line, /\bdate\b.*%N/, line);
      assert.doesNotMatch(line, /(^|[;&|(]\s*)ps\s/, `no ps listing: ${line}`);
      assert.doesNotMatch(line, /\bpgrep\s+-\w*[al]/, `pgrep prints PIDs only: ${line}`);
      assert.doesNotMatch(line, /\bqlb token\b/, line);
      assert.doesNotMatch(line, /\bsqlite3\b/, `QLB state is read through qlb pi signals, which resolves the configured database: ${line}`);
      if (/\bsecurity\b/.test(line)) assert.doesNotMatch(line, /\s-[wg]\b/, `never print a Keychain secret: ${line}`);
      if (/^T\d=/.test(line)) assert.match(line, /^T\d=\$\(node -p 'Date\.now\(\)'\)$/, line);
    }
  });
});
