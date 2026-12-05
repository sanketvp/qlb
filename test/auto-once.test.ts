import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, fstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { AutoAdmissionRefused, runAuto } from '../src/auto';
import autoCommand, { runAutoCommand } from '../src/commands/auto';
import { claudePaths } from '../src/cc-paths';
import { SqliteClaudeSlotRepository } from '../src/cc-slots';
import { claudeSwitchJournalPath, createClaudeSwitchJournal, type ClaudeSwitchJournal } from '../src/cc-switch-journal';
import type { ClaudeSwitchDeps } from '../src/cc-switch';
import { defaultConfig, resolveConfig } from '../src/config';
import { MockKeychain } from '../src/keychain';
import { reconcileClaudeSwitch } from '../src/journal';
import { runExecutingCommand } from '../src/app';
import type { CommandContext } from '../src/registry';
import { beginCutover, markDrillBegan, markDrillDone, phase, transition } from '../src/lifecycle';
import { openStore } from '../src/store';
import { startCollecting, type ChildCollector } from '../test-support/child-output';
import { commitAndCheckpointWithoutShm, commitToWalWithoutShm, SIDECAR, storeContents, type StoreContents } from '../test-support/wal-store';

const CLI = join(__dirname, '..', 'src', 'cli.js');

function testEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...extra, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
}

function start(args: string[], env: NodeJS.ProcessEnv, cwd?: string): ChildCollector {
  return startCollecting(spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }));
}

function snapshot(root: string, prefix = ''): Map<string, string> {
  const files = new Map<string, string>();
  if (!existsSync(root)) return files;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const relative = prefix ? join(prefix, entry.name) : entry.name;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [name, value] of snapshot(path, relative)) files.set(name, value);
    } else {
      const stat = statSync(path);
      files.set(relative, `${stat.size}:${stat.mtimeMs}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  }
  return files;
}

async function waitForFile(path: string): Promise<void> {
  for (let attempts = 0; attempts < 1_000; attempts += 1) {
    if (existsSync(path)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`lock was not created: ${path}`);
}

function waitForOutput(child: ChildProcess, marker: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const onData = (chunk: string): void => {
      output += chunk;
      if (output.includes(marker)) {
        child.stderr?.off('data', onData);
        resolve();
      }
    };
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', onData);
    child.once('close', (code, signal) => reject(new Error(`first loop ended before ${marker}: ${code ?? signal}`)));
  });
}

function close(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

function recordDrillFacts(store: ReturnType<typeof openStore>, ts: number): void {
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'ok', injected: true, detail: 'fault-injection:usage-5xx' });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'manual', outcome: 'rolled-back', injected: true, detail: 'fault-injection:fail-step-8' });
  store.recordSwitch({ ts, provider: 'anthropic', toAccount: 'fixture', trigger: 'failover', outcome: 'refused', injected: true, detail: 'fault-injection:breaker-rows', error: 'breaker' });
  store.setConfig('drill.undoDryRunAt', String(ts));
}

describe('qlb auto --once (G12)', () => {
  it('returns exit 3 for lock and admission refusals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-agent-refusal-'));
    const home = join(root, 'home');
    const context = (stderr: string[]): CommandContext => ({
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home,
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    });
    try {
      const lockStderr: string[] = [];
      assert.equal(await runAutoCommand(['--once'], context(lockStderr), {
        acquireFlock: async () => null,
        runAuto: async () => { throw new Error('runAuto must not run without a lock'); },
      }), 3);
      assert.deepEqual(lockStderr, ['qlb auto: auto-already-running']);

      const admissionStderr: string[] = [];
      assert.equal(await runAutoCommand(['--once', '--dry-run'], context(admissionStderr), {
        acquireFlock: async () => { throw new Error('dry run must not lock'); },
        runAuto: async () => { throw new AutoAdmissionRefused('cutover-not-ready'); },
      }), 3);
      assert.deepEqual(admissionStderr, ['qlb auto: refused: cutover-not-ready']);
    } finally {
      close(root);
    }
  });

  it('continuous auto refuses an active drill, while --once remains allowed and a completed drill runs normally', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-active-drill-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    assert.equal(markDrillBegan(store, 3).ok, true);
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    const lease = Object.assign(async () => undefined, {});
    try {
      assert.equal(await runAutoCommand([], ctx, {
        acquireFlock: async () => { throw new Error('must not lock an active drill'); },
        runAuto: async () => { throw new Error('must not tick an active drill'); },
      }), 3);
      assert.deepEqual(stderr, ['qlb auto: refused: drill-active; finish with qlb lifecycle drill-done']);
      assert.deepEqual(stdout, []);

      for (const args of [['--once'], ['--once', '--dry-run']]) {
        let runs = 0;
        assert.equal(await runAutoCommand(args, ctx, {
          acquireFlock: async () => lease,
          runAuto: async () => {
            runs += 1;
            return { ticks: 1, decisions: [], executed: [] };
          },
        }), 0, args.join(' '));
        assert.equal(runs, 1, args.join(' '));
      }

      const reopened = openStore(config.dbPath);
      try {
        recordDrillFacts(reopened, 4);
        assert.equal(markDrillDone(reopened, 4).ok, true);
      } finally { reopened.close(); }
      let normalRuns = 0;
      assert.equal(await runAutoCommand([], ctx, {
        acquireFlock: async () => lease,
        runAuto: async () => {
          normalRuns += 1;
          return { ticks: 1, decisions: [], executed: [] };
        },
      }), 0);
      assert.equal(normalRuns, 1);
    } finally { close(root); }
  });

  it('plain --dry-run runs during an active drill', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-active-drill-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    assert.equal(markDrillBegan(store, 3).ok, true);
    store.close();
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let runs = 0;
    try {
      assert.equal(await runAutoCommand(['--dry-run'], ctx, {
        acquireFlock: async () => { throw new Error('dry run must not lock'); },
        runAuto: async () => {
          runs += 1;
          return { ticks: 1, decisions: [], executed: [] };
        },
      }), 0);
      assert.equal(runs, 1);
    } finally { close(root); }
  });

  it('a drill-begin that commits while holding auto.lock stops a concurrent continuous loop before its next tick', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-mid-loop-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    let ticks = 0;
    let sleeps = 0;
    let wakeSleep!: () => void;
    let scheduled!: () => void;
    const sleepScheduled = new Promise<void>((resolve) => { scheduled = resolve; });
    try {
      const loop = runAuto({}, {
        makeLiveBinding: () => ({
          store, close: () => {}, reconcile: async () => {}, poll: async () => [],
          tick: async () => {
            ticks += 1;
            return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
          },
        }),
        listCswapProcesses: () => [], log: () => {},
        setTimeout: (callback) => {
          sleeps += 1;
          if (sleeps > 1) throw new Error('second loop iteration started');
          wakeSleep = callback;
          scheduled();
          return undefined as unknown as ReturnType<typeof setTimeout>;
        },
      });
      await sleepScheduled;

      let leaseHeld = false;
      let markRanWhileLeaseHeld = false;
      const lease = Object.assign(async () => {
        const reopened = openStore(config.dbPath);
        try {
          markRanWhileLeaseHeld = leaseHeld && phase(reopened).drillBeganAt === 3;
        } finally {
          reopened.close();
          leaseHeld = false;
        }
      }, {});
      const ctx: CommandContext = {
        stdout: () => undefined, stderr: () => undefined, env: testEnv(home), config,
        loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
      };
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); }, exec: () => undefined,
        acquireFlock: async () => { leaseHeld = true; return lease; }, now: () => 3,
      }), 0);
      assert.equal(markRanWhileLeaseHeld, true, 'markDrillBegan must run while auto.lock is held');
      assert.equal(leaseHeld, false, 'drill-begin releases auto.lock after marking');

      wakeSleep();
      await assert.rejects(loop, (error: unknown) => (error as AutoAdmissionRefused).code === 'drill-active');
      assert.equal(ticks, 1);
    } finally {
      store.close();
      close(root);
    }
  });

  it('continuous auto runs in retired with an open drill row', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-retired-drill-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    assert.equal(markDrillBegan(store, 3).ok, true);
    assert.equal(transition(store, 'retired', 4).ok, true);
    const signals = new EventEmitter();
    let ticks = 0;
    try {
      const result = await runAuto({}, {
        makeLiveBinding: () => ({
          store, close: () => {}, reconcile: async () => {}, poll: async () => [],
          tick: async () => {
            ticks += 1;
            return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
          },
        }),
        listCswapProcesses: () => [], log: () => {}, signals: signals as unknown as NodeJS.Process,
        setTimeout: (callback) => {
          signals.emit('SIGTERM');
          callback();
          return undefined as unknown as ReturnType<typeof setTimeout>;
        },
      });
      assert.equal(result.ticks, 1);
      assert.equal(ticks, 1);
    } finally {
      store.close();
      close(root);
    }
  });

  it('only the agent loop writes auto.agentTick with its pid and a per-process sequence, after each tick in the normal and C-swap-alive branches (T2a)', async () => {
    const run = async (options: { once?: boolean }, cswapAliveFrom: number, pid?: number) => {
      const writes: Array<[string, unknown]> = [];
      const signals = new EventEmitter();
      let clock = 1_000;
      let iterations = 0;
      await runAuto(options, {
        ...(pid === undefined ? {} : { pid }),
        makeLiveBinding: () => ({
          store: { setConfig: (key: string, value: string) => { writes.push([key, key === 'auto.agentTick' ? JSON.parse(value) : value]); } },
          close: () => {}, reconcile: async () => {}, poll: async () => [],
          tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
        }),
        assertAdmitted: () => ({ ok: true }),
        listCswapProcesses: () => (iterations++ >= cswapAliveFrom ? [{ pid: 1 }] : []),
        now: () => clock, log: () => {}, signals: signals as unknown as NodeJS.Process,
        setTimeout: (callback) => {
          if (iterations >= 2) signals.emit('SIGTERM');
          clock += 60_000;
          callback();
          return undefined as unknown as ReturnType<typeof setTimeout>;
        },
      });
      return writes;
    };

    const normal = await run({}, 1, 4242);
    const seq = (normal[1]![1] as { seq: number }).seq;
    assert.deepEqual(normal, [
      ['auto.heartbeatAt', '1000'], ['auto.agentTick', { pid: 4242, seq, at: 1_000 }],
      ['auto.heartbeatAt', '61000'], ['auto.agentTick', { pid: 4242, seq: seq + 1, at: 61_000 }],
    ]);
    assert.deepEqual(await run({}, 0, 4242), [
      ['auto.heartbeatAt', '1000'], ['auto.agentTick', { pid: 4242, seq: seq + 2, at: 1_000 }],
      ['auto.heartbeatAt', '61000'], ['auto.agentTick', { pid: 4242, seq: seq + 3, at: 61_000 }],
    ], 'the sequence counts every tick this process writes, so it never repeats');
    assert.deepEqual((await run({}, 1)).filter(([key]) => key === 'auto.agentTick').map(([, value]) => (value as { pid: number }).pid), [process.pid, process.pid]);
    assert.deepEqual(await run({ once: true }, 1, 4242), [['auto.heartbeatAt', '1000']]);
    assert.deepEqual(await run({ once: true }, 0, 4242), [['auto.heartbeatAt', '1000']]);
  });

  it('auto --dry-run never writes auto.agentTick (T2a)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-agent-tick-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      for (const args of [['--dry-run'], ['--once', '--dry-run']]) {
        assert.equal(await runAutoCommand(args, ctx, {
          runAuto, acquireFlock: async () => { throw new Error('dry run must not lock'); },
        }), 0, stderr.join('\n'));
      }
      const reopened = openStore(config.dbPath);
      try { assert.equal(reopened.getConfig('auto.agentTick'), null); } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin issues the exact /bin/launchctl bootout argv with a 5 s timeout, waits for auto.lock and records drill_began_at', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-begin-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    const execCalls: Array<{ file: string; args: string[]; options: unknown }> = [];
    let probes = 0;
    let now = 10;
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); },
        exec: (file, args, options) => { execCalls.push({ file, args, options }); },
        acquireFlock: async () => {
          probes += 1;
          return probes === 1 ? null : Object.assign(async () => undefined, {});
        },
        now: () => now,
        sleep: async () => { now += 1_000; },
      }), 0);
      assert.deepEqual(execCalls, [{
        file: '/bin/launchctl', args: ['bootout', `gui/${process.getuid?.() ?? 0}/com.modus.qlb-auto`],
        options: { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 },
      }]);
      assert.equal(probes, 2);
      assert.deepEqual(stdout, ['auto drill began']);
      assert.deepEqual(stderr, []);
      const reopened = openStore(config.dbPath);
      try { assert.equal(phase(reopened).drillBeganAt, 1_010); } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin refuses an ENOENT launchctl spawn failure and writes nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-enoent-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let probes = 0;
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); },
        exec: () => { throw Object.assign(new Error('launchctl unavailable'), { code: 'ENOENT' }); },
        acquireFlock: async () => { probes += 1; return null; },
      }), 3);
      assert.deepEqual(stderr, ['qlb auto drill-begin: refused: ENOENT']);
      assert.equal(probes, 0);
      const reopened = openStore(config.dbPath);
      try { assert.equal(phase(reopened).drillBeganAt, null); } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin refuses when the lock stays held and writes nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-held-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let now = 0;
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); }, exec: () => undefined,
        acquireFlock: async () => null, now: () => now, sleep: async () => { now += 1_000; },
      }), 3);
      assert.deepEqual(stderr, ['qlb auto drill-begin: refused: auto-lock-still-held']);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(phase(reopened).drillBeganAt, null);
        assert.equal(phase(reopened).drillDoneAt, null);
      } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin treats a throwing auto.lock probe as held and refuses at the deadline with nothing written', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-probe-throw-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let now = 0;
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); }, exec: () => undefined,
        acquireFlock: async () => { throw new Error('probe failed'); }, now: () => now, sleep: async () => { now += 1_000; },
      }), 3);
      assert.deepEqual(stderr, ['qlb auto drill-begin: refused: auto-lock-still-held']);
      const reopened = openStore(config.dbPath);
      try { assert.equal(phase(reopened).drillBeganAt, null); } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin after a completed drill clears drill_done_at in the same transaction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-repeat-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    recordDrillFacts(store, 3);
    assert.equal(markDrillDone(store, 3).ok, true);
    store.close();
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); }, exec: () => undefined,
        acquireFlock: async () => Object.assign(async () => undefined, {}), now: () => 4,
      }), 0);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(phase(reopened).drillBeganAt, 4);
        assert.equal(phase(reopened).drillDoneAt, null);
      } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('drill-begin in test mode without an exec seam never reaches launchctl', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-drill-no-exec-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let probes = 0;
    try {
      assert.equal(await runAutoCommand(['drill-begin'], ctx, {
        runAuto: async () => { throw new Error('not used'); }, acquireFlock: async () => { probes += 1; return null; },
      }), 3);
      assert.deepEqual(stderr, ['qlb auto drill-begin: refused: exec-seam-required']);
      assert.equal(probes, 0);
    } finally { close(root); }
  });

  it('auto resume anthropic clears suspendedUntil and writes lastResumeAt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const suspendedUntil = 1_000_000;
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.setConfig('auto.anthropic.suspendedUntil', String(suspendedUntil));
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['resume', 'anthropic'], ctx), 0);
      assert.deepEqual(stderr, []);
      assert.deepEqual(stdout, [`resumed anthropic (suspended until ${new Date(suspendedUntil).toISOString()} cleared)`]);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(reopened.getConfig('auto.anthropic.suspendedUntil'), '');
        assert.equal(Number.isFinite(Number(reopened.getConfig('auto.anthropic.lastResumeAt'))), true);
      } finally { reopened.close(); }
    } finally {
      close(root);
    }
  });

  it('auto resume clears an invalid suspension marker without throwing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-invalid-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.setConfig('auto.anthropic.suspendedUntil', 'not-a-timestamp');
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['resume', 'anthropic'], ctx), 0);
      assert.deepEqual(stdout, ['cleared-invalid']);
      assert.deepEqual(stderr, []);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(reopened.getConfig('auto.anthropic.suspendedUntil'), '');
      } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('auto resume clears an out-of-range suspension marker without throwing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-out-of-range-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.setConfig('auto.anthropic.suspendedUntil', '1e300');
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['resume', 'anthropic'], ctx), 0);
      assert.deepEqual(stdout, ['cleared-invalid']);
      assert.deepEqual(stderr, []);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(reopened.getConfig('auto.anthropic.suspendedUntil'), '');
      } finally { reopened.close(); }
    } finally { close(root); }
  });

  it('auto resume admission runs inside the write transaction', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-transaction-'));
    const config = defaultConfig(home);
    let inTransaction = false;
    let admissionObservedInTransaction = false;
    const values = new Map<string, string>([['auto.anthropic.suspendedUntil', '1000000']]);
    const store = {
      getConfig: (key: string) => values.get(key) ?? null,
      setConfig: (key: string, value: string) => values.set(key, value),
      runImmediate: <T>(fn: () => T) => {
        inTransaction = true;
        try { return fn(); } finally { inTransaction = false; }
      },
      close: () => undefined,
      db: {
        prepare: () => ({ get: () => {
          admissionObservedInTransaction = inTransaction;
          return { id: 1, state: 'cutover', began_at: 1, cutover_at: 2, window_end: null, extended_at: null,
            undo_began_at: null, rollback_at: null, retired_at: null, closed_at: null, release_sha: null,
            drill_began_at: null, drill_done_at: null, note: null, pre_fence_state: null };
        } }),
      },
    };
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    assert.equal(await runAutoCommand(['resume', 'anthropic'], ctx, {
      openStore: () => store as unknown as ReturnType<typeof openStore>,
      runAuto: async () => { throw new Error('not used'); }, acquireFlock: async () => null,
    }), 0);
    assert.equal(admissionObservedInTransaction, true);
    assert.equal(values.get('auto.anthropic.suspendedUntil'), '');
    assert.ok(values.get('auto.anthropic.lastResumeAt'));
    close(home);
  });

  it('auto resume with no suspension exits 0 and writes only lastResumeAt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-empty-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['resume', 'anthropic'], ctx), 0);
      assert.deepEqual(stdout, ['nothing to resume']);
      assert.deepEqual(stderr, []);
      const reopened = openStore(config.dbPath);
      try {
        assert.equal(reopened.hasConfig('auto.anthropic.suspendedUntil'), false);
        assert.equal(Number.isFinite(Number(reopened.getConfig('auto.anthropic.lastResumeAt'))), true);
      } finally { reopened.close(); }
    } finally {
      close(root);
    }
  });

  it('auto resume kimi-coding exits 2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-resume-provider-'));
    const home = join(root, 'home');
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(home), config: defaultConfig(home),
      loadConfig: () => defaultConfig(home), home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['resume', 'kimi-coding'], ctx), 2);
      assert.deepEqual(stderr, ['qlb auto resume: provider-not-enabled']);
    } finally {
      close(root);
    }
  });

  it('a second loop exits 3', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-lock-'));
    const home = join(root, 'home');
    const env = testEnv(home);
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    const first = start(['auto'], env);
    try {
      await waitForFile(join(home, '.qlb', 'locks', 'auto.lock'));
      await waitForOutput(first.child, 'auto:');
      const second = await start(['auto', '--once'], env).result();
      assert.equal(second.code, 3, second.stderr);
      assert.match(second.stderr, /auto-already-running/);
    } finally {
      first.child.kill('SIGTERM');
      await first.result();
      const later = await start(['auto', '--once'], env).result();
      assert.equal(later.code, 0, later.stderr);
      assert.equal(existsSync(join(home, '.qlb', 'locks', 'auto.lock')), true, 'release retains the lock file');
      close(root);
    }
  });

  it('plain --dry-run on an empty QLB_HOME creates no qlb.db and no backups', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-empty-'));
    const home = join(root, 'home');
    const config = defaultConfig(home);
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(home), config,
      loadConfig: () => config, home, registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['--dry-run'], ctx, {
        acquireFlock: async () => { throw new Error('dry run must not lock'); },
        runAuto: async () => ({ ticks: 1, decisions: [], executed: [] }),
      }), 0);
      assert.equal(existsSync(config.dbPath), false, 'dry run must not create qlb.db');
      assert.equal(existsSync(join(home, '.qlb', 'backups')), false, 'dry run must not create backups');
    } finally { close(root); }
  });

  it('the whole dry-run command on an orphan-journal fixture changes no file under QLB_HOME and makes no HTTP call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-command-'));
    const home = join(root, 'home');
    const env = testEnv(home);
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const paths = claudePaths({ home, env });
    const orphan = claudeSwitchJournalPath({ home });
    const journal: ClaudeSwitchJournal = {
      v: 1, provider: 'anthropic', attemptId: 'orphaned-fixture', from: 'from', to: 'to', trigger: 'auto', by: 'fixture',
      republish: false, injected: false, detail: null, decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null },
      outgoingKind: null, bindingJson: null, step: 6, stagedBlobService: 'qlb:anthropic:staged-rollback:fixture',
      stagedAccount: 'qlb', stagedWritten: false, keychainService: paths.keychainService, configPath: paths.globalConfigPath,
      configText: null, configWrittenHash: null, fromOauthAccount: null, credentialsWrittenHash: null,
      credentialsWriteStarted: false, credentialsWritten: false, configWriteStarted: false, configWritten: false,
      closed: null, startedAt: 1, owner: { pid: 999_999, lstart: 'dead fixture owner' },
    };
    mkdirSync(join(orphan, '..'), { recursive: true });
    writeFileSync(orphan, `${JSON.stringify(journal)}\n`);
    const probe = join(root, 'fetch-probe.cjs');
    const called = join(root, 'fetch-called');
    writeFileSync(probe, `const fs = require('node:fs'); global.fetch = () => { fs.writeFileSync(${JSON.stringify(called)}, 'called'); throw new Error('fetch must not run'); };\n`);
    const before = snapshot(home);
    const contents = storeContents(config.dbPath);
    try {
      const result = await start(['auto', '--once', '--dry-run', '--json'], testEnv(home, {
        NODE_OPTIONS: `--require=${probe}`,
      })).result();
      assert.equal(result.code, 0, result.stderr);
      const receipt = JSON.parse(result.stdout) as { ticks: number; decisions: unknown[]; executed: unknown[] };
      assert.equal(receipt.ticks, 1);
      assert.equal(Array.isArray(receipt.decisions), true);
      assert.deepEqual(receipt.executed, []);
      assert.equal(existsSync(called), false, 'dry run must not make an HTTP request');
      const after = new Map([...snapshot(home)].filter(([name]) => !SIDECAR.test(name)));
      assert.deepEqual(after, before, 'dry run must not create, change, or remove a QLB_HOME file other than the store\'s -wal and -shm');
      assert.deepEqual(storeContents(config.dbPath), contents);
    } finally {
      close(root);
    }
  });

  it('dry run never reconciles an unfinished journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-no-reconcile-'));
    const home = join(root, 'home');
    const env = testEnv(home);
    const paths = claudePaths({ home, env });
    const journalPath = claudeSwitchJournalPath({ home });
    const journal: ClaudeSwitchJournal = {
      v: 1, provider: 'anthropic', attemptId: 'dry-orphan-fixture', from: 'from', to: 'to', trigger: 'auto', by: 'fixture',
      republish: false, injected: false, detail: null, decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null },
      outgoingKind: null, bindingJson: null, step: 6, stagedBlobService: 'qlb:anthropic:staged-rollback:dry-fixture',
      stagedAccount: 'qlb', stagedWritten: false, keychainService: paths.keychainService, configPath: paths.globalConfigPath,
      configText: null, configWrittenHash: null, fromOauthAccount: null, credentialsWrittenHash: null,
      credentialsWriteStarted: false, credentialsWritten: false, configWriteStarted: false, configWritten: false,
      closed: null, startedAt: 1, owner: { pid: 999_999, lstart: 'dead fixture owner' },
    };
    createClaudeSwitchJournal(journal, { home, env, configPath: paths.globalConfigPath, keychainService: paths.keychainService });
    const deps: ClaudeSwitchDeps = {
      store: { findCommittedSwitchByAttempt: () => null, recordSwitch: () => 1 } as unknown as ClaudeSwitchDeps['store'],
      slots: {} as ClaudeSwitchDeps['slots'], live: { backend: new MockKeychain(), paths, account: 'fixture' },
      readConfig: () => ({}), resolveProfile: async () => null,
      consume: { postRefresh: async () => ({ status: 500, body: '' }) }, cswapProcesses: () => [], env, home,
      now: () => 1, by: 'qlb-auto', attempt: 'fixture', stillTheSameProcess: async () => false,
    };
    try {
      const output = await runAuto({ once: true, dryRun: true }, {
        makeDryBinding: () => ({
          close: () => {}, admit: () => ({ ok: true }), reconcile: () => reconcileClaudeSwitch(deps),
          tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
        }),
        log: () => {},
      });
      assert.equal(output.ticks, 1);
      assert.equal(existsSync(journalPath), true, 'dry run must not reconcile an unfinished journal');
    } finally {
      close(root);
    }
  });

  it('isolates the shared flock helper from a fcntl.py in the caller cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-flock-isolated-'));
    const home = join(root, 'home');
    const cwd = join(root, 'caller');
    const marker = join(root, 'planted-fcntl-ran');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'fcntl.py'), `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('ran')\n`);
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    store.close();
    try {
      const result = await start(['auto', '--once'], testEnv(home), cwd).result();
      assert.equal(result.code, 0, result.stderr);
      assert.equal(existsSync(marker), false, 'the planted fcntl module must not run');
    } finally {
      close(root);
    }
  });

  it('stops after the current tick when the held lock helper disappears', async () => {
    let loseLock: (error: Error) => void = () => {};
    const lost = new Promise<Error>((resolve) => { loseLock = resolve; });
    let ticks = 0;
    await assert.rejects(runAuto({}, {
      stopWhen: lost,
      makeLiveBinding: () => ({
        store: { setConfig: () => {} }, close: () => {}, reconcile: async () => {}, poll: async () => [],
        tick: async () => {
          loseLock(new Error('fcntl flock helper exited unexpectedly (SIGTERM)'));
          await Promise.resolve();
          ticks += 1;
          return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
        },
      }),
      assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], log: () => {},
    }), /flock helper exited unexpectedly/);
    assert.equal(ticks, 1, 'the in-flight tick completes before the loop stops');
  });

  it('does not begin a tick when the lease was already lost before runAuto starts', async () => {
    const lost = new Error('fcntl flock helper exited unexpectedly (SIGTERM)');
    let reconciles = 0;
    let ticks = 0;
    await assert.rejects(runAuto({ once: true }, {
      stopWhen: Promise.resolve(lost), stopIf: () => lost,
      makeLiveBinding: () => ({
        store: { setConfig: () => {} }, close: () => {},
        reconcile: async () => { reconciles += 1; }, poll: async () => [],
        tick: async () => {
          ticks += 1;
          return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
        },
      }),
      assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], log: () => {},
    }), /flock helper exited unexpectedly/);
    assert.equal(reconciles, 0);
    assert.equal(ticks, 0);
  });

  it('does not switch when the lease is lost after polling and before the tick', async () => {
    const lostError = new Error('fcntl flock helper exited unexpectedly (SIGTERM)');
    let loseLock: (error: Error) => void = () => {};
    const lost = new Promise<Error>((resolve) => { loseLock = resolve; });
    let currentLoss: Error | undefined;
    let ticks = 0;
    await assert.rejects(runAuto({ once: true }, {
      stopWhen: lost, stopIf: () => currentLoss,
      makeLiveBinding: () => ({
        store: { setConfig: () => {} }, close: () => {}, reconcile: async () => {},
        poll: async () => {
          currentLoss = lostError;
          loseLock(lostError);
          return [];
        },
        tick: async () => {
          ticks += 1;
          return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
        },
      }),
      assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], log: () => {},
    }), /flock helper exited unexpectedly/);
    assert.equal(ticks, 0);
  });

  it('passes a synchronously lost lease to runAuto and returns exit 1', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-command-lost-'));
    const home = join(root, 'home');
    const loss = new Error('fcntl flock helper exited unexpectedly (SIGTERM)');
    const lease = Object.assign(async () => {}, { lost: Promise.resolve(loss), isLost: () => loss });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(home),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home,
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let ticks = 0;
    try {
      const code = await runExecutingCommand({ command: {
        name: 'auto', execute: (args, context) => runAutoCommand(args, context, {
          acquireFlock: async () => lease,
          runAuto: (options, dependencies) => runAuto(options, {
            ...dependencies,
            makeLiveBinding: () => ({
              store: { setConfig: () => {} }, close: () => {}, reconcile: async () => {}, poll: async () => [],
              tick: async () => {
                ticks += 1;
                return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } };
              },
            }),
            assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [],
          }),
        }),
      }, args: ['--once'] }, ctx);
      assert.equal(code, 1);
      assert.equal(ticks, 0);
      assert.deepEqual(stdout, []);
      assert.match(stderr.join('\n'), /flock helper exited unexpectedly/);
    } finally {
      close(root);
    }
  });

  it('usage-5xx requires the fault-injection environment before admission or locking', async () => {
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(mkdtempSync(join(tmpdir(), 'qlb-auto-inject-env-'))),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: mkdtempSync(join(tmpdir(), 'qlb-auto-inject-env-home-')),
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['--once', '--inject', 'usage-5xx', 'anthropic'], ctx, {
        acquireFlock: async () => { throw new Error('must not lock'); }, runAuto: async () => { throw new Error('must not admit'); },
      }), 2);
      assert.match(stderr.join('\n'), /requires QLB_FAULT_INJECTION=1/);
    } finally { close(ctx.home); close(ctx.env.QLB_HOME!); }
  });

  it('usage-5xx rejects dry-run placement before admission or locking', async () => {
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: (line) => stderr.push(line), env: testEnv(mkdtempSync(join(tmpdir(), 'qlb-auto-inject-dry-')), { QLB_FAULT_INJECTION: '1' }),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: mkdtempSync(join(tmpdir(), 'qlb-auto-inject-dry-home-')),
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['--once', '--dry-run', '--inject', 'usage-5xx', 'anthropic'], ctx, {
        acquireFlock: async () => { throw new Error('must not lock'); }, runAuto: async () => { throw new Error('must not admit'); },
      }), 2);
      assert.match(stderr.join('\n'), /usage: qlb auto/);
    } finally { close(ctx.home); close(ctx.env.QLB_HOME!); }
  });

  it('usage-5xx rejects a continuous-loop placement before locking', async () => {
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(mkdtempSync(join(tmpdir(), 'qlb-auto-inject-loop-')), { QLB_FAULT_INJECTION: '1' }),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: mkdtempSync(join(tmpdir(), 'qlb-auto-inject-loop-home-')),
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      assert.equal(await runAutoCommand(['--inject', 'usage-5xx', 'anthropic'], ctx, {
        acquireFlock: async () => { throw new Error('must not lock'); }, runAuto: async () => { throw new Error('must not admit'); },
      }), 2);
    } finally { close(ctx.home); close(ctx.env.QLB_HOME!); }
  });

  it('runAuto rejects usage-5xx outside a live once run', async () => {
    const env = new Proxy({}, { get: () => { throw new Error('must not resolve environment'); } }) as NodeJS.ProcessEnv;
    await assert.rejects(runAuto({ inject: { kind: 'usage-5xx', provider: 'anthropic' } }, { env }), AutoAdmissionRefused);
  });

  it('usage-5xx passes only the fault descriptor through the locked once run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-inject-once-'));
    const ctx: CommandContext = {
      stdout: () => undefined, stderr: () => undefined, env: testEnv(root, { QLB_FAULT_INJECTION: '1' }),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: root,
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    let locked = 0;
    try {
      assert.equal(await runAutoCommand(['--once', '--inject', 'usage-5xx', 'anthropic', '--json'], ctx, {
        acquireFlock: async () => { locked += 1; return async () => undefined; },
        runAuto: async (options) => {
          assert.deepEqual(options.inject, { kind: 'usage-5xx', provider: 'anthropic' });
          return { ticks: 1, decisions: [], executed: [] };
        },
      }), 0);
      assert.equal(locked, 1);
    } finally { close(root); }
  });

  it('usage-5xx reaches the poll and tick seams without a credential payload', async () => {
    let pollInject: unknown;
    let tickInject: unknown;
    await runAuto({ once: true, inject: { kind: 'usage-5xx', provider: 'anthropic' } }, {
      makeLiveBinding: () => ({
        store: { setConfig: () => {} }, close: () => {}, reconcile: async () => {},
        poll: async (inject) => { pollInject = inject; return []; },
        tick: async (_accounts, inject) => { tickInject = inject; return { decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 1 } }; },
      }),
      assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], log: () => {},
    });
    assert.deepEqual(pollInject, { kind: 'usage-5xx', provider: 'anthropic' });
    assert.deepEqual(tickInject, { kind: 'usage-5xx', provider: 'anthropic' });
  });

  it('no token-shaped string reaches stdout or stderr', async () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: testEnv(mkdtempSync(join(tmpdir(), 'qlb-auto-redact-'))),
      config: {} as CommandContext['config'], loadConfig: () => { throw new Error('not used'); }, home: mkdtempSync(join(tmpdir(), 'qlb-auto-redact-home-')),
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    try {
      const code = await runExecutingCommand({ command: {
        name: 'auto', execute: (args, context) => runAutoCommand(args, context, {
          acquireFlock: async () => { throw new Error('dry run must not lock'); },
          runAuto: async (_options, dependencies) => {
            dependencies.log?.(`auto: ${secret}`);
            return { ticks: 1, decisions: [{ kind: 'stay', reason: secret, unhealthyTicks: 0 }], executed: [] } as unknown as import('../src/auto').AutoRunResult;
          },
        }),
      }, args: ['--once', '--dry-run', '--json'] }, ctx);
      assert.equal(code, 0);
      assert.equal(`${stdout.join('\n')}\n${stderr.join('\n')}`.includes(secret), false);
      assert.match(stdout[0]!, /\[redacted\]/);
      assert.match(stderr[0]!, /\[redacted\]/);
    } finally {
      close(ctx.home);
      close(ctx.env.QLB_HOME!);
    }
  });
});

describe('qlb auto --dry-run with no store (TC-4, H2)', () => {
  function listTree(root: string): string[] {
    return readdirSync(root, { recursive: true, withFileTypes: true })
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length))
      .sort();
  }

  async function dryRun(home: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
    const env = testEnv(home, extraEnv);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env,
      config: resolveConfig({ env, home, argv: [], warn: () => {} }), loadConfig: () => { throw new Error('not used'); }, home,
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; throw new Error('a dry run with no store must not fetch'); }) as typeof fetch;
    try {
      const code = await runExecutingCommand({ command: autoCommand, args }, ctx);
      assert.equal(fetched, 0);
      return { code, stdout, stderr };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  it('the real dry-run command on a home with no qlb.db refuses no-store and creates no file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-auto-no-store-'));
    try {
      const before = listTree(home);
      for (const args of [['--dry-run'], ['--once', '--dry-run'], ['--dry-run', '--json']]) {
        const result = await dryRun(home, args);
        assert.equal(result.code, 3, args.join(' '));
        assert.deepEqual(result.stderr, ['qlb auto: refused: no-store'], args.join(' '));
        assert.deepEqual(result.stdout, [], args.join(' '));
      }
      assert.deepEqual(listTree(home), before);
      assert.equal(existsSync(join(home, '.qlb', 'qlb.db')), false);
    } finally {
      close(home);
    }
  });

  it('a dry run with an explicit missing db path refuses no-store', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-auto-no-store-path-'));
    try {
      mkdirSync(join(home, '.qlb'), { recursive: true });
      writeFileSync(join(home, '.qlb', 'qlb.db'), '');
      const mistyped = join(home, 'elsewhere', 'qbl.db');
      const before = listTree(home);
      const result = await dryRun(home, ['--dry-run'], { QLB_DB_PATH: mistyped });
      assert.equal(result.code, 3);
      assert.deepEqual(result.stderr, ['qlb auto: refused: no-store']);
      assert.deepEqual(result.stdout, []);
      assert.deepEqual(listTree(home), before);
    } finally {
      close(home);
    }
  });

  it('a dry run closes its read-only connection when its first config read throws', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-auto-no-config-'));
    try {
      const dbPath = join(home, 'qlb.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE unrelated (id INTEGER)');
      db.close();
      const { dev, ino } = statSync(dbPath);
      await assert.rejects(runAuto({ once: true, dryRun: true }, { config: { ...defaultConfig(home), dbPath }, log: () => {} }), /no such table: config/);
      const open: number[] = [];
      for (let fd = 0; fd < 1024; fd += 1) {
        try {
          const st = fstatSync(fd);
          if (st.dev === dev && st.ino === ino) open.push(fd);
        } catch {}
      }
      assert.deepEqual(open, []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a dry run on an invalid store file still exits 1', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-auto-invalid-store-'));
    try {
      mkdirSync(join(home, '.qlb'), { recursive: true });
      writeFileSync(join(home, '.qlb', 'qlb.db'), 'this is not a sqlite database, it is padding '.repeat(200));
      const result = await dryRun(home, ['--dry-run']);
      assert.equal(result.code, 1);
      assert.equal(result.stderr.some((line) => line.includes('no-store')), false);
      assert.deepEqual(result.stdout, []);
    } finally {
      close(home);
    }
  });
});

describe('qlb auto --dry-run reads committed WAL changes and leaves the store unchanged (SAN-257)', () => {
  const RAISE_ACTIVE = "UPDATE snapshots SET used_pct = 95 WHERE account_id = 'active' AND bucket = '7d'";

  function seeded(): { root: string; home: string; dbPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'qlb-auto-dry-wal-'));
    const home = join(root, 'home');
    const { dbPath } = defaultConfig(home);
    const store = openStore(dbPath);
    const repository = SqliteClaudeSlotRepository.open(dbPath);
    try {
      beginCutover(store, 1);
      assert.equal(transition(store, 'cutover', 2).ok, true);
      const fetchedAt = Date.now() - 60_000;
      for (const [index, accountId] of ['active', 'next'].entries()) {
        repository.createSlot({ accountId, slotNum: index + 1, configJson: '{}', fingerprint: null, prevFingerprint: null, addedAt: fetchedAt });
        for (const bucket of ['5h', '7d']) store.upsertSnapshot(accountId, bucket, { usedPct: 10, fetchedAt, source: 'provider-poll', confidence: 'authoritative' });
      }
      store.setActiveLogin('anthropic', 'active', 'fixture', fetchedAt);
    } finally {
      repository.close();
      store.close();
    }
    return { root, home, dbPath };
  }

  async function predict(home: string, env: NodeJS.ProcessEnv = {}): Promise<{ kind: string; targetId?: string }> {
    const result = await start(['auto', '--once', '--dry-run', '--json'], testEnv(home, env)).result();
    assert.equal(result.code, 0, result.stderr);
    return (JSON.parse(result.stdout) as { decisions: Array<{ kind: string; targetId?: string }> }).decisions[0];
  }

  function assertSwitchesToNext(decision: { kind: string; targetId?: string }): void {
    assert.equal(decision.kind, 'switch', JSON.stringify(decision));
    assert.equal(decision.targetId, 'next');
  }

  it('(a) reads a live writer\'s committed WAL frames beside its -shm', async () => {
    const f = seeded();
    const writer = new DatabaseSync(f.dbPath);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec(RAISE_ACTIVE);
      assert.equal(existsSync(`${f.dbPath}-shm`), true);
      const before = storeContents(f.dbPath);
      assertSwitchesToNext(await predict(f.home));
      assert.deepEqual(storeContents(f.dbPath), before);
    } finally { writer.close(); close(f.root); }
  });

  it('(b) reads committed WAL frames that have no -shm beside them', async () => {
    const f = seeded();
    try {
      commitToWalWithoutShm(f.dbPath, RAISE_ACTIVE);
      assert.equal(existsSync(`${f.dbPath}-shm`), false);
      const before = storeContents(f.dbPath);
      assertSwitchesToNext(await predict(f.home));
      assert.deepEqual(storeContents(f.dbPath), before);
    } finally { close(f.root); }
  });

  it('(b) reads them through a symlinked store path', async () => {
    const f = seeded();
    try {
      commitToWalWithoutShm(f.dbPath, RAISE_ACTIVE);
      const link = join(f.root, 'linked', 'qlb.db');
      mkdirSync(join(f.root, 'linked'));
      symlinkSync(f.dbPath, link);
      const before = storeContents(f.dbPath);
      assertSwitchesToNext(await predict(f.home, { QLB_DB_PATH: link }));
      assert.deepEqual(storeContents(f.dbPath), before);
    } finally { close(f.root); }
  });

  it('(c) reads a checkpointed WAL that has no -shm beside it', async () => {
    const f = seeded();
    try {
      commitAndCheckpointWithoutShm(f.dbPath, RAISE_ACTIVE);
      assert.ok(statSync(`${f.dbPath}-wal`).size > 32);
      assert.equal(existsSync(`${f.dbPath}-shm`), false);
      const before = storeContents(f.dbPath);
      assertSwitchesToNext(await predict(f.home));
      assert.deepEqual(storeContents(f.dbPath), before);
    } finally { close(f.root); }
  });

  it('(d) reads a commit that lands after the store is opened', async () => {
    const f = seeded();
    const writer = new DatabaseSync(f.dbPath);
    try {
      let before: StoreContents | undefined;
      const result = await runAuto({ once: true, dryRun: true }, {
        config: defaultConfig(f.home),
        assertAdmitted: () => {
          writer.exec(RAISE_ACTIVE);
          before = storeContents(f.dbPath);
          return { ok: true };
        },
        log: () => {},
      });
      assertSwitchesToNext(result.decisions[0] as { kind: string; targetId?: string });
      assert.deepEqual(storeContents(f.dbPath), before);
    } finally { writer.close(); close(f.root); }
  });
});
