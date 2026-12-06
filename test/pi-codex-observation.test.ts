import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  configuredMatchLive, configuredMatchObserved, isPiCodexReadingStale, parsePiCodexObservation, slotIdPrefix,
} from '../src/pi-codex-observation';
import { PREFIX_A, SLOT_A, SLOT_B } from '../test-support/pi-codex-fixtures';

const READING = { usedPct: 42, resetAtMs: 5_000, windowMin: 300, source: 'provider-poll', confidence: 'authoritative' };

function row(slotId: string | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, slotId, managedSlot: true, status: 'ok',
    observedAtMs: 1_000, lastAttemptAtMs: 900, retryAfterUntilMs: null, nextEligibleAtMs: 60_900,
    lastOk: slotId === null ? null : { slotId, fetchedAtMs: 950, readings: [READING] },
    ...overrides,
  };
}

const observed = (slotId: string | null) => parsePiCodexObservation(JSON.stringify(row(slotId)));

describe('parsePiCodexObservation (plan §3.3)', () => {
  it('an absent row is null and a valid row parses unchanged', () => {
    assert.equal(parsePiCodexObservation(null), null);
    assert.deepEqual(observed(SLOT_A), row(SLOT_A));
    assert.deepEqual(observed(null), row(null));
  });

  it('a malformed row degrades to unknown', () => {
    const bad: unknown[] = [
      '{not json',
      row(SLOT_A, { v: 2 }),
      row(SLOT_A, { status: 'fine' }),
      row(SLOT_A, { slotId: 7 }),
      row(SLOT_A, { observedAtMs: 'soon' }),
      row(SLOT_A, { lastAttemptAtMs: '900' }),
      row(SLOT_A, { nextEligibleAtMs: 1.5 }),
      row(SLOT_A, { managedSlot: 'yes' }),
      row(SLOT_A, { lastOk: { slotId: SLOT_A, fetchedAtMs: 950, readings: [{ ...READING, usedPct: 'x' }] } }),
      row(SLOT_A, { lastOk: { slotId: SLOT_A, fetchedAtMs: 950, readings: [{ ...READING, confidence: 'estimated' }] } }),
      row(SLOT_A, { lastOk: { slotId: null, fetchedAtMs: 950, readings: [] } }),
      [],
    ];
    for (const value of bad) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      assert.deepEqual(parsePiCodexObservation(text), { status: 'unknown' }, text);
    }
  });
});

describe('the two match functions (plan §3.3, r4 A1)', () => {
  it('configuredMatchLive compares the expected account with the live slot only', () => {
    const live = [null, SLOT_A, SLOT_B];
    assert.deepEqual(live.map((slot) => configuredMatchLive(null, slot)), ['unset', 'unset', 'unset']);
    assert.deepEqual(live.map((slot) => configuredMatchLive(SLOT_A, slot)), ['unknown', 'match', 'mismatch']);
  });

  it('configuredMatchObserved compares the expected account with the last observation', () => {
    // absent, observed A, observed B, observed with a null slot, malformed
    const observations = [null, observed(SLOT_A), observed(SLOT_B), observed(null), parsePiCodexObservation('{')];
    assert.deepEqual(observations.map((o) => configuredMatchObserved(null, o)), ['unset', 'unset', 'unset', 'unset', 'unset']);
    assert.deepEqual(observations.map((o) => configuredMatchObserved(SLOT_A, o)), ['unknown', 'match', 'mismatch', 'unknown', 'unknown']);
  });
});

describe('display helpers', () => {
  it('a reading is fresh up to five minutes old and stale after, or when from the future', () => {
    assert.equal(isPiCodexReadingStale(1_000, 1_000 + 300_000), false);
    assert.equal(isPiCodexReadingStale(1_000, 1_000 + 300_001), true);
    assert.equal(isPiCodexReadingStale(2_000, 1_000), true);
  });

  it('a slot id shows only an 8-character prefix of each part', () => {
    assert.equal(slotIdPrefix(SLOT_A), PREFIX_A);
    assert.equal(slotIdPrefix('noseparator-value'), 'nosepara…');
  });
});
