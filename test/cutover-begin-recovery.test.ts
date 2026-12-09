import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { createCutoverCommand, cutoverBegin } from '../src/commands/cutover';
import lifecycleCommand from '../src/commands/lifecycle';
import { defaultConfig } from '../src/config';
import { launchctlCswapAgent, type CswapAgent, type CswapAgentResult } from '../src/cswap-agent';
import {
  CUTOVER_BEGIN_IN_PROGRESS, abortCutoverBegin, beginCutover, phase, readCutoverBeginRecord, replaceCutoverBeginRecord, startCutoverBegin,
} from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';

type Step = keyof CswapAgent;
type Results = Partial<Record<Step, CswapAgentResult>>;
type Behaviors = Partial<Record<Step, 'die' | 'hang' | CswapAgentResult>>;

const CHILD = join(__dirname, '..', '..', 'test-support', 'cutover-child.cjs');
const OWNER_KEY = 'cutover.beginOwner';
const OTHER_START = 'Sat Oct 25 12:00:00 2025';
const FIRST_BOOT = '6B1F2A3C-0D4E-4F50-8A61-7B8C9D0E1F20';
const SECOND_BOOT = '0C9D8E7F-6A5B-4C3D-9E2F-1A0B2C3D4E5F';

// Cutover is the macOS claude-swap lifecycle, and these cases model `ps` answers: read `ps` on every host, here and in the children.
process.env.QLB_TEST_PROCESS_IDENTITY = 'ps';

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

  function childArgs(args: string[], behaviors: Behaviors, boot?: string | null): string[] {
    return ['--no-warnings', CHILD, JSON.stringify({ root, args, behaviors, boot })];
  }

  function childEnvironment(path = process.env.PATH): NodeJS.ProcessEnv {
    return { PATH: path, QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root, QLB_TEST_PROCESS_IDENTITY: 'ps' };
  }

  function runChild(args: string[], behaviors: Behaviors, path?: string, boot?: string | null): { code: number | null; signal: string | null; output: string; steps: string[] } {
    const child = spawnSync(process.execPath, childArgs(args, behaviors, boot), { encoding: 'utf8', env: childEnvironment(path), timeout: 30_000 });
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

  async function run(args: string[], results: Results = {}, bootSession?: () => string | null): Promise<{ code: number; output: string; steps: Step[] }> {
    const { agent, steps } = recordingAgent(results);
    return { ...(await runWith(agent, args, bootSession)), steps };
  }

  async function runWith(agent: CswapAgent, args: string[], bootSession?: () => string | null): Promise<{ code: number; output: string }> {
    const output: string[] = [];
    const code = await runExecutingCommand({ command: createCutoverCommand({ makeAgent: () => agent, bootSession }), args }, context(output));
    return { code, output: output.join('\n') };
  }

  function current(): ReturnType<typeof phase> {
    const store = openStore(dbPath);
    try { return phase(store); } finally { store.close(); }
  }

  function pathWithPs(argument: number | '-p', answer: string): string {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\ncase " $* " in *" ${argument} "*) ${answer};; esac\nexec /bin/ps "$@"\n`);
    chmodSync(join(bin, 'ps'), 0o755);
    return `${bin}:${process.env.PATH}`;
  }

  interface SimulatedLaunchd { agent: CswapAgent; bootstraps(): number; loaded(): boolean; wait(ms: number): void; failPrint(error: Error | null): void; actAs(uid: number): void; calls: string[]; clock(): number }

  function simulatedLaunchd(teardownMs: number): SimulatedLaunchd {
    const plist = join(root, 'Library', 'LaunchAgents', 'com.cswap.auto.plist');
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(plist, '');
    let clock = 0;
    let goneAt = Infinity;
    let bootstraps = 0;
    let printError: Error | null = null;
    let uid = 501;
    const calls: string[] = [];
    const loaded = () => clock < goneAt;
    const agent = launchctlCswapAgent({
      exec: (_file, [verb, target]) => {
        calls.push(`${verb} ${target}`);
        if (verb === 'print' && printError) throw printError;
        if (verb === 'print' && !loaded()) {
          throw Object.assign(new Error('Bad request.\nCould not find service "com.cswap.auto" in domain for user gui: 501'), { status: 113 });
        }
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
      uid: () => uid, home: () => root, qlbHome: () => root,
      listProcesses: () => [], listSignalTargets: () => [],
      tryAcquireLock: () => () => {}, kill: () => {}, now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    return {
      agent, bootstraps: () => bootstraps, loaded, calls, clock: () => clock,
      wait: (ms) => { clock += ms; }, failPrint: (error) => { printError = error; }, actAs: (id) => { uid = id; },
    };
  }

  function sql(statement: string, ...values: Array<string | number>): void {
    const db = new DatabaseSync(dbPath);
    try { db.prepare(statement).run(...values); } finally { db.close(); }
  }

  function setOwner(value: string): void {
    sql('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', OWNER_KEY, value);
  }

  function recycleOwnerPid(): void {
    setOwner(JSON.stringify({ lifecycleId: current().id, pid: process.pid, lstart: OTHER_START }));
  }

  function ownerRows(): unknown[] {
    const db = new DatabaseSync(dbPath);
    try { return db.prepare('SELECT value FROM config WHERE key = ?').all(OWNER_KEY).map((row) => row.value); } finally { db.close(); }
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
    assert.deepEqual(refused.output.split('\n'), [
      'cutover abort refused: cswap-bootout-timeout',
      'next: C-swap may still be stopping. Run: qlb cutover abort',
    ]);
    recycleOwnerPid();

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
    recycleOwnerPid();

    await assertAbortRecovers();
  });

  for (const [name, answer] of [
    ['prints nothing', 'exit 0'],
    ['exits 1', 'exit 1'],
    ['exits 2', 'exit 2'],
    ['prints something else', 'echo unavailable; exit 0'],
    ['prints an impossible date', 'echo "Tue Dec 99 99:99:99 2026"; exit 0'],
    ['prints a start before the begin', `echo "${OTHER_START}"; exit 0`],
    ['prints a start in the future', 'echo "Fri Jan  1 00:00:00 2100"; exit 0'],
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
          assert.match(JSON.parse(refused.output).nextStep, new RegExp(`cannot tell whether process ${begin.pid} is still running.*or restart the Mac, then run the same command again`));
        }
        assertFenced();
      } finally { await kill(begin); }

      const abort = runChild(['abort', '--json'], {}, path);
      assert.equal(abort.code, 0, abort.output);
      assert.equal(current().state, 'aborted');
    });
  }

  for (const [name, path] of [
    ['prints an impossible date', () => pathWithPs('-p', 'echo "Tue Dec 99 99:99:99 2026"; exit 0')],
    ['prints nothing', () => pathWithPs('-p', 'exit 0')],
    ['cannot be run', () => join(root, 'no-such-directory')],
  ] as const) {
    it(`neither a begin nor a recovery goes on when ps ${name} for it`, () => {
      const unreadable = { ok: false, code: 'cutover-begin-owner-unreadable', nextStep: 'QLB cannot read its own start time with ps. Fix that, then run the same command again.' };
      const begin = runChild(['begin', '--json'], {}, path());
      assert.equal(begin.code, 3, begin.output);
      assert.deepEqual(JSON.parse(begin.output), { ...unreadable, state: 'pre-cutover' });
      assert.deepEqual(begin.steps, []);
      assert.deepEqual(ownerRows(), []);

      crashBegin();
      const recorded = ownerRows();
      const abort = runChild(['abort', '--json'], {}, path());
      assert.equal(abort.code, 3, abort.output);
      assert.deepEqual(JSON.parse(abort.output), unreadable);
      assert.deepEqual(abort.steps, []);
      assertFenced();
      assert.deepEqual(ownerRows(), recorded);
    });
  }

  it('recovers in a later boot when the pid of a begin whose clock ran ahead is in use again', async () => {
    crashBegin();
    setOwner(JSON.stringify({ lifecycleId: 1, pid: process.pid, lstart: 'Fri Jan 1 00:00:00 2100', seenInBoot: FIRST_BOOT }));
    const recorded = ownerRows();
    for (const boot of [FIRST_BOOT, null, 'unknown oid']) {
      const refused = await run(['abort', '--json'], {}, () => boot);
      assert.equal(refused.code, 3);
      assert.match(JSON.parse(refused.output).nextStep, /cannot tell whether process \d+ is still running.*or restart the Mac/);
      assert.deepEqual(refused.steps, []);
      assert.deepEqual(ownerRows(), recorded);
    }

    const recovered = await run(['abort', '--json'], {}, () => SECOND_BOOT);
    assert.equal(recovered.code, 0, recovered.output);
    assert.deepEqual(recovered.steps, ['bootout', 'restorePlist']);
    assert.equal(current().state, 'aborted');
  });

  it('recovers in a later boot when the pid of a begin that could not read its boot is held by a process ps cannot date', () => {
    crashBegin();
    const owner = { lifecycleId: 1, pid: process.pid, lstart: OTHER_START };
    setOwner(JSON.stringify(owner));
    const path = pathWithPs(process.pid, 'exit 0');
    const refuse = (command: string, boot: string | null) => {
      const refused = runChild([command, '--json'], {}, path, boot);
      assert.equal(refused.code, 3, refused.output);
      assert.equal(JSON.parse(refused.output).code, CUTOVER_BEGIN_IN_PROGRESS);
      assert.match(JSON.parse(refused.output).nextStep, /cannot tell whether process \d+ is still running.*or restart the Mac/);
      assert.deepEqual(refused.steps, []);
      assertFenced();
    };

    for (const boot of [null, 'unknown oid']) {
      refuse('abort', boot);
      assert.deepEqual(ownerRows(), [JSON.stringify(owner)]);
    }
    for (const command of ['begin', 'abort']) {
      refuse(command, FIRST_BOOT);
      assert.deepEqual(ownerRows(), [JSON.stringify({ ...owner, seenInBoot: FIRST_BOOT })]);
    }

    const recovered = runChild(['abort', '--json'], {}, path, SECOND_BOOT);
    assert.equal(recovered.code, 0, recovered.output);
    assert.deepEqual(recovered.steps, ['bootout', 'restorePlist']);
    assert.equal(current().state, 'aborted');
    assert.deepEqual(ownerRows(), []);
  });

  it('never records the boot over a record that changed since it was read', async () => {
    crashBegin();
    setOwner(JSON.stringify({ lifecycleId: 1, pid: process.pid, lstart: 'Fri Jan 1 00:00:00 2100' }));
    const claimed = JSON.stringify({ lifecycleId: 1, pid: 1, lstart: OTHER_START });

    const refused = await run(['abort', '--json'], {}, () => { setOwner(claimed); return FIRST_BOOT; });

    assert.deepEqual(JSON.parse(refused.output), { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS });
    assert.deepEqual(refused.steps, []);
    assert.deepEqual(ownerRows(), [claimed]);
  });

  for (const [drain, state] of [[{ ok: true }, 'cutting-over'], [{ ok: false, code: 'cswap-survivor 1' }, 'aborted']] as const) {
    it(`a live begin that could not read its boot still ends ${state} after another command saw it`, async () => {
      const { agent } = recordingAgent();
      const refusals: ReturnType<typeof runChild>[] = [];
      const recorded: unknown[] = [];
      const result = await cutoverBegin(dbPath, {
        ...agent,
        drain: () => {
          refusals.push(runChild(['abort', '--json'], {}, pathWithPs(process.pid, 'exit 0'), FIRST_BOOT));
          recorded.push(JSON.parse(String(ownerRows()[0])).seenInBoot);
          refusals.push(runChild(['abort', '--json'], {}, undefined, SECOND_BOOT));
          return drain;
        },
      }, () => null);

      assert.deepEqual(refusals.map(({ code, steps }) => ({ code, steps })), [{ code: 3, steps: [] }, { code: 3, steps: [] }]);
      assert.deepEqual(recorded, [FIRST_BOOT]);
      assert.deepEqual(JSON.parse(refusals[1].output), { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS });
      assert.equal(result.ok, drain.ok, JSON.stringify(result));
      assert.equal(result.state, state);
      assert.equal(current().state, state);
      assert.notEqual(current().note, CUTOVER_BEGIN_IN_PROGRESS);
      assert.deepEqual(ownerRows(), []);
    });
  }

  it('never recovers a live begin, whatever boot it names', async () => {
    const begin = await hangingBegin('drain');
    try {
      const owner = JSON.parse(String(ownerRows()[0]));
      setOwner(JSON.stringify({ ...owner, seenInBoot: FIRST_BOOT }));

      const refused = await run(['abort', '--json'], {}, () => SECOND_BOOT);

      assert.deepEqual(JSON.parse(refused.output), { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS });
      assert.deepEqual(refused.steps, []);
      assertFenced();
    } finally { await kill(begin); }
  });

  for (const [boot, recorded] of [[FIRST_BOOT, FIRST_BOOT], ['unknown oid', undefined], [null, undefined]] as const) {
    it(`a begin and its recovery record ${recorded ? 'their boot' : `no boot when it is read as ${boot}`}`, async () => {
      const seen: unknown[] = [];
      const { agent } = recordingAgent({ restorePlist: { ok: false, code: 'cswap-agent-error' } });
      const remember = () => { seen.push(JSON.parse(String(ownerRows()[0])).seenInBoot); return { ok: true }; };
      await cutoverBegin(dbPath, { ...agent, bootout: remember, drain: () => ({ ok: false }) }, () => boot);
      recycleOwnerPid();
      await cutoverBegin(dbPath, { ...agent, bootout: remember }, () => boot);

      assert.deepEqual(seen, [recorded, recorded]);
      assertFenced();
    });
  }

  it('leaves launchd alone as root and says to run without sudo', async () => {
    const launchd = simulatedLaunchd(0);
    launchd.actAs(0);
    const asRoot = { ok: false, code: 'cswap-agent-root', nextStep: 'C-swap runs in your own login session. Run without sudo: qlb cutover abort' };
    const begin = await runWith(launchd.agent, ['begin', '--json']);
    assert.deepEqual(JSON.parse(begin.output), { ...asRoot, state: 'cutting-over' });
    recycleOwnerPid();
    const abort = await runWith(launchd.agent, ['abort', '--json']);
    assert.deepEqual(JSON.parse(abort.output), asRoot);
    assertFenced();
    assert.deepEqual(launchd.calls, []);
    assert.equal(launchd.clock(), 0);

    recycleOwnerPid();
    launchd.actAs(501);
    assert.equal((await runWith(launchd.agent, ['abort', '--json'])).code, 0);
    assert.equal(current().state, 'aborted');
    assert.equal(launchd.loaded(), true);
  });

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

  it('keeps the marker through every retry until launchd has finished a slow teardown, then puts C-swap back once', async () => {
    const launchd = simulatedLaunchd(350_000);
    const unresolved = { ok: false, code: 'cswap-bootout-timeout', nextStep: 'C-swap may still be stopping. Run: qlb cutover abort' };

    const first = await runWith(launchd.agent, ['begin', '--json']);
    assert.equal(first.code, 3);
    assert.deepEqual(JSON.parse(first.output), { ...unresolved, state: 'cutting-over' });
    const ownerAlive = await runWith(launchd.agent, ['abort', '--json']);
    assert.deepEqual(JSON.parse(ownerAlive.output), { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS });

    for (const command of ['abort', 'begin']) {
      recycleOwnerPid();
      const retry = await runWith(launchd.agent, [command, '--json']);
      assert.equal(retry.code, 3);
      assert.deepEqual(JSON.parse(retry.output), command === 'begin' ? { ...unresolved, state: 'cutting-over' } : unresolved);
      assertFenced();
      assert.equal(ownerRows().length, 1);
      assert.equal(launchd.bootstraps(), 0);
    }

    recycleOwnerPid();
    assert.equal((await runWith(launchd.agent, ['abort', '--json'])).code, 0);
    assert.equal(current().state, 'aborted');
    assert.equal(launchd.bootstraps(), 1);
    launchd.wait(600_000);
    assert.equal(launchd.loaded(), true);
    assert.equal((await runWith(launchd.agent, ['abort', '--json'])).code, 3);
    assert.equal(launchd.bootstraps(), 1);
  });

  for (const [name, error] of [
    ['a missing configuration', Object.assign(new Error('launchctl: required configuration not found'), { status: 1 })],
    ['no such process', Object.assign(new Error('Print failed: 3: No such process'), { status: 3 })],
    ['a missing domain', Object.assign(new Error('Could not find domain for user gui: 501'), { status: 112 })],
    ['a failed spawn', Object.assign(new Error('spawnSync /bin/launchctl ESRCH'), { code: 'ESRCH' })],
  ] as const) {
    it(`does not restore C-swap while launchd still has it and launchctl print only answers ${name}`, async () => {
      const launchd = simulatedLaunchd(Infinity);
      launchd.failPrint(error);
      for (const command of ['begin', 'abort', 'begin']) {
        const refused = await runWith(launchd.agent, [command, '--json']);
        assert.equal(refused.code, 3, refused.output);
        assert.equal(JSON.parse(refused.output).code, 'cswap-bootout-timeout');
        assert.equal(launchd.loaded(), true);
        assert.equal(launchd.bootstraps(), 0);
        assertFenced();
        recycleOwnerPid();
      }
    });
  }

  it('restores C-swap once launchctl print answers again', async () => {
    const launchd = simulatedLaunchd(0);
    launchd.failPrint(Object.assign(new Error('launchctl: required configuration not found'), { status: 1 }));
    assert.equal(JSON.parse((await runWith(launchd.agent, ['begin', '--json'])).output).code, 'cswap-bootout-timeout');
    recycleOwnerPid();

    launchd.failPrint(null);
    assert.equal((await runWith(launchd.agent, ['abort', '--json'])).code, 0);
    assert.equal(current().state, 'aborted');
    assert.equal(launchd.bootstraps(), 1);
    assert.equal(launchd.loaded(), true);
  });

  for (const [name, bootout] of [
    ['fails', () => ({ ok: false, code: 'cswap-agent-error' })],
    ['throws', () => { throw new Error('cswap-agent-error'); }],
  ] as const) {
    it(`neither a begin nor its recovery restores anything when bootout ${name}`, async () => {
      const { agent, steps } = recordingAgent();
      const failing: CswapAgent = { ...agent, bootout };
      for (const command of ['begin', 'abort', 'begin']) {
        const unresolved = await runWith(failing, [command, '--json']);
        assert.equal(unresolved.code, 3);
        assert.equal(JSON.parse(unresolved.output).code, 'cswap-agent-error');
        assertFenced();
        recycleOwnerPid();
      }
      assert.deepEqual(steps, []);

      await assertAbortRecovers();
    });
  }

  for (const [name, value, recover] of [
    ['missing', null, 'abort'],
    ['unreadable', '{', 'begin'],
    ['for another lifecycle row', JSON.stringify({ lifecycleId: 99, pid: 2 ** 22, lstart: OTHER_START }), 'abort'],
    ['a malformed boot session', JSON.stringify({ lifecycleId: 1, seenInBoot: 'unavailable' }), 'abort'],
    ['a list of boot sessions', JSON.stringify({ lifecycleId: 1, seenInBoot: [SECOND_BOOT] }), 'abort'],
    ['pid zero', JSON.stringify({ lifecycleId: 1, pid: 0, lstart: OTHER_START }), 'abort'],
  ] as const) {
    it(`a marker whose owner is ${name} is recovered only in a later boot than the one it was first seen in`, async () => {
      crashBegin();
      if (value === null) sql('DELETE FROM config WHERE key = ?', OWNER_KEY);
      else setOwner(value);
      let boot: string | null = null;
      const refusal = async (command: string) => {
        const refused = await run([command, '--json'], {}, () => boot);
        assert.equal(refused.code, 3);
        assert.equal(JSON.parse(refused.output).code, CUTOVER_BEGIN_IN_PROGRESS);
        assert.deepEqual(refused.steps, []);
        assertFenced();
        return JSON.parse(refused.output).nextStep as string;
      };

      for (boot of [null, '', 'unknown oid', `${FIRST_BOOT} `, `kern.bootsessionuuid: ${FIRST_BOOT}`, FIRST_BOOT.toLowerCase(), FIRST_BOOT.slice(1)]) {
        assert.match(await refusal('abort'), /cannot read kern\.bootsessionuuid.*run the same command again/);
        assert.deepEqual(ownerRows(), value === null ? [] : [value]);
      }

      boot = FIRST_BOOT;
      for (const command of ['begin', 'abort', 'begin']) {
        assert.match(await refusal(command), /Restart the Mac, then run the same command again/);
        assert.deepEqual(ownerRows(), [JSON.stringify({ lifecycleId: 1, seenInBoot: FIRST_BOOT })]);
      }
      for (boot of [null, '', 'unknown oid']) {
        assert.match(await refusal('abort'), /cannot read kern\.bootsessionuuid.*run the same command again/);
      }

      boot = SECOND_BOOT;
      const recovered = await run([recover, '--json'], {}, () => boot);
      assert.equal(recovered.code, recover === 'abort' ? 0 : 3, recovered.output);
      assert.deepEqual(recovered.steps, ['bootout', 'restorePlist']);
      assert.equal(current().state, 'aborted');
      assert.deepEqual(ownerRows(), []);
    });
  }

  it('gives no advice about a marker that is gone by the time it would record the boot', async () => {
    crashBegin();
    sql('DELETE FROM config WHERE key = ?', OWNER_KEY);

    const refused = await run(['begin', '--json'], {}, () => { sql('UPDATE lifecycle SET note = NULL'); return FIRST_BOOT; });

    assert.deepEqual(JSON.parse(refused.output), { ok: false, code: CUTOVER_BEGIN_IN_PROGRESS, state: 'cutting-over' });
    assert.deepEqual(refused.steps, []);
    assert.deepEqual(ownerRows(), []);
  });

  it('reads a boot session on macOS that does not depend on the clock', { skip: process.platform !== 'darwin' }, async () => {
    crashBegin();
    sql('DELETE FROM config WHERE key = ?', OWNER_KEY);
    await run(['abort', '--json']);
    const seen = ownerRows();
    assert.match(String(seen[0]), /"seenInBoot":"[0-9A-F-]{36}"/);

    const now = Date.now;
    Date.now = () => now() + 10 * 365 * 24 * 60 * 60 * 1000;
    try { assert.match(JSON.parse((await run(['abort', '--json'])).output).nextStep, /Restart the Mac/); } finally { Date.now = now; }
    assert.deepEqual(ownerRows(), seen);
    assertFenced();
  });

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
      const { raw } = readCutoverBeginRecord(store, id);
      assert.equal(replaceCutoverBeginRecord(store, id, raw, first), true);
      assert.equal(abortCutoverBegin(store, id, first, 'cutover-begin-interrupted').ok, true);

      assert.equal(replaceCutoverBeginRecord(store, id, raw, late), false);
    } finally { store.close(); }
    assert.deepEqual(ownerRows(), []);
  });

  for (const [step, reported] of [['bootout', 'cswap-agent-error'], ['restorePlist', 'cswap-restore-failed']] as const) {
    it(`a recovery whose ${step} fails keeps the marker and can be retried`, async () => {
      crashBegin();

      const failed = runChild(['abort', '--json'], { [step]: { ok: false, code: 'cswap-agent-error' } });
      assert.equal(failed.code, 3, failed.output);
      assert.equal(JSON.parse(failed.output).ok, false);
      assert.equal(JSON.parse(failed.output).code, reported);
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
    for (const [name, change] of [
      ['another pid', { pid: 1 }], ['another start time', { lstart: OTHER_START }], ['another row', { lifecycleId: 99 }], ['no pid', { pid: undefined }],
    ] as const) {
      it(`a begin whose record names ${name} cannot ${drain.ok ? 'complete' : 'abort'}`, async () => {
        const { agent } = recordingAgent();
        const result = await cutoverBegin(dbPath, {
          ...agent,
          drain: () => {
            setOwner(JSON.stringify({ ...JSON.parse(String(ownerRows()[0])), ...change }));
            return drain;
          },
        });
        assert.equal(result.ok, false);
        assertFenced();
      });
    }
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
