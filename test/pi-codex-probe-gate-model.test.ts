import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  admitPiCodexProbe,
  piCodexPreSend,
  piCodexResult,
  type PiCodexGateState,
  type PiCodexProbeResult,
} from '../src/pi-codex-observation';

/*
 * Replays the cases the Lean model in proofs/pi-codex-probe-gate generates
 * (scripts/check-lean-model.sh pi-codex-probe-gate) through the shipped pure
 * gate functions, from each case's start state. A mismatch means the code and
 * the proved model disagree.
 */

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

/** `fractional` delivers a whole Retry-After `r > 0` as `r - 0.75`, as the parser can; it must still round up to `r`. */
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
