import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { autoAgentCheck } from '../src/checks/auto-agent';
import { autoParkedCheck } from '../src/checks/auto-parked';
import { cswapAgentCheck } from '../src/checks/cswap-agent';
import { cswapProcessesCheck } from '../src/checks/cswap-processes';
import { consumeMarkerPathFor } from '../src/cswap-consume';
import { defaultConfig } from '../src/config';
import { inspectCswapAgent } from '../src/cswap-agent';
import { doctorQlb } from '../src/diagnostics';
import { openStore } from '../src/store';

const NOW = 1_800_000_000_000;
const CUTOVER = { available: true, phase: 'cutover' } as const;
const RETIRED = { available: true, phase: 'retired' } as const;
const PRE_CUTOVER = { available: true, phase: 'pre-cutover' } as const;

function cutoverFixture() {
  const home = mkdtempSync(join(tmpdir(), 'qlb-auto-doctor-'));
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  store.setConfig('auto.heartbeatAt', String(NOW - 5 * 60 * 1_000));
  store.setConfig('cutover.piDeferredAt', String(NOW));
  store.upsertMigration('cswap-anthropic', 'CONSUMED', '{}');
  store.close();
  const db = new DatabaseSync(config.dbPath);
  try {
    db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('cutover', ?)").run(NOW);
  } finally {
    db.close();
  }
  writeFileSync(consumeMarkerPathFor(config.dbPath), '{}\n');
  return config;
}

describe('auto doctor (G14)', () => {
  it('a cutover fixture with deferred Pi has no FAIL row', async () => {
    const config = cutoverFixture();
    const report = await doctorQlb(config, {
      command: () => '',
      hostCommand: () => '',
      now: () => NOW,
      cswapAgentStatus: () => 'not-loaded',
      cswapProcesses: () => [],
      piProcessList: () => '  1 Tue Oct 28 10:00:00 2026 /usr/bin/true\n',
    });
    const h2Rows = report.checks.filter((row) => ['auto:agent', 'cswap:agent', 'cswap:processes'].includes(row.name));
    assert.deepEqual(h2Rows.map(({ name, level }) => ({ name, level })), [
      { name: 'auto:agent', level: 'PASS' },
      { name: 'cswap:agent', level: 'PASS' },
      { name: 'cswap:processes', level: 'PASS' },
    ]);
    assert.equal(h2Rows.some((row) => row.level === 'FAIL'), false);
  });

  it('auto:parked warns while parkedUntil is in the future', () => {
    const config = cutoverFixture();
    const parkedUntil = NOW + 60_000;
    const store = openStore(config.dbPath);
    store.setConfig('auto.anthropic.parkedUntil', String(parkedUntil));
    store.close();

    const result = autoParkedCheck(config.dbPath, CUTOVER, NOW);
    assert.equal(result.level, 'WARN');
    assert.equal(result.message, `automatic anthropic switching is parked until ${new Date(parkedUntil).toISOString()}`);
  });

  it('auto:parked passes on an expired or empty marker', () => {
    const config = cutoverFixture();
    const store = openStore(config.dbPath);
    store.setConfig('auto.anthropic.parkedUntil', String(NOW - 1));
    store.close();
    assert.equal(autoParkedCheck(config.dbPath, CUTOVER, NOW).level, 'PASS');

    const empty = openStore(config.dbPath);
    empty.setConfig('auto.anthropic.parkedUntil', '');
    empty.close();
    assert.equal(autoParkedCheck(config.dbPath, CUTOVER, NOW).level, 'PASS');
  });

  it('auto:parked warns on an unreadable marker', () => {
    const config = cutoverFixture();
    const store = openStore(config.dbPath);
    store.setConfig('auto.anthropic.parkedUntil', 'not-a-timestamp');
    store.close();

    const result = autoParkedCheck(config.dbPath, CUTOVER, NOW);
    assert.equal(result.level, 'WARN');
    assert.equal(result.message, 'parked marker unreadable');
  });

  it('auto:parked is N/A before cutover', () => {
    const result = autoParkedCheck(join(tmpdir(), 'missing-auto-parked.db'), PRE_CUTOVER, NOW);
    assert.equal(result.level, 'N/A');
  });

  it('a stale heartbeat fails auto:agent', () => {
    const config = cutoverFixture();
    const result = autoAgentCheck(config.dbPath, CUTOVER, NOW + 1);
    assert.equal(result.level, 'FAIL');
    assert.match(result.message, /older than 5 minutes/);
  });

  it('a heartbeat more than 60 seconds in the future fails auto:agent', () => {
    const config = cutoverFixture();
    const result = autoAgentCheck(config.dbPath, CUTOVER, NOW - 6 * 60 * 1_000 - 1);
    assert.equal(result.level, 'FAIL');
    assert.match(result.message, /more than 60 seconds in the future/);
  });

  it('evaluates all H2 checks in retired', () => {
    const config = cutoverFixture();
    const rows = [
      autoAgentCheck(config.dbPath, RETIRED, NOW),
      cswapAgentCheck(RETIRED, { status: () => 'not-loaded' }),
      cswapProcessesCheck(RETIRED, { list: () => [], env: { QLB_TEST_MODE: '1' } }),
    ];
    assert.deepEqual(rows.map((row) => row.level), ['PASS', 'PASS', 'PASS']);
  });

  it('pre-cutover is N/A', () => {
    let inspected = false;
    const rows = [
      autoAgentCheck(join(tmpdir(), 'missing-auto-doctor.db'), PRE_CUTOVER, NOW),
      cswapAgentCheck(PRE_CUTOVER, { status: () => { inspected = true; return 'loaded'; } }),
      cswapProcessesCheck(PRE_CUTOVER, { list: () => { inspected = true; return [{ pid: 1 }]; }, env: { QLB_TEST_MODE: '1' } }),
    ];
    assert.deepEqual(rows.map((row) => row.level), ['N/A', 'N/A', 'N/A']);
    assert.equal(inspected, false);
  });

  it('a loaded C-swap agent or running process fails its H2 row', () => {
    assert.equal(cswapAgentCheck(CUTOVER, { status: () => 'loaded' }).level, 'FAIL');
    assert.equal(cswapProcessesCheck(CUTOVER, {
      list: () => [{ pid: 73 }], env: { QLB_TEST_MODE: '1' },
    }).level, 'FAIL');
  });

  describe('inspectCswapAgent', () => {
    const inspect = (failure: { status?: number | null; code?: string; signal?: string; stderr: string } | null, uid = 501) => inspectCswapAgent({
      exec: () => {
        if (failure) throw Object.assign(new Error(`Command failed: /bin/launchctl print gui/${uid}/com.cswap.auto\n${failure.stderr}`), failure);
      },
      uid: () => uid,
    });
    const missing = { status: 113, stderr: 'Bad request.\nCould not find service "com.cswap.auto" in domain for user gui: 501\n' };

    it('is loaded when launchctl print exits 0', () => assert.equal(inspect(null), 'loaded'));

    it('is not loaded when launchctl print exits 113, its status for no such service', () => {
      assert.equal(inspect(missing), 'not-loaded');
      assert.equal(inspect({ ...missing, stderr: '' }), 'not-loaded');
    });

    for (const [name, failure] of [
      ['a missing configuration', { status: 1, stderr: 'launchctl: required configuration not found\n' }],
      ['no such process', { status: 3, stderr: 'Print failed: 3: No such process\n' }],
      ['the service text with another status', { ...missing, status: 1 }],
      ['a missing domain', { status: 112, stderr: 'Bad request.\nCould not find domain for user gui: 501\n' }],
      ['a domain that does not support the action', { status: 125, stderr: 'Domain does not support specified action\n' }],
      ['a refusal', { status: 1, stderr: 'permission denied\n' }],
      ['a signal', { status: null, signal: 'SIGKILL', stderr: '' }],
      ['a spawn failure', { code: 'ESRCH', stderr: 'spawnSync /bin/launchctl ESRCH' }],
      ['a launchctl that is not there', { code: 'ENOENT', stderr: 'spawnSync /bin/launchctl ENOENT: not found' }],
    ] as const) {
      it(`is unknown when launchctl print ends with ${name}`, () => assert.equal(inspect(failure), 'unknown'));
    }

    it('is unknown for root, whose launchd domain is not the one C-swap runs in', () => {
      assert.equal(inspect(missing, 0), 'unknown');
    });
  });
});
