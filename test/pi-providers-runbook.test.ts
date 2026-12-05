import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { parseArgs, prepareCommandArgv } from '../src/app';
import { runUsageProbe } from '../src/commands/usage-probe';
import { listCheckNames } from '../src/diagnostics';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { discoverCommands, resolveCommand } from '../src/registry';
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
  'qlb usage probe kimi-coding --json --source pi-auth',
];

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
      for (const words of qlbCommands(text).filter((w) => w[1] === 'pi')) {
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

    it('the destination check goes on only when the item is absent, because stage overwrites a kept item unread', async () => {
      const body = section('Destination Keychain item');
      assert.deepEqual(shLines(body), ['security find-generic-password -s "qlb:$p:default" -a qlb >/dev/null 2>&1; echo "exit $?"']);
      assert.deepEqual(statusFilters(body, {}), [], 'no journal check may turn an existing item into a go-on');
      const goOnOutcomes = body.split('\n').filter((line) => line.startsWith('- ') && /\bGo on\./.test(line));
      assert.equal(goOnOutcomes.length, 1, 'exactly one outcome goes on');
      const goesOn = (provider: DrillProvider): boolean => {
        const exit = qlbItem(provider) === null ? 44 : 0;
        return goOnOutcomes.some((line) => line.startsWith(`- \`exit ${exit}\``));
      };
      for (const provider of ['xai', 'kimi-coding'] as const) {
        fx.close();
        fx = createDrillFixture();
        await rolledBack(true)(fx, provider);
        const kept = qlbItem(provider);
        assert.equal(goesOn(provider), false, `${provider}: an item kept after a re-login is a stop`);
        // The stop is load-bearing on today's code: stage replaces the kept
        // item without reading it and clears the rollback record.
        fx.migration(provider).stage();
        assert.notEqual(qlbItem(provider), kept, `${provider}: stage overwrote the kept item`);
        assert.equal((statusJson(fx.migration(provider)).detail as Record<string, unknown>).lastRollback, undefined);

        fx.close();
        fx = createDrillFixture();
        await rolledBack(false)(fx, provider);
        assert.equal(goesOn(provider), true, `${provider}: a plain rollback deleted the item`);
      }
      for (const provider of DRILL_PROVIDERS) {
        fx.close();
        fx = createDrillFixture();
        assert.equal(goesOn(provider), true, `${provider}: never staged`);
      }
    });

    it('a commit drift rolls back only while Pi holds a login, because a pre-commit rollback deletes the staged item unread', async () => {
      const message = 'native entry changed since stage; re-run stage';
      const body = section('Step 5: Commit');
      assert.ok(body.includes(`If commit says \`${message}\``));
      const checks = shLines(body).filter((line) => line.startsWith('jq '));
      assert.equal(checks.length, 1);
      const outcomes = body.split('\n').filter((line) => line.startsWith('- '));
      const rollsBack = (line: string): boolean => /\bRoll back\b/.test(line) && !/\bDo not roll back\b/.test(line);
      assert.deepEqual(outcomes.filter(rollsBack).map((line) => line.slice(0, 9)), ['- `true`:'], 'only `true` rolls back');
      const otherwise = outcomes.filter((line) => line.startsWith('- Any other result'));
      assert.equal(otherwise.length, 1);
      const runbookBranch = (provider: OAuthProvider): string => {
        const [words] = shellSegments(checks[0]!, { p: provider }).map(command);
        assert.equal(words!.at(-1), '~/.pi/agent/auth.json');
        const result = spawnSync('jq', [...words!.slice(1, -1), fx.authJsonPath], { encoding: 'utf8' });
        const printed = result.stdout.trim();
        return outcomes.find((line) => result.status === 0 && line.startsWith(`- \`${printed}\`:`)) ?? otherwise[0]!;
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
          assert.equal(refusal(() => fx.migration(provider).commit()).message, message, label);

          const branchText = runbookBranch(provider);
          assert.equal(!rollsBack(branchText), drift.stop, `${label}: ${branchText}`);
          if (rollsBack(branchText)) fx.migration(provider).rollback();
          if (!drift.stop) {
            assert.equal(login(provider), `${provider}-refreshed-refresh`, `${label}: Pi keeps the login the rollback relies on`);
            continue;
          }
          assert.equal(qlbItem(provider), staged, `${label}: the stop leaves the staged item in place`);
          // The stop is load-bearing on today's code: a rollback here deletes
          // the only copy of the grant.
          fx.migration(provider).rollback();
          assert.equal(qlbItem(provider), null, `${label}: rollback deleted the staged item`);
          assert.ok(!(typeof login(provider) === 'string' && login(provider) !== ''), `${label}: Pi holds no login either`);
        }
      }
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

    it('the smoke query sees the gate\'s lastServedAt advance past T1', async () => {
      const lines = shLines(section('Step 6: Smoke')).filter((line) => line.startsWith('sqlite3 '));
      assert.equal(lines.length, 1);
      for (const provider of DRILL_PROVIDERS) {
        fx.close();
        fx = createDrillFixture();
        await cutOver(fx, provider);
        const t1 = String(Date.now() - 1_000);
        const [words] = shellSegments(lines[0]!, { p: provider, T1: t1 }).map(command);
        assert.deepEqual(words!.slice(0, 2), ['sqlite3', '-readonly']);
        const query = (): unknown[] => {
          const db = new DatabaseSync(fx.dbPath, { readOnly: true });
          try {
            return db.prepare(words![3]!).all().map((row) => Object.values(row)[0]);
          } finally {
            db.close();
          }
        };
        assert.deepEqual(query(), [], `${provider}: before the turn there is no row`);
        const served = await gate(fx, provider);
        assert.equal(served.code, 0, served.stderr.join('\n'));
        assert.deepEqual(query(), [1], provider);
      }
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

  it('every path to stage re-enters at the destination check', () => {
    const stageLines = shLines(text).filter((line) => line.startsWith('qlb migrate stage '));
    assert.equal(stageLines.length, 1);
    assert.ok(section('Step 3: Stage').includes(stageLines[0]!));
    const order = ['Destination Keychain item', 'Step 1: Native turn', 'Step 2: Drain', 'Step 3: Stage'].map((heading) => text.indexOf(`### ${heading}\n`));
    assert.ok(order[0]! >= 0);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.doesNotMatch(text, /\b(?:repeat|re-?run|run) steps? \d|\bsteps? \d(?:, \d)*(?: and \d)? again\b/i, 'a retry never jumps straight back to a numbered step');
    assert.equal((text.match(/repeat from the \[destination check\]\(#destination-keychain-item\)/g) ?? []).length, 2, 'the expired-token and commit-drift retries');
    assert.doesNotMatch(text, /keychainDisposition|spare|old copy/i, 'a kept item is never described as safe to replace');
  });

  it('routes refusals by the cause after "qlb migrate <sub>: ", and names only causes the code throws', () => {
    const routing = text.slice(text.indexOf('What to do after a refusal'), text.indexOf('## Before the first sitting'));
    assert.match(routing, /`qlb migrate <sub>: `/);
    assert.doesNotMatch(text, /first word/);
    const causes = [...routing.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((match) => match[1]!);
    for (const expected of ['no-restore-source', 'native-entry-missing', 'native-entry-invalid', 'pi-auth-locked', 'keychain-unavailable']) assert.ok(causes.includes(expected), expected);
    const source = ['migration.ts', 'pi-migrate.ts'].map((file) => readFileSync(join(__dirname, '..', '..', 'src', file), 'utf8')).join('\n');
    for (const cause of causes) assert.match(source, new RegExp(`new Error\\(['\`]${cause}['\`:]`), `${cause} is not a cause the code throws`);
  });

  it('keeps shell commands macOS-safe and value-free', () => {
    const lines = shLines(text);
    for (const line of lines) {
      assert.doesNotMatch(line, /\\$/, `no line continuations: ${line}`);
      assert.doesNotMatch(line, /\bdate\b.*%N/, line);
      assert.doesNotMatch(line, /(^|[;&|(]\s*)ps\s/, `no ps listing: ${line}`);
      assert.doesNotMatch(line, /\bpgrep\s+-\w*[al]/, `pgrep prints PIDs only: ${line}`);
      assert.doesNotMatch(line, /\bqlb token\b/, line);
      if (/\bsqlite3\b/.test(line)) assert.match(line, /\bsqlite3 -readonly /, line);
      if (/\bsecurity\b/.test(line)) assert.doesNotMatch(line, /\s-[wg]\b/, `never print a Keychain secret: ${line}`);
      if (/^T\d=/.test(line)) assert.match(line, /^T\d=\$\(node -p 'Date\.now\(\)'\)$/, line);
    }
  });
});
