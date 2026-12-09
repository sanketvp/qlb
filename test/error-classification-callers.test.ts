import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { exitCodeForError, runExecutingCommand } from '../src/app';
import { AutoAdmissionRefused, runAuto, type LiveBinding } from '../src/auto';
import type { CodexTickBinding } from '../src/auto/openai-codex';
import { runAutoCommand, type AutoCommandDeps } from '../src/commands/auto';
import { MigratePathError } from '../src/migrate-paths';
import type { CommandContext, CommandDefinition } from '../src/registry';

// TC-14: callers classify thrown values through the redactor's bounded
// helpers. A hostile thrown value must neither hang nor crash the caller.

const MAX_PROTOTYPE_STEPS = 32;
// The escape hatch makes an unbounded walk on main fail instead of hanging the suite.
const ESCAPE_HATCH = 1000;

interface Probe { steps: number }

/** C: a proxy whose prototype is itself. */
function cyclicProxy(probe: Probe): object {
  const cyclic: object = new Proxy({}, {
    getPrototypeOf() {
      probe.steps += 1;
      if (probe.steps > ESCAPE_HATCH) throw new Error('unbounded prototype walk');
      return cyclic;
    },
  });
  return cyclic;
}

/** C, endless variant: every prototype is a fresh proxy, so cycle detection never fires. */
function endlessProxy(probe: Probe): object {
  const handler: ProxyHandler<object> = {
    getPrototypeOf() {
      probe.steps += 1;
      if (probe.steps > ESCAPE_HATCH) throw new Error('unbounded prototype walk');
      return new Proxy({}, handler);
    },
  };
  return new Proxy({}, handler);
}

interface GetterProbe { ran: number }

/** G(key) via a proxy whose get trap throws for key. */
function throwingGetTrap(key: string, probe: GetterProbe, target: object = {}): object {
  return new Proxy(target, {
    get(inner, property, receiver) {
      if (property === key) {
        probe.ran += 1;
        throw new Error(`getter ${key} ran`);
      }
      return Reflect.get(inner, property, receiver);
    },
  });
}

/** G(key) via a non-enumerable throwing accessor on the value itself. */
function throwingAccessor<T extends object>(key: string, probe: GetterProbe, target: T): T {
  Object.defineProperty(target, key, {
    configurable: true,
    get() {
      probe.ran += 1;
      throw new Error(`getter ${key} ran`);
    },
  });
  return target;
}

// These commands never open a store or lock, so home only needs to be a path.
const UNUSED_HOME = join(tmpdir(), 'qlb-tc14-unused-home');

function commandContext(stderr: string[]): CommandContext {
  const home = UNUSED_HOME;
  return {
    stdout: () => undefined,
    stderr: (line) => stderr.push(line),
    env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home },
    config: { dbPath: join(home, 'qlb.db') } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

function throwingCommand(value: () => unknown): CommandDefinition {
  return { name: 'tc14-throw', execute: async () => { throw value(); } };
}

function autoDeps(thrown: () => unknown): AutoCommandDeps {
  return {
    acquireFlock: async () => { throw new Error('dry run must not lock'); },
    runAuto: async () => { throw thrown(); },
  };
}

/** Runs runAutoCommand through the registry path, as `qlb auto` does. */
function autoThroughRegistry(thrown: () => unknown, stderr: string[]): Promise<number> {
  const command: CommandDefinition = {
    name: 'tc14-auto',
    execute: (args, ctx) => runAutoCommand(args, ctx, autoDeps(thrown)),
  };
  return runExecutingCommand({ command, args: ['--once', '--dry-run'] }, commandContext(stderr));
}

function liveBinding(reconcile: () => Promise<void>): LiveBinding {
  return {
    store: { setConfig: () => { throw new Error('a failed tick must not write a heartbeat'); } },
    close: () => undefined,
    reconcile,
    poll: async () => { throw new Error('poll must not run after a failed reconcile'); },
    tick: async () => { throw new Error('tick must not run after a failed reconcile'); },
  };
}

function runOnceWithReconcileThrowing(thrown: () => unknown, log: string[]) {
  return runAuto({ once: true }, {
    env: { QLB_TEST_MODE: '1' },
    home: UNUSED_HOME,
    config: { dbPath: join(UNUSED_HOME, 'qlb.db') } as never,
    assertAdmitted: () => ({ ok: true }),
    listCswapProcesses: () => [],
    makeLiveBinding: () => liveBinding(async () => { throw thrown(); }),
    // The shipped flag is on, so a Codex tick follows; this one keeps the unused home unused.
    makeCodexBinding: (): CodexTickBinding => ({ close: () => {}, tick: async () => ({ scope: 'maintenance', reason: 'no-stage-start' }) }),
    log: (line) => log.push(line),
    signals: { on: () => undefined, removeListener: () => undefined },
  });
}

describe('exitCodeForError classifies hostile thrown values safely (TC-14)', () => {
  it('C: a cyclic or endless prototype proxy exits 1 within the bound', () => {
    // exitCodeForError walks the chain at most twice: once for the class, once for exitCode.
    for (const make of [cyclicProxy, endlessProxy]) {
      const probe: Probe = { steps: 0 };
      assert.equal(exitCodeForError(make(probe)), 1);
      assert.ok(probe.steps <= 2 * MAX_PROTOTYPE_STEPS, `${make.name} took ${probe.steps} steps`);
    }
  });

  it("G('exitCode'): returns 1 without running a throwing exitCode getter", () => {
    const trap: GetterProbe = { ran: 0 };
    assert.equal(exitCodeForError(throwingGetTrap('exitCode', trap)), 1);
    assert.equal(trap.ran, 0);

    const accessor: GetterProbe = { ran: 0 };
    assert.equal(exitCodeForError(throwingAccessor('exitCode', accessor, new Error('boom'))), 1);
    assert.equal(accessor.ran, 0);
  });

  it('real errors keep their exit codes', () => {
    assert.equal(exitCodeForError(new MigratePathError('--input', 'path must be a string')), 2);
    assert.equal(exitCodeForError(Object.assign(new Error('owned-by-pi-migrate'), { exitCode: 3 })), 3);
    assert.equal(exitCodeForError(Object.assign(new Error('other'), { exitCode: 2 })), 1);
    assert.equal(exitCodeForError(new Error('plain')), 1);
    assert.equal(exitCodeForError('string'), 1);
    assert.equal(exitCodeForError(null), 1);
    assert.equal(exitCodeForError(undefined), 1);
  });
});

describe('runExecutingCommand survives hostile thrown values (TC-14)', () => {
  it('C: reports [unreadable] and exits 1 within the bound', async () => {
    // redactError plus exitCodeForError: at most three bounded walks.
    for (const make of [cyclicProxy, endlessProxy]) {
      const probe: Probe = { steps: 0 };
      const thrown = make(probe);
      const stderr: string[] = [];
      assert.equal(await runExecutingCommand({ command: throwingCommand(() => thrown), args: [] }, commandContext(stderr)), 1);
      assert.deepEqual(stderr, ['qlb tc14-throw: [unreadable]']);
      assert.ok(probe.steps <= 3 * MAX_PROTOTYPE_STEPS, `${make.name} took ${probe.steps} steps`);
    }
  });

  it("G('exitCode'): exits 1 without running a throwing exitCode getter", async () => {
    for (const make of [
      (probe: GetterProbe) => throwingGetTrap('exitCode', probe),
      (probe: GetterProbe) => throwingAccessor('exitCode', probe, new Error('boom')),
    ]) {
      const probe: GetterProbe = { ran: 0 };
      const thrown = make(probe);
      const stderr: string[] = [];
      assert.equal(await runExecutingCommand({ command: throwingCommand(() => thrown), args: [] }, commandContext(stderr)), 1);
      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]!.startsWith('qlb tc14-throw: '), stderr[0]);
      assert.equal(probe.ran, 0);
    }
  });

  it('a real exitCode 3 error still exits 3', async () => {
    const stderr: string[] = [];
    const thrown = Object.assign(new Error('dual-ownership'), { exitCode: 3 });
    assert.equal(await runExecutingCommand({ command: throwingCommand(() => thrown), args: [] }, commandContext(stderr)), 3);
    assert.deepEqual(stderr, ['qlb tc14-throw: dual-ownership']);
  });

  it('a thrown function with an own exitCode 3 exits 1 (generic failure)', async () => {
    const stderr: string[] = [];
    const thrown = Object.assign(() => undefined, { exitCode: 3 });
    assert.equal(await runExecutingCommand({ command: throwingCommand(() => thrown), args: [] }, commandContext(stderr)), 1);
    assert.equal(stderr.length, 1);
    assert.ok(stderr[0]!.startsWith('qlb tc14-throw: '), stderr[0]);
  });
});

describe('the auto tick survives hostile thrown values (TC-14)', () => {
  it('A1: C from reconcile is logged as [unreadable] and the run resolves', async () => {
    // The tick catch's class check plus redactError: at most two bounded walks.
    for (const make of [cyclicProxy, endlessProxy]) {
      const probe: Probe = { steps: 0 };
      const thrown = make(probe);
      const log: string[] = [];
      const result = await runOnceWithReconcileThrowing(() => thrown, log);
      assert.equal(result.ticks, 0);
      assert.deepEqual(log, ['auto: tick error: [unreadable]', 'auto: codex(maintenance,no-stage-start)']);
      assert.ok(probe.steps <= 2 * MAX_PROTOTYPE_STEPS, `${make.name} took ${probe.steps} steps`);
    }
  });

  it("A1: G('code') from reconcile is logged and retried without running the getter", async () => {
    for (const make of [
      (probe: GetterProbe) => throwingGetTrap('code', probe),
      (probe: GetterProbe) => throwingAccessor('code', probe, new Error('reconcile failed')),
    ]) {
      const probe: GetterProbe = { ran: 0 };
      const thrown = make(probe);
      const log: string[] = [];
      const result = await runOnceWithReconcileThrowing(() => thrown, log);
      assert.equal(result.ticks, 0);
      assert.equal(log.length, 2);
      assert.ok(log[0]!.startsWith('auto: tick error: '), log[0]);
      assert.equal(log[1], 'auto: codex(maintenance,no-stage-start)');
      assert.equal(probe.ran, 0);
    }
  });

  it('A1-R: a recognised refusal with a throwing code accessor is rethrown unchanged', async () => {
    const probe: GetterProbe = { ran: 0 };
    const refusal = throwingAccessor('code', probe, new AutoAdmissionRefused('drill-active'));
    const log: string[] = [];
    await assert.rejects(runOnceWithReconcileThrowing(() => refusal, log), (error: unknown) => error === refusal);
    assert.deepEqual(log, []);
    assert.equal(probe.ran, 0);
  });
});

describe('qlb auto classifies hostile thrown values safely (TC-14)', () => {
  it('A2: C or a non-refusal G(code) from runAuto is rethrown and the registry exits 1', async () => {
    const probe: Probe = { steps: 0 };
    const cyclic = cyclicProxy(probe);
    const stderr: string[] = [];
    assert.equal(await autoThroughRegistry(() => cyclic, stderr), 1);
    assert.deepEqual(stderr, ['qlb tc14-auto: [unreadable]']);
    assert.ok(probe.steps <= 4 * MAX_PROTOTYPE_STEPS, `cyclic took ${probe.steps} steps`);

    for (const make of [
      (getter: GetterProbe) => throwingGetTrap('code', getter),
      (getter: GetterProbe) => throwingAccessor('code', getter, new Error('runAuto failed')),
    ]) {
      const getter: GetterProbe = { ran: 0 };
      const thrown = make(getter);
      const lines: string[] = [];
      assert.equal(await autoThroughRegistry(() => thrown, lines), 1);
      assert.equal(lines.length, 1);
      assert.equal(getter.ran, 0);
    }
  });

  it('A3: real refusals still exit 3 with their text', async () => {
    const drill: string[] = [];
    assert.equal(await autoThroughRegistry(() => new AutoAdmissionRefused('drill-active'), drill), 3);
    assert.deepEqual(drill, ['qlb auto: refused: drill-active; finish with qlb lifecycle drill-done']);

    const generic: string[] = [];
    assert.equal(await autoThroughRegistry(() => new AutoAdmissionRefused('cutover-not-ready'), generic), 3);
    assert.deepEqual(generic, ['qlb auto: refused: cutover-not-ready']);
  });

  it('A4 (R1): a refusal whose code accessor throws exits 3 as [unreadable] without running it', async () => {
    const probe: GetterProbe = { ran: 0 };
    const refusal = throwingAccessor('code', probe, new AutoAdmissionRefused('drill-active'));
    const stderr: string[] = [];
    assert.equal(await runAutoCommand(['--once', '--dry-run'], commandContext(stderr), autoDeps(() => refusal)), 3);
    assert.deepEqual(stderr, ['qlb auto: refused: [unreadable]']);
    assert.equal(probe.ran, 0);
  });

  it('A4 (R2): a proxied refusal whose get trap throws on code exits 3 with its data code', async () => {
    const probe: GetterProbe = { ran: 0 };
    const refusal = throwingGetTrap('code', probe, new AutoAdmissionRefused('drill-active'));
    const stderr: string[] = [];
    assert.equal(await runAutoCommand(['--once', '--dry-run'], commandContext(stderr), autoDeps(() => refusal)), 3);
    assert.deepEqual(stderr, ['qlb auto: refused: drill-active; finish with qlb lifecycle drill-done']);
    assert.equal(probe.ran, 0);
  });
});
