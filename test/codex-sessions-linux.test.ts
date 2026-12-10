import '../test-support/runtime-guard';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  CodexProcessesUnread, codexHomeIdentity, inspectCodexProcess, launchedHome, list, recordedLiveness, renewers, type CodexPaneLaunch, type CodexProcess,
  type CodexSwitchLogRow,
} from '../src/codex-sessions';
import type { LinuxPortSite } from '../src/linux-stage';
import { sightProcess, type PidProbe, type PsRunner } from '../src/process-sighting';
import {
  fakeProcRoot, OTHER_BOOT, procIdentity, provenReader, setBtime, type FakeProc, type FakeProcess,
} from '../test-support/fake-proc';

const LINUX_M2: LinuxPortSite = { platform: 'linux', stage: 'm2' };
const LINUX_M1: LinuxPortSite = { platform: 'linux', stage: 'm1' };
const CODEX = 4242;
const NODE = 4243;
const TICKS = 1_000n;
const OTHER_NS = '4026532001';
const A = 'user-a:account-a';
const B = 'user-b:account-b';
const PS_START = 'Wed Mar 5 11:50:00 2031';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function procRoot(spec: FakeProc): string {
  const root = fakeProcRoot(spec);
  dirs.push(root);
  return root;
}

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const signal = (answer: ReturnType<PidProbe>): PidProbe => () => answer;

function recorder(output: string | Error = new Error('not expected to run')): { run: PsRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push([command, ...args]);
      if (output instanceof Error) throw output;
      return output;
    },
  };
}

const codexAt = (ticks: bigint, more: Partial<FakeProcess> = {}): FakeProcess => ({ state: 'S', ticks, comm: 'codex', ...more });

describe('Codex process list on Linux from stage m2 (SAN-384)', () => {
  it('lists each codex process from /proc by its /proc identity, the start sightProcess records, and runs no ps', async () => {
    const root = procRoot(provenReader({
      [CODEX]: codexAt(TICKS),
      [NODE]: { state: 'S', ticks: 900n, comm: 'node' },
      4300: codexAt(2_000n, { state: 'Z' }),
      4302: '',
    }));
    mkdirSync(join(root, '4303'));
    const ps = recorder();
    const listed = await list({ site: LINUX_M2, procRoot: root, runPs: ps.run });
    assert.deepEqual(listed, [
      { pid: CODEX, lstart: procIdentity(TICKS), host: 'codex' },
      { pid: 4300, lstart: procIdentity(2_000n), host: 'codex' },
    ]);
    assert.deepEqual(ps.calls, []);
    const sighted = await sightProcess(CODEX, { source: 'proc', procRoot: root, probePid: signal('present') });
    assert.deepEqual(sighted, { state: 'running', lstart: listed[0]!.lstart });
  });

  for (const [name, reader] of [
    ['NSpid shows another pid namespace', { nspid: `1 ${process.pid}` }],
    ['the boot id cannot be read', { bootId: undefined }],
    ['the time namespace cannot be read', { timeNs: undefined }],
  ] as const) {
    it(`fails, rather than lists nothing, when ${name}`, async () => {
      const root = procRoot({ ...provenReader({ [CODEX]: codexAt(TICKS) }), ...reader });
      await assert.rejects(list({ site: LINUX_M2, procRoot: root, runPs: recorder().run }));
    });
  }

  it('fails when /proc cannot be listed', async () => {
    await assert.rejects(list({ site: LINUX_M2, procRoot: join(tempDir('qlb-no-proc-'), 'missing'), runPs: recorder().run }));
    const root = procRoot(provenReader({ [CODEX]: codexAt(TICKS) }));
    chmodSync(root, 0o311);
    try {
      await assert.rejects(list({ site: LINUX_M2, procRoot: root, runPs: recorder().run }), { code: 'EACCES' });
    } finally {
      chmodSync(root, 0o755);
    }
  });

  it('fails, rather than drops the pid, when a stat cannot be read or parsed', async () => {
    const unreadable = procRoot(provenReader({ [CODEX]: codexAt(TICKS), [NODE]: codexAt(TICKS) }));
    chmodSync(join(unreadable, String(NODE), 'stat'), 0o000);
    try {
      await assert.rejects(list({ site: LINUX_M2, procRoot: unreadable, runPs: recorder().run }), { code: 'EACCES' });
    } finally {
      chmodSync(join(unreadable, String(NODE), 'stat'), 0o644);
    }
    const malformed = procRoot(provenReader({ [CODEX]: codexAt(TICKS), [NODE]: `${NODE} (codex` }));
    await assert.rejects(list({ site: LINUX_M2, procRoot: malformed, runPs: recorder().run }), /cannot be parsed/);
  });
});

describe('the launch binding on Linux from stage m2 (SAN-384)', () => {
  const home = tempDir('qlb-codex-home-');
  const seen = { pane: 'alive', supervisor: 'alive' } as const;
  const launchFor = (lstart: string): CodexPaneLaunch => ({
    pid: CODEX, lstart, exe: '/bin/codex', codexHome: home, homeId: codexHomeIdentity(home)!,
    parentPid: process.pid, parentLstart: procIdentity(1n), launchedAt: 0, endedAt: null,
  });

  it('binds the pane --launch recorded to the same process in the /proc list', async () => {
    const root = procRoot(provenReader({ [CODEX]: codexAt(TICKS) }));
    const recorded = await sightProcess(CODEX, { source: 'proc', procRoot: root, probePid: signal('present') });
    assert.equal(recorded.state, 'running');
    const [pane] = await list({ site: LINUX_M2, procRoot: root, runPs: recorder().run });
    assert.equal(launchedHome(launchFor((recorded as { lstart: string }).lstart), pane!, home, seen), home);
  });

  it('never binds a ps start to a /proc identity, either way round', async () => {
    const root = procRoot(provenReader({ [CODEX]: codexAt(TICKS) }));
    const [pane] = await list({ site: LINUX_M2, procRoot: root, runPs: recorder().run });
    assert.equal(launchedHome(launchFor(PS_START), pane!, home, seen), null);
    assert.equal(launchedHome(launchFor(procIdentity(TICKS)), { pid: CODEX, lstart: PS_START }, home, seen), null);
  });
});

describe('launch-row liveness on Linux from stage m2 (SAN-384)', () => {
  const at = (site: LinuxPortSite, recorded: string, spec: FakeProc, answer: ReturnType<PidProbe>) =>
    recordedLiveness({ pid: CODEX, lstart: recorded }, { site, procRoot: procRoot(spec), probePid: signal(answer), runPs: recorder().run });

  for (const [name, recorded, spec, answer, expected] of [
    ['the same ticks run', procIdentity(TICKS), provenReader({ [CODEX]: codexAt(TICKS) }), 'present', 'alive'],
    ['signal 0 finds no such pid', procIdentity(TICKS), provenReader(), 'absent', 'exited'],
    ['the pid is an unreaped zombie', procIdentity(TICKS), provenReader({ [CODEX]: codexAt(TICKS, { state: 'Z' }) }), 'present', 'exited'],
    ['a later process holds the pid', procIdentity(TICKS), provenReader({ [CODEX]: codexAt(TICKS + 1n) }), 'present', 'exited'],
    ['the host rebooted, same namespaces', procIdentity(TICKS, { bootId: OTHER_BOOT }), provenReader({ [CODEX]: codexAt(TICKS) }), 'present', 'exited'],
    ['the record is from another pid namespace', procIdentity(TICKS, { pidNs: OTHER_NS }), provenReader(), 'absent', 'unknown'],
    ['the record is from another time namespace', procIdentity(TICKS, { timeNs: OTHER_NS }), provenReader(), 'absent', 'unknown'],
    ['the pid shows earlier ticks', procIdentity(TICKS), provenReader({ [CODEX]: codexAt(TICKS - 1n) }), 'present', 'unknown'],
    ['a ps start is recorded and the pid runs', PS_START, provenReader({ [CODEX]: codexAt(TICKS) }), 'present', 'unknown'],
    ['NSpid is not proven', procIdentity(TICKS), { ...provenReader(), nspid: `1 ${process.pid}` }, 'absent', 'unknown'],
  ] as const) {
    it(`is ${expected} when ${name}`, async () => {
      assert.equal(await at(LINUX_M2, recorded, spec, answer), expected);
    });
  }
});

describe('the Codex program file on Linux from stage m2 (SAN-384)', () => {
  it('is the real path /proc/<pid>/exe points to, not argv[0], and lsof never runs', async () => {
    const dir = tempDir('qlb-codex-bin-');
    const binary = join(dir, 'codex');
    writeFileSync(binary, '');
    const root = procRoot(provenReader({ [CODEX]: codexAt(TICKS, { exe: binary }) }));
    const lsof = recorder();
    const ps = recorder('/usr/local/bin/codex --no-daemon\n');
    const facts = await inspectCodexProcess(CODEX, { site: LINUX_M2, procRoot: root, runPs: ps.run, runLsof: lsof.run });
    assert.deepEqual(facts, { exe: binary, args: ['--no-daemon'] });
    assert.deepEqual(lsof.calls, []);
  });

  it('is unknown when the binary it ran was deleted or the link cannot be read', async () => {
    const dir = tempDir('qlb-codex-bin-');
    const root = procRoot(provenReader({ [CODEX]: codexAt(TICKS, { exe: join(dir, 'codex') }), [NODE]: codexAt(TICKS) }));
    const ps = recorder('codex --no-daemon\n');
    for (const pid of [CODEX, NODE, 4999]) {
      const facts = await inspectCodexProcess(pid, { site: LINUX_M2, procRoot: root, runPs: ps.run, runLsof: recorder().run });
      assert.equal(facts.exe, null, String(pid));
    }
  });
});

describe('Codex holders across a Linux clock step (SAN-384)', () => {
  const BTIME = 1_930_000_000;
  const HZ_MS = 10n;
  const STEP_S = 3_600;
  /** What procps prints as lstart: the boot time it reads now plus the start ticks, in UTC. */
  const procpsLstart = (btime: number, ticks: bigint): string => {
    const [weekday, day, month, year, time] = new Date(btime * 1_000 + Number(ticks * HZ_MS)).toUTCString().replace(',', '').split(' ');
    return `${weekday} ${month} ${Number(day)} ${time} ${year}`;
  };
  const startedMs = BTIME * 1_000 + Number(TICKS * HZ_MS);
  const rows: CodexSwitchLogRow[] = [{
    id: 1, provider: 'openai-codex', fromAccountId: A, toAccountId: B, outcome: 'ok',
    publishedAt: startedMs + 30 * 60_000, attemptedAt: startedMs + 30 * 60_000,
  }];
  const holds = (processes: CodexProcess[]): Record<string, number[]> => Object.fromEntries([A, B]
    .map((identity) => [identity, renewers(identity, processes, rows).map((process) => process.pid)]));

  it('a clock step changes no listed identity, and the process holds every identity before and after it', async () => {
    const root = procRoot({ ...provenReader({ [CODEX]: codexAt(TICKS) }), btime: BTIME });
    const expected = [{ pid: CODEX, lstart: procIdentity(TICKS), host: 'codex' }];
    for (const offsetS of [0, STEP_S, -STEP_S]) {
      setBtime(root, BTIME + offsetS);
      const realNow = Date.now;
      Date.now = () => realNow() + offsetS * 1_000;
      try {
        const listed = await list({ site: LINUX_M2, procRoot: root, runPs: recorder().run });
        assert.deepEqual(listed, expected, `clock offset ${offsetS} s`);
        assert.deepEqual(holds(listed), { [A]: [CODEX], [B]: [CODEX] }, `clock offset ${offsetS} s: no wall time, so every identity`);
      } finally {
        Date.now = realNow;
      }
    }
  });

  it('through ps the same step moves the start and flips the decision, which is why m2 reads /proc', async () => {
    const listAt = (btime: number) => list({
      site: LINUX_M2, source: 'ps', runPs: recorder(`${CODEX} ${procpsLstart(btime, TICKS)} codex\n`).run,
    });
    assert.deepEqual(holds(await listAt(BTIME)), { [A]: [CODEX], [B]: [] });
    assert.deepEqual(holds(await listAt(BTIME + STEP_S)), { [A]: [], [B]: [CODEX] });
  });
});

describe('this Linux host at stage m2 (SAN-384 smoke)', { skip: process.platform !== 'linux' && 'reads the real /proc' }, () => {
  it('lists a running codex by the identity sightProcess records, reads its program file, and reads it exited once reaped', async () => {
    const link = join(tempDir('qlb-codex-smoke-'), 'codex');
    symlinkSync(process.execPath, link);
    const child = spawn(link, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    await once(child, 'spawn');
    let listed: CodexProcess | undefined;
    try {
      listed = (await list({ site: LINUX_M2 })).find((process) => process.pid === child.pid);
      assert.ok(listed, 'the child is listed as codex');
      assert.deepEqual(await sightProcess(child.pid!), { state: 'running', lstart: listed.lstart });
      assert.equal((await inspectCodexProcess(child.pid!, { site: LINUX_M2 })).exe, realpathSync(process.execPath));
      assert.equal(await recordedLiveness(listed, { site: LINUX_M2 }), 'alive');
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    assert.equal(await recordedLiveness(listed, { site: LINUX_M2 }), 'exited');
  });
});

describe('the Codex readers before stage m2 and off Linux (SAN-384, SAN-405)', () => {
  const psRow = `${CODEX} ${PS_START} codex\n`;
  const root = () => procRoot(provenReader({ [CODEX]: codexAt(TICKS, { exe: '/bin/codex' }) }));

  for (const [name, options] of [
    ['macOS', { site: { platform: 'darwin', stage: 'm2' } }],
    ['macOS at dark', { site: { platform: 'darwin', stage: 'dark' } }],
    ['a test pinning ps on Linux at m2', { site: LINUX_M2, source: 'ps' }],
    ['a test pinning ps on Linux at dark', { site: { platform: 'linux', stage: 'dark' }, source: 'ps' }],
  ] as const) {
    it(`${name}: ps lists and lsof reads the program file`, async () => {
      const ps = recorder(psRow);
      assert.deepEqual(await list({ ...options, procRoot: root(), runPs: ps.run }), [{ pid: CODEX, lstart: PS_START, host: 'codex' }]);
      assert.equal(ps.calls.length, 1);
      const lsof = recorder('p4242\nftxt\nn/nowhere/codex\n');
      await inspectCodexProcess(CODEX, { ...options, procRoot: root(), runPs: recorder('codex\n').run, runLsof: lsof.run });
      assert.equal(lsof.calls.length, 1);
    });
  }

  // C4: on Linux a `ps` start is a wall clock only from m2, so below it no reader runs `ps`, `lsof` or reads /proc.
  for (const [site, refusal] of [[LINUX_M1, 'linux-m2-pending'], [{ platform: 'linux', stage: 'dark' }, 'linux-port-dark']] as const) {
    it(`Linux at ${site.stage}: the list is unreadable, a recorded process unknown and its program unread, with no ps or lsof`, async () => {
      const ps = recorder(psRow);
      const lsof = recorder('p4242\nftxt\nn/bin/codex\n');
      const options = { site, procRoot: root(), runPs: ps.run, runLsof: lsof.run, probePid: signal('present') };
      await assert.rejects(list(options), (error: unknown) => error instanceof CodexProcessesUnread && error.refusal === refusal);
      assert.equal(await recordedLiveness({ pid: CODEX, lstart: PS_START }, options), 'unknown');
      assert.equal(await recordedLiveness({ pid: CODEX, lstart: procIdentity(TICKS) }, { ...options, source: 'proc' }), 'unknown');
      assert.deepEqual(await inspectCodexProcess(CODEX, options), { exe: null, args: null });
      assert.deepEqual([...ps.calls, ...lsof.calls], []);
    });
  }
});
