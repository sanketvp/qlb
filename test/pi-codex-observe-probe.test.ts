import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runCodexPiStatusCommand } from '../src/commands/codex-pi-status';
import { openStore, openStoreConnection } from '../src/store';
import { CODEX_USAGE_FALLBACK_URL, CODEX_USAGE_WHAM_URL, probeCodexUsage } from '../src/usage/openai-codex';
import {
  ACCOUNT_A, ACCOUNT_B, EMAIL, PREFIX_A, REFRESH_MARKER, SLOT_A, SLOT_B, USER, USER_2,
  accessToken, context, dumpTables, inFixture, piEntry, seedDb, writePiAuth, type PiCodexFixture,
} from '../test-support/pi-codex-fixtures';
import { recordSqliteContention } from '../test-support/sqlite-contention';

const NOW = 1_800_000_000_000;
const T = NOW / 1000;
const OBSERVATION = 'pi.codex.observation';
const WHAM_OK = { status: 200, body: { primary: { used_percent: 12, window_minutes: 300, reset_at: 1_800_003_600 } } };
const READING = { usedPct: 12, resetAtMs: 1_800_003_600_000, windowMin: 300, source: 'provider-poll', confidence: 'authoritative' };
const LANDED = 'https://chatgpt.com/backend-api/landed';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { url: string; headers: Record<string, string>; redirect: unknown };
type Script = Reply | (() => Reply | Promise<Reply>);

/** A fetch that answers each call with the next scripted reply and records it; it never touches the network. */
function scripted(...replies: Script[]) {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) }, redirect: init?.redirect });
    const next = replies[calls.length - 1];
    if (next === undefined) throw new Error('unscripted request');
    const reply = typeof next === 'function' ? await next() : next;
    const body = reply.body === undefined ? null : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(body, { status: reply.status, headers: reply.headers });
  };
  return { fetchFn, calls };
}

/** A clock the test moves; each scripted reply may advance it to stand for a slow response. */
function clock(start = NOW) {
  let at = start;
  return { now: () => at, set: (ms: number) => { at = ms; }, advance: (ms: number) => { at += ms; } };
}

function probe(f: PiCodexFixture, fetchFn: ReturnType<typeof scripted>['fetchFn'], now: number | (() => number)): Promise<number> {
  return runCodexPiStatusCommand(['--probe'], context(f), { now: typeof now === 'number' ? () => now : now, fetchFn });
}

function row(f: PiCodexFixture): Record<string, unknown> {
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const found = db.prepare('SELECT value FROM config WHERE key = ?').get(OBSERVATION) as { value: string } | undefined;
    assert.ok(found, 'no observation row');
    return JSON.parse(found.value) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

function setConfig(f: PiCodexFixture, key: string, value: unknown): void {
  const db = openStoreConnection(f.dbPath);
  try {
    db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  } finally {
    db.close();
  }
}

function seedPoll(f: PiCodexFixture, provider: string, accountId: string, backoffUntil: number | null): void {
  const db = openStoreConnection(f.dbPath);
  try {
    db.prepare('INSERT INTO usage_polls (provider, account_id, backoff_until) VALUES (?, ?, ?) ON CONFLICT(provider, account_id) DO UPDATE SET backoff_until = excluded.backoff_until')
      .run(provider, accountId, backoffUntil);
  } finally {
    db.close();
  }
}

/** A prior observation row with these gate fields and a reading for `slotId`. */
function prior(slotId: string, fields: { lastAttemptAtMs?: number | null; retryAfterUntilMs?: number | null; status?: string } = {}) {
  return {
    v: 1, slotId, managedSlot: true, status: fields.status ?? 'ok', observedAtMs: NOW - 600_000,
    lastAttemptAtMs: fields.lastAttemptAtMs ?? NOW - 600_000, retryAfterUntilMs: fields.retryAfterUntilMs ?? null,
    nextEligibleAtMs: NOW - 540_000,
    lastOk: { slotId, fetchedAtMs: NOW - 600_000, readings: [{ ...READING, usedPct: 99 }] },
  };
}

function setup(f: PiCodexFixture, pi: unknown = piEntry(ACCOUNT_A, ACCOUNT_A), slots: string[] = [SLOT_A]): void {
  writePiAuth(f, pi);
  seedDb(f, slots);
}

describe('qlb codex pi-status --probe: one send (plan §3.2, §3.4)', () => {
  it('reads WHAM with Pi\'s access token and wire account, then stores ok with the reading', () => inFixture(async (f) => {
    setup(f);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0, f.err.join('\n'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, CODEX_USAGE_WHAM_URL);
    assert.equal(calls[0]!.redirect, 'manual');
    assert.equal(calls[0]!.headers.Authorization, `Bearer ${accessToken(ACCOUNT_A)}`);
    assert.equal(calls[0]!.headers['ChatGPT-Account-Id'], ACCOUNT_A, 'the wire account, never the slot id');
    assert.deepEqual(row(f), {
      v: 1, slotId: SLOT_A, managedSlot: true, status: 'ok', observedAtMs: NOW,
      lastAttemptAtMs: NOW, retryAfterUntilMs: null, nextEligibleAtMs: NOW + 60_000,
      lastOk: { slotId: SLOT_A, fetchedAtMs: NOW, readings: [READING] },
    });
    assert.match(f.out.join('\n'), new RegExp(`^last observation: ok at ${new Date(NOW).toISOString()} for ${PREFIX_A}$`, 'm'));
  }));

  it('with no stored account id sends the token claim\'s account', () => inFixture(async (f) => {
    setup(f, piEntry(ACCOUNT_A));
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls[0]!.headers['ChatGPT-Account-Id'], ACCOUNT_A);
    assert.equal(row(f).status, 'ok');
  }));

  it('falls back to the Codex API only after a 404, 410 or unparseable WHAM answer: 2 GETs', () => inFixture(async (f) => {
    setup(f);
    const now = clock();
    for (const first of [{ status: 404 }, { status: 410 }, { status: 200, body: { unrelated: true } }]) {
      const { fetchFn, calls } = scripted(first, WHAM_OK);
      assert.equal(await probe(f, fetchFn, now.now), 0);
      assert.deepEqual(calls.map((call) => call.url), [CODEX_USAGE_WHAM_URL, CODEX_USAGE_FALLBACK_URL]);
      assert.equal(row(f).status, 'ok');
      now.advance(60_000);
    }
  }));

  it('sends nothing after a 401 or 403 and records rejected (P3)', () => inFixture(async (f) => {
    setup(f);
    const now = clock();
    const cells: Array<[Reply[], number]> = [[[{ status: 401 }], 1], [[{ status: 403 }], 1], [[{ status: 404 }, { status: 401 }], 2]];
    for (const [replies, sent] of cells) {
      const { fetchFn, calls } = scripted(...replies, WHAM_OK);
      assert.equal(await probe(f, fetchFn, now.now), 0);
      assert.equal(calls.length, sent);
      assert.equal(row(f).status, 'rejected');
      now.advance(60_000);
    }
  }));

  it('records usage-unknown for a server error or a transport failure, with no fallback', () => inFixture(async (f) => {
    setup(f);
    const now = clock();
    for (const reply of [{ status: 500 }, () => { throw new Error('connection reset'); }] as Script[]) {
      const { fetchFn, calls } = scripted(reply, WHAM_OK);
      assert.equal(await probe(f, fetchFn, now.now), 0);
      assert.equal(calls.length, 1);
      assert.equal(row(f).status, 'usage-unknown');
      now.advance(60_000);
    }
  }));
});

describe('qlb codex pi-status --probe: readings land on the right account (P2)', () => {
  type Post = 'same' | 'other' | 'gone';
  const outcomes: Array<[string, Reply, string]> = [['200', WHAM_OK, 'ok'], ['401', { status: 401 }, 'rejected'], ['429', { status: 429 }, 'http-429'], ['500', { status: 500 }, 'usage-unknown']];
  for (const [name, reply, sameStatus] of outcomes) {
    for (const post of ['same', 'other', 'gone'] as Post[]) {
      it(`${name}, then Pi ${post === 'same' ? 'still on A' : post === 'other' ? 'on B' : 'unreadable'}`, () => inFixture(async (f) => {
        setup(f, piEntry(ACCOUNT_A, ACCOUNT_A), [SLOT_A, SLOT_B]);
        setConfig(f, OBSERVATION, prior(SLOT_B));
        const { fetchFn } = scripted(() => {
          if (post === 'other') writePiAuth(f, piEntry(ACCOUNT_B, ACCOUNT_B));
          if (post === 'gone') writeFileSync(f.piPath, '{');
          return reply;
        });
        assert.equal(await probe(f, fetchFn, NOW), 0);
        const after = row(f);
        if (post === 'same') {
          assert.equal(after.status, sameStatus);
          assert.equal(after.slotId, SLOT_A);
          assert.deepEqual(after.lastOk, sameStatus === 'ok' ? { slotId: SLOT_A, fetchedAtMs: NOW, readings: [READING] } : null, 'B\'s reading is not A\'s');
        } else {
          assert.equal(after.status, 'discarded-account-changed');
          assert.equal(after.slotId, post === 'other' ? SLOT_B : null);
          assert.equal(after.managedSlot, post === 'other');
          assert.deepEqual(after.lastOk, post === 'other' ? prior(SLOT_B).lastOk : null, 'a reading for A never lands on B');
        }
        assert.equal(after.lastAttemptAtMs, NOW);
        assert.equal(after.retryAfterUntilMs, name === '429' ? NOW + 900_000 : null);
      }));
    }
  }
});

describe('qlb codex pi-status --probe: wire identity, never the Codex CLI login (P4)', () => {
  it('a stored account id that disagrees with the token sends nothing and stores no account', () => inFixture(async (f) => {
    setup(f, piEntry(ACCOUNT_A, ACCOUNT_B));
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 0);
    assert.equal(row(f).status, 'unattributed');
    assert.equal(row(f).slotId, null);
  }));

  it('probes an unmanaged account', () => inFixture(async (f) => {
    setup(f, piEntry(ACCOUNT_A, ACCOUNT_A), []);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 1);
    assert.equal(row(f).managedSlot, false);
    assert.equal(row(f).status, 'ok');
  }));

  it('never sends the Codex CLI login\'s token or account', () => inFixture(async (f) => {
    setup(f);
    const codexAuth = join(f.home, '.codex', 'auth.json');
    mkdirSync(dirname(codexAuth), { recursive: true });
    const sentinel = 'codex-cli-access-sentinel';
    writeFileSync(codexAuth, JSON.stringify({ tokens: { id_token: 'x', access_token: sentinel, refresh_token: 'y', account_id: ACCOUNT_B } }));
    const { fetchFn, calls } = scripted({ status: 404 }, { status: 404 });
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(JSON.stringify(call).includes(sentinel), false);
      assert.equal(JSON.stringify(call).includes(ACCOUNT_B), false);
    }
  }));
});

describe('qlb codex pi-status --probe: units and event times (P5)', () => {
  it('sends a token valid for 10 more minutes, and not an expired token or one without exp', () => inFixture(async (f) => {
    seedDb(f, [SLOT_A]);
    const cells: Array<[number | null, string, number]> = [[(NOW + 600_000) / 1000, 'ok', 1], [NOW / 1000, 'pi-login-expired', 0], [null, 'pi-login-expired', 0]];
    for (const [expS, status, sent] of cells) {
      writePiAuth(f, piEntry(ACCOUNT_A, ACCOUNT_A, { expS }));
      setConfig(f, OBSERVATION, prior(SLOT_A));
      const { fetchFn, calls } = scripted(WHAM_OK);
      assert.equal(await probe(f, fetchFn, NOW), 0);
      assert.equal(calls.length, sent);
      assert.equal(row(f).status, status);
    }
  }));

  it('stamps each field at its own event across a slow request', () => inFixture(async (f) => {
    setup(f);
    const now = clock();
    const { fetchFn } = scripted(() => { now.advance(30_000); return WHAM_OK; });
    assert.equal(await probe(f, fetchFn, now.now), 0);
    const after = row(f);
    assert.equal(after.lastAttemptAtMs, NOW);
    assert.equal(after.observedAtMs, NOW + 30_000);
    assert.deepEqual(after.lastOk, { slotId: SLOT_A, fetchedAtMs: NOW + 30_000, readings: [READING] });
  }));

  it('a deferred run keeps every historical field and stamps only observedAtMs', () => inFixture(async (f) => {
    setup(f);
    const before = prior(SLOT_A, { lastAttemptAtMs: NOW - 30_000, retryAfterUntilMs: NOW - 1 });
    setConfig(f, OBSERVATION, before);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(row(f), { ...before, status: 'deferred-spacing', observedAtMs: NOW, nextEligibleAtMs: NOW + 30_000 });
  }));

  const waits: Array<[string, Reply, number]> = [
    ['a Retry-After of 120 s', { status: 429, headers: { 'Retry-After': '120' } }, 120_000],
    ['an HTTP-date Retry-After', { status: 429, headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } }, 900_000],
    ['no Retry-After', { status: 429 }, 900_000],
    ['a body retry_after of 0', { status: 429, body: { retry_after: 0 } }, 60_000],
  ];
  for (const [name, reply, waitMs] of waits) {
    it(`a 429 with ${name} waits ${waitMs / 1000} s from the response, also for a fresh run`, () => inFixture(async (f) => {
      setup(f);
      const now = clock();
      const { fetchFn } = scripted(() => { now.advance(1_000); return reply; });
      assert.equal(await probe(f, fetchFn, now.now), 0);
      const responseAt = NOW + 1_000;
      assert.equal(row(f).status, 'http-429');
      assert.equal(row(f).retryAfterUntilMs, responseAt + waitMs);
      assert.equal(row(f).nextEligibleAtMs, Math.max(NOW + 60_000, responseAt + waitMs));
      const before = Math.max(responseAt + waitMs - 1_000, NOW + 60_000);
      const again = scripted(WHAM_OK);
      assert.equal(await probe(f, again.fetchFn, before), 0);
      assert.equal(again.calls.length, 0);
      assert.equal(row(f).status, 'deferred-retry-after');
      assert.equal(await probe(f, again.fetchFn, responseAt + waitMs), 0);
      assert.equal(again.calls.length, 1);
    }));
  }
});

describe('qlb codex pi-status --probe: restart and interruption (N8, §3.4 step 4)', () => {
  it('a run killed after its pre-send write still spaces the next run 60 s from that write', () => inFixture(async (f) => {
    setup(f);
    let called!: () => void;
    const sent = new Promise<void>((resolve) => { called = resolve; });
    const hung = async (): Promise<Response> => { called(); return new Promise<Response>(() => {}); };
    void runCodexPiStatusCommand(['--probe'], context(f), { now: () => NOW, fetchFn: hung });
    await sent;
    assert.equal(row(f).lastAttemptAtMs, NOW);
    const again = scripted(WHAM_OK);
    assert.equal(await probe(f, again.fetchFn, NOW + 59_999), 0);
    assert.equal(row(f).status, 'deferred-spacing');
    assert.equal(again.calls.length, 0);
    assert.equal(await probe(f, again.fetchFn, NOW + 60_000), 0);
    assert.equal(again.calls.length, 1);
  }));

  it('A then B with B in Codex CLI backoff: deferred-cli-backoff for B, and A\'s reading is not shown as B\'s', () => inFixture(async (f) => {
    setup(f, piEntry(ACCOUNT_B, ACCOUNT_B), [SLOT_A, SLOT_B]);
    setConfig(f, OBSERVATION, prior(SLOT_A));
    seedPoll(f, 'openai-codex', SLOT_B, T + 300);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 0);
    assert.equal(row(f).status, 'deferred-cli-backoff');
    assert.equal(row(f).slotId, SLOT_B);
    assert.equal(row(f).lastOk, null);
  }));

  it('with no qlb.db or an older schema it exits 1, sends nothing and creates nothing', () => inFixture(async (f) => {
    writePiAuth(f, piEntry(ACCOUNT_A, ACCOUNT_A));
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 1);
    assert.deepEqual(readdirSync(dirname(f.dbPath)), []);
    seedDb(f, [SLOT_A]);
    const db = openStoreConnection(f.dbPath);
    db.exec('PRAGMA user_version = 5');
    db.close();
    const before = dumpTables(f.dbPath);
    assert.equal(await probe(f, fetchFn, NOW), 1);
    assert.deepEqual(dumpTables(f.dbPath), before);
    assert.equal(calls.length, 0);
  }));
});

describe('qlb codex pi-status --probe: redaction (P6)', () => {
  it('no token, refresh token or email reaches stdout, stderr or any table', () => inFixture(async (f) => {
    setup(f);
    const now = clock();
    for (const reply of [WHAM_OK, { status: 401 }, { status: 429 }]) {
      const { fetchFn } = scripted(reply);
      await probe(f, fetchFn, now.now);
      now.advance(3_600_000);
    }
    const printed = [...f.out, ...f.err].join('\n');
    const stored = JSON.stringify(dumpTables(f.dbPath));
    for (const secret of [accessToken(ACCOUNT_A), 'access-marker', REFRESH_MARKER, EMAIL]) {
      assert.equal(printed.includes(secret), false, `${secret} printed`);
      assert.equal(stored.includes(secret), false, `${secret} stored`);
    }
    for (const id of [ACCOUNT_A, USER]) assert.equal(printed.includes(id), false, `${id} printed`);
  }));
});

describe('the S2 probe beside the qlb auto Codex tick (r5.1 §5)', () => {
  it('I1: --probe changes only its own observation row, whatever the answer', async () => {
    const cells: Array<[string, Reply]> = [['200', WHAM_OK], ['302', { status: 302, headers: { Location: LANDED } }], ['429', { status: 429, headers: { 'Retry-After': '120' } }], ['401', { status: 401 }]];
    for (const [name, reply] of cells) {
      await inFixture(async (f) => {
        setup(f);
        setConfig(f, 'pi.codex.expectedAccount', SLOT_A);
        seedPoll(f, 'openai-codex', SLOT_A, 1);
        const store = openStore(f.dbPath);
        store.setActiveLogin('openai-codex', SLOT_A, 'import', 1);
        store.close();
        const piBytes = readFileSync(f.piPath);
        const before = dumpTables(f.dbPath);
        const { fetchFn } = scripted(reply);
        assert.equal(await probe(f, fetchFn, NOW), 0, name);
        const after = dumpTables(f.dbPath);
        const withoutObservation = (tables: Record<string, unknown[]>) => ({
          ...tables, config: tables.config!.filter((entry) => (entry as { key: string }).key !== OBSERVATION),
        });
        assert.deepEqual(withoutObservation(after), withoutObservation(before), name);
        assert.ok(after.config!.some((entry) => (entry as { key: string }).key === OBSERVATION), name);
        assert.deepEqual(readFileSync(f.piPath), piBytes);
        assert.equal(existsSync(join(f.home, '.codex')), false);
      });
    }
  });

  it('I2: only an openai-codex backoff under Pi\'s own key defers it', () => inFixture(async (f) => {
    setup(f);
    seedPoll(f, 'anthropic', SLOT_A, T + 3_600);
    seedPoll(f, 'openai-codex', SLOT_B, T + 3_600);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.equal(calls.length, 1);
    assert.equal(row(f).status, 'ok');
  }));

  it('I3: the backoff the store records for a 429 defers Pi until it ends', () => inFixture(async (f) => {
    setup(f);
    const store = openStore(f.dbPath);
    store.recordUsagePollResult('openai-codex', SLOT_A, { attemptedAt: T, status: 'http-429', http429: true, retryAfterS: 120 });
    store.close();
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, (T + 120) * 1000 - 1), 0);
    assert.equal(row(f).status, 'deferred-cli-backoff');
    assert.equal(calls.length, 0);
    assert.equal(await probe(f, fetchFn, (T + 120) * 1000), 0);
    assert.equal(calls.length, 1);
  }));

  it('I5: a 429 seen with an account change keeps its Retry-After wait (Q1)', () => inFixture(async (f) => {
    setup(f, piEntry(ACCOUNT_A, ACCOUNT_A), [SLOT_A, SLOT_B]);
    const now = clock();
    const R = NOW + 1_000;
    const { fetchFn } = scripted(() => {
      writePiAuth(f, piEntry(ACCOUNT_B, ACCOUNT_B));
      now.set(R);
      return { status: 429, headers: { 'Retry-After': '120' } };
    });
    assert.equal(await probe(f, fetchFn, now.now), 0);
    assert.equal(row(f).status, 'discarded-account-changed');
    assert.equal(row(f).slotId, SLOT_B);
    assert.equal(row(f).retryAfterUntilMs, R + 120_000);
    const again = scripted(WHAM_OK);
    assert.equal(await probe(f, again.fetchFn, R + 61_000), 0);
    assert.equal(row(f).status, 'deferred-retry-after');
    assert.equal(again.calls.length, 0);
    assert.equal(await probe(f, again.fetchFn, R + 120_000), 0);
    assert.equal(again.calls.length, 1);
  }));

  it('I6: a busy database at the pre-send write sends nothing and exits 1; at the result write it keeps the pre-send row', { timeout: 60_000 }, () => inFixture(async (f) => {
    setup(f);
    const holder = new DatabaseSync(f.dbPath);
    const contention = recordSqliteContention();
    try {
      holder.exec('BEGIN IMMEDIATE');
      const before = dumpTables(f.dbPath);
      const first = scripted(WHAM_OK);
      assert.equal(await probe(f, first.fetchFn, NOW), 1);
      assert.equal(first.calls.length, 0);
      holder.exec('ROLLBACK');
      assert.deepEqual(dumpTables(f.dbPath), before);
      assert.ok(contention.count() > 0, 'the write met the held lock');

      const second = scripted(() => { holder.exec('BEGIN IMMEDIATE'); return WHAM_OK; });
      assert.equal(await probe(f, second.fetchFn, NOW), 1);
      assert.equal(second.calls.length, 1);
      holder.exec('ROLLBACK');
      assert.equal(row(f).lastAttemptAtMs, NOW);
      const third = scripted(WHAM_OK);
      assert.equal(await probe(f, third.fetchFn, NOW + 59_999), 0);
      assert.equal(row(f).status, 'deferred-spacing');
      assert.equal(row(f).lastAttemptAtMs, NOW);
      assert.equal(third.calls.length, 0);
      assert.equal(await probe(f, third.fetchFn, NOW + 60_000), 0);
      assert.equal(third.calls.length, 1);
    } finally {
      contention.restore();
      try { holder.exec('ROLLBACK'); } catch { /* no transaction open */ }
      holder.close();
    }
  }));

  it('I7: a fractional backoff is rounded up to whole seconds', () => inFixture(async (f) => {
    setup(f);
    seedPoll(f, 'openai-codex', SLOT_A, T + 120.25);
    const { fetchFn, calls } = scripted(WHAM_OK);
    assert.equal(await probe(f, fetchFn, (T + 121) * 1000 - 1), 0);
    assert.equal(row(f).status, 'deferred-cli-backoff');
    assert.equal(calls.length, 0);
    assert.equal(await probe(f, fetchFn, (T + 121) * 1000), 0);
    assert.equal(calls.length, 1);
  }));

  it('I8: a same-origin redirect is returned unfollowed: 1 GET, usage-unknown, the pre-send time kept', () => inFixture(async (f) => {
    setup(f);
    setConfig(f, OBSERVATION, prior(SLOT_A, { retryAfterUntilMs: NOW - 5_000 }));
    const { fetchFn, calls } = scripted({ status: 302, headers: { Location: LANDED } }, WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.deepEqual(calls.map((call) => call.url), [CODEX_USAGE_WHAM_URL]);
    assert.equal(row(f).status, 'usage-unknown');
    assert.equal(row(f).lastAttemptAtMs, NOW);
    assert.equal(row(f).retryAfterUntilMs, NOW - 5_000);
  }));

  it('I8: a WHAM 404 then a fallback 307 stops at 2 GETs', () => inFixture(async (f) => {
    setup(f);
    const { fetchFn, calls } = scripted({ status: 404 }, { status: 307, headers: { Location: LANDED } }, WHAM_OK);
    assert.equal(await probe(f, fetchFn, NOW), 0);
    assert.deepEqual(calls.map((call) => call.url), [CODEX_USAGE_WHAM_URL, CODEX_USAGE_FALLBACK_URL]);
    assert.equal(row(f).status, 'usage-unknown');
  }));

  it('I8: the Codex CLI usage probe still follows the same redirect', async () => {
    const { fetchFn, calls } = scripted({ status: 302, headers: { Location: LANDED } }, WHAM_OK);
    const auth = { tokens: { id_token: 'x', access_token: 'fixture-access', refresh_token: 'y', account_id: 'acct-fixture' } };
    const result = await probeCodexUsage({ auth, fetchFn, readRollout: async () => [] });
    assert.deepEqual(calls.map((call) => call.url), [CODEX_USAGE_WHAM_URL, LANDED]);
    assert.equal(result.source, 'wham');
  });

  it('I9: the Codex CLI backoff defers Pi only when both parts of the key match', () => inFixture(async (f) => {
    seedDb(f, [SLOT_A]);
    seedPoll(f, 'openai-codex', SLOT_A, T + 3_600);
    const cells: Array<[Record<string, unknown>, string]> = [
      [piEntry(ACCOUNT_A, ACCOUNT_A, { user: USER_2 }), 'ok'],
      [piEntry(ACCOUNT_B, ACCOUNT_B), 'ok'],
      [piEntry(ACCOUNT_A, ACCOUNT_A), 'deferred-cli-backoff'],
    ];
    for (const [pi, status] of cells) {
      writePiAuth(f, pi);
      setConfig(f, OBSERVATION, prior(SLOT_A));
      const { fetchFn } = scripted(WHAM_OK);
      assert.equal(await probe(f, fetchFn, NOW), 0);
      assert.equal(row(f).status, status, JSON.stringify(pi));
    }
  }));
});
