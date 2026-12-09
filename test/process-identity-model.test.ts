import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  decideProcLiveness,
  provenLiveness,
  sightProcess,
  type PidProbe,
  type ProcessLiveness,
  type ProcLivenessFacts,
  type PsRunner,
} from '../src/process-sighting';
import { fakeProcRoot, type FakeProc, type FakeProcess } from '../test-support/fake-proc';

type Case = {
  recorded: string;
  bootId: string | null;
  pidNs: string | null;
  timeNs: string | null;
  procfsProven: boolean;
  signal: ReturnType<PidProbe>;
  stat: { state: string; ticks: string } | null;
  sighting: { state: 'running'; lstart: string } | { state: 'exited' } | { state: 'unknown' };
  liveness: ProcessLiveness;
};

const cases = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/process-identity-model-cases.json'), 'utf8')) as Case[];

const HOLDER = 4242;
const YEAR_MS = 365 * 86_400_000;
const CLOCK_OFFSETS_MS = [0, 3_600_000, -3_600_000, 10 * YEAR_MS, -10 * YEAR_MS];
const PROC_RECORD = /^proc:([0-9a-f-]{36}):(\d+):(\d+):(\d+)$/;
const refusePs: PsRunner = async () => { throw new Error('the /proc reader ran ps'); };

type SameKeys<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const FACTS_HAVE_NO_CLOCK: SameKeys<keyof ProcLivenessFacts, 'recorded' | 'scope' | 'procfsProven' | 'signal' | 'stat'> = true;

function factsOf(entry: Case): ProcLivenessFacts {
  const { bootId, pidNs, timeNs } = entry;
  return {
    recorded: entry.recorded,
    scope: bootId === null || pidNs === null || timeNs === null ? null : { bootId, pidNs, timeNs },
    procfsProven: entry.procfsProven,
    signal: entry.signal,
    stat: entry.stat === null ? null : { state: entry.stat.state, ticks: BigInt(entry.stat.ticks) },
  };
}

function procSpec(entry: Case, form: number): FakeProc {
  const pick = <T>(forms: T[]): T => forms[form % forms.length];
  return {
    bootId: entry.bootId ?? pick([undefined, 'not-a-boot-id', '0F6C2A1E-4B7D-4E2A-9C3B-5D8E1F2A3B4C']),
    pidNs: entry.pidNs ?? pick([undefined, 'x', '']),
    timeNs: entry.timeNs ?? pick([undefined, 'x', '']),
    nspid: entry.procfsProven
      ? String(process.pid)
      : pick([`${process.pid + 7}\t${process.pid}`, undefined, String(process.pid + 1), `${process.pid}\t${process.pid + 7}`]),
    processes: entry.stat === null
      ? pick<Record<number, FakeProcess | string>>([{}, { [HOLDER]: 'garbage\n' }, { [HOLDER]: { state: 'RS', ticks: 1n } }])
      : { [HOLDER]: { state: entry.stat.state, ticks: BigInt(entry.stat.ticks) } },
  };
}

function readClass(value: string | null, recorded: string): string {
  if (value === null) return 'unreadable';
  return value === recorded ? 'same' : 'other';
}

function scopeReads(entry: Case): [boot: string, pid: string, time: string] | null {
  const record = PROC_RECORD.exec(entry.recorded);
  if (record === null) return null;
  return [readClass(entry.bootId, record[1]), readClass(entry.pidNs, record[2]), readClass(entry.timeNs, record[3])];
}

test('the committed fixture covers every read, state letter and record kind', () => {
  assert.equal(FACTS_HAVE_NO_CLOCK, true);
  assert.equal(cases.length, 564, 'matching namespaces in full, 320 of the 864 mismatched-namespace cases, every letter, seven other records, 2^53 ticks');
  assert.deepEqual(new Set(cases.map((entry) => entry.liveness)), new Set(['alive', 'dead', 'unknown']));
  assert.deepEqual(new Set(cases.map((entry) => entry.sighting.state)), new Set(['running', 'exited', 'unknown']));
  assert.deepEqual(new Set(cases.map((entry) => entry.signal)), new Set(['absent', 'present', 'unknown']));
  assert.equal(new Set(cases.flatMap((entry) => scopeReads(entry)?.join('/') ?? [])).size, 27, 'every boot, pid and time namespace read');
  const mismatched = cases.flatMap((entry) => {
    const reads = scopeReads(entry);
    if (reads === null || (reads[1] === 'same' && reads[2] === 'same')) return [];
    return [`${reads[0]} ${entry.procfsProven} ${entry.signal}`];
  });
  assert.equal(new Set(mismatched).size, 18, 'a mismatched namespace meets every boot read, procfs proof and signal');
  const letters = new Set(cases.flatMap((entry) => (entry.stat === null ? [] : [entry.stat.state])));
  assert.equal(letters.size, 52, 'every stat state letter');
  assert.deepEqual(new Set(cases.filter((entry) => scopeReads(entry) === null).map((entry) => entry.recorded)), new Set([
    'Mon Nov 13 10:00:00 2023', '', 'xproc:0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c:4026531836:4026531834:1234567', 'proc:unverifiable',
    'proc:0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c:4026531836:4026531834',
    'proc:0F6C2A1E-4B7D-4E2A-9C3B-5D8E1F2A3B4C:4026531836:4026531834:1234567',
    'proc:0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c:4026531836:4026531834:1234567:1',
  ]));
  assert.ok(cases.some((entry) => entry.stat !== null && BigInt(entry.stat.ticks) > BigInt(Number.MAX_SAFE_INTEGER)), 'ticks past 2^53');
});

test('decideProcLiveness gives the model verdict for every case at every clock offset (PI1)', (t) => {
  for (const offsetMs of CLOCK_OFFSETS_MS) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + offsetMs });
    try {
      for (const entry of cases) {
        assert.equal(decideProcLiveness(factsOf(entry)), entry.liveness, `${JSON.stringify(entry)} at ${offsetMs} ms`);
      }
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('provenLiveness and sightProcess read the model verdict and sighting from a fake /proc', async (t) => {
  for (const [form, offsetMs] of [[0, 0], [1, 10 * YEAR_MS], [2, -10 * YEAR_MS], [3, 3_600_000]]) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + offsetMs });
    try {
      for (const entry of cases) {
        const label = `${JSON.stringify(entry)} form ${form}`;
        const procRoot = fakeProcRoot(procSpec(entry, form));
        try {
          const options = { source: 'proc' as const, procRoot, probePid: () => entry.signal, runPs: refusePs };
          assert.equal(await provenLiveness({ pid: HOLDER, lstart: entry.recorded }, options), entry.liveness, label);
          assert.deepEqual(await sightProcess(HOLDER, options), entry.sighting, label);
        } finally {
          rmSync(procRoot, { recursive: true, force: true });
        }
      }
    } finally {
      t.mock.timers.reset();
    }
  }
});
