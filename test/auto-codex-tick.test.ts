import '../test-support/runtime-guard';
// Runs the Codex tick and the resync of every provider in-process, as a Linux build does from stage m2.
import '../test-support/linux-port-open';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { AUTO_BINDINGS, AUTO_EXIT_TIMEOUT_S, CODEX_EXIT_CUT_MS, runAuto, type AutoDependencies, type LiveBinding } from '../src/auto';
import { AGENT_TICK_KEY } from '../src/auto-agent-control';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import {
  CODEX_TICK_BUDGET_MS, codexPollGate, productionCodexTickBinding,
  type CodexTickBinding, type CodexTickBindingOptions, type CodexTickEngineDeps, type CodexTickInput, type CodexTickReport,
} from '../src/auto/openai-codex';
import { needsRefresh, readCodexAuthStableWithStat, type CodexAuthDocument } from '../src/codex-auth';
import { CODEX_REFRESH_DEADLINE_MS, CodexRefreshNotSent, codexLockPaths, sendCodexRefresh, withCodexConsumeThenSwitchLocks, withCodexSlotLocks } from '../src/codex-consume';
import { CODEX_SWITCH_COMMAND_ENABLED } from '../src/codex-flag';
import { list as listCodexSessions, PS_DEADLINE_MS, runPsDefault, sightProcess, type PsRunner } from '../src/codex-sessions';
import { reconcileCodexRecovery, runDueCodexWatches, switchCodex, withCodexSwitchLocks } from '../src/codex-switch';
import { codexSwitchBinding, producedByCodexSwitchBinding, type CodexEngineCancel } from '../src/codex-switch-binding';
import { renderAutoLaunchAgent } from '../src/commands/auto';
import { defaultConfig } from '../src/config';
import { type CodexStageEvent, type CodexStageLog } from '../src/store';
import { startCollecting } from '../test-support/child-output';
import { FileKeychain } from '../test-support/file-keychain';
import { A, B, codexHome, login, NOW, SUCCESSOR_REFRESH_TOKEN, type CodexHome } from '../test-support/codex-auto-home';

const stay = { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } as const;

/** The production Codex tick binding on the harness's engine deps; `options` adds step seams. */
function harnessBinding(h: CodexHome, options: Partial<CodexTickBindingOptions> = {}): CodexTickBinding {
  return productionCodexTickBinding(h.ctx, {
    now: () => NOW, flagEnabled: true,
    makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
    ...options,
  });
}

/** A tick's cancellation, with the controllers that abort it. `passExit` makes the exit cut due without aborting `exit`. */
function cancellation() {
  const stop = new AbortController();
  const exit = new AbortController();
  let exitPassed = false;
  const signals: CodexEngineCancel = { stop: stop.signal, exit: exit.signal, exitDue: () => exitPassed || exit.signal.aborted };
  return { signals, stop: () => stop.abort('stopping'), exit: () => exit.abort('exit'), passExit: () => { exitPassed = true; } };
}

/** A cancellation nothing aborts. */
const idle = (): CodexEngineCancel => cancellation().signals;

/** A sleep the loop asks for runs on the next turn, after any work already queued; the ask is recorded. */
function nextTurn(sleeps: number[] = []): NonNullable<AutoDependencies['setTimeout']> {
  return (callback, ms) => { sleeps.push(ms); setImmediate(callback); return {} as ReturnType<typeof setTimeout>; };
}

/** A `ps` that never answers: a script that sleeps far past any deadline. */
function hungPs(dir: string): string {
  const path = join(dir, 'ps');
  writeFileSync(path, '#!/bin/sh\nexec /bin/sleep 30\n');
  chmodSync(path, 0o755);
  return path;
}

/** A token endpoint that takes the POST and never answers; `onPost` runs when the request body has arrived. */
async function silentTokenServer(onPost: () => void = () => {}): Promise<{ url: string; posts: () => number; close: () => Promise<void> }> {
  let posts = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((request) => {
    request.resume();
    request.on('end', () => { posts += 1; onPost(); });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`,
    posts: () => posts,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A token endpoint that answers every POST at once with A's next login, issuing `SUCCESSOR_REFRESH_TOKEN`. */
async function answeringTokenServer(): Promise<{ url: string; posts: () => number; close: () => Promise<void> }> {
  let posts = 0;
  const body = JSON.stringify({ refresh_token: SUCCESSOR_REFRESH_TOKEN, access_token: login('a', 'next', NOW + 10 * 3_600_000).tokens.access_token });
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => { posts += 1; response.writeHead(200, { 'content-type': 'application/json' }).end(body); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`,
    posts: () => posts,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** A's slot as the Keychain and the store each hold it, and how many refreshes the lineage records. */
function slotState(h: CodexHome): { keychain: string; store: unknown; posts: unknown } {
  const row = (sql: string) => ({ ...(h.db.prepare(sql).get(A) as object) });
  return {
    keychain: h.slots.readSlot(A, { fresh: true }).fingerprint,
    store: row('SELECT fingerprint FROM codex_slots WHERE account_id = ?'),
    posts: row("SELECT COUNT(*) AS n FROM lineage_log WHERE provider = 'openai-codex' AND account_id = ? AND cause = 'post'"),
  };
}

/** Whether the refresh path's three locks are free now: taken at once, with no wait. */
async function refreshLocksFree(root: string, dbPath: string): Promise<boolean> {
  const paths = codexLockPaths(dbPath, A);
  if (existsSync(paths.consume) || existsSync(paths.switch) || existsSync(join(root, '.qlb', 'locks', 'codex-auth.lock'))) return false;
  return withCodexSlotLocks(dbPath, A, { home: root, timeoutMs: 200 }, () => true, { timeoutMs: 200 });
}

/** The held refresh tokens: one config row per POST whose answer was not seen. */
function spendRows(dbPath: string): unknown[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare("SELECT key FROM config WHERE key LIKE 'codex.spend.%'").all(); } finally { db.close(); }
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
        makeCodexBinding: () => harnessBinding(h, { makeEngineDeps: async (store, cancel) => h.engineDeps(store, { lockTimeoutMs: 50 }, cancel) }),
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
        'codex:reconcile', 'codex:watches', 'codex:refresh',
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
        const report = await countingFetch(() => binding.tick({ cswapAlive: false, cancel: idle() }));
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
        assert.deepEqual(await binding.tick({ cswapAlive: true, cancel: idle() }), { scope: 'maintenance', reason: 'cswap-alive' });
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
      setTimeout: nextTurn(),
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
      setTimeout: nextTurn(),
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
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex(stopped,stopping)']);
      // Only the Anthropic tick's heartbeat: the Codex tick writes none.
      assert.deepEqual(live.writes.map(([key]) => key), ['auto.heartbeatAt', AGENT_TICK_KEY]);
      assert.deepEqual(h.posts, []);
      assert.equal(existsSync(join(h.journalDir, 'switch-openai-codex.json')), false);
    } finally { h.close(); }
  });

  it('a codex tick hung on ps does not delay the anthropic passes, and no second codex tick starts while it runs', { timeout: 30_000 }, async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    const dir = mkdtempSync(join(tmpdir(), 'qlb-hung-ps-'));
    try {
      h.stageStart(1);
      const ps = hungPs(dir);
      let psStarted!: () => void;
      const inPs = new Promise<void>((resolve) => { psStarted = resolve; });
      const hung: PsRunner = (_command, args, options) => { psStarted(); return runPsDefault(ps, args, options, 3_000); };
      const events: string[] = [];
      const lines: string[] = [];
      const sleeps: number[] = [];
      const signals = term();
      const live = fakeLive(events);
      let codexTicks = 0;
      const output = await runAuto({}, {
        ...base(events, lines),
        makeLiveBinding: () => live.binding,
        codexFlagEnabled: true,
        signals,
        setTimeout: (callback, ms) => {
          sleeps.push(ms);
          if (sleeps.length === 3) signals.emit();
          // Each next pass starts only once the Codex tick is stuck in ps.
          void inPs.then(() => setImmediate(callback));
          return {} as ReturnType<typeof setTimeout>;
        },
        makeCodexBinding: () => {
          const binding = harnessBinding(h, {
            makeEngineDeps: async (store, cancel) => h.engineDeps(store, { list: () => listCodexSessions({ runPs: hung, source: 'ps' }) }, cancel),
            steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
          });
          return {
            close: () => binding.close(),
            tick: async (input) => {
              codexTicks += 1;
              try { return await binding.tick(input); } finally { events.push('codex:end'); }
            },
          };
        },
      });
      assert.equal(output.ticks, 3);
      assert.equal(codexTicks, 1);
      // All three Anthropic passes ran, each 60 s after the last, while the one Codex tick waited on ps.
      assert.deepEqual(events.filter((entry) => entry === 'anthropic:tick' || entry === 'codex:end'),
        ['anthropic:tick', 'anthropic:tick', 'anthropic:tick', 'codex:end']);
      assert.deepEqual(sleeps, [60_000, 60_000, 60_000]);
      assert.deepEqual(live.writes.map(([key]) => key), ['auto.heartbeatAt', AGENT_TICK_KEY, 'auto.heartbeatAt', AGENT_TICK_KEY, 'auto.heartbeatAt', AGENT_TICK_KEY]);
      assert.deepEqual(lines.filter((line) => line.startsWith('auto: codex')), [
        'auto: codex skipped (previous tick still running)',
        'auto: codex skipped (previous tick still running)',
        'auto: codex(full,refresh=refused)',
      ]);
      assert.deepEqual(h.posts, []);
    } finally { rmSync(dir, { recursive: true, force: true }); h.close(); }
  });

  it('a ps that never answers is killed at its deadline, and every process check reads that as unknown', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-hung-ps-'));
    try {
      const ps = hungPs(dir);
      assert.equal(PS_DEADLINE_MS, 5_000);
      const started = Date.now();
      await assert.rejects(runPsDefault(ps, [], { env: { LC_ALL: 'C', TZ: 'UTC' } }, 200));
      assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
      const hung: PsRunner = (_command, args, options) => runPsDefault(ps, args, options, 200);
      assert.deepEqual(await sightProcess(process.pid, { source: 'ps', runPs: hung }), { state: 'unknown' });
      await assert.rejects(listCodexSessions({ runPs: hung, source: 'ps' }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a codex tick past its budget starts no further step, and its refresh gives up its lock wait', { timeout: 30_000 }, async () => {
    assert.equal(CODEX_TICK_BUDGET_MS, 30_000);
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const steps: string[] = [];
      const slow = harnessBinding(h, {
        budgetMs: 50,
        steps: {
          reconcileRecovery: async () => { steps.push('reconcile'); await new Promise((resolve) => setTimeout(resolve, 200)); return { state: 'clear' }; },
          runDueWatches: async () => { steps.push('watches'); },
        },
      });
      try {
        assert.deepEqual(await slow.tick({ cswapAlive: false, cancel: idle() }), { scope: 'stopped', reason: 'budget' });
      } finally { slow.close(); }
      assert.deepEqual(steps, ['reconcile']);

      const waiting = harnessBinding(h, { budgetMs: 300, steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} } });
      try {
        const started = Date.now();
        // The consume lock's own wait is 10 s; the budget ends it first.
        const report = await withCodexConsumeThenSwitchLocks(h.config.dbPath, A, () => waiting.tick({ cswapAlive: false, cancel: idle() }));
        assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'deferred', reason: 'stopping' });
      } finally { waiting.close(); }
      assert.deepEqual(h.posts, []);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('a stop while the refresh waits for its locks takes none of them once they free up, and sends no POST', { timeout: 30_000 }, async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const cancel = cancellation();
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, { hooks: { afterCheck: () => { setTimeout(cancel.stop, 100); } } }, signals),
        steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
      });
      try {
        let locked!: () => void;
        const ready = new Promise<void>((resolve) => { locked = resolve; });
        // Held for 300 ms: past the stop, then free for the waiter to take.
        const held = withCodexConsumeThenSwitchLocks(h.config.dbPath, A, async () => { locked(); await new Promise((resolve) => setTimeout(resolve, 300)); });
        await ready;
        const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
        await held;
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'deferred', reason: 'stopping' });
      } finally { binding.close(); }
      assert.deepEqual(h.posts, []);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('a stop seen once the refresh holds its locks releases them and sends no POST', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const cancel = cancellation();
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, { hooks: { afterLock: () => { cancel.stop(); } } }, signals),
        steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
      });
      try {
        const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'deferred', reason: 'stopping' });
      } finally { binding.close(); }
      assert.deepEqual(h.posts, []);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('a stop seen just before the POST sends none and releases the spend', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const cancel = cancellation();
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, { hooks: { afterObserve: () => { cancel.stop(); } } }, signals),
        steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
      });
      try {
        const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'transient' });
      } finally { binding.close(); }
      assert.deepEqual(h.posts, []);
      assert.deepEqual(spendRows(h.config.dbPath), []);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('the exit cut ends a POST in flight: the locks are released and the spend stays held', { timeout: 30_000 }, async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    const cancel = cancellation();
    const server = await silentTokenServer(() => { cancel.stop(); setTimeout(cancel.exit, 50); });
    try {
      h.stageStart(1);
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, {
          transport: (request) => sendCodexRefresh({ ...request, url: server.url }, CODEX_REFRESH_DEADLINE_MS, signals.exit),
        }, signals),
        steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
      });
      try {
        const started = Date.now();
        const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
        assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'refused', reason: 'spend-held' });
      } finally { binding.close(); }
      assert.equal(server.posts(), 1);
      assert.equal(spendRows(h.config.dbPath).length, 1);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { await server.close(); h.close(); }
  });

  it('the production binding aborts its lock waits on stop and cuts the refresh POST on exit', { timeout: 30_000 }, async () => {
    const h = codexHome();
    const cancel = cancellation();
    const server = await silentTokenServer(() => cancel.exit());
    try {
      const binding = codexSwitchBinding(h.ctx, { enabled: true, now: () => NOW, ownStartTime: async () => 'fixture-owner' });
      const deps = await binding.switchDeps(h.store, cancel.signals);
      assert.equal(deps.stop, cancel.signals.stop);
      assert.equal(deps.exitDue, cancel.signals.exitDue);
      assert.equal(deps.authLockOptions?.signal, cancel.signals.stop);
      const started = Date.now();
      await assert.rejects(deps.transport({ method: 'POST', url: server.url, headers: {}, body: '' }),
        (error) => !(error instanceof CodexRefreshNotSent));
      assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
      assert.equal(server.posts(), 1);
      const plain = await binding.switchDeps(h.store);
      assert.equal(plain.stop, undefined);
      assert.equal(plain.exitDue, undefined);
      assert.equal(plain.transport, sendCodexRefresh);
    } finally { await server.close(); h.close(); }
  });

  it('SIGTERM aborts the codex tick stop at once and its exit cut after the cut delay', { timeout: 30_000 }, async () => {
    assert.equal(AUTO_EXIT_TIMEOUT_S, 60);
    assert.equal(CODEX_EXIT_CUT_MS, 45_000);
    assert.match(renderAutoLaunchAgent('/node', '/home', '/cli.js'), new RegExp(`<key>ExitTimeOut</key>\\s*<integer>${AUTO_EXIT_TIMEOUT_S}</integer>`));
    const signals = term();
    const seen: { stop?: boolean; exit?: boolean; exitDue?: boolean; dueAfterMs?: number; exitAfterMs?: number } = {};
    const codex = fakeCodex([], async (input) => {
      const started = Date.now();
      signals.emit();
      seen.stop = input.cancel.stop.aborted;
      seen.exit = input.cancel.exit.aborted;
      seen.exitDue = input.cancel.exitDue();
      // By the clock, while nothing lets the cut's timer run: a synchronous step cannot see `exit` abort.
      while (!input.cancel.exitDue() && Date.now() - started < 2_000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      seen.dueAfterMs = Date.now() - started;
      assert.equal(input.cancel.exit.aborted, false);
      await new Promise((resolve) => input.cancel.exit.addEventListener('abort', resolve));
      seen.exitAfterMs = Date.now() - started;
      return { scope: 'stopped', reason: 'stopping' };
    });
    await runAuto({}, {
      ...base([], []),
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      signals,
      codexExitAfterMs: 200,
    });
    assert.equal(seen.stop, true);
    assert.equal(seen.exit, false);
    assert.equal(seen.exitDue, false);
    assert.ok((seen.dueAfterMs ?? 0) >= 190 && (seen.dueAfterMs ?? 0) < 2_000, `exit cut due after ${seen.dueAfterMs} ms`);
    assert.ok((seen.exitAfterMs ?? 0) >= 190, `exit cut after ${seen.exitAfterMs} ms`);
  });

  it('a lease lost during the codex tick aborts its stop', { timeout: 30_000 }, async () => {
    let lose!: (error: Error) => void;
    const stopWhen = new Promise<Error>((resolve) => { lose = resolve; });
    let stopped = false;
    const codex = fakeCodex([], async (input) => {
      lose(new Error('lease lost'));
      await new Promise((resolve) => input.cancel.stop.addEventListener('abort', resolve));
      stopped = true;
      return { scope: 'stopped', reason: 'stopping' };
    });
    await assert.rejects(runAuto({}, {
      ...base([], []),
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      stopWhen,
      codexExitAfterMs: 50,
    }), /lease lost/);
    assert.equal(stopped, true);
  });

  it('a run that ends while a codex tick is in flight stops it, and a SIGTERM during that wait still arms the exit cut', { timeout: 30_000 }, async () => {
    const signals = term();
    let passes = 0;
    let cut = false;
    const codex = fakeCodex([], async (input) => {
      await new Promise((resolve) => input.cancel.stop.addEventListener('abort', resolve));
      signals.emit();
      await new Promise((resolve) => input.cancel.exit.addEventListener('abort', resolve));
      cut = true;
      return { scope: 'stopped', reason: 'stopping' };
    });
    await assert.rejects(runAuto({}, {
      ...base([], []),
      // The second pass is refused, so the loop ends with the first pass's Codex tick still running.
      assertAdmitted: () => (++passes === 1 ? { ok: true } : { ok: false, code: 'phase=rollback' }),
      makeLiveBinding: () => fakeLive([]).binding,
      codexFlagEnabled: true,
      makeCodexBinding: codex.make,
      signals,
      setTimeout: nextTurn(),
      codexExitAfterMs: 50,
    }), /auto refused: phase=rollback/);
    assert.equal(cut, true);
    assert.equal(codex.closed(), 1);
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
    const cancel = cancellation();
    const binding = harnessBinding(h, { steps: { runDueWatches: async () => { cancel.stop(); } } });
    try {
      h.stageStart(1);
      await countingFetch(async (calls) => {
        assert.deepEqual(await binding.tick({ cswapAlive: false, cancel: cancel.signals }), { scope: 'stopped', reason: 'stopping' });
        assert.deepEqual(calls, []);
      });
      assert.deepEqual(h.posts, []);
    } finally { binding.close(); h.close(); }
  });

  it('a stop seen inside the poll, before the scheduled refresh, sends no refresh', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    const cancel = cancellation();
    const binding = harnessBinding(h, {
      makeEngineDeps: async (store, signals) => h.engineDeps(store, {
        readLive: () => { cancel.stop(); return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }); },
      }, signals),
      steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
    });
    try {
      h.stageStart(1);
      await countingFetch(async (calls) => {
        const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
        assert.equal(report.scope === 'full' ? report.poll.refresh : 'not-full', undefined);
        assert.deepEqual(calls, []);
      });
      assert.equal(cancel.signals.stop.aborted, true);
      assert.deepEqual(h.posts, []);
    } finally { binding.close(); h.close(); }
  });

  it('a stop seen during the usage probe sends no 401 refresh', async () => {
    const h = codexHome();
    const cancel = cancellation();
    const binding = harnessBinding(h, {
      steps: {
        reconcileRecovery: async () => ({ state: 'clear' }),
        runDueWatches: async () => {},
        probeUsage: async () => { cancel.stop(); return { status: 401, source: 'unknown', keys: [] }; },
      },
    });
    try {
      h.stageStart(1);
      const report = await binding.tick({ cswapAlive: false, cancel: cancel.signals });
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
        const report = await binding.tick({ cswapAlive: false, cancel: idle() });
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
        const report = await binding.tick({ cswapAlive: false, cancel: idle() });
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : 'not-full', { status: 'refused', reason: 'codex-stop-latched' });
      } finally { binding.close(); }
    } finally { h.close(); }
  });

  it('a stop seen while the engine deps are built runs no step', async () => {
    const h = codexHome();
    const cancel = cancellation();
    const steps: string[] = [];
    const binding = harnessBinding(h, {
      makeEngineDeps: async (store, signals) => { cancel.stop(); return h.engineDeps(store, {}, signals); },
      steps: {
        reconcileRecovery: async (deps) => { steps.push('reconcile'); return reconcileCodexRecovery(deps); },
        runDueWatches: async () => { steps.push('watches'); },
      },
    });
    try {
      assert.deepEqual(await binding.tick({ cswapAlive: false, cancel: cancel.signals }), { scope: 'stopped', reason: 'stopping' });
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

  it('the codex tick writes no heartbeat: the Anthropic pass alone keeps auto:agent current', async () => {
    const events: string[] = [];
    await runAuto({ once: true }, {
      ...base(events, []),
      makeLiveBinding: () => fakeLive(events).binding,
      codexFlagEnabled: true,
      makeCodexBinding: fakeCodex(events, async () => ({ scope: 'full', poll: { accountId: A, readings: {}, activeCredentialExpired: false, idleHoldSinceMs: null, refresh: { status: 'posted' } } })).make,
    });
    assert.deepEqual(events.filter((entry) => !entry.startsWith('anthropic:')), [
      'heartbeat:auto.heartbeatAt', 'log:auto: stay(unknown)',
      'codex:tick', 'log:auto: codex(full,refresh=posted)',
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
        await binding.tick({ cswapAlive: true, cancel: idle() });
        await binding.tick({ cswapAlive: true, cancel: idle() });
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

describe('the exit cut also ends what follows the answer (Kimi P1 on #616)', () => {
  const noMaintenance = { reconcileRecovery: async () => ({ state: 'clear' as const }), runDueWatches: async () => {} };

  it('an answer that comes as the cut falls due is dropped: nothing is written, and its token stays held', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const before = { slot: slotState(h), live: readFileSync(h.authPath, 'utf8') };
      const cancel = cancellation();
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, { hooks: { afterPost: () => { cancel.passExit(); } } }, signals),
        steps: noMaintenance,
      });
      try {
        const report = await countingFetch(async () => binding.tick({ cswapAlive: false, cancel: cancel.signals }));
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'refused', reason: 'spend-held' });
      } finally { binding.close(); }
      assert.equal(h.posts.length, 1);
      assert.equal(spendRows(h.config.dbPath).length, 1);
      assert.deepEqual(slotState(h), before.slot);
      assert.equal(readFileSync(h.authPath, 'utf8'), before.live);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('a refusal that comes as the cut falls due records nothing: the token stays held and the slot is not marked dead', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const cancel = cancellation();
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, {
          transport: async () => { cancel.passExit(); return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }; },
        }, signals),
        steps: noMaintenance,
      });
      try {
        const report = await countingFetch(async () => binding.tick({ cswapAlive: false, cancel: cancel.signals }));
        assert.deepEqual(report.scope === 'full' ? report.poll.refresh : report, { status: 'refused', reason: 'spend-held' });
      } finally { binding.close(); }
      assert.equal(spendRows(h.config.dbPath).length, 1);
      assert.deepEqual({ ...(h.db.prepare('SELECT dead FROM codex_slots WHERE account_id = ?').get(A) as object) }, { dead: 0 });
      assert.deepEqual({ ...(h.db.prepare("SELECT COUNT(*) AS n FROM relogin_events WHERE provider = 'openai-codex'").get() as object) }, { n: 0 });
    } finally { h.close(); }
  });

  it('the cut falls due by the clock: a slot read that blocks past it is followed by no slot write', { timeout: 30_000 }, async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const before = { slot: slotState(h), live: readFileSync(h.authPath, 'utf8') };
      const signals = term();
      let block = false;
      const slots = Object.create(h.slots) as typeof h.slots;
      slots.readSlot = (accountId, options) => {
        if (block) {
          block = false;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
        return h.slots.readSlot(accountId, options);
      };
      const lines: string[] = [];
      await countingFetch(async () => runAuto({}, {
        ...base([], lines),
        makeLiveBinding: () => fakeLive([]).binding,
        codexFlagEnabled: true,
        signals,
        codexExitAfterMs: 100,
        makeCodexBinding: () => harnessBinding(h, {
          makeEngineDeps: async (store, cancel) => h.engineDeps(store, { slots, hooks: { afterPost: () => { signals.emit(); block = true; } } }, cancel),
          steps: noMaintenance,
        }),
      }));
      assert.equal(h.posts.length, 1);
      assert.equal(spendRows(h.config.dbPath).length, 1);
      assert.deepEqual(slotState(h), before.slot, lines.join('\n'));
      assert.equal(readFileSync(h.authPath, 'utf8'), before.live);
      assert.equal(await refreshLocksFree(h.root, h.config.dbPath), true);
    } finally { h.close(); }
  });

  it('a cut that falls due during the slot write lets it commit but publishes nothing, and the next tick publishes it', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const live = readFileSync(h.authPath, 'utf8');
      const cancel = cancellation();
      const slots = Object.create(h.slots) as typeof h.slots;
      slots.writeSlot = (accountId, document, previous) => {
        h.slots.writeSlot(accountId, document, previous);
        cancel.passExit();
      };
      let ticks = 0;
      // Reads under the refresh's locks; the poll's ownership check reads auth.json again once they are released.
      let lockedReadsAfterCut = 0;
      const readLive = () => {
        if (cancel.signals.exitDue() && existsSync(join(h.root, '.qlb', 'locks', 'codex-auth.lock'))) lockedReadsAfterCut += 1;
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      };
      const binding = harnessBinding(h, {
        // Only the first tick is cut; the next one runs on the harness as it is.
        makeEngineDeps: async (store, signals) => h.engineDeps(store, ticks++ === 0 ? { slots, readLive } : {}, signals),
        steps: noMaintenance,
      });
      try {
        const report = await countingFetch(async () => binding.tick({ cswapAlive: false, cancel: cancel.signals }));
        const refresh = report.scope === 'full' ? report.poll.refresh : report;
        assert.equal((refresh as { status?: string }).status, 'posted-live-unwritten', JSON.stringify(refresh));
        assert.equal(lockedReadsAfterCut, 0);
        assert.equal(readFileSync(h.authPath, 'utf8'), live);
        const slot = slotState(h);
        assert.deepEqual(slot.store, { fingerprint: slot.keychain });
        assert.deepEqual(slot.posts, { n: 1 });
        await countingFetch(async () => binding.tick({ cswapAlive: false, cancel: idle() }));
      } finally { binding.close(); }
      assert.equal(JSON.parse(readFileSync(h.authPath, 'utf8')).tokens.refresh_token, h.slots.readSlot(A, { fresh: true }).document.tokens.refresh_token);
      assert.equal(h.posts.length, 1);
    } finally { h.close(); }
  });

  it('a cut that falls due while auth.json is checked before the publish writes nothing to it', async () => {
    const h = codexHome({ activeExpiresAt: NOW + 60_000 });
    try {
      h.stageStart(1);
      const live = readFileSync(h.authPath, 'utf8');
      const cancel = cancellation();
      let posted = false;
      const readLive = async () => {
        const read = await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
        if (posted) cancel.passExit();
        return read;
      };
      const binding = harnessBinding(h, {
        makeEngineDeps: async (store, signals) => h.engineDeps(store, { readLive, hooks: { afterPost: () => { posted = true; } } }, signals),
        steps: noMaintenance,
      });
      try {
        const report = await countingFetch(async () => binding.tick({ cswapAlive: false, cancel: cancel.signals }));
        const refresh = report.scope === 'full' ? report.poll.refresh : report;
        assert.equal((refresh as { status?: string }).status, 'posted-live-unwritten', JSON.stringify(refresh));
      } finally { binding.close(); }
      assert.equal(readFileSync(h.authPath, 'utf8'), live);
    } finally { h.close(); }
  });
});

describe('a forced restart leaves no Codex lock behind (Sol probe on #616)', () => {
  // launchd's ExitTimeOut, scaled down: SIGTERM, then SIGKILL when the window ends. The child's exit cut sits inside it.
  const WINDOW_MS = 8_000;
  const EXIT_CUT_MS = 1_000;

  function startAgent(root: string, url: string, mode: 'plain' | 'hang-after-slot-write' | 'restart' = 'plain') {
    const child = spawn(process.execPath, [join(__dirname, '..', 'test-support', 'codex-auto-exit-child.js'), root, url, String(EXIT_CUT_MS), mode], {
      env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const waiting = new Set<() => void>();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; for (const wake of waiting) wake(); });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    return {
      child,
      exited,
      output: () => ({ stdout, stderr }),
      printed: (marker: string) => new Promise<void>((resolve, reject) => {
        const wake = () => { if (stdout.includes(marker)) { waiting.delete(wake); resolve(); } };
        waiting.add(wake);
        void exited.then(() => reject(new Error(`exited before ${marker}: ${stdout}${stderr}`)));
        wake();
      }),
      /** SIGTERM now; SIGKILL if the agent is still running when the window ends. */
      terminate: async (windowMs = WINDOW_MS) => {
        child.kill('SIGTERM');
        const killer = setTimeout(() => child.kill('SIGKILL'), windowMs);
        try { return await exited; } finally { clearTimeout(killer); }
      },
    };
  }

  it('SIGTERM while the refresh waits for its locks: no POST, and every lock can be taken at once after the window', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-exit-'));
    const dbPath = defaultConfig(root).dbPath;
    const server = await silentTokenServer();
    let agent: ReturnType<typeof startAgent> | undefined;
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const held = withCodexConsumeThenSwitchLocks(dbPath, A, async () => { locked(); await released; });
      await ready;
      agent = startAgent(root, server.url);
      await agent.printed('codex:waiting-for-locks');
      const exit = agent.terminate();
      // The locks free up after the stop, while the agent is still inside its window.
      setTimeout(release, 200);
      await held;
      const outcome = await exit;
      assert.equal(await refreshLocksFree(root, dbPath), true, JSON.stringify(agent.output()));
      assert.equal(server.posts(), 0);
      assert.deepEqual(outcome, { code: 0, signal: null }, JSON.stringify(agent.output()));
      assert.match(agent.output().stdout, /^auto:returned$/m);
    } finally {
      agent?.child.kill('SIGKILL');
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('SIGTERM while the refresh POST is unanswered: the exit cut releases every lock before the window ends', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-exit-'));
    const dbPath = defaultConfig(root).dbPath;
    let posted!: () => void;
    const post = new Promise<void>((resolve) => { posted = resolve; });
    const server = await silentTokenServer(() => posted());
    let agent: ReturnType<typeof startAgent> | undefined;
    try {
      agent = startAgent(root, server.url);
      await post;
      const outcome = await agent.terminate();
      assert.equal(await refreshLocksFree(root, dbPath), true, JSON.stringify(agent.output()));
      assert.equal(server.posts(), 1);
      // The answer was never seen, so the token stays held for the owner.
      assert.equal(spendRows(dbPath).length, 1);
      assert.deepEqual(outcome, { code: 0, signal: null }, JSON.stringify(agent.output()));
      assert.match(agent.output().stdout, /^auto:returned$/m);
    } finally {
      agent?.child.kill('SIGKILL');
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('SIGKILL while a refreshed login is being persisted: a restarted agent takes every lock at once, sends no second POST, and leaves a consistent slot', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-exit-'));
    const dbPath = defaultConfig(root).dbPath;
    const server = await answeringTokenServer();
    const agents: Array<ReturnType<typeof startAgent>> = [];
    try {
      const hung = startAgent(root, server.url, 'hang-after-slot-write');
      agents.push(hung);
      await hung.printed('keychain:slot-written');
      // The hung agent never runs its SIGTERM handler, so the window's SIGKILL ends it holding every lock.
      assert.deepEqual(await hung.terminate(1_000), { code: null, signal: 'SIGKILL' });
      const paths = codexLockPaths(dbPath, A);
      for (const lock of [paths.consume, paths.switch, join(root, '.qlb', 'locks', 'codex-auth.lock')]) assert.equal(existsSync(lock), true, lock);
      const keychain = new FileKeychain(join(root, 'keychain.json'));
      // The refreshed login reached the slot's Keychain item; its metadata never committed.
      const left = codexHome({ root, reopen: true, keychain });
      try {
        assert.equal(left.slots.readSlot(A, { fresh: true }).document.tokens.refresh_token, SUCCESSOR_REFRESH_TOKEN);
        assert.notDeepEqual(slotState(left).store, { fingerprint: slotState(left).keychain });
      } finally { left.close(); }

      const restarted = startAgent(root, server.url, 'restart');
      agents.push(restarted);
      const started = Date.now();
      assert.deepEqual(await restarted.exited, { code: 0, signal: null }, JSON.stringify(restarted.output()));
      const { stdout } = restarted.output();
      assert.ok(Date.now() - started < 8_000, `restart took ${Date.now() - started} ms: ${stdout}`);
      assert.match(stdout, /^auto:returned$/m);
      assert.doesNotMatch(stdout, /locks-held/);
      assert.equal(server.posts(), 1);
      assert.equal(await refreshLocksFree(root, dbPath), true);

      // Recovery repairs the split from the store, which names the live login: the Keychain item, the store and auth.json
      // agree again. The answered token stays held, so the restarted agent refuses to send it, and the owner logs in again.
      assert.match(stdout, /refresh=refused/);
      assert.equal(spendRows(dbPath).length, 1);
      const h = codexHome({ root, reopen: true, keychain });
      try {
        const slot = slotState(h);
        assert.deepEqual(slot.store, { fingerprint: slot.keychain }, stdout);
        assert.equal(JSON.parse(readFileSync(h.authPath, 'utf8')).tokens.refresh_token, h.slots.readSlot(A, { fresh: true }).document.tokens.refresh_token);
      } finally { h.close(); }
    } finally {
      for (const agent of agents) agent.child.kill('SIGKILL');
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
