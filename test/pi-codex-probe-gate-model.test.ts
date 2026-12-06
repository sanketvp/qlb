import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { observePiCodex } from '../src/pi-codex-observe';
import {
  admitPiCodexProbe,
  piCodexPreSend,
  piCodexResult,
  type PiCodexGateState,
  type PiCodexProbeResult,
} from '../src/pi-codex-observation';
import { openStoreConnection } from '../src/store';
import { ACCOUNT_A, ACCOUNT_B, SLOT_A, inFixture, piEntry, seedDb, writePiAuth, type PiCodexFixture } from '../test-support/pi-codex-fixtures';

type Variant = 'open' | 'nonAttributable' | 'expired' | 'expNull' | 'nonAttributableExpNull';
type Decision = 'send' | 'identity' | 'expired' | 'spacing' | 'retryAfter' | 'cliBackoff';
type Response =
  | { kind: 'response'; status: 'ok' | 'rejected' | 'usage-unknown' | 'discarded-account-changed'; responseAtMs: number }
  | { kind: 'response'; status: 'http-429'; retryAfterS: number | null; responseAtMs: number };
type ModelStep = {
  nowMs: number;
  variant: Variant;
  expMs: number | null;
  cliBackoffUntilS: number | null;
  decision: Decision;
  outcome: null | { kind: 'crash' } | Response;
  after: PiCodexGateState;
};
type Case = { start: PiCodexGateState; steps: ModelStep[] };

const cases = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/pi-codex-probe-gate-model-cases.json'), 'utf8')) as Case[];

function toResult(response: Response, fractional: boolean): PiCodexProbeResult {
  if (response.status !== 'http-429') return { status: response.status };
  const seconds = response.retryAfterS;
  if (seconds === null) return { status: 'http-429', retryAfterS: undefined };
  return { status: 'http-429', retryAfterS: fractional && seconds > 0 ? seconds - 0.75 : seconds };
}

function replay(entry: Case, fractional: boolean): void {
  let state: PiCodexGateState = { ...entry.start };
  entry.steps.forEach((step, index) => {
    const label = `${JSON.stringify(entry)} step ${index}${fractional ? ' with fractional Retry-After' : ''}`;
    const decision = admitPiCodexProbe(state, {
      nowMs: step.nowMs,
      attributable: step.variant !== 'nonAttributable' && step.variant !== 'nonAttributableExpNull',
      expMs: step.expMs,
      cliBackoffUntilS: step.cliBackoffUntilS,
    });
    assert.equal(decision, step.decision, label);
    if (decision === 'send') {
      assert.ok(step.outcome, label);
      state = piCodexPreSend(state, step.nowMs);
      if (step.outcome.kind === 'response') {
        state = piCodexResult(state, toResult(step.outcome, fractional), step.outcome.responseAtMs);
      }
    }
    assert.deepEqual(state, step.after, label);
  });
}

test('the committed fixture covers every gate, outcome and pre-gate variant', () => {
  const steps = cases.flatMap((entry) => entry.steps);
  assert.equal(cases.length, 598, 'every one-step trace, every all-open two-step trace, and a stride of 75 over the rest');
  assert.deepEqual(new Set(steps.map((step) => step.decision)),
    new Set(['send', 'identity', 'expired', 'spacing', 'retryAfter', 'cliBackoff']));
  assert.deepEqual(new Set(steps.map((step) => step.variant)),
    new Set(['open', 'nonAttributable', 'expired', 'expNull', 'nonAttributableExpNull']));
  assert.deepEqual(new Set(steps.flatMap((step) => {
    if (step.outcome === null) return [];
    if (step.outcome.kind === 'crash') return ['crash'];
    return [step.outcome.status === 'http-429' ? `http-429 ${step.outcome.retryAfterS}` : step.outcome.status];
  })), new Set(['crash', 'ok', 'rejected', 'usage-unknown', 'discarded-account-changed', 'http-429 null', 'http-429 0', 'http-429 120']));
  assert.ok(steps.every((step) => step.expMs === null || step.expMs % 1000 === 0), 'every expMs is a whole second');
  assert.ok(steps.every((step) => step.outcome?.kind !== 'response' || step.outcome.responseAtMs === step.nowMs + 1000),
    'each response arrives 1,000 ms after its run starts');
});

test('every Lean trace gives the same decisions and gate state in the shipped functions', () => {
  for (const entry of cases) replay(entry, false);
});

test('a fractional Retry-After rounds up to the whole seconds the model uses', () => {
  for (const entry of cases) replay(entry, true);
});

const CLOSED_STATUS: Record<Exclude<Decision, 'send'>, string> = {
  identity: 'unattributed', expired: 'pi-login-expired', spacing: 'deferred-spacing',
  retryAfter: 'deferred-retry-after', cliBackoff: 'deferred-cli-backoff',
};

function reply(response: Response, f: PiCodexFixture): { status: number; body?: unknown } {
  if (response.status === 'http-429') {
    if (response.retryAfterS === null) return { status: 429 };
    return { status: 429, body: { retry_after: response.retryAfterS === 120 ? 119.25 : response.retryAfterS } };
  }
  if (response.status === 'rejected') return { status: 401 };
  if (response.status === 'usage-unknown') return { status: 500 };
  if (response.status === 'discarded-account-changed') writePiAuth(f, piEntry(ACCOUNT_B, ACCOUNT_B));
  return { status: 200, body: { primary: { used_percent: 12, window_minutes: 300 } } };
}

async function settleOrAbandonCrash(run: Promise<unknown>, getStarted: Promise<void>, answered: boolean): Promise<void> {
  await Promise.race([run, getStarted]);
  if (answered) await run;
}

test('every Lean trace gives the same sends and persisted gate state through observePiCodex', { timeout: 300_000 }, () => inFixture(async (f) => {
  seedDb(f, [SLOT_A]);
  const db = openStoreConnection(f.dbPath);
  try {
    for (const entry of cases) {
      const start = entry.start.lastAttemptAtMs === null && entry.start.retryAfterUntilMs === null ? null : JSON.stringify({
        v: 1, slotId: SLOT_A, managedSlot: true, status: 'ok', observedAtMs: 0, nextEligibleAtMs: null, lastOk: null, ...entry.start,
      });
      db.prepare("DELETE FROM config WHERE key = 'pi.codex.observation'").run();
      if (start !== null) db.prepare("INSERT INTO config (key, value) VALUES ('pi.codex.observation', ?)").run(start);
      for (const [index, step] of entry.steps.entries()) {
        const label = `${JSON.stringify(entry)} step ${index}`;
        const attributable = step.variant !== 'nonAttributable' && step.variant !== 'nonAttributableExpNull';
        const expS = step.expMs === null ? 'no-exp' : step.expMs / 1000;
        writePiAuth(f, piEntry(ACCOUNT_A, attributable ? ACCOUNT_A : ACCOUNT_B, { expS }));
        db.prepare("DELETE FROM usage_polls WHERE provider = 'openai-codex'").run();
        if (step.cliBackoffUntilS !== null) {
          db.prepare("INSERT INTO usage_polls (provider, account_id, backoff_until) VALUES ('openai-codex', ?, ?)").run(SLOT_A, step.cliBackoffUntilS);
        }
        let nowMs = step.nowMs;
        let calls = 0;
        let markGetStarted!: () => void;
        const getStarted = new Promise<void>((resolve) => { markGetStarted = resolve; });
        const fetchFn = async (): Promise<globalThis.Response> => {
          calls += 1;
          markGetStarted();
          if (step.outcome === null || step.outcome.kind === 'crash') return new Promise<globalThis.Response>(() => {});
          nowMs = step.outcome.responseAtMs;
          const { status, body } = reply(step.outcome, f);
          return new globalThis.Response(body === undefined ? null : JSON.stringify(body), { status });
        };
        const run = observePiCodex({ piAuthJsonPath: f.piPath, dbPath: f.dbPath }, { now: () => nowMs, fetchFn });
        await settleOrAbandonCrash(run, getStarted, step.outcome?.kind === 'response');
        assert.equal(calls, step.decision === 'send' ? 1 : 0, label);
        const stored = JSON.parse((db.prepare("SELECT value FROM config WHERE key = 'pi.codex.observation'").get() as { value: string }).value) as Record<string, unknown>;
        assert.deepEqual({ lastAttemptAtMs: stored.lastAttemptAtMs, retryAfterUntilMs: stored.retryAfterUntilMs }, step.after, label);
        if (step.decision !== 'send') assert.equal(stored.status, CLOSED_STATUS[step.decision], label);
        else if (step.outcome?.kind === 'response') assert.equal(stored.status, step.outcome.status, label);
      }
    }
  } finally {
    db.close();
  }
}));
