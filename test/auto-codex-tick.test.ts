import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { AUTO_BINDINGS, runAuto, type AutoDependencies, type LiveBinding } from '../src/auto';
import { AGENT_TICK_KEY } from '../src/auto-agent-control';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import {
  codexPollGate, productionCodexTickBinding,
  type CodexTickBinding, type CodexTickBindingOptions, type CodexTickEngineDeps, type CodexTickInput, type CodexTickReport,
} from '../src/auto/openai-codex';
import { needsRefresh, readCodexAuthStableWithStat, type CodexAuthDocument } from '../src/codex-auth';
import { CODEX_SWITCH_COMMAND_ENABLED } from '../src/codex-flag';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { reconcileCodexRecovery, runDueCodexWatches, switchCodex, withCodexSwitchLocks } from '../src/codex-switch';
import { producedByCodexSwitchBinding } from '../src/codex-switch-binding';
import { defaultConfig } from '../src/config';
import { MockKeychain } from '../src/keychain';
import type { CommandContext } from '../src/registry';
import { openStore, type CodexStageEvent, type CodexStageLog, type Store } from '../src/store';
import { startCollecting } from '../test-support/child-output';

const NOW = 1_700_000_000_000;
const PROVIDER = 'openai-codex';
const A = 'a:account';
const B = 'b:account';
const stay = { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } as const;

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function login(user: string, refresh: string, expiresAt: number, lastRefresh = NOW - 60_000): CodexAuthDocument {
  return {
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }),
      access_token: jwt({ exp: Math.floor(expiresAt / 1_000), tag: refresh }),
      refresh_token: refresh,
      account_id: 'account',
    },
    last_refresh: new Date(lastRefresh).toISOString(),
  };
}

/**
 * A cutover test home with Codex slots A (live) and B, and engine deps for a real tick on the harness
 * topology: Mock Keychain, an auth.json in the home, no live process scan, and a counting refresh transport.
 */
function codexHome(options: { activeExpiresAt?: number; targetLastRefresh?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qlb-auto-codex-tick-'));
  const config = defaultConfig(root);
  mkdirSync(join(root, '.codex'), { recursive: true });
  const authPath = join(root, '.codex', 'auth.json');
  const journalDir = join(root, 'journal');
  const store = openStore(config.dbPath);
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run('cutover', NOW - 10_000_000, NOW - 9_000_000);
  const keychain = new MockKeychain();
  const a = login('a', 'auto-tick-a', options.activeExpiresAt ?? NOW + 10 * 3_600_000);
  const b = login('b', 'auto-tick-b', NOW + 10 * 3_600_000, options.targetLastRefresh);
  importActiveCodexSlot(a, { store, keychain, now: () => NOW - 10 });
  importActiveCodexSlot(b, { store, keychain, now: () => NOW - 5 });
  store.setActiveLogin(PROVIDER, A, 'import', NOW - 1);
  writeFileSync(authPath, JSON.stringify(a));
  const slots = new CodexSlots({ keychain, stashDir: join(root, 'unclaimed'), now: () => NOW });
  const posts: string[] = [];
  let clock = NOW;
  let attempts = 0;
  const engineDeps = (store: Store, overrides: Partial<CodexTickEngineDeps> = {}): CodexTickEngineDeps => ({
    store,
    authPath,
    dbPath: store.dbPath,
    journalDir,
    authLockOptions: { home: root, timeoutMs: 200, retryMinMs: 1, retryJitterMs: 1 },
    keychain,
    slots,
    list: async () => [],
    transport: async (request) => {
      posts.push(request.url);
      return { status: 200, body: JSON.stringify({ refresh_token: `auto-tick-a-${posts.length}`, access_token: login('a', 'next', NOW + 10 * 3_600_000).tokens.access_token }) };
    },
    readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }),
    cswapProcesses: () => [],
    now: () => clock,
    sleep: async () => { throw new Error('skip foreground checks'); },
    journalOwner: { pid: process.pid, lstart: 'fixture-owner' },
    attempt: `auto-tick-attempt-${++attempts}`,
    flagEnabled: true,
    buildStamp: 'build-abc',
    lifecycleId: () => 1,
    autoLog: () => {},
    ...overrides,
  });
  const ctx: Pick<CommandContext, 'env' | 'config'> = { env: { QLB_TEST_MODE: '1', HOME: root, QLB_HOME: join(root, 'qlb') }, config };
  return {
    root, config, store, db, authPath, journalDir, posts, ctx, engineDeps,
    setClock: (at: number) => { clock = at; },
    stageStart: (stage: 1 | 2 = 1) => {
      store.appendCodexStageEvent({ kind: 'stage-start', now: NOW - 1_000, lifecycleId: 1, buildStamp: 'build-abc', flagEnabled: true, stage,
        detail: stage === 2 ? { allow: [], frozenStatus: 'pass' } : { allow: [] } });
    },
    close: () => { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

type CodexHome = ReturnType<typeof codexHome>;

/** The production Codex tick binding on the harness's engine deps; `options` adds step seams. */
function harnessBinding(h: CodexHome, options: Partial<CodexTickBindingOptions> = {}): CodexTickBinding {
  return productionCodexTickBinding(h.ctx, {
    now: () => NOW, flagEnabled: true,
    makeEngineDeps: async (store) => h.engineDeps(store),
    ...options,
  });
}

/** A manual A→B switch that leaves its durable watch: publishedAt + 120 s, then until. */
async function switchToB(h: CodexHome): Promise<{ switchId: number; until: number }> {
  const result = await switchCodex(h.engineDeps(h.store), { target: B, trigger: 'manual' });
  assert.equal(result.outcome, 'ok', JSON.stringify(result));
  return h.db.prepare("SELECT switch_id AS switchId, until FROM codex_watch WHERE provider = 'openai-codex'").get() as { switchId: number; until: number };
}

/** Every Codex row and Codex config key, for before/after comparison. */
function codexState(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const all = (sql: string) => db.prepare(sql).all();
    return JSON.stringify({
      slots: all('SELECT * FROM codex_slots ORDER BY account_id'),
      watch: all('SELECT * FROM codex_watch ORDER BY switch_id'),
      verdicts: all('SELECT * FROM codex_watch_verdicts ORDER BY switch_id'),
      stage: all('SELECT * FROM codex_stage_events ORDER BY id'),
      observations: all('SELECT * FROM codex_live_observations ORDER BY id'),
      switches: all("SELECT * FROM switch_log WHERE provider = 'openai-codex' ORDER BY id"),
      lineage: all("SELECT * FROM lineage_log WHERE provider = 'openai-codex' ORDER BY id"),
      polls: all("SELECT * FROM usage_polls WHERE provider = 'openai-codex' ORDER BY account_id"),
      relogins: all("SELECT * FROM relogin_events WHERE provider = 'openai-codex' ORDER BY id"),
      active: all("SELECT * FROM active_login WHERE provider = 'openai-codex'"),
      snapshots: all("SELECT * FROM snapshots WHERE account_id LIKE '%:account' ORDER BY account_id, bucket"),
      config: all("SELECT key, value FROM config WHERE key LIKE 'codex.%' OR key LIKE 'auto.openai-codex.%' ORDER BY key"),
    });
  } finally { db.close(); }
}

/** Runs `fn` while this test holds the Codex switch and auth locks, which every Codex write path takes. */
function whileCodexLocked<T>(h: CodexHome, fn: () => Promise<T>): Promise<T> {
  return withCodexSwitchLocks({ dbPath: h.config.dbPath, authLockOptions: { home: h.root, timeoutMs: 2_000 } }, fn);
}

/** Counts usage GETs; every Codex usage probe goes through the global fetch. */
async function countingFetch<T>(fn: (calls: string[]) => Promise<T>): Promise<T> {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response('{}', { status: 503 });
  }) as typeof fetch;
  try { return await fn(calls); } finally { globalThis.fetch = original; }
}

function fakeLive(events: string[], overrides: Partial<Pick<LiveBinding, 'reconcile' | 'poll' | 'tick'>> = {}) {
  const writes: Array<[string, string]> = [];
  const binding = {
    store: { setConfig: (key: string, value: string) => { writes.push([key, value]); events.push(`heartbeat:${key}`); } },
    close: () => {},
    reconcile: overrides.reconcile ?? (async () => { events.push('anthropic:reconcile'); }),
    poll: overrides.poll ?? (async () => { events.push('anthropic:poll'); return []; }),
    tick: overrides.tick ?? (async (): Promise<AnthropicTickResult> => { events.push('anthropic:tick'); return { decision: stay }; }),
  } as unknown as LiveBinding;
  return { binding, writes };
}

function fakeCodex(events: string[], tick?: (input: CodexTickInput) => Promise<CodexTickReport>) {
  let built = 0;
  let closed = 0;
  const inputs: CodexTickInput[] = [];
  const make = (): CodexTickBinding => {
    built += 1;
    return {
      close: () => { closed += 1; },
      tick: async (input) => {
        inputs.push(input);
        events.push('codex:tick');
        return tick ? tick(input) : { scope: 'maintenance', reason: 'no-stage-start' };
      },
    };
  };
  return { make, inputs, built: () => built, closed: () => closed };
}

function term() {
  let handler: (() => void) | undefined;
  return {
    on: (_signal: string, value: () => void) => { handler = value; },
    removeListener: (_signal: string, value: () => void) => { if (handler === value) handler = undefined; },
    emit: () => handler?.(),
  };
}

const base = (events: string[], lines: string[]): AutoDependencies => ({
  assertAdmitted: () => ({ ok: true }),
  listCswapProcesses: () => [],
  now: () => 100,
  log: (line) => { lines.push(line); events.push(`log:${line}`); },
});

function event(kind: CodexStageEvent['kind'], stage: 1 | 2 | null = 1): CodexStageEvent {
  return { id: 1, kind, recordedAt: NOW, lifecycleId: 1, buildStamp: null, flagEnabled: true, stage,
    evidence: kind === 'latch-set' ? 'switch_log:1' : null, throughId: null, reason: null, detail: null };
}

describe('the Codex tick in qlb auto (CX12)', () => {
  it('AUTO_BINDINGS lists anthropic and openai-codex', () => {
    assert.deepEqual(AUTO_BINDINGS, ['anthropic', 'openai-codex']);
  });

  it('the shipped flag is off', () => {
    assert.equal(CODEX_SWITCH_COMMAND_ENABLED, false);
  });

  it('with the flag off the codex tick makes 0 POSTs, 0 auth.json writes and 0 DB writes', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const auth = readFileSync(h.authPath);
      const before = codexState(h.config.dbPath);
      for (const flag of [undefined, false]) {
        const events: string[] = [];
        const lines: string[] = [];
        const { binding, writes } = fakeLive(events);
        let built = 0;
        await whileCodexLocked(h, () => countingFetch(async (usage) => {
          await runAuto({ once: true }, {
            ...base(events, lines),
            makeLiveBinding: () => binding,
            ...(flag === undefined ? {} : { codexFlagEnabled: flag }),
            makeCodexBinding: () => { built += 1; return harnessBinding(h); },
          });
          assert.deepEqual(usage, []);
        }));
        assert.equal(built, 0);
        // Today's run, byte for byte: one Anthropic tick, one heartbeat, one log line.
        assert.deepEqual(writes, [['auto.heartbeatAt', '100']]);
        assert.deepEqual(lines, ['auto: stay(unknown)']);
      }
      assert.deepEqual(h.posts, []);
      assert.deepEqual(readFileSync(h.authPath), auth);
      assert.equal(codexState(h.config.dbPath), before);
    } finally { h.close(); }
  });

  it('the held Codex locks block a flag-on tick, so the flag-off run above took none', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const lines: string[] = [];
      await whileCodexLocked(h, () => countingFetch(() => runAuto({ once: true }, {
        ...base([], lines),
        makeLiveBinding: () => fakeLive([]).binding,
        codexFlagEnabled: true,
        makeCodexBinding: () => harnessBinding(h, { makeEngineDeps: async (store) => h.engineDeps(store, { lockTimeoutMs: 50 }) }),
      })));
      assert.deepEqual(h.posts, []);
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex(full,refresh=deferred)']);
    } finally { h.close(); }
  });

  it('qlb auto --once with the shipped flag changes no Codex row or key and takes no Codex lock', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      h.store.setConfig('codex.l40Verified', '1');
      const auth = readFileSync(h.authPath);
      const before = codexState(h.config.dbPath);
      const result = await whileCodexLocked(h, () => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'auto', '--once', '--json'], {
          env: { QLB_TEST_MODE: '1', QLB_HOME: h.root, HOME: h.root }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        return startCollecting(child).result();
      });
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /codex/i);
      assert.deepEqual(readFileSync(h.authPath), auth);
      assert.equal(codexState(h.config.dbPath), before);
    } finally { h.close(); }
  });

  it('with the flag on and no stage started the tick reconciles and closes due watches but makes 0 usage requests and 0 POSTs', async () => {
    // B's last refresh turns 8 days old between the switch and until, so a refresh would POST at until if the gate let it.
    const h = codexHome({ targetLastRefresh: NOW - 8 * 24 * 3_600_000 + 2 * 60_000 });
    try {
      const watch = await switchToB(h);
      assert.deepEqual(h.posts, []);
      assert.equal(needsRefresh(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument, watch.until + 1), true);
      h.setClock(watch.until + 1);
      const steps: string[] = [];
      const lines: string[] = [];
      await countingFetch(async (usage) => {
        await runAuto({ once: true }, {
          ...base([], lines),
          makeLiveBinding: () => fakeLive([]).binding,
          codexFlagEnabled: true,
          makeCodexBinding: () => harnessBinding(h, {
            now: () => watch.until + 1,
            steps: {
              reconcileRecovery: async (deps) => { steps.push('reconcile'); return reconcileCodexRecovery(deps); },
              runDueWatches: async (deps, now) => { steps.push('watches'); return runDueCodexWatches(deps, now); },
            },
          }),
        });
        assert.deepEqual(usage, []);
      });
      assert.deepEqual(steps, ['reconcile', 'watches']);
      assert.deepEqual(h.posts, []);
      const verdicts = h.db.prepare('SELECT switch_id AS switchId, verdict FROM codex_watch_verdicts').all();
      assert.deepEqual(verdicts.map((row) => ({ ...row })), [{ switchId: watch.switchId, verdict: 'confirmed' }]);
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex(maintenance,no-stage-start)']);
    } finally { h.close(); }
  });

  it('after a stage start the tick runs reconcile, due watches and the active poll in order after anthropic', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const events: string[] = [];
      await countingFetch(async (usage) => {
        await runAuto({ once: true }, {
          ...base(events, []),
          makeLiveBinding: () => fakeLive(events).binding,
          codexFlagEnabled: true,
          makeCodexBinding: () => harnessBinding(h, {
            steps: {
              reconcileRecovery: async (deps) => { events.push('codex:reconcile'); return reconcileCodexRecovery(deps); },
              runDueWatches: async (deps, now) => { events.push('codex:watches'); return runDueCodexWatches(deps, now); },
              refreshActive: async (deps, input) => {
                events.push('codex:refresh');
                const { refreshActiveCodexLogin } = await import('../src/codex-active');
                return refreshActiveCodexLogin(deps, input);
              },
            },
          }),
        });
        assert.ok(usage.length > 0, 'the active usage poll ran');
      });
      assert.deepEqual(events.filter((entry) => !entry.startsWith('log:')), [
        'anthropic:reconcile', 'anthropic:poll', 'anthropic:tick', 'heartbeat:auto.heartbeatAt',
        'codex:reconcile', 'codex:watches', 'codex:refresh', 'heartbeat:auto.heartbeatAt',
      ]);
      assert.equal(h.posts.length, 1);
    } finally { h.close(); }
  });

  it('the active refresh is tagged qlb-auto and refreshes an expiring active token once', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      await countingFetch(async () => runAuto({ once: true }, {
        ...base([], []),
        makeLiveBinding: () => fakeLive([]).binding,
        codexFlagEnabled: true,
        makeCodexBinding: () => harnessBinding(h),
      }));
      assert.equal(h.posts.length, 1);
      const lineage = h.db.prepare("SELECT cause, by FROM lineage_log WHERE provider = 'openai-codex' AND cause = 'post'").all();
      assert.deepEqual(lineage.map((row) => ({ ...row })), [{ cause: 'post', by: 'qlb-auto' }]);
      assert.notDeepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')).tokens.refresh_token, 'auto-tick-a');
    } finally { h.close(); }
  });

  it('a due watch closes at until and writes its verdict', async () => {
    const h = codexHome();
    try {
      h.stageStart(1);
      const watch = await switchToB(h);
      const binding = harnessBinding(h, { now: () => watch.until });
      try {
        h.setClock(watch.until);
        const report = await countingFetch(() => binding.tick({ cswapAlive: false, stopRequested: () => false }));
        assert.equal(report.scope, 'full');
      } finally { binding.close(); }
      assert.equal(h.db.prepare('SELECT 1 FROM codex_watch').get(), undefined);
      const verdict = h.db.prepare('SELECT verdict FROM codex_watch_verdicts WHERE switch_id = ?').get(watch.switchId) as { verdict: string };
      assert.equal(verdict.verdict, 'confirmed');
    } finally { h.close(); }
  });

  it('with cswap alive the codex binding runs reconcile and due watches only', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const codex = fakeCodex(events);
    await runAuto({ once: true }, {
      ...base(events, lines),
      listCswapProcesses: () => [{ pid: 1 } as never],
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
    });
    assert.deepEqual(codex.inputs.map((input) => input.cswapAlive), [true]);
    assert.deepEqual(lines, ['auto: stay(cswap-alive)', 'auto: codex(maintenance,no-stage-start)']);

    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const steps: string[] = [];
      const binding = harnessBinding(h, {
        steps: {
          reconcileRecovery: async () => { steps.push('reconcile'); return { state: 'clear' }; },
          runDueWatches: async () => { steps.push('watches'); },
          probeUsage: async () => { throw new Error('the usage poll must not run'); },
          refreshActive: async () => { throw new Error('the active refresh must not run'); },
        },
      });
      try {
        assert.deepEqual(await binding.tick({ cswapAlive: true, stopRequested: () => false }), { scope: 'maintenance', reason: 'cswap-alive' });
      } finally { binding.close(); }
      assert.deepEqual(steps, ['reconcile', 'watches']);
      assert.deepEqual(h.posts, []);
    } finally { h.close(); }
  });

  it('an unreadable stage log counts as no stage start', () => {
    const readable = (events: CodexStageEvent[]): CodexStageLog => ({ status: 'readable', events });
    assert.equal(codexPollGate(false, readable([event('stage-start')])), 'poll');
    assert.equal(codexPollGate(false, readable([event('stage-start'), event('stage-close')])), 'poll');
    assert.equal(codexPollGate(false, readable([])), 'no-stage-start');
    assert.equal(codexPollGate(false, readable([event('latch-set', null)])), 'no-stage-start');
    for (const reason of ['tables-missing', 'unreadable-row', 'initialize-required'] as const) {
      assert.equal(codexPollGate(false, { status: 'unknown', reason, events: [event('stage-start')] }), 'no-stage-start', reason);
    }
    assert.equal(codexPollGate(true, readable([event('stage-start')])), 'cswap-alive');
  });

  it('a codex tick failure does not stop the anthropic tick', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const signals = term();
    let codexTicks = 0;
    const codex = fakeCodex(events, async () => {
      codexTicks += 1;
      if (codexTicks === 1) throw new Error('codex failed sk-abcdefghijklmnopqrstuvwxyz123456');
      signals.emit();
      return { scope: 'maintenance', reason: 'no-stage-start' };
    });
    const output = await runAuto({}, {
      ...base(events, lines),
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      signals,
      setTimeout: (callback) => { callback(); return {} as ReturnType<typeof setTimeout>; },
    });
    assert.equal(output.ticks, 2);
    assert.equal(events.filter((entry) => entry === 'anthropic:tick').length, 2);
    assert.equal(lines[1]?.startsWith('auto: codex tick error: codex failed'), true, lines[1]);
    assert.equal(lines.join('\n').includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false);
    assert.equal(codex.built(), 1);
    assert.equal(codex.closed(), 1);
  });

  it('a codex binding that cannot be built is logged and the anthropic tick still runs next time', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const signals = term();
    let builds = 0;
    await runAuto({}, {
      ...base(events, lines),
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: () => {
        builds += 1;
        if (builds === 1) throw new Error('store busy');
        signals.emit();
        return fakeCodex(events).make();
      },
      signals,
      setTimeout: (callback) => { callback(); return {} as ReturnType<typeof setTimeout>; },
    });
    assert.equal(events.filter((entry) => entry === 'anthropic:tick').length, 2);
    assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex tick error: store busy', 'auto: stay(unknown)', 'auto: codex(maintenance,no-stage-start)']);
  });

  it('an anthropic tick error still runs the codex binding', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const codex = fakeCodex(events);
    await runAuto({ once: true }, {
      ...base(events, lines),
      makeLiveBinding: () => fakeLive(events, { tick: async () => { throw new Error('anthropic failed'); } }).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
    });
    assert.deepEqual(codex.inputs.map((input) => input.cswapAlive), [false]);
    assert.deepEqual(lines, ['auto: tick error: anthropic failed', 'auto: codex(maintenance,no-stage-start)']);
  });

  it('a failed C-swap check limits the codex tick to maintenance', async () => {
    const codex = fakeCodex([]);
    await runAuto({ once: true }, {
      ...base([], []),
      listCswapProcesses: () => { throw new Error('ps failed'); },
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
    });
    assert.deepEqual(codex.inputs.map((input) => input.cswapAlive), [true]);
  });

  it('an anthropic error before the C-swap check limits the codex tick to maintenance', async () => {
    const lines: string[] = [];
    const codex = fakeCodex([]);
    await runAuto({ once: true }, {
      ...base([], lines),
      assertAdmitted: () => { throw new Error('store busy'); },
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
    });
    assert.deepEqual(codex.inputs.map((input) => input.cswapAlive), [true]);
    assert.deepEqual(lines, ['auto: tick error: store busy', 'auto: codex(maintenance,no-stage-start)']);
  });

  it('a lease lost after the anthropic tick skips the codex tick', async () => {
    const events: string[] = [];
    const codex = fakeCodex(events);
    let lost: Error | undefined;
    await assert.rejects(runAuto({ once: true }, {
      ...base(events, []),
      makeLiveBinding: () => fakeLive(events, {
        tick: async () => { events.push('anthropic:tick'); lost = new Error('lease lost'); return { decision: stay }; },
      }).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      stopIf: () => lost,
    }), /lease lost/);
    assert.equal(events.includes('anthropic:tick'), true);
    assert.equal(codex.built(), 0);
    assert.deepEqual(codex.inputs, []);
  });

  it('SIGTERM during the anthropic tick skips the codex tick and ends the loop', async () => {
    const events: string[] = [];
    const signals = term();
    const codex = fakeCodex(events);
    const output = await runAuto({}, {
      ...base(events, []),
      makeLiveBinding: () => fakeLive(events, {
        tick: async () => { events.push('anthropic:tick'); signals.emit(); return { decision: stay }; },
      }).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      signals,
    });
    assert.equal(output.ticks, 1);
    assert.deepEqual(codex.inputs, []);
  });

  it('SIGTERM during the codex tick lets the step in flight finish and starts no further step', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const signals = term();
      const steps: string[] = [];
      const lines: string[] = [];
      const live = fakeLive([]);
      const output = await runAuto({}, {
        ...base([], lines),
        makeLiveBinding: () => live.binding,
        codexFlagEnabled: true,
        signals,
        makeCodexBinding: () => harnessBinding(h, {
          steps: {
            reconcileRecovery: async (deps) => {
              steps.push('reconcile:start');
              signals.emit();
              const result = await reconcileCodexRecovery(deps);
              steps.push('reconcile:end');
              return result;
            },
            runDueWatches: async () => { steps.push('watches'); },
            probeUsage: async () => { throw new Error('the usage poll must not run'); },
            refreshActive: async () => { throw new Error('the active refresh must not run'); },
          },
        }),
      });
      assert.equal(output.ticks, 1);
      assert.deepEqual(steps, ['reconcile:start', 'reconcile:end']);
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex(stopped)']);
      // Only the Anthropic tick's heartbeat: a stopped Codex tick writes none.
      assert.deepEqual(live.writes.map(([key]) => key), ['auto.heartbeatAt', AGENT_TICK_KEY]);
      assert.deepEqual(h.posts, []);
      assert.equal(existsSync(join(h.journalDir, 'switch-openai-codex.json')), false);
    } finally { h.close(); }
  });

  it('two codex ticks never run at once, and the next anthropic tick waits for the codex tick', async () => {
    const events: string[] = [];
    const signals = term();
    let running = 0;
    let most = 0;
    let codexTicks = 0;
    const codex = fakeCodex(events, async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      events.push('codex:end');
      running -= 1;
      codexTicks += 1;
      if (codexTicks === 3) signals.emit();
      return { scope: 'maintenance', reason: 'no-stage-start' };
    });
    await runAuto({}, {
      ...base(events, []),
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      signals,
      setTimeout: (callback) => { callback(); return {} as ReturnType<typeof setTimeout>; },
    });
    assert.equal(most, 1);
    assert.equal(codexTicks, 3);
    const order = events.filter((entry) => entry === 'anthropic:tick' || entry === 'codex:tick' || entry === 'codex:end');
    assert.deepEqual(order, [
      'anthropic:tick', 'codex:tick', 'codex:end',
      'anthropic:tick', 'codex:tick', 'codex:end',
      'anthropic:tick', 'codex:tick', 'codex:end',
    ]);
    assert.equal(codex.built(), 1);
  });

  it('dry-run makes 0 POSTs and 0 DB writes for codex', async () => {
    for (const flag of [true, false]) {
      const lines: string[] = [];
      const codex = fakeCodex([]);
      await runAuto({ once: true, dryRun: true }, {
        log: (line) => lines.push(line),
        codexFlagEnabled: flag,
        makeCodexBinding: codex.make,
        makeLiveBinding: () => { throw new Error('dry run must not build the live binding'); },
        makeDryBinding: () => ({ admit: () => ({ ok: true }), close: () => {}, tick: async () => ({ decision: stay }) }),
      });
      assert.equal(codex.built(), 0);
      assert.deepEqual(lines, flag ? ['auto: stay(unknown)', 'auto: codex skipped (dry-run)'] : ['auto: stay(unknown)']);
    }
  });

  it('a fault-injection run skips the codex tick', async () => {
    const codex = fakeCodex([]);
    await runAuto({ once: true, inject: { kind: 'usage-5xx', provider: 'anthropic' } as never }, {
      ...base([], []),
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
    });
    assert.equal(codex.built(), 0);
  });

  it('a stop seen during the due watches starts no usage poll and no refresh', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    let stop = false;
    const binding = harnessBinding(h, { steps: { runDueWatches: async () => { stop = true; } } });
    try {
      h.stageStart(1);
      await countingFetch(async (calls) => {
        assert.deepEqual(await binding.tick({ cswapAlive: false, stopRequested: () => stop }), { scope: 'stopped' });
        assert.deepEqual(calls, []);
      });
      assert.deepEqual(h.posts, []);
    } finally { binding.close(); h.close(); }
  });

  it('a stop seen inside the poll, before the scheduled refresh, sends no refresh', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    let stop = false;
    const binding = harnessBinding(h, {
      makeEngineDeps: async (store) => h.engineDeps(store, {
        readLive: () => { stop = true; return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }); },
      }),
      steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
    });
    try {
      h.stageStart(1);
      await countingFetch(async (calls) => {
        const report = await binding.tick({ cswapAlive: false, stopRequested: () => stop });
        assert.equal(report.scope === 'full' ? report.poll.refresh : 'not-full', undefined);
        assert.deepEqual(calls, []);
      });
      assert.equal(stop, true);
      assert.deepEqual(h.posts, []);
    } finally { binding.close(); h.close(); }
  });

  it('a stop seen during the usage probe sends no 401 refresh', async () => {
    const h = codexHome();
    let stop = false;
    const binding = harnessBinding(h, {
      steps: {
        reconcileRecovery: async () => ({ state: 'clear' }),
        runDueWatches: async () => {},
        probeUsage: async () => { stop = true; return { status: 401, source: 'unknown', keys: [] }; },
      },
    });
    try {
      h.stageStart(1);
      const report = await binding.tick({ cswapAlive: false, stopRequested: () => stop });
      assert.equal(report.scope === 'full' ? report.poll.refresh : 'not-full', undefined);
      assert.deepEqual(h.posts, []);
    } finally { binding.close(); h.close(); }
  });

  it('the production tick writes the engine lines to auto.log beside the store', async () => {
    const h = codexHome();
    try {
      h.stageStart(1);
      const binding = productionCodexTickBinding(h.ctx, {
        now: () => NOW, flagEnabled: true,
        steps: {
          reconcileRecovery: async () => ({ state: 'clear' }),
          runDueWatches: async () => {},
          probeUsage: async () => ({ status: 401, source: 'unknown', keys: [] }),
          refreshActive: async () => ({ status: 'refused', reason: 'codex-stop-latched' }),
        },
      });
      try {
        const report = await binding.tick({ cswapAlive: false, stopRequested: () => false });
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : 'not-full', { status: 'refused', reason: 'codex-stop-latched' });
      } finally { binding.close(); }
      const autoLog = readFileSync(join(dirname(h.config.dbPath), 'auto.log'), 'utf8');
      assert.match(autoLog, /^codex:poll-ended status=refused reason=codex-stop-latched$/m);
    } finally { h.close(); }
  });

  it('an engine line that cannot be written to auto.log does not fail the refresh', async () => {
    const h = codexHome();
    try {
      h.stageStart(1);
      mkdirSync(join(dirname(h.config.dbPath), 'auto.log'));
      const binding = productionCodexTickBinding(h.ctx, {
        now: () => NOW, flagEnabled: true,
        steps: {
          reconcileRecovery: async () => ({ state: 'clear' }),
          runDueWatches: async () => {},
          probeUsage: async () => ({ status: 401, source: 'unknown', keys: [] }),
          refreshActive: async (deps) => {
            deps.autoLog?.('codex:unpersisted-token provider=openai-codex');
            return { status: 'refused', reason: 'codex-stop-latched' };
          },
        },
      });
      try {
        const report = await binding.tick({ cswapAlive: false, stopRequested: () => false });
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : 'not-full', { status: 'refused', reason: 'codex-stop-latched' });
      } finally { binding.close(); }
    } finally { h.close(); }
  });

  it('a stop seen while the engine deps are built runs no step', async () => {
    const h = codexHome();
    let stop = false;
    const steps: string[] = [];
    const binding = harnessBinding(h, {
      makeEngineDeps: async (store) => { stop = true; return h.engineDeps(store); },
      steps: {
        reconcileRecovery: async (deps) => { steps.push('reconcile'); return reconcileCodexRecovery(deps); },
        runDueWatches: async () => { steps.push('watches'); },
      },
    });
    try {
      assert.deepEqual(await binding.tick({ cswapAlive: false, stopRequested: () => stop }), { scope: 'stopped' });
      assert.deepEqual(steps, []);
    } finally { binding.close(); h.close(); }
  });

  it('an anthropic tick error writes no heartbeat, even when the codex tick runs', async () => {
    const events: string[] = [];
    const live = fakeLive(events, { poll: async () => { throw new Error('anthropic poll broken'); } });
    await runAuto({ once: true }, {
      ...base(events, []),
      makeLiveBinding: () => live.binding,
      codexFlagEnabled: true,
      makeCodexBinding: fakeCodex(events).make,
    });
    assert.equal(events.includes('codex:tick'), true);
    assert.deepEqual(live.writes, []);
  });

  it('a codex binding that cannot close is logged and does not change the run result', async () => {
    const lines: string[] = [];
    let liveClosed = 0;
    const live = Object.assign(fakeLive([]).binding, { close: () => { liveClosed += 1; } });
    const output = await runAuto({ once: true }, {
      ...base([], lines),
      makeLiveBinding: () => live,
      codexFlagEnabled: true,
      makeCodexBinding: () => ({ ...fakeCodex([]).make(), close: () => { throw new Error('close failed sk-abcdefghijklmnopqrstuvwxyz123456'); } }),
    });
    assert.equal(output.ticks, 1);
    assert.equal(liveClosed, 1);
    assert.deepEqual(lines.slice(0, 2), ['auto: stay(unknown)', 'auto: codex(maintenance,no-stage-start)']);
    assert.equal(lines[2]?.startsWith('auto: codex close error: close failed'), true, lines[2]);
    assert.equal(lines.join('\n').includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false);
  });

  it('the heartbeat is written after the codex tick', async () => {
    const events: string[] = [];
    await runAuto({ once: true }, {
      ...base(events, []),
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: fakeCodex(events, async () => ({ scope: 'full', poll: { accountId: A, readings: {}, activeCredentialExpired: false, idleHoldSinceMs: null, refresh: { status: 'posted' } } })).make,
    });
    assert.deepEqual(events.filter((entry) => !entry.startsWith('anthropic:')), [
      'heartbeat:auto.heartbeatAt', 'log:auto: stay(unknown)',
      'codex:tick', 'heartbeat:auto.heartbeatAt', 'log:auto: codex(full,refresh=posted)',
    ]);
  });

  it('the production tick runs on frozen deps the switch binding built, one set per tick', async () => {
    const h = codexHome();
    try {
      const seen: unknown[] = [];
      const binding = productionCodexTickBinding(h.ctx, {
        now: () => NOW, flagEnabled: true,
        steps: {
          reconcileRecovery: async (deps) => { seen.push(deps); return { state: 'clear' }; },
          runDueWatches: async (deps) => { seen.push(deps); },
        },
      });
      try {
        await binding.tick({ cswapAlive: true, stopRequested: () => false });
        await binding.tick({ cswapAlive: true, stopRequested: () => false });
      } finally { binding.close(); }
      assert.equal(seen.length, 4);
      for (const deps of seen) {
        assert.equal(producedByCodexSwitchBinding(deps), true);
        assert.equal(Object.isFrozen(deps), true);
      }
      assert.equal(seen[0], seen[1]);
      assert.notEqual(seen[0], seen[2]);
      const [first, , second] = seen as CodexTickEngineDeps[];
      assert.notEqual(first!.attempt, second!.attempt);
      assert.equal(first!.flagEnabled, true);
      assert.equal(first!.dbPath, h.config.dbPath);
    } finally { h.close(); }
  });
});
