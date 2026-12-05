import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import usageProbeCommand, { runUsageProbe, type UsageProbeCommandDeps } from '../src/commands/usage-probe';
import { CODEX_USAGE_FALLBACK_URL, CODEX_USAGE_WHAM_URL, probeCodexUsage, type CodexUsageProbeDeps } from '../src/usage/openai-codex';

const ACCESS_TOKEN = 'evidence-fixture-access-token-7f3a';
const ACCOUNT_ID = 'evidence-fixture-account-9c21';
const auth = { tokens: { id_token: 'evidence-fixture-id-token', access_token: ACCESS_TOKEN, refresh_token: 'evidence-fixture-refresh', account_id: ACCOUNT_ID } };

/** Values planted in responses; none may appear in any evidence output. */
const PLANTED = {
  token: 'eyJhbGciOiJIUzI1NiJ9.planted-payload.planted-signature',
  email: 'planted.person@example.invalid',
  accountId: 'acct-planted-5d8e1b',
  userId: 'user-planted-44aa',
  freeText: 'Planted free text the probe must never echo',
  enumLike: 'planted_plan_tier',
  number: 987654321,
};

type Reply = { status: number; body: string } | 'throw';

function json(status: number, body: unknown): Reply {
  return { status, body: JSON.stringify(body) };
}

function fixtureProbe(replies: Reply[], extra: Partial<CodexUsageProbeDeps> = {}): NonNullable<UsageProbeCommandDeps['probe']> {
  return (options) => {
    let call = 0;
    return probeCodexUsage({
      ...options,
      auth,
      readRollout: async () => [],
      ...extra,
      fetchFn: async () => {
        const reply = replies[Math.min(call, replies.length - 1)];
        call += 1;
        if (reply === 'throw') throw new Error(`transport failed for ${ACCESS_TOKEN}`);
        return new Response(reply.body, { status: reply.status });
      },
    });
  };
}

async function run(args: string[], probe: UsageProbeCommandDeps['probe']): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runUsageProbe(args, { probe, write: (line) => out.push(line), error: (line) => err.push(line) });
  return { code, out, err };
}

async function evidence(replies: Reply[], extra: Partial<CodexUsageProbeDeps> = {}) {
  const result = await run(['openai-codex', '--json', '--evidence'], fixtureProbe(replies, extra));
  assert.equal(result.out.length, 1);
  assert.deepEqual(result.err, []);
  return { code: result.code, report: JSON.parse(result.out[0]) as Record<string, any>, line: result.out[0] };
}

function assertNoPlanted(text: string): void {
  for (const value of [...Object.values(PLANTED).map(String), ACCESS_TOKEN, ACCOUNT_ID]) {
    assert.equal(text.includes(value), false, `evidence output leaked ${value}`);
  }
}

const PRIMARY_UNDER_RATE_LIMITS = {
  plan_type: PLANTED.enumLike,
  email: PLANTED.email,
  rate_limits: {
    primary: { used_percent: 42, window_minutes: 300, resets_at: 1_900_000_000 },
  },
};

/** Planted secrets in values, as keys, nested in arrays, and as free text. */
const PLANTED_BODY = {
  account_id: PLANTED.accountId,
  user_id: PLANTED.userId,
  email: PLANTED.email,
  plan_type: PLANTED.enumLike,
  access_token: PLANTED.token,
  message: PLANTED.freeText,
  [PLANTED.accountId]: { [PLANTED.email]: PLANTED.token },
  [PLANTED.email]: PLANTED.number,
  rate_limits: {
    primary: { used_percent: 17, window_minutes: 10_080 },
    [PLANTED.userId]: [PLANTED.token, { email: PLANTED.email }],
  },
  additional_rate_limits: [{ limit_name: PLANTED.freeText, primary: { used_percent: 3 } }, PLANTED.number],
};

describe('usage probe --evidence (CX5)', () => {
  it('the default output is still exactly status, source and keys', async () => {
    const { code, out } = await run(['openai-codex', '--json'], fixtureProbe([json(200, { rate_limits: { primary: { used_percent: 5 } } })]));
    assert.equal(code, 0);
    assert.deepEqual(out, ['{"status":200,"source":"wham","keys":["rate_limits"]}']);
  });

  it('a nested primary under rate_limits is reported with its root and exits 0', async () => {
    const { code, report } = await evidence([json(200, PRIMARY_UNDER_RATE_LIMITS)]);
    assert.equal(code, 0);
    assert.equal(report.status, 200);
    assert.equal(report.source, 'wham');
    assert.deepEqual(report.keys, ['plan_type', 'email', 'rate_limits']);
    assert.equal(report.endpoint, 'wham');
    assert.equal(report.httpStatus, 200);
    assert.equal(report.classification, 'provider-gauge');
    assert.equal(report.fallbackAttempted, false);
    assert.deepEqual(report.parsed, { primary: true, secondary: false });
    assert.deepEqual(report.buckets, {
      primary: { root: 'rate_limits', usedPct: 42, clamped: false, resetAtPresent: true, windowMin: 300 },
      secondary: 'not parsed',
    });
    assert.deepEqual(report.attempts, [{
      endpoint: 'wham',
      httpStatus: 200,
      shape: {
        plan_type: 'string',
        email: 'string',
        rate_limits: { primary: { used_percent: 'number', window_minutes: 'number', resets_at: 'number' } },
      },
    }]);
  });

  it('a top-level primary reports the body root and a clamped percentage', async () => {
    const { code, report } = await evidence([json(200, { primary: { used_percent: 140 } })]);
    assert.equal(code, 0);
    assert.deepEqual(report.buckets.primary, { root: 'body', usedPct: 100, clamped: true, resetAtPresent: false, windowMin: null });
  });

  it('a secondary-only response reports primary false, says "not parsed" and exits 1', async () => {
    const { code, report } = await evidence([json(200, { rateLimits: { secondary: { usedPercent: 80 } } })]);
    assert.equal(code, 1);
    assert.equal(report.source, 'wham');
    assert.deepEqual(report.parsed, { primary: false, secondary: true });
    assert.equal(report.buckets.primary, 'not parsed');
    assert.equal(report.buckets.secondary.root, 'rateLimits');
  });

  it('an unrecognized WHAM body shows both attempts and the fallback that parsed', async () => {
    const { code, report } = await evidence([
      json(200, { rate_limit: { primary_window: { used_percent: 9, limit_window_seconds: 18_000 } } }),
      json(200, { limits: { primary: { used_pct: 9 } } }),
    ]);
    assert.equal(code, 0);
    assert.equal(report.source, 'codex-api');
    assert.equal(report.endpoint, 'codex-api');
    assert.equal(report.fallbackAttempted, true);
    assert.equal(report.buckets.primary.root, 'limits');
    assert.deepEqual(report.attempts, [
      { endpoint: 'wham', httpStatus: 200, shape: { rate_limit: { primary_window: { used_percent: 'number', limit_window_seconds: 'number' } } } },
      { endpoint: 'codex-api', httpStatus: 200, shape: { limits: { primary: { used_pct: 'number' } } } },
    ]);
  });

  it('a primary that only a local rollout supplies is not proof and exits 1', async () => {
    const { code, report } = await evidence([json(200, { unfamiliar: true })], {
      readRollout: async () => [{ accountId: ACCOUNT_ID, body: { rate_limits: { primary: { used_percent: 31 } } } }],
    });
    assert.equal(report.source, 'codex-rollout');
    assert.equal(code, 1);
    assert.deepEqual(report.parsed, { primary: false, secondary: false });
  });

  it('gauge numbers cannot carry an arbitrary response number into the output', async () => {
    const { code, report, line } = await evidence([json(200, { rate_limits: {
      primary: { used_percent: 12.345678901234, window_minutes: 4_155_550_123 },
      secondary: { used_percent: '7', window_minutes: 10_080 },
    } })]);
    assert.equal(code, 0);
    assert.equal(report.buckets.primary.usedPct, 12);
    assert.equal(report.buckets.primary.windowMin, 'out-of-range');
    assert.equal(report.buckets.secondary.windowMin, 10_080);
    assert.equal(line.includes('4155550123'), false);
    assert.equal(line.includes('345678'), false);
  });

  it('an object with more keys than the bound says how many were left out', async () => {
    const body: Record<string, unknown> = {};
    for (let index = 0; index < 70; index += 1) body[`unknown_${index}`] = index;
    body.rate_limits = { primary: { used_percent: 1 } };
    const { report } = await evidence([json(200, body)]);
    const shape = report.attempts[0].shape;
    assert.equal(Object.keys(shape).length, 65);
    assert.equal(shape['<more-keys>'], 7);
  });

  it('two unknown siblings get distinct placeholders in key order', async () => {
    const { report } = await evidence([json(200, { zeta_unknown: 1, rate_limits: { primary: { used_percent: 1 } }, alpha_unknown: { x: true } })]);
    assert.deepEqual(report.keys, ['<other-1>', 'rate_limits', '<other-2>']);
    assert.deepEqual(report.attempts[0].shape, {
      '<other-1>': 'number',
      rate_limits: { primary: { used_percent: 'number' } },
      '<other-2>': { '<other-1>': 'boolean' },
    });
  });

  it('arrays report their length and element shapes', async () => {
    const { report } = await evidence([json(200, { rate_limits: { primary: { used_percent: 1 } }, additional_rate_limits: [{ primary: { used_percent: 2 } }, 'x', null, 4] })]);
    assert.deepEqual(report.attempts[0].shape.additional_rate_limits, {
      array: 4,
      items: [{ primary: { used_percent: 'number' } }, 'string', 'null'],
    });
  });

  it('non-JSON, empty, HTTP error and transport failures carry no body text', async () => {
    const html = await evidence([{ status: 200, body: `<html>${PLANTED.freeText}</html>` }]);
    assert.equal(html.code, 1);
    assert.deepEqual(html.report.attempts.map((a: any) => a.shape), ['non-json', 'non-json']);
    const empty = await evidence([{ status: 200, body: '' }]);
    assert.deepEqual(empty.report.attempts[0].shape, 'empty');
    const forbidden = await evidence([json(403, { error: { message: PLANTED.freeText, code: PLANTED.enumLike } })]);
    assert.equal(forbidden.code, 1);
    assert.equal(forbidden.report.classification, 'forbidden-or-provider-ineligible');
    assert.deepEqual(forbidden.report.attempts, [{ endpoint: 'wham', httpStatus: 403, shape: { error: { message: 'string', code: 'string' } } }]);
    const down = await evidence(['throw']);
    assert.equal(down.code, 1);
    assert.equal(down.report.classification, 'transport-failure');
    assert.deepEqual(down.report.attempts, [{ endpoint: 'wham', httpStatus: null, shape: 'no-response' }]);
    assert.deepEqual(down.report.buckets, { primary: 'not parsed', secondary: 'not parsed' });
    for (const result of [html, empty, forbidden, down]) assertNoPlanted(result.line);
  });

  it('a probe that throws prints an evidence record with nothing parsed and exits 1', async () => {
    const { code, report, line } = await evidence([], { auth: undefined, authPath: join(mkdtempSync(join(tmpdir(), 'qlb-ev-')), 'missing', 'auth.json') });
    assert.equal(code, 1);
    assert.deepEqual(report.parsed, { primary: false, secondary: false });
    assert.deepEqual(report.attempts, []);
    assertNoPlanted(line);

    const thrown = await run(['openai-codex', '--json', '--evidence'], async () => { throw new Error(PLANTED.token); });
    assert.equal(thrown.code, 1);
    assert.deepEqual(JSON.parse(thrown.out[0]).buckets, { primary: 'not parsed', secondary: 'not parsed' });
    assertNoPlanted([...thrown.out, ...thrown.err].join('\n'));
  });

  it('the shape contains no value from the response and an identifier used as a key appears nowhere (JSON and text)', async () => {
    const asJson = await evidence([json(200, PLANTED_BODY)]);
    assert.equal(asJson.code, 0);
    assertNoPlanted(asJson.line);
    const text = await run(['openai-codex', '--evidence'], fixtureProbe([json(200, PLANTED_BODY)]));
    assert.equal(text.code, 0);
    assert.deepEqual(text.err, []);
    assertNoPlanted(text.out.join('\n'));
  });

  it('the text form names an unparsed primary and the verdict', async () => {
    const { code, out } = await run(['openai-codex', '--evidence'], fixtureProbe([json(200, { secondary: { used_percent: 2 } })]));
    assert.equal(code, 1);
    const text = out.join('\n');
    assert.match(text, /^primary: not parsed$/m);
    assert.match(text, /^secondary: parsed from body/m);
    assert.match(text, /^verdict: FAIL/m);
  });

  it('rejects --evidence for kimi-coding and with extra arguments without probing', async () => {
    let probes = 0;
    const probe = async () => { probes += 1; return { status: 200, source: 'wham' as const, keys: [] }; };
    for (const args of [['kimi-coding', '--json', '--evidence'], ['openai-codex', '--json', '--evidence', '--x'], ['openai-codex', '--evidence', '--json']]) {
      const { code, err } = await run(args, probe);
      assert.equal(code, 1);
      assert.equal(err.length, 1);
    }
    assert.equal(probes, 0);
  });
});

function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else files.set(path, `${statSync(path).mtimeMs}:${readFileSync(path, 'base64')}`);
    }
  };
  visit(root);
  return files;
}

describe('usage probe --evidence through the production command entry', () => {
  for (const [label, body, expected] of [
    ['with primary', PRIMARY_UNDER_RATE_LIMITS, 0],
    ['without primary', { rate_limits: { secondary: { used_percent: 1 } } }, 1],
  ] as const) {
    it(`one WHAM response ${label} exits ${expected} and the probe writes nothing`, async () => {
      const codexHome = mkdtempSync(join(tmpdir(), 'qlb-ev-codex-'));
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify(auth));
      writeFileSync(join(process.env.QLB_HOME!, 'qlb.db'), 'fixture-store-bytes');
      const before = [snapshot(codexHome), snapshot(process.env.QLB_HOME!)];
      const requests: Array<{ url: string; method: string | undefined }> = [];
      const previous = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexHome;
      const fetchMock = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(input), method: init?.method });
        return new Response(JSON.stringify(body), { status: 200 });
      });
      const out: string[] = [];
      const err: string[] = [];
      try {
        const code = await usageProbeCommand.execute!(['openai-codex', '--json', '--evidence'], {
          stdout: (line: string) => out.push(line),
          stderr: (line: string) => err.push(line),
          config: { piAuthJsonPath: join(codexHome, 'unused-pi-auth.json') },
        } as never);
        assert.equal(code, expected);
      } finally {
        fetchMock.mock.restore();
        if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
      }
      assert.deepEqual(err, []);
      assert.equal(JSON.parse(out[0]).parsed.primary, expected === 0);
      assert.deepEqual(requests.slice(0, 1), [{ url: CODEX_USAGE_WHAM_URL, method: 'GET' }]);
      assert.equal(requests.every((request) => request.method === 'GET' && [CODEX_USAGE_WHAM_URL, CODEX_USAGE_FALLBACK_URL].includes(request.url)), true);
      assert.deepEqual([snapshot(codexHome), snapshot(process.env.QLB_HOME!)], before);
      assertNoPlanted(out.join('\n'));
    });
  }
});
