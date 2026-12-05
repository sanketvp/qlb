import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AccountSnapshot, BucketReading, Confidence } from '../src/types';
import { openStore } from '../src/store';
import { snapshotsFromStore, resolveFromSnapshots } from '../src/resolve';
import { failoverConfigKey, roundRobinConfigKey } from '../src/overrides';
import { DEFAULT_CEILING, scoreAccount } from '../src/scoring';
import type { ObservationSummary } from '../src/candidates';
import { DEFAULT_WHY_MODEL, explainWhy, formatWhyHuman } from '../src/why';

function reading(
  usedPct: number,
  confidence: Confidence = 'authoritative',
): BucketReading {
  return {
    usedPct,
    source: 'provider-poll',
    confidence,
    fetchedAt: Date.now(),
  };
}

function anthropic(
  id: string,
  buckets: Record<string, BucketReading>,
  extra?: Partial<AccountSnapshot>,
): AccountSnapshot {
  return {
    accountId: id,
    provider: 'anthropic',
    label: id,
    buckets,
    ...extra,
  };
}

describe('explainWhy', () => {
  it('picks the winner from a 3-account pool and reasons each loser', () => {
    const A = anthropic('A', { '5h': reading(70), '7d': reading(20) });
    const B = anthropic('B', { '5h': reading(40), '7d': reading(65) });
    const C = anthropic('C', { '5h': reading(100), '7d': reading(100) });

    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots: [A, B, C],
    });

    assert.equal(report.accountId, 'A');
    assert.equal(report.strategy, 'headroom');
    assert.equal(report.score, scoreAccount(A, 'claude-sonnet-5', DEFAULT_CEILING));
    assert.equal(report.score, 10);
    assert.equal(report.error, null);
    assert.equal(report.losers.length, 2);

    const byId = Object.fromEntries(report.losers.map((l) => [l.accountId, l]));
    assert.equal(byId.B.reason, 'headroom');
    assert.match(byId.B.detail, /score 9 < 10/);
    assert.equal(byId.C.reason, 'unavailable');
    assert.match(byId.C.detail, /exhausted/);
  });

  it('reads stored snapshots (no live fetch) and still names winner + losers', () => {
    const store = openStore(':memory:');
    store.upsertAccount('A', 'anthropic', 'account-A');
    store.upsertSnapshot('A', '5h', reading(70));
    store.upsertSnapshot('A', '7d', reading(20));
    store.upsertAccount('B', 'anthropic', 'account-B');
    store.upsertSnapshot('B', '5h', reading(40));
    store.upsertSnapshot('B', '7d', reading(65));
    store.upsertAccount('C', 'anthropic', 'account-C');
    store.upsertSnapshot('C', '5h', reading(100));
    store.upsertSnapshot('C', '7d', reading(100));

    const before = store.listDecisions().length;
    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots: snapshotsFromStore(store, 'anthropic'),
      store,
    });
    assert.equal(report.accountId, 'A');
    assert.equal(report.strategy, 'headroom');
    assert.equal(report.losers.length, 2);
    assert.equal(store.listDecisions().length, before, 'why must not persist a decision');
    store.close();
  });

  it('marks non-pinned accounts as pinned when a session pin wins', () => {
    const store = openStore(':memory:');
    store.upsertOverride({
      kind: 'pin',
      accountId: 'B',
      session: 'synth-why-pin',
      until: Date.now() + 60_000,
    });
    const A = anthropic('A', { '5h': reading(10), '7d': reading(10) });
    const B = anthropic('B', { '5h': reading(70), '7d': reading(70) });
    const C = anthropic('C', { '5h': reading(40), '7d': reading(40) });

    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots: [A, B, C],
      store,
      session: 'synth-why-pin',
    });

    assert.equal(report.accountId, 'B');
    assert.equal(report.strategy, 'pin');
    assert.equal(report.error, null);
    const byId = Object.fromEntries(report.losers.map((l) => [l.accountId, l]));
    assert.equal(byId.A.reason, 'pinned');
    assert.equal(byId.C.reason, 'pinned');
    store.close();
  });

  it('explains EXHAUSTED without throwing — still returns per-loser reasons', () => {
    const A = anthropic('A', { '5h': reading(100), '7d': reading(100) });
    const B = anthropic('B', { '5h': reading(100), '7d': reading(100) });
    const C = anthropic('C', { '5h': reading(100), '7d': reading(100) });

    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots: [A, B, C],
    });

    assert.equal(report.accountId, null);
    assert.equal(report.score, null);
    assert.equal(report.error, 'EXHAUSTED');
    assert.equal(report.losers.length, 3);
    for (const loser of report.losers) {
      assert.equal(loser.reason, 'unavailable');
      assert.match(loser.detail, /exhausted/);
    }
  });

  it('treats an error snapshot as unavailable', () => {
    const A = anthropic('A', { '5h': reading(20), '7d': reading(20) });
    const B = anthropic('B', { '5h': reading(40), '7d': reading(40) });
    const C = anthropic('C', {}, { error: 'auth_revoked' });

    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots: [A, B, C],
    });

    assert.equal(report.accountId, 'A');
    const c = report.losers.find((l) => l.accountId === 'C');
    assert.ok(c);
    assert.equal(c!.reason, 'unavailable');
    assert.match(c!.detail, /auth_revoked/);
  });

  it('matches resolve under drain-first and does not persist a decision', () => {
    const store = openStore(':memory:');
    store.upsertOverride({
      kind: 'drain-first',
      accountId: 'C',
      until: Date.now() + 60_000,
    });
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('B', { '5h': reading(40), '7d': reading(40) }),
      anthropic('C', { '5h': reading(70), '7d': reading(70) }),
    ];
    const before = store.listDecisions().length;
    const why = explainWhy({
      model: 'claude-sonnet-5',
      snapshots,
      store,
    });
    assert.equal(store.listDecisions().length, before, 'why must not persist a decision');
    const resolved = resolveFromSnapshots({
      model: 'claude-sonnet-5',
      snapshots,
      store,
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(why.accountId, resolved.accountId);
    assert.equal(why.accountId, 'C');
    store.close();
  });

  it('matches resolve under sticky failover and does not write failover config', () => {
    const store = openStore(':memory:');
    const key = failoverConfigKey('anthropic');
    store.setConfig(key, 'B');
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('B', { '5h': reading(40), '7d': reading(40) }),
      anthropic('C', { '5h': reading(70), '7d': reading(70) }),
    ];
    const why = explainWhy({
      model: 'claude-sonnet-5',
      strategy: 'failover',
      snapshots,
      store,
    });
    assert.equal(store.getConfig(key), 'B', 'why must not rewrite failover stickiness');
    const resolved = resolveFromSnapshots({
      model: 'claude-sonnet-5',
      strategy: 'failover',
      snapshots,
      store,
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(why.accountId, resolved.accountId);
    assert.equal(why.accountId, 'B');
    assert.equal(store.getConfig(key), 'B');
    store.close();
  });

  it('peeks failover without setConfig, then matches the subsequent resolve', () => {
    const store = openStore(':memory:');
    const key = failoverConfigKey('anthropic');
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('B', { '5h': reading(40), '7d': reading(40) }),
      anthropic('C', { '5h': reading(70), '7d': reading(70) }),
    ];
    assert.equal(store.getConfig(key), null);
    const why = explainWhy({
      model: 'claude-sonnet-5',
      strategy: 'failover',
      snapshots,
      store,
    });
    assert.equal(store.getConfig(key), null, 'why must not write failover config');
    const resolved = resolveFromSnapshots({
      model: 'claude-sonnet-5',
      strategy: 'failover',
      snapshots,
      store,
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(why.accountId, resolved.accountId);
    assert.equal(store.getConfig(key), resolved.accountId);
    store.close();
  });

  it('matches resolve under round-robin without advancing the cursor', () => {
    const store = openStore(':memory:');
    const key = roundRobinConfigKey('anthropic');
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('B', { '5h': reading(40), '7d': reading(40) }),
      anthropic('C', { '5h': reading(70), '7d': reading(70) }),
    ];
    const req = {
      model: 'claude-sonnet-5',
      strategy: 'round-robin' as const,
      snapshots,
      store,
    };

    const cursor0 = store.getConfig(key);
    const why1 = explainWhy(req);
    assert.equal(store.getConfig(key), cursor0, 'why must not advance round-robin');
    const resolved1 = resolveFromSnapshots(req);
    assert.equal(resolved1.ok, true);
    if (!resolved1.ok) return;
    assert.equal(why1.accountId, resolved1.accountId);

    const cursor1 = store.getConfig(key);
    const why2 = explainWhy(req);
    assert.equal(store.getConfig(key), cursor1, 'why must not advance round-robin');
    const resolved2 = resolveFromSnapshots(req);
    assert.equal(resolved2.ok, true);
    if (!resolved2.ok) return;
    assert.equal(why2.accountId, resolved2.accountId);
    assert.notEqual(why1.accountId, why2.accountId);
    store.close();
  });

  it('round-robin loser detail names strategy', () => {
    const store = openStore(':memory:');
    const snapshots = [
      anthropic('A', { '5h': reading(20), '7d': reading(20) }),
      anthropic('B', { '5h': reading(20), '7d': reading(20) }),
    ];
    const report = explainWhy({
      model: 'claude-sonnet-5',
      strategy: 'round-robin',
      snapshots,
      store,
    });
    const loser = report.losers[0];
    assert.ok(loser);
    assert.match(loser!.detail, /not selected by round-robin/);
    store.close();
  });

  it('failover loser detail names strategy', () => {
    const store = openStore(':memory:');
    const snapshots = [
      anthropic('A', { '5h': reading(20), '7d': reading(20) }),
      anthropic('B', { '5h': reading(20), '7d': reading(20) }),
    ];
    const report = explainWhy({
      model: 'claude-sonnet-5',
      strategy: 'failover',
      snapshots,
      store,
    });
    const loser = report.losers[0];
    assert.ok(loser);
    assert.match(loser!.detail, /not selected by failover/);
    store.close();
  });

  it('drain-first loser detail names strategy', () => {
    const store = openStore(':memory:');
    store.upsertOverride({
      kind: 'drain-first',
      accountId: 'C',
      until: Date.now() + 60_000,
    });
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('C', { '5h': reading(70), '7d': reading(70) }),
    ];
    const report = explainWhy({
      model: 'claude-sonnet-5',
      snapshots,
      store,
    });
    assert.equal(report.accountId, 'C');
    const loser = report.losers.find((l) => l.accountId === 'A');
    assert.ok(loser);
    assert.match(loser!.detail, /drain-first prefers C/);
    store.close();
  });

  it('persist:false leaves decisions count and rr cursor unchanged', () => {
    const store = openStore(':memory:');
    const key = roundRobinConfigKey('anthropic');
    const snapshots = [
      anthropic('A', { '5h': reading(10), '7d': reading(10) }),
      anthropic('B', { '5h': reading(40), '7d': reading(40) }),
    ];
    const beforeDecisions = store.listDecisions().length;
    const beforeCursor = store.getConfig(key);
    explainWhy({
      model: 'claude-sonnet-5',
      strategy: 'round-robin',
      snapshots,
      store,
    });
    assert.equal(store.listDecisions().length, beforeDecisions);
    assert.equal(store.getConfig(key), beforeCursor);
    store.close();
  });
});

const cliPath = join(__dirname, '..', 'src', 'cli.js');

function isolatedEnv(dbPath: string): NodeJS.ProcessEnv {
  const root = join(dbPath, '..');
  mkdirSync(join(root, 'migrate'), { recursive: true });
  return {
    ...process.env,
    QLB_PLUGINS_DIR: join(root, 'plugins'),
    QLB_DB_PATH: dbPath,
    QLB_ANTHROPIC_POOL_PATH: join(root, 'missing-anthropic.json'),
    QLB_PI_AUTH_JSON_PATH: join(root, 'missing-pi-auth.json'),
    QLB_CODEX_AUTH_JSON_PATH: join(root, 'missing-codex-auth.json'),
    QLB_KIMI_CREDENTIALS_FILE: join(root, 'missing-kimi.md'),
    QLB_OPENROUTER_KEYCHAIN_SERVICE: 'qlb-test-missing-openrouter',
    QLB_CONFIG_PATH: join(root, 'config.json'),
    QLB_PROXY_INFO_PATH: join(root, 'proxy.json'),
    QLB_CLAUDE_CODE_CREDENTIALS_PATH: join(root, 'cc-creds'),
    QLB_CSWAP_SEQUENCE_PATH: join(root, 'missing-sequence.json'),
    QLB_CSWAP_USAGE_PATH: join(root, 'missing-usage.json'),
  };
}

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      status: typeof e.status === 'number' ? e.status : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    };
  }
}

describe('qlb why CLI', () => {
  it('unknown --model exits 1 like resolve', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-why-'));
    const dbPath = join(dir, 'qlb.db');
    const env = isolatedEnv(dbPath);
    const why = runCli(['why', '--model', 'bogus'], env);
    assert.equal(why.status, 1);
    assert.match(why.stderr, /unknown model 'bogus'/);
    const resolve = runCli(['resolve', '--model', 'bogus'], env);
    assert.equal(resolve.status, 1);
    assert.match(resolve.stderr, /unknown model 'bogus'/);
  });

  it('omitted --model uses newest routing decision regardless of account insertion order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-why-model-'));
    const dbPath = join(dir, 'qlb.db');
    const store = openStore(dbPath);
    store.upsertAccount('B', 'openai-codex', 'B');
    store.upsertAccount('A', 'anthropic', 'A');
    store.upsertSnapshot('B', 'primary', {
      usedPct: 10,
      source: 'provider-poll',
      confidence: 'authoritative',
      fetchedAt: Date.now(),
    });
    store.upsertSnapshot('B', 'secondary', {
      usedPct: 10,
      source: 'provider-poll',
      confidence: 'authoritative',
      fetchedAt: Date.now(),
    });
    resolveFromSnapshots({
      model: 'gpt-5.4',
      snapshots: snapshotsFromStore(store),
      store,
    });
    store.close();
    const env = isolatedEnv(dbPath);
    const result = runCli(['why', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout) as { model: string; modelSource: string };
    assert.equal(body.model, 'gpt-5.4');
    assert.equal(body.modelSource, 'last routing decision');
  });

  it('uses persisted Codex readings despite an empty Codex observation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-why-codex-store-'));
    const dbPath = join(dir, 'qlb.db');
    const store = openStore(dbPath);
    store.upsertAccount('user:account', 'openai-codex', 'Codex');
    for (const bucket of ['primary', 'secondary']) {
      store.upsertSnapshot('user:account', bucket, {
        usedPct: 10,
        source: 'provider-poll',
        confidence: 'authoritative',
        fetchedAt: Date.now(),
      });
    }
    store.setConfig('observed:openai-codex', JSON.stringify({
      at: new Date().toISOString(), source: 'status', generation: 1, persisted: true, outcome: 'ok',
      accounts: [{ accountId: 'user:account', provider: 'openai-codex', label: 'Codex', buckets: {} }],
    }));
    store.close();
    const env = isolatedEnv(dbPath);
    const resolve = runCli(['resolve', '--model', 'gpt-5.4', '--json'], env);
    const why = runCli(['why', '--model', 'gpt-5.4', '--json'], env);
    assert.equal(resolve.status, 0, resolve.stderr);
    assert.equal(why.status, 0, why.stderr);
    assert.equal((JSON.parse(resolve.stdout) as { accountId: string }).accountId, 'user:account');
    assert.equal((JSON.parse(why.stdout) as { accountId: string }).accountId, 'user:account');
  });

  it('omitted --model uses an unavailable routing decision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-why-unavailable-'));
    const dbPath = join(dir, 'qlb.db');
    const store = openStore(dbPath);
    resolveFromSnapshots({
      model: 'grok-4',
      snapshots: [{
        accountId: 'xai',
        provider: 'xai',
        label: 'xAI',
        buckets: {
          tokens: { usedPct: 10, source: 'headers', confidence: 'advisory', fetchedAt: Date.now() },
          requests: { usedPct: 10, source: 'headers', confidence: 'advisory', fetchedAt: Date.now() },
        },
      }],
      store,
    });
    store.close();
    const result = runCli(['why', '--json'], isolatedEnv(dbPath));
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout) as { model: string; modelSource: string };
    assert.equal(body.model, 'grok-4');
    assert.equal(body.modelSource, 'last routing decision');
  });

  it('omitted --model with empty journal uses default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-why-default-'));
    const dbPath = join(dir, 'qlb.db');
    openStore(dbPath).close();
    const env = isolatedEnv(dbPath);
    const result = runCli(['why', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout) as { model: string; modelSource: string };
    assert.equal(body.model, DEFAULT_WHY_MODEL);
    assert.equal(body.modelSource, 'default');
  });
});

describe('formatWhyHuman unavailable observations', () => {
  function report(observations: ObservationSummary[]) {
    return formatWhyHuman({
      model: 'claude-sonnet-5',
      modelSource: 'flag',
      accountId: null,
      strategy: 'headroom',
      score: null,
      error: 'EXHAUSTED',
      reason: 'EXHAUSTED',
      losers: [],
      observations,
      hint: 'run qlb refresh --allow-probe to update',
    });
  }

  it('single-provider unavailable includes timestamp, source, generation, and refresh hint', () => {
    const text = report([
      {
        provider: 'anthropic',
        at: '2026-03-01T12:00:00.000Z',
        source: 'resolve',
        generation: 4,
        status: 'unavailable',
      },
    ]);
    assert.match(text, /2026-03-01T12:00:00\.000Z via resolve gen 4 \(unavailable\)/);
    assert.match(text, /run qlb refresh --allow-probe to update/);
  });

  it('multi-provider unavailable includes timestamp, source, and generation for each', () => {
    const text = report([
      {
        provider: 'anthropic',
        at: '2026-03-01T12:00:00.000Z',
        source: 'status',
        generation: 2,
        status: 'unavailable',
      },
      {
        provider: 'xai',
        at: '2026-03-01T13:00:00.000Z',
        source: 'refresh',
        generation: 9,
        status: 'unavailable',
      },
    ]);
    assert.match(text, /anthropic  2026-03-01T12:00:00\.000Z via status gen 2 \(unavailable\)/);
    assert.match(text, /xai  2026-03-01T13:00:00\.000Z via refresh gen 9 \(unavailable\)/);
    assert.match(text, /run qlb refresh --allow-probe to update/);
  });

  it('multi-provider malformed unavailable is not printed as never-probed', () => {
    const text = report([
      {
        provider: 'anthropic',
        at: '2026-03-01T12:00:00.000Z',
        source: 'resolve',
        generation: 1,
        status: 'ok',
      },
      {
        provider: 'xai',
        at: null,
        source: null,
        generation: null,
        status: 'unavailable',
      },
    ]);
    assert.match(text, /xai  \? via \? gen \? \(unavailable\)/);
    assert.doesNotMatch(text, /xai  never probed — store snapshots only/);
  });
});

describe('explainWhy unknown usage', () => {
  it('names the unknown window that ranked a loser after known accounts', () => {
    const U = anthropic('U', { '5h': { ...reading(0), usedPct: null }, '7d': reading(10) });
    const K = anthropic('K', { '5h': reading(90), '7d': reading(10) });
    const report = explainWhy({ model: 'claude-sonnet-5', snapshots: [U, K] });
    assert.equal(report.accountId, 'K');
    assert.deepEqual(report.losers, [{
      accountId: 'U',
      reason: 'headroom',
      detail: '5h usage unknown; ranked after accounts with known usage',
    }]);
  });

  it('compares scores when the winner is unknown too', () => {
    const U1 = anthropic('U1', { '5h': { ...reading(0), usedPct: null }, '7d': reading(50) });
    const U2 = anthropic('U2', { '5h': { ...reading(0), usedPct: null }, '7d': reading(10) });
    const report = explainWhy({ model: 'claude-sonnet-5', snapshots: [U1, U2] });
    assert.equal(report.accountId, 'U2');
    assert.equal(report.losers[0]?.detail, 'score 18 < 42');
  });
});
