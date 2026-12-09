import '../test-support/runtime-guard';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { codexHomeIdentity, launchedHome, livenessOf, renewers } from '../src/codex-sessions';
import {
  identitySource, ownStartTime, probePid, provenLiveness, readOwnStartTime, sightProcess, startTime, UNVERIFIABLE_IDENTITY,
  type PidProbe, type ProcessLiveness, type PsRunner,
} from '../src/process-sighting';
import { BOOT, fakeProcRoot, OTHER_BOOT, procIdentity, provenReader, type FakeProc } from '../test-support/fake-proc';

const HOLDER = 4242;
const STARTED = 1_234_567n;
const OTHER_NS = '4026532001';
const RECORDED_LSTART = 'Mon Nov 13 10:00:00 2023';
const STEPPED: PsRunner = async () => 'Mon Nov 13 11:00:00 2023\n';
const PROC_RECORD = /^proc:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d+:\d+:\d+$/;

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function procRoot(spec: FakeProc): string {
  const root = fakeProcRoot(spec);
  roots.push(root);
  return root;
}

const signal = (answer: ReturnType<PidProbe>): PidProbe => () => answer;

function holderAt(state: string, ticks: bigint, reader: Partial<FakeProc> = {}): FakeProc {
  return { ...provenReader({ [HOLDER]: { state, ticks } }), ...reader };
}

function onLinux(recorded: string, spec: FakeProc, answer: ReturnType<PidProbe>): Promise<ProcessLiveness> {
  return provenLiveness({ pid: HOLDER, lstart: recorded }, { source: 'proc', procRoot: procRoot(spec), probePid: signal(answer), runPs: STEPPED });
}

async function atClockOffset<T>(offsetMs: number, read: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try { return await read(); } finally { Date.now = realNow; }
}

describe('a clock step cannot make a live lock holder look newer on Linux (SAN-373)', () => {
  it('the ps reader calls the holder dead after the step; the /proc reader calls it alive at every clock offset', async () => {
    const before = await provenLiveness({ pid: HOLDER, lstart: RECORDED_LSTART }, { source: 'ps', runPs: STEPPED, probePid: signal('present') });
    assert.equal(before, 'dead', 'the wrongful takeover this slice removes');
    for (const offsetMs of [0, 3_600_000, -3_600_000, 3_650 * 86_400_000]) {
      const after = await atClockOffset(offsetMs, () => onLinux(procIdentity(STARTED), holderAt('S', STARTED), 'present'));
      assert.equal(after, 'alive', `clock offset ${offsetMs} ms`);
    }
  });
});

describe('the Linux owner decision (SAN-373, C4)', () => {
  const cases: Array<[string, string, FakeProc, ReturnType<PidProbe>, ProcessLiveness]> = [
    ['the same process: equal ticks', procIdentity(STARTED), holderAt('S', STARTED), 'present', 'alive'],
    ['a command name holding ") Z 1 ("', procIdentity(STARTED), provenReader({ [HOLDER]: { state: 'S', ticks: STARTED, comm: 'x) Z 1 2 (y' } }), 'present', 'alive'],
    ['the pid now holds a later process: larger ticks', procIdentity(STARTED), holderAt('S', STARTED + 1n), 'present', 'dead'],
    ['smaller ticks', procIdentity(STARTED), holderAt('S', STARTED - 1n), 'present', 'unknown'],
    ['a zombie', procIdentity(STARTED), holderAt('Z', STARTED), 'present', 'dead'],
    ['signal 0 finds no such pid', procIdentity(STARTED), provenReader(), 'absent', 'dead'],
    ['signal 0 fails other than ESRCH or EPERM', procIdentity(STARTED), holderAt('S', STARTED + 1n), 'unknown', 'unknown'],
    ['hidepid: signal 0 finds the pid, /proc does not show it', procIdentity(STARTED), provenReader(), 'present', 'unknown'],
    ['a stat line it cannot read', procIdentity(STARTED), provenReader({ [HOLDER]: 'garbage\n' }), 'present', 'unknown'],
    ['a reboot in the same namespaces', procIdentity(STARTED, { bootId: OTHER_BOOT }), holderAt('S', STARTED), 'present', 'dead'],
    ['a reboot in the same namespaces, procfs unproven', procIdentity(STARTED, { bootId: OTHER_BOOT }), holderAt('S', STARTED, { nspid: '9' }), 'present', 'dead'],
    ['a reboot in another pid namespace', procIdentity(STARTED, { bootId: OTHER_BOOT, pidNs: OTHER_NS }), provenReader(), 'absent', 'unknown'],
    ['another pid namespace, signal 0 finds no such pid', procIdentity(STARTED, { pidNs: OTHER_NS }), provenReader(), 'absent', 'unknown'],
    ['another time namespace, larger ticks', procIdentity(STARTED, { timeNs: OTHER_NS }), holderAt('S', STARTED + 1n), 'present', 'unknown'],
    ['procfs of another pid namespace (two NSpid fields), larger ticks', procIdentity(STARTED), holderAt('S', STARTED + 1n, { nspid: `${process.pid + 7}\t${process.pid}` }), 'present', 'unknown'],
    ['procfs of another pid namespace, signal 0 finds no such pid', procIdentity(STARTED), holderAt('S', STARTED, { nspid: `${process.pid + 7}\t${process.pid}` }), 'absent', 'unknown'],
    ['procfs of another pid namespace, a zombie', procIdentity(STARTED), holderAt('Z', STARTED, { nspid: `${process.pid + 7}\t${process.pid}` }), 'present', 'unknown'],
    ['an NSpid field that is not this pid', procIdentity(STARTED), holderAt('S', STARTED + 1n, { nspid: String(process.pid + 1) }), 'present', 'unknown'],
    ['no NSpid line', procIdentity(STARTED), holderAt('S', STARTED + 1n, { nspid: undefined }), 'absent', 'unknown'],
    ['an unreadable boot id', procIdentity(STARTED), holderAt('S', STARTED + 1n, { bootId: undefined }), 'absent', 'unknown'],
    ['an unreadable pid namespace', procIdentity(STARTED), holderAt('S', STARTED + 1n, { pidNs: undefined }), 'absent', 'unknown'],
    ['no time namespace', procIdentity(STARTED), holderAt('S', STARTED + 1n, { timeNs: undefined }), 'absent', 'unknown'],
    ['a ps start recorded before this build, pid gone', RECORDED_LSTART, provenReader(), 'absent', 'dead'],
    ['a ps start recorded before this build, pid present', RECORDED_LSTART, holderAt('S', STARTED + 1n), 'present', 'unknown'],
    ['no recorded start, pid gone', '', provenReader(), 'absent', 'dead'],
    ['no recorded start, pid present', '', holderAt('S', STARTED + 1n), 'present', 'unknown'],
    ['a writer that could not prove its identity, pid gone', UNVERIFIABLE_IDENTITY, provenReader(), 'absent', 'unknown'],
    ['a malformed /proc record, pid gone', `proc:${BOOT}:x:y:z`, provenReader(), 'absent', 'unknown'],
  ];
  for (const [name, recorded, spec, answer, expected] of cases) {
    it(`${name} is ${expected}`, async () => {
      assert.equal(await onLinux(recorded, spec, answer), expected);
    });
  }

  it('signal 0 reads EPERM, a process of another user, as present', () => {
    assert.equal(probePid(1), 'present');
  });
});

describe('sightProcess and ownStartTime read /proc on Linux (SAN-373)', () => {
  const sight = (spec: FakeProc, answer: ReturnType<PidProbe> = 'present') =>
    sightProcess(HOLDER, { source: 'proc', procRoot: procRoot(spec), probePid: signal(answer), runPs: STEPPED });

  it('names a running process by its boot, namespaces and start ticks', async () => {
    assert.deepEqual(await sight(holderAt('S', STARTED)), { state: 'running', lstart: procIdentity(STARTED) });
    assert.match(procIdentity(STARTED), PROC_RECORD);
  });

  it('sees a zombie or a pid signal 0 finds gone as exited, and anything unproven as unknown', async () => {
    assert.deepEqual(await sight(holderAt('Z', STARTED)), { state: 'exited' });
    assert.deepEqual(await sight(provenReader(), 'absent'), { state: 'exited' });
    assert.deepEqual(await sight(holderAt('S', STARTED, { nspid: `${process.pid + 7}\t${process.pid}` })), { state: 'unknown' });
    assert.deepEqual(await sight(holderAt('S', STARTED, { nspid: `${process.pid + 7}\t${process.pid}` }), 'absent'), { state: 'unknown' });
    assert.deepEqual(await sight(provenReader()), { state: 'unknown' }, 'hidepid');
    assert.deepEqual(await sight(holderAt('S', STARTED, { timeNs: undefined })), { state: 'unknown' });
  });

  it('records this process, or the unverifiable marker when its procfs is not proven', async () => {
    const own = (spec: FakeProc) => readOwnStartTime({ source: 'proc', procRoot: procRoot(spec), runPs: STEPPED });
    assert.equal(await own(provenReader({ [process.pid]: { state: 'R', ticks: 77n } })), procIdentity(77n));
    assert.equal(await own({ ...provenReader({ [process.pid]: { state: 'R', ticks: 77n } }), nspid: `${process.pid + 7}\t${process.pid}` }), UNVERIFIABLE_IDENTITY);
    assert.equal(await own({ ...provenReader({ [process.pid]: { state: 'R', ticks: 77n } }), bootId: undefined }), UNVERIFIABLE_IDENTITY);
    assert.equal(await readOwnStartTime({ source: 'ps', runPs: async () => { throw Object.assign(new Error('refused'), { code: 2 }); } }), '');
  });
});

describe('macOS keeps the ps start the kernel stored at fork (SAN-373)', () => {
  it('a backward clock step cannot make a live holder dead', async () => {
    const holderAtPs = (shown: string) => provenLiveness({ pid: HOLDER, lstart: RECORDED_LSTART }, {
      source: 'ps', runPs: async () => `${shown}\n`, probePid: signal('present'),
    });
    const backBeforeTheStart = Date.parse('2023-11-13T09:00:00Z') - Date.now();
    assert.equal(await atClockOffset(backBeforeTheStart, () => holderAtPs(RECORDED_LSTART)), 'alive');
    assert.equal(await atClockOffset(backBeforeTheStart, () => holderAtPs('Mon Nov 13 09:30:00 2023')), 'unknown');
    assert.equal(await holderAtPs('Mon Nov 13 09:30:00 2023'), 'unknown', 'a pid showing an earlier start is never proven another process');
  });
});

describe('which reader runs (SAN-373)', () => {
  it('is /proc on Linux and ps elsewhere; only a test run can pin ps on Linux', () => {
    assert.equal(identitySource({}, 'linux'), 'proc');
    assert.equal(identitySource({}, 'darwin'), 'ps');
    assert.equal(identitySource({ QLB_TEST_PROCESS_IDENTITY: 'ps' }, 'linux'), 'proc', 'ignored outside test mode');
    assert.equal(identitySource({ QLB_TEST_MODE: '1', QLB_TEST_PROCESS_IDENTITY: 'ps' }, 'linux'), 'ps');
    assert.equal(identitySource({ QLB_TEST_MODE: '1', QLB_TEST_PROCESS_IDENTITY: 'proc' }, 'darwin'), 'ps');
  });
});

describe('Codex readers that compare ps starts fail closed against a /proc identity until G6 (SAN-373)', () => {
  it('livenessOf calls a /proc identity against any other start unknown, never exited', () => {
    assert.equal(livenessOf({ state: 'running', lstart: procIdentity(STARTED) }, RECORDED_LSTART), 'unknown');
    assert.equal(livenessOf({ state: 'running', lstart: RECORDED_LSTART }, procIdentity(STARTED)), 'unknown');
    assert.equal(livenessOf({ state: 'running', lstart: procIdentity(STARTED + 1n) }, procIdentity(STARTED)), 'unknown');
    assert.equal(livenessOf({ state: 'running', lstart: procIdentity(STARTED) }, procIdentity(STARTED)), 'alive');
    assert.equal(livenessOf({ state: 'running', lstart: 'Mon Nov 13 11:00:00 2023' }, RECORDED_LSTART), 'exited', 'two ps starts compare as before');
  });

  it('livenessOf calls a /proc identity unknown when its pid is gone, since the sighting cannot place its pid namespace', async () => {
    const otherNamespace = procIdentity(STARTED, { pidNs: OTHER_NS });
    const gone = await sightProcess(HOLDER, { source: 'proc', procRoot: procRoot(provenReader()), probePid: signal('absent') });
    assert.deepEqual(gone, { state: 'exited' });
    assert.equal(livenessOf(gone, otherNamespace), 'unknown');
    assert.equal(livenessOf({ state: 'exited' }, procIdentity(STARTED)), 'unknown');
    assert.equal(livenessOf({ state: 'exited' }, RECORDED_LSTART), 'exited', 'a ps start keeps the earlier rule');
  });

  it('a launch row holding a /proc identity never binds a process ps lists', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-proc-launch-'));
    roots.push(home);
    const launch = {
      pid: HOLDER, lstart: procIdentity(STARTED), exe: '/bin/codex', codexHome: home, homeId: codexHomeIdentity(home)!,
      parentPid: process.pid, parentLstart: procIdentity(1n), launchedAt: 0, endedAt: null,
    };
    const seen = { pane: 'alive', supervisor: 'alive' } as const;
    assert.equal(launchedHome(launch, { pid: HOLDER, lstart: RECORDED_LSTART }, home, seen), null);
    assert.equal(launchedHome({ ...launch, lstart: RECORDED_LSTART }, { pid: HOLDER, lstart: RECORDED_LSTART }, home, seen), home, 'two equal ps starts still bind');
  });

  it('a /proc identity has no wall time, so a listed process holding one renews every identity', () => {
    assert.equal(startTime(procIdentity(STARTED)), null);
    const listed = [{ pid: HOLDER, lstart: procIdentity(STARTED), host: 'codex' }];
    assert.deepEqual(renewers('any:account', listed, []), listed);
  });
});

describe('this Linux host (SAN-373 smoke)', { skip: process.platform !== 'linux' && 'reads the real /proc' }, () => {
  it('records this process by its /proc identity, which reads alive; a reaped child reads dead', async () => {
    const own = await ownStartTime();
    assert.match(own, PROC_RECORD);
    assert.deepEqual(await sightProcess(process.pid), { state: 'running', lstart: own });
    assert.equal(await provenLiveness({ pid: process.pid, lstart: own }), 'alive');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => child.once('spawn', resolve));
    const seen = await sightProcess(child.pid!);
    assert.equal(seen.state, 'running');
    const recorded = (seen as { lstart: string }).lstart;
    assert.equal(await provenLiveness({ pid: child.pid!, lstart: recorded }), 'alive');
    child.kill('SIGKILL');
    await exited;
    assert.equal(await provenLiveness({ pid: child.pid!, lstart: recorded }), 'dead');
  });
});
