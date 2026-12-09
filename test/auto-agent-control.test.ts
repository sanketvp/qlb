import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runAuto } from '../src/auto';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import { agentTickValue, observeAgent, probeAutoService, stillConfirmedAgent, type LaunchctlExec } from '../src/auto-agent-control';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { defaultConfig } from '../src/config';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';
import { startCollecting } from '../test-support/child-output';

const UID = 501;
const SERVICE = `gui/${UID}/com.modus.qlb-auto`;
const P = 4242;
const Q = 5151;
const START = 1_700_000_000_000;

function printOutput(pid: number | null): string {
  return [
    `${SERVICE} = {`,
    '\tactive count = 1',
    '\tpath = /fixture/Library/LaunchAgents/com.modus.qlb-auto.plist',
    '\ttype = LaunchAgent',
    `\tstate = ${pid === null ? 'not running' : 'running'}`,
    '',
    '\tprogram = /fixture/bin/node',
    '\targuments = {',
    '\t\t/fixture/bin/node',
    '\t\tpid = 999',
    '\t}',
    '',
    ...(pid === null ? [] : [`\tpid = ${pid}`]),
    '\tlast exit code = (never exited)',
    '}',
    '',
  ].join('\n');
}

const launchctlStatus = (status: number) => Object.assign(new Error(`launchctl exited ${status}`), { status });

describe('probeAutoService', () => {
  it('runs a read-only launchctl print of the qlb-auto service in the caller\'s gui domain', () => {
    const calls: Array<{ file: string; args: string[]; options: unknown }> = [];
    probeAutoService((file, args, options) => { calls.push({ file, args, options }); return printOutput(P); }, UID);
    assert.deepEqual(calls, [{
      file: '/bin/launchctl', args: ['print', SERVICE],
      options: { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 },
    }]);
  });

  it('reads exit 113 as unloaded, exit 0 as loaded with the top-level pid line, and anything else as probe-failed', () => {
    const probe = (exec: LaunchctlExec) => probeAutoService(exec, UID);
    assert.deepEqual(probe(() => { throw launchctlStatus(113); }), { state: 'unloaded' });
    assert.deepEqual(probe(() => printOutput(P)), { state: 'loaded', pid: P });
    assert.deepEqual(probe(() => printOutput(null)), { state: 'loaded', pid: null });
    assert.deepEqual(probe(() => `${printOutput(P)}\tpid = ${Q}\n`), { state: 'probe-failed' });
    assert.deepEqual(probe(() => { throw Object.assign(new Error('spawnSync /bin/launchctl ETIMEDOUT'), { code: 'ETIMEDOUT', status: null }); }), { state: 'probe-failed' });
    assert.deepEqual(probe(() => { throw launchctlStatus(5); }), { state: 'probe-failed' });
    assert.deepEqual(probe(() => { throw Object.assign(new Error('spawnSync /bin/launchctl ENOENT'), { code: 'ENOENT' }); }), { state: 'probe-failed' });
  });

  it('never probes root\'s gui domain, which is not the one the agent runs in', () => {
    let calls = 0;
    const exec: LaunchctlExec = () => { calls += 1; return printOutput(P); };
    assert.deepEqual(probeAutoService(exec, 0), { state: 'probe-failed' });
    assert.deepEqual(probeAutoService(exec, undefined), { state: 'probe-failed' });
    assert.equal(calls, 0);
  });
});

describe('observeAgent', () => {
  const loaded = () => ({ state: 'loaded' as const, pid: P });

  const tick = (pid: number, seq: number, at: number) => JSON.stringify({ pid, seq, at });

  it('never reads an empty, malformed or partial tick record as ready', () => {
    for (const raw of [null, '', 'not json', String(START + 1), 'null', '[]', '{}',
      JSON.stringify({ pid: String(P), seq: 1, at: START + 1 }), JSON.stringify({ pid: P, seq: '1', at: START + 1 }),
      JSON.stringify({ pid: P, seq: 1, at: String(START + 1) }), JSON.stringify({ pid: P, at: START + 1 }), JSON.stringify({ pid: P, seq: 1 })]) {
      assert.deepEqual(observeAgent(null, { probe: loaded, readTick: () => raw, now: () => START + 2 }), { state: 'loaded-unconfirmed', pid: P }, String(raw));
    }
  });

  it('accepts a tick record carrying more fields than pid, seq and at', () => {
    const raw = JSON.stringify({ pid: P, seq: 1, at: START + 1, buildSha: 'fixture', lstart: 'fixture' });
    assert.deepEqual(observeAgent(null, { probe: loaded, readTick: () => raw, now: () => START + 2 }), { state: 'ready', pid: P, tickAt: START + 1 });
  });

  it('readiness and the remeasure pid/seq check read a record that carries the agent build like one that does not (CX20)', () => {
    const build = { sha: 'fixture-sha', dist: '/fixture/app/fixture-sha/dist' };
    const withBuild = agentTickValue(P, 3, START + 1, build);
    assert.deepEqual(JSON.parse(withBuild), { pid: P, seq: 3, at: START + 1, build });
    for (const raw of [withBuild, agentTickValue(P, 3, START + 1)]) {
      assert.deepEqual(observeAgent(null, { probe: loaded, readTick: () => raw, now: () => START + 2 }), { state: 'ready', pid: P, tickAt: START + 1 });
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)');
        db.prepare("INSERT INTO config (key, value) VALUES ('auto.agentTick', ?)").run(raw);
        assert.equal(stillConfirmedAgent(db, { pid: P, seq: 3, at: START + 1 }), true);
        assert.equal(stillConfirmedAgent(db, { pid: P, seq: 4, at: START + 1 }), false);
      } finally { db.close(); }
    }
  });

  it('accepts only a record written after the start record, whatever its date: another pid, or a higher seq from the same pid', () => {
    const observe = (before: string | null, raw: string) =>
      observeAgent(before === null ? null : JSON.parse(before), { probe: loaded, readTick: () => raw, now: () => START }).state;
    const before = tick(P, 7, START);
    assert.equal(observe(before, before), 'loaded-unconfirmed');
    assert.equal(observe(before, tick(P, 7, START + 30_000)), 'loaded-unconfirmed');
    assert.equal(observe(before, tick(P, 6, START + 30_000)), 'loaded-unconfirmed');
    assert.equal(observe(before, tick(P, 8, START - 600_000)), 'ready');
    assert.equal(observe(tick(Q, 50, START), tick(P, 1, START - 600_000)), 'ready');
    assert.equal(observe(null, tick(P, 1, START - 600_000)), 'ready');
    assert.equal(observe(before, tick(P, 8, START + 60_001)), 'loaded-unconfirmed');
    assert.equal(observe(before, tick(P, 8, START + 60_000)), 'ready');
  });
});

type FakeService = { kind: 'unloaded' } | { kind: 'loaded'; pid: number | null } | { kind: 'failed' };

function fakeLaunchctl(service: () => FakeService): LaunchctlExec {
  return (file, args) => {
    assert.equal(file, '/bin/launchctl');
    assert.equal(args[0], 'print');
    assert.match(args[1]!, /\/com\.modus\.qlb-auto$/);
    const current = service();
    if (current.kind === 'unloaded') throw launchctlStatus(113);
    if (current.kind === 'failed') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', status: null });
    return printOutput(current.pid);
  };
}

function quietSignals() {
  let handler: (() => void) | undefined;
  return {
    on: (_signal: 'SIGTERM', listener: () => void) => { handler = listener; },
    removeListener: () => { handler = undefined; },
    emit: () => handler?.(),
  };
}

const stay: AnthropicTickResult = { decision: { kind: 'stay', reason: 'below-threshold', unhealthyTicks: 0 } };

async function agentLoopTick(store: Store, pid: number, at: number, outcome: 'ok' | 'throws' = 'ok'): Promise<void> {
  const term = quietSignals();
  await runAuto({}, {
    pid, now: () => at, signals: term, log: () => {},
    assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [],
    makeLiveBinding: () => ({
      store, close: () => {}, reconcile: async () => {}, poll: async () => [],
      tick: async () => {
        term.emit();
        if (outcome === 'throws') throw new Error('fixture network down');
        return stay;
      },
    }),
  });
}

async function oneShotTick(store: Store, at: number): Promise<void> {
  await runAuto({ once: true }, {
    now: () => at, log: () => {},
    assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [],
    makeLiveBinding: () => ({ store, close: () => {}, reconcile: async () => {}, poll: async () => [], tick: async () => stay }),
  });
}

interface ReadyRun { code: number; stdout: string[]; stderr: string[]; elapsedMs: number }

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-auto-ready-'));
  const home = join(root, 'home');
  const config = defaultConfig(home);
  const ctx = (stdout: string[], stderr: string[]): CommandContext => ({
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home }, config,
    loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
  });
  return {
    root, home, config,
    async ready(
      args: string[],
      service: () => FakeService,
      whileWaiting: (now: number, stepWall: (ms: number) => number) => Promise<void> = async () => {},
    ): Promise<ReadyRun> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      let wall = START;
      let monotonic = 0;
      const deps: AutoCommandDeps = {
        runAuto: async () => { throw new Error('ready must not run the agent'); },
        acquireFlock: async () => { throw new Error('ready must not take the auto lock'); },
        exec: fakeLaunchctl(service),
        platform: 'darwin',
        now: () => wall,
        monotonicNow: () => monotonic,
        sleep: async (ms) => {
          wall += ms;
          monotonic += ms;
          await whileWaiting(wall, (step) => (wall += step));
        },
      };
      const code = await runAutoCommand(['ready', ...args], ctx(stdout, stderr), deps);
      return { code, stdout, stderr, elapsedMs: monotonic };
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('qlb auto ready (T2a)', () => {
  it('3: an unloaded service is not ready while a one-shot keeps advancing the heartbeat', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'unloaded' }), (now) => oneShotTick(store, now));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'unloaded' }]);
      assert.equal(Number(store.getConfig('auto.heartbeatAt')) > START, true, 'the one-shot ticked during the wait');
      assert.equal(store.getConfig('auto.agentTick'), null);
    } finally { store.close(); h.close(); }
  });

  it('3: a loaded service is not ready when only a one-shot ticks', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), (now) => oneShotTick(store, now));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
    } finally { store.close(); h.close(); }
  });

  it('4: a loaded service whose every loop tick throws reads loaded-unconfirmed, not unloaded', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), (now) => agentLoopTick(store, P, now, 'throws'));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
      assert.equal(store.getConfig('auto.agentTick'), null);
    } finally { store.close(); h.close(); }
  });

  it('5: a tick from a loop whose pid launchd does not report is not ready', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), (now) => agentLoopTick(store, Q, now));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
      assert.equal(JSON.parse(store.getConfig('auto.agentTick')!).pid, Q);
    } finally { store.close(); h.close(); }
  });

  it('6: the registered pid\'s tick from before the command started is not ready, and gives up at 180 s', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      await agentLoopTick(store, P, START);
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
      assert.equal(run.elapsedMs, 180_000);
    } finally { store.close(); h.close(); }
  });

  it('6: a tick from the registered pid written after the command started is ready', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      await agentLoopTick(store, P, START - 30_000);
      let ticked = false;
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async (now) => {
        if (!ticked && now >= START + 4_000) {
          ticked = true;
          await agentLoopTick(store, P, now);
        }
      });
      assert.equal(run.code, 0, run.stderr.join('\n'));
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: P, tickAt: START + 4_000 }]);
      assert.equal(run.elapsedMs, 4_000);
      assert.deepEqual(run.stderr, []);
    } finally { store.close(); h.close(); }
  });

  it('6: a new tick from the registered pid dated more than 60 s ahead of the clock is rejected until the agent ticks again', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      await agentLoopTick(store, P, START - 30_000);
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async (now) => {
        if (now === START + 2_000) await agentLoopTick(store, P, now + 600_000);
        if (now === START + 4_000) await agentLoopTick(store, P, now);
      });
      assert.equal(run.code, 0);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: P, tickAt: START + 4_000 }]);
      assert.equal(run.elapsedMs, 4_000);
    } finally { store.close(); h.close(); }
  });

  it('6: a restarted agent is ready on its first tick, though its seq is lower than the old pid\'s last one', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    const oldSeq = 1_000_000;
    try {
      store.setConfig('auto.agentTick', JSON.stringify({ pid: Q, seq: oldSeq, at: START - 30_000 }));
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async (now) => {
        if (now === START + 2_000) await agentLoopTick(store, P, now);
      });
      assert.equal(run.code, 0);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: P, tickAt: START + 2_000 }]);
      assert.equal(JSON.parse(store.getConfig('auto.agentTick')!).seq < oldSeq, true, 'the new process counts its own ticks');
    } finally { store.close(); h.close(); }
  });

  for (const ahead of [30_000, 90_000]) {
    it(`6: a tick the registered pid wrote before the command started, dated ${ahead / 1_000} s ahead, never makes it ready`, async () => {
      const h = harness();
      const store = openStore(h.config.dbPath);
      try {
        await agentLoopTick(store, P, START + ahead);
        const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }));
        assert.equal(run.code, 1);
        assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
        assert.equal(run.elapsedMs, 180_000);
      } finally { store.close(); h.close(); }
    });
  }

  it('6: a new tick from the registered pid is ready after the clock steps forward and then back past the start', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      await agentLoopTick(store, P, START - 60_000);
      let steps = 0;
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async (_now, stepWall) => {
        steps += 1;
        if (steps === 1) stepWall(600_000);
        if (steps === 2) await agentLoopTick(store, P, stepWall(-700_000));
      });
      assert.equal(run.code, 0, run.stdout.join('\n'));
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: P, tickAt: START + 4_000 - 100_000 }]);
      assert.equal(run.elapsedMs, 4_000);
    } finally { store.close(); h.close(); }
  });

  it('6: a service between respawns (loaded, no pid) is never ready, even with a fresh tick', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: null }), (now) => agentLoopTick(store, P, now));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: null }]);
    } finally { store.close(); h.close(); }
  });

  it('7: a failed kickstart (old release keeps a fresh heartbeat, no agentTick) reads loaded-unconfirmed', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const oldRelease = async (now: number) => { store.setConfig('auto.heartbeatAt', String(now)); };
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), oldRelease);
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'loaded-unconfirmed', pid: P }]);
    } finally { store.close(); h.close(); }
  });

  it('reports the last state observed when the probe keeps failing', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'failed' }), (now) => agentLoopTick(store, P, now));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'probe-failed' }]);
    } finally { store.close(); h.close(); }
  });

  it('a store it cannot reach at start never makes it ready, even after traversal returns and shows a pre-start tick', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    const storeDir = dirname(h.config.dbPath);
    try {
      store.setConfig('auto.agentTick', JSON.stringify({ pid: P, seq: 7, at: START - 30_000 }));
      chmodSync(storeDir, 0o000);
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async () => { chmodSync(storeDir, 0o700); });
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'probe-failed', reason: 'start-record-unreadable' }]);
      assert.match(run.stderr.join('\n'), /EACCES/);
    } finally { chmodSync(storeDir, 0o700); store.close(); h.close(); }
  });

  it('a malformed record at start never makes it ready, even after a valid pre-start record replaces it', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    try {
      store.setConfig('auto.agentTick', 'not json');
      const run = await h.ready([], () => ({ kind: 'loaded', pid: P }), async () => {
        store.setConfig('auto.agentTick', JSON.stringify({ pid: P, seq: 7, at: START - 30_000 }));
      });
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout, ['agent not ready: probe-failed (start-record-malformed)']);
    } finally { store.close(); h.close(); }
  });

  it('a dangling store link at start never makes it ready, even after its target returns with a pre-start tick', async () => {
    const h = harness();
    const target = join(h.root, 'target.db');
    const away = join(h.root, 'away.db');
    const store = openStore(target);
    try {
      store.setConfig('auto.agentTick', JSON.stringify({ pid: P, seq: 7, at: START - 30_000 }));
      store.close();
      renameSync(target, away);
      mkdirSync(dirname(h.config.dbPath), { recursive: true });
      symlinkSync(target, h.config.dbPath);
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async () => {
        if (existsSync(away)) renameSync(away, target);
      });
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'probe-failed', reason: 'start-record-unreadable' }]);
    } finally { h.close(); }
  });

  it('a dangling store link at start is not ready', async () => {
    const h = harness();
    try {
      openStore(h.config.dbPath).close();
      rmSync(h.config.dbPath);
      symlinkSync(join(h.root, 'missing.db'), h.config.dbPath);
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'probe-failed', reason: 'start-record-unreadable' }]);
    } finally { h.close(); }
  });

  for (const suffix of ['-wal', '-shm', '-journal']) {
    it(`a missing store whose ${suffix} file exists at start never makes it ready, even after the store returns with a pre-start tick`, async () => {
      const h = harness();
      const away = join(h.root, 'away.db');
      const sidecar = `${h.config.dbPath}${suffix}`;
      const store = openStore(h.config.dbPath);
      try {
        store.setConfig('auto.agentTick', JSON.stringify({ pid: P, seq: 7, at: START - 30_000 }));
        store.close();
        renameSync(h.config.dbPath, away);
        writeFileSync(sidecar, '');
        const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async () => {
          if (existsSync(away)) { rmSync(sidecar); renameSync(away, h.config.dbPath); }
        });
        assert.equal(run.code, 1);
        assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'probe-failed', reason: 'start-record-unreadable' }]);
        assert.match(run.stderr.join('\n'), new RegExp(`${suffix}\\b`));
      } finally { h.close(); }
    });
  }

  it('a store that does not exist at start is ready on the agent\'s first tick', async () => {
    const h = harness();
    let store: Store | undefined;
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }), async (now) => {
        if (now === START + 4_000) {
          store = openStore(h.config.dbPath);
          await agentLoopTick(store, P, now);
        }
      });
      assert.equal(run.code, 0, run.stderr.join('\n'));
      assert.deepEqual(run.stdout.map((line) => JSON.parse(line)), [{ state: 'ready', pid: P, tickAt: START + 4_000 }]);
    } finally { store?.close(); h.close(); }
  });

  it('becomes ready once the service is bootstrapped and its own process ticks', async () => {
    const h = harness();
    const store = openStore(h.config.dbPath);
    let service: FakeService = { kind: 'unloaded' };
    try {
      const run = await h.ready([], () => service, async (now) => {
        if (now >= START + 6_000 && service.kind === 'unloaded') service = { kind: 'loaded', pid: P };
        else if (service.kind === 'loaded') await agentLoopTick(store, P, now);
      });
      assert.equal(run.code, 0);
      assert.deepEqual(run.stdout, [`agent ready: pid ${P}, ticked at ${new Date(START + 8_000).toISOString()}`]);
    } finally { store.close(); h.close(); }
  });

  it('prints the not-ready state as text without --json, and needs no store or admission', async () => {
    const h = harness();
    try {
      const run = await h.ready([], () => ({ kind: 'loaded', pid: P }));
      assert.equal(run.code, 1);
      assert.deepEqual(run.stdout, [`agent not ready: loaded-unconfirmed (pid ${P})`]);
      assert.equal(existsSync(h.config.dbPath), false, 'ready opens the store read-only and never creates it');
    } finally { h.close(); }
  });

  it('reads the store without changing its journal mode', async () => {
    const h = harness();
    openStore(h.config.dbPath).close();
    const db = new DatabaseSync(h.config.dbPath);
    db.exec('PRAGMA journal_mode = DELETE');
    db.close();
    try {
      const run = await h.ready(['--json'], () => ({ kind: 'loaded', pid: P }));
      assert.equal(run.code, 1);
      const reopened = new DatabaseSync(h.config.dbPath, { readOnly: true });
      try {
        assert.equal((reopened.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'delete');
      } finally { reopened.close(); }
    } finally { h.close(); }
  });

  it('rejects extra arguments with usage exit 2', async () => {
    const h = harness();
    try {
      const run = await h.ready(['--once'], () => ({ kind: 'loaded', pid: P }));
      assert.equal(run.code, 2);
      assert.deepEqual(run.stderr, ['usage: qlb auto ready [--json]']);
    } finally { h.close(); }
  });

  it('8: test mode without an exec seam refuses exec-seam-required with exit 3 before touching the store', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-ready-seam-'));
    try {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'auto', 'ready'], {
        env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = await startCollecting(child).result();
      assert.equal(result.code, 3);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'qlb auto ready: refused: exec-seam-required\n');
      assert.equal(existsSync(defaultConfig(root).dbPath), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
