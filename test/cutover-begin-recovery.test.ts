import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { createCutoverCommand, cutoverBegin } from '../src/commands/cutover';
import lifecycleCommand from '../src/commands/lifecycle';
import { defaultConfig } from '../src/config';
import { launchctlCswapAgent, type CswapAgent, type CswapAgentResult } from '../src/cswap-agent';
import {
  CUTOVER_BEGIN_IN_PROGRESS, abortCutoverBegin, beginCutover, claimCutoverBegin, phase, readCutoverBeginOwner, startCutoverBegin,
} from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';

type Step = keyof CswapAgent;
type Results = Partial<Record<Step, CswapAgentResult>>;
type Behaviors = Partial<Record<Step, 'die' | 'hang' | CswapAgentResult>>;

const CHILD = join(__dirname, '..', '..', 'test', 'support', 'cutover-child.cjs');
const OWNER_KEY = 'cutover.beginOwner';

describe('interrupted cutover begin (SAN-237)', () => {
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qlb-cutover-recovery-'));
    dbPath = join(root, 'qlb.db');
    openStore(dbPath).close();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function context(output: string[]): CommandContext {
    const config = { ...defaultConfig(root), dbPath };
    return {
      stdout: (line) => output.push(line), stderr: (line) => output.push(line),
      env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root },
      config, loadConfig: () => config, home: root,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
  }

  function childArgs(args: string[], behaviors: Behaviors): string[] {
    return ['--no-warnings', CHILD, JSON.stringify({ root, args, behaviors })];
  }

  function childEnvironment(path = process.env.PATH): NodeJS.ProcessEnv {
    return { PATH: path, QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root };
  }

  function runChild(args: string[], behaviors: Behaviors, path?: string): { code: number | null; signal: string | null; output: string; steps: string[] } {
    const child = spawnSync(process.execPath, childArgs(args, behaviors), { encoding: 'utf8', env: childEnvironment(path), timeout: 30_000 });
    const steps = child.stderr.split('\n').filter((line) => line.startsWith('agent:')).map((line) => line.slice('agent:'.length));
    return { code: child.status, signal: child.signal, output: child.stdout, steps };
  }

  async function hangingBegin(step: Step): Promise<ChildProcess> {
    const child = spawn(process.execPath, childArgs(['begin', '--json'], { [step]: 'hang' }), { env: childEnvironment(), stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      let seen = '';
      child.stderr!.on('data', (chunk) => { seen += String(chunk); if (seen.includes(`agent:${step}\n`)) resolve(); });
      child.once('exit', () => reject(new Error(`begin exited early: ${seen}`)));
    });
    return child;
  }

  async function kill(child: ChildProcess): Promise<void> {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  }

  function recordingAgent(results: Results = {}): { agent: CswapAgent; steps: Step[] } {
    const steps: Step[] = [];
    const step = (name: Step) => () => { steps.push(name); return results[name] ?? { ok: true }; };
    return {
      steps,
      agent: { bootout: step('bootout'), disable: step('disable'), movePlist: step('movePlist'), restorePlist: step('restorePlist'), drain: step('drain') },
    };
  }

  async function run(args: string[], results: Results = {}): Promise<{ code: number; output: string; steps: Step[] }> {
    const { agent, steps } = recordingAgent(results);
    return { ...(await runWith(agent, args)), steps };
  }

  async function runWith(agent: CswapAgent, args: string[]): Promise<{ code: number; output: string }> {
    const output: string[] = [];
    const code = await runExecutingCommand({ command: createCutoverCommand({ makeAgent: () => agent }), args }, context(output));
    return { code, output: output.join('\n') };
  }

  function current(): ReturnType<typeof phase> {
    const store = openStore(dbPath);
    try { return phase(store); } finally { store.close(); }
  }

  function pathWithPs(pid: number, answer: string): string {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\ncase " $* " in *" ${pid} "*) ${answer};; esac\nexec /bin/ps "$@"\n`);
    chmodSync(join(bin, 'ps'), 0o755);
    return `${bin}:${process.env.PATH}`;
  }

  /** The production adapter over a launchd whose bootout returns at once and finishes later. */
  function simulatedLaunchd(teardownMs: number): { agent: CswapAgent; bootstraps(): number; loaded(): boolean; wait(ms: number): void } {
    const plist = join(root, 'Library', 'LaunchAgents', 'com.cswap.auto.plist');
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(plist, '');
    let clock = 0;
    let goneAt = Infinity;
    let bootstraps = 0;
    const loaded = () => clock < goneAt;
    const agent = launchctlCswapAgent({
      exec: (_file, [verb]) => {
        if (verb === 'print' && !loaded()) throw Object.assign(new Error('Could not find service'), { status: 113 });
        if (verb === 'bootout') {
          if (!loaded()) throw Object.assign(new Error('Boot-out failed: 3: No such process'), { status: 3 });
          if (goneAt === Infinity) goneAt = clock + teardownMs;
        }
        if (verb === 'bootstrap') { bootstraps += 1; goneAt = Infinity; }
      },
      fs: {
        exists: existsSync, readFile: (path) => readFileSync(path, 'utf8'), rename: renameSync,
        mkdir: (path) => { mkdirSync(path, { recursive: true }); },
      },
      uid: () => 501, home: () => root, qlbHome: () => root,
      listProcesses: () => [], listSignalTargets: () => [],
      tryAcquireLock: () => () => {}, kill: () => {}, now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    return { agent, bootstraps: () => bootstraps, loaded, wait: (ms) => { clock += ms; } };
  }

  function sql(statement: string, ...values: Array<string | number>): void {
    const db = new DatabaseSync(dbPath);
    try { db.prepare(statement).run(...values); } finally { db.close(); }
  }

  function setOwner(value: string): void {
    sql('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', OWNER_KEY, value);
  }

  /** This process ran the command, so its pid is alive. Another start time stands for its exit. */
  function ownerDies(): void {
    setOwner(JSON.stringify({ lifecycleId: current().id, pid: process.pid, lstart: 'Sat Oct 25 12:00:00 2025' }));
  }

  function ownerRows(): unknown[] {
    const db = new DatabaseSync(dbPath);
    try { return db.prepare('SELECT value FROM config WHERE key = ?').all(OWNER_KEY); } finally { db.close(); }
  }

  function assertFenced(): void {
    assert.equal(current().state, 'cutting-over');
    assert.equal(current().note, CUTOVER_BEGIN_IN_PROGRESS);
  }

  function crashBegin(step: Step = 'movePlist'): void {
    assert.equal(runChild(['begin', '--json'], { [step]: 'die' }).signal, 'SIGKILL');
    assertFenced();
  }

  async function assertAbortRecovers(): Promise<void> {
    const abort = await run(['abort', '--json']);
    assert.equal(abort.code, 0, abort.output);
    assert.equal(current().state, 'aborted');
  }

  for (const step of ['bootout', 'disable', 'movePlist', 'drain'] as const) {
    it(`abort backs out a begin killed in ${step}`, async () => {
      crashBegin(step);

      const abort = await run(['abort', '--json']);

      assert.equal(abort.code, 0, abort.output);
      assert.deepEqual(JSON.parse(abort.output), { ok: true, state: 'aborted', nextStep: 'qlb lifecycle close 1 --note <why>' });
      assert.deepEqual(abort.steps, ['bootout', 'restorePlist']);
      assert.equal(current().state, 'aborted');
      assert.equal(current().note, 'cutover begin failed: cutover-begin-interrupted');
    });
  }

  it('a re-run begin backs out the interrupted one and does not start a new cycle', async () => {
    crashBegin();

    const again = await run(['begin', '--json']);

    assert.equal(again.code, 3, again.output);
    assert.deepEqual(JSON.parse(again.output), {
      ok: false, code: 'cutover-begin-interrupted', state: 'aborted', nextStep: 'qlb lifecycle close 1 --note <why>',
    });
    assert.deepEqual(again.steps, ['bootout', 'restorePlist']);
    assert.equal(current().state, 'aborted');
  });

  it('the next cycle starts after the recovered row is closed', async () => {
    crashBegin();
    await assertAbortRecovers();
    const output: string[] = [];
    assert.equal(await runExecutingCommand({ command: lifecycleCommand, args: ['close', '1', '--note', 'recovered'] }, context(output)), 0, output.join('\n'));

    const begin = await run(['begin', '--json']);

    assert.deepEqual(JSON.parse(begin.output), { ok: true, state: 'cutting-over' });
    assert.equal(current().note, null);
    assert.deepEqual(ownerRows(), []);
  });

  it('refuses to touch a live begin, then recovers once it is dead', async () => {
    const begin = await hangingBegin('drain');
    try {
      for (const args of [['abort', '--json'], ['begin', '--json']]) {
        const refused = await run(args);
        assert.equal(refused.code, 3);
        assert.equal(JSON.parse(refused.output).code, CUTOVER_BEGIN_IN_PROGRESS);
        assert.deepEqual(refused.steps, []);
      }
      assertFenced();
    } finally { await kill(begin); }

    await assertAbortRecovers();
  });

  it('still refuses the other lifecycle commands while the marker is set', async () => {
    crashBegin();
    for (const [name, args] of [['cutover', ['commit']], ['undo cswap', []], ['lifecycle', ['close', '1', '--note', 'why']]] as const) {
      const output: string[] = [];
      const command = { name, execute: async () => { throw new Error('admitted'); } };

      assert.equal(await runExecutingCommand({ command, args: [...args] }, context(output)), 3);
      assert.deepEqual(output, [`qlb ${name}: refused: cutover-begin-in-progress`]);
    }
  });

  it('tells the owner in plain text what happened and what to run next', async () => {
    crashBegin();
    const refused = await run(['abort'], { bootout: { ok: false, code: 'cswap-bootout-timeout' } });
    assert.equal(refused.output, 'cutover abort refused: cswap-bootout-timeout');
    setOwner(JSON.stringify({ lifecycleId: 1, pid: process.pid, lstart: 'Sat Oct 25 12:00:00 2025' }));

    const abort = await run(['abort'], { restorePlist: { ok: false, code: 'cswap-plist-missing' } });
    assert.deepEqual(abort.output.split('\n'), [
      'cutover aborted: cutover-begin-interrupted',
      'warning: cswap-plist-missing; reinstall C-swap by hand if you still use it',
      'next: qlb lifecycle close 1 --note <why>',
    ]);

    sql("UPDATE lifecycle SET state = 'closed'");
    crashBegin();
    const begin = await run(['begin']);
    assert.deepEqual(begin.output.split('\n'), [
      'cutover begin refused: cutover-begin-interrupted',
      'next: qlb lifecycle close 2 --note <why>',
    ]);
  });

  it('treats a recycled pid as a dead owner', async () => {
    crashBegin();
    setOwner(JSON.stringify({ lifecycleId: 1, pid: process.pid, lstart: 'Sat Oct 25 12:00:00 2025' }));

    await assertAbortRecovers();
  });

  for (const [name, answer] of [
    ['prints nothing', 'exit 0'],
    ['exits 1', 'exit 1'],
    ['exits 2', 'exit 2'],
    ['prints something else', 'echo unavailable; exit 0'],
  ] as const) {
    it(`never recovers a live begin when ps ${name} for it`, async () => {
      const begin = await hangingBegin('drain');
      const path = pathWithPs(begin.pid!, answer);
      try {
        for (const command of ['abort', 'begin']) {
          const refused = runChild([command, '--json'], {}, path);
          assert.deepEqual(refused.steps, [], refused.output);
          assert.equal(refused.code, 3, refused.output);
          assert.equal(JSON.parse(refused.output).code, CUTOVER_BEGIN_IN_PROGRESS);
        }
        assertFenced();
      } finally { await kill(begin); }

      const abort = runChild(['abort', '--json'], {}, path);
      assert.equal(abort.code, 0, abort.output);
      assert.equal(current().state, 'aborted');
    });
  }

  it('never recovers a live begin that left no owner record, whatever the clock says', async () => {
    const begin = await hangingBegin('drain');
    const now = Date.now;
    try {
      sql('DELETE FROM config WHERE key = ?', OWNER_KEY);
      Date.now = () => now() + 10 * 365 * 24 * 60 * 60 * 1000;

      for (const command of ['abort', 'begin']) {
        const refused = await run([command, '--json']);
        assert.deepEqual(refused.steps, [], refused.output);
        assert.equal(refused.code, 3, refused.output);
        assert.equal(JSON.parse(refused.output).code, CUTOVER_BEGIN_IN_PROGRESS);
      }
      assertFenced();
    } finally {
      Date.now = now;
      await kill(begin);
    }
  });

  it('keeps the marker until launchd has finished a slow teardown, then puts C-swap back', async () => {
    const launchd = simulatedLaunchd(150_000);

    const begin = await runWith(launchd.agent, ['begin', '--json']);
    assert.equal(begin.code, 3);
    assert.equal(JSON.parse(begin.output).code, 'cswap-bootout-timeout');
    assert.equal(JSON.parse(begin.output).state, 'cutting-over');
    assert.equal(launchd.bootstraps(), 0);
    assertFenced();
    assert.equal(ownerRows().length, 1);

    ownerDies();
    const abort = await runWith(launchd.agent, ['abort', '--json']);
    assert.equal(abort.code, 0, abort.output);
    assert.equal(current().state, 'aborted');
    assert.equal(launchd.bootstraps(), 1);
    launchd.wait(600_000);
    assert.equal(launchd.loaded(), true);
  });

  for (const [name, value] of [
    ['missing', null],
    ['unreadable', '{'],
    ['for another lifecycle row', JSON.stringify({ lifecycleId: 99, pid: 2 ** 22, lstart: 'Sat Oct 25 12:00:00 2025' })],
  ] as const) {
    it(`a marker whose owner is ${name} is recoverable only if it predates this boot`, async () => {
      crashBegin();
      if (value === null) sql('DELETE FROM config WHERE key = ?', OWNER_KEY);
      else setOwner(value);

      const bootMs = Date.now() - uptime() * 1000;
      sql('UPDATE lifecycle SET began_at = ?', Math.round((bootMs + Date.now()) / 2));
      const sinceBoot = await run(['abort', '--json']);
      assert.equal(sinceBoot.code, 3);
      assert.equal(JSON.parse(sinceBoot.output).code, CUTOVER_BEGIN_IN_PROGRESS);
      assert.deepEqual(sinceBoot.steps, []);

      sql('UPDATE lifecycle SET began_at = ?', Math.round(bootMs - 60_000));
      await assertAbortRecovers();
    });
  }

  it('only one of two racing recoveries runs the compensation', async () => {
    crashBegin();
    const { agent, steps } = recordingAgent();
    let otherFinished = (): void => {};
    const other = new Promise<void>((resolve) => { otherFinished = resolve; });
    const slowBootout: CswapAgent = {
      ...agent,
      bootout: async () => {
        steps.push('bootout');
        if (steps.length > 1) otherFinished();
        await other;
        return { ok: true };
      },
    };

    const abort = async () => {
      const { code } = await runWith(slowBootout, ['abort', '--json']);
      otherFinished();
      return code;
    };
    const codes = await Promise.all([abort(), abort()]);

    assert.deepEqual(codes.sort(), [0, 3]);
    assert.deepEqual(steps, ['bootout', 'restorePlist']);
    assert.equal(current().state, 'aborted');
  });

  it('a recovery that looked before another one finished cannot claim the ended begin', () => {
    const first = { pid: 1, lstart: 'first' };
    const late = { pid: 2, lstart: 'late' };
    const store = openStore(dbPath);
    try {
      const { id } = startCutoverBegin(store, { pid: 3, lstart: 'dead' });
      sql('DELETE FROM config WHERE key = ?', OWNER_KEY);
      const { raw } = readCutoverBeginOwner(store, id);
      assert.equal(claimCutoverBegin(store, id, raw, first), true);
      assert.equal(abortCutoverBegin(store, id, first, 'cutover-begin-interrupted').ok, true);

      assert.equal(claimCutoverBegin(store, id, raw, late), false);
    } finally { store.close(); }
    assert.deepEqual(ownerRows(), []);
  });

  for (const [step, reported] of [['bootout', 'cswap-agent-error'], ['restorePlist', 'cswap-restore-failed']] as const) {
    it(`a recovery whose ${step} fails keeps the marker and can be retried`, async () => {
      crashBegin();

      const failed = runChild(['abort', '--json'], { [step]: { ok: false, code: 'cswap-agent-error' } });
      assert.equal(failed.code, 3, failed.output);
      assert.deepEqual(JSON.parse(failed.output), { ok: false, code: reported });
      assertFenced();

      await assertAbortRecovers();
    });

    it(`a recovery killed in ${step} can be retried`, async () => {
      crashBegin();
      assert.equal(runChild(['abort', '--json'], { [step]: 'die' }).signal, 'SIGKILL');
      assertFenced();

      await assertAbortRecovers();
    });
  }

  it('a begin whose own restore failed is recoverable after it exits', async () => {
    const begin = runChild(['begin', '--json'], { drain: { ok: false, code: 'cswap-survivor 1' }, restorePlist: { ok: false, code: 'cswap-agent-error' } });
    assert.equal(JSON.parse(begin.output).code, 'cswap-restore-failed');
    assertFenced();

    await assertAbortRecovers();
  });

  it('with no C-swap plist left to restore, a failed or interrupted begin still ends aborted', async () => {
    const missing: Results = { restorePlist: { ok: false, code: 'cswap-plist-missing' } };
    const failed = await run(['begin', '--json'], { ...missing, drain: { ok: false, code: 'cswap-survivor 1' } });
    assert.equal(failed.code, 3);
    assert.equal(JSON.parse(failed.output).code, 'cswap-survivor 1');
    assert.match(JSON.parse(failed.output).warning, /cswap-plist-missing; reinstall C-swap by hand/);
    assert.equal(current().state, 'aborted');
    sql("UPDATE lifecycle SET state = 'closed'");

    crashBegin();
    const abort = await run(['abort', '--json'], missing);
    assert.equal(abort.code, 0, abort.output);
    assert.match(JSON.parse(abort.output).warning, /cswap-plist-missing; reinstall C-swap by hand/);
    assert.equal(current().state, 'aborted');
  });

  for (const drain of [{ ok: true }, { ok: false, code: 'cswap-survivor 1' }]) {
    it(`a displaced begin cannot ${drain.ok ? 'complete' : 'abort'}`, async () => {
      const { agent } = recordingAgent();
      const result = await cutoverBegin(dbPath, {
        ...agent,
        drain: () => {
          setOwner(JSON.stringify({ lifecycleId: 1, pid: 1, lstart: 'another process' }));
          return drain;
        },
      });
      assert.equal(result.ok, false);
      assertFenced();
    });
  }

  it('leaves a begun cutover and an aborted row to their own commands', async () => {
    const store = openStore(dbPath);
    try { beginCutover(store, 1); } finally { store.close(); }
    const begin = await run(['begin']);
    assert.equal(begin.code, 3);
    assert.match(begin.output, /phase=cutting-over/);
    assert.deepEqual(begin.steps, []);

    sql("UPDATE lifecycle SET state = 'aborted'");
    for (const args of [['begin'], ['abort']]) {
      const refused = await run(args);
      assert.equal(refused.code, 3);
      assert.match(refused.output, /phase=aborted/);
      assert.deepEqual(refused.steps, []);
    }
  });
});
