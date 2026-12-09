import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { agentTickValue } from '../src/auto-agent-control';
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

/** An app directory holding one empty release per sha, with `current` naming the last. */
function appWithReleases(...shas: string[]): { appDir: string; dist: (sha: string) => string } {
  const appDir = join(mkdtempSync(join(tmpdir(), 'qlb-auto-doctor-app-')), 'app');
  for (const sha of shas) mkdirSync(join(appDir, sha, 'dist'), { recursive: true });
  symlinkSync(shas.at(-1)!, join(appDir, 'current'));
  return { appDir, dist: (sha) => realpathSync(join(appDir, sha, 'dist')) };
}

function freshFixture(agentTick?: string) {
  const config = cutoverFixture();
  const store = openStore(config.dbPath);
  store.setConfig('auto.heartbeatAt', String(NOW));
  if (agentTick !== undefined) store.setConfig('auto.agentTick', agentTick);
  store.close();
  return config;
}

const SAFE_RESTART = /launchctl kill SIGTERM gui\/\$\(id -u\)\/com\.modus\.qlb-auto, wait until launchctl print shows no pid/;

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
  describe('build identity (CX20)', () => {
    it('auto:agent passes when the agent tick build is the installed release', () => {
      const app = appWithReleases('rel-a');
      const config = freshFixture(agentTickValue(4242, 1, NOW, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'darwin');
      assert.equal(result.level, 'PASS', result.message);
    });

    it('auto:agent fails stale-build when the heartbeat build is not the installed release', () => {
      const app = appWithReleases('rel-a', 'rel-b');
      const config = freshFixture(agentTickValue(4242, 7, NOW, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'darwin');
      assert.equal(result.level, 'FAIL');
      assert.equal(result.code, 'stale-build');
      assert.match(result.message, /pid 4242/);
      assert.match(result.message, /rel-a/);
      assert.match(result.message, /rel-b/);
      assert.match(result.message, SAFE_RESTART);
      assert.doesNotMatch(result.message, /kickstart/);
    });

    it('on Linux the restart advice names the systemd user unit, not launchctl (G10)', () => {
      const app = appWithReleases('rel-a', 'rel-b');
      const config = freshFixture(agentTickValue(4242, 7, NOW, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'linux');
      assert.equal(result.code, 'stale-build');
      assert.match(result.message, /stop it with systemctl --user stop qlb-auto\.service, wait until systemctl --user show -p MainPID --value qlb-auto\.service prints 0, then systemctl --user start qlb-auto\.service and qlb auto ready/);
      assert.doesNotMatch(result.message, /launchctl/);
    });

    it('a dev checkout at the installed sha is not the installed release', () => {
      const app = appWithReleases('rel-a');
      const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'qlb-auto-doctor-checkout-')));
      const config = freshFixture(agentTickValue(4242, 1, NOW, { sha: 'rel-a', dist: join(checkout, 'dist') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'darwin');
      assert.equal(result.level, 'FAIL');
      assert.equal(result.code, 'stale-build');
    });

    it('a tick record without a build, or no readable record, fails build-unknown, never stale-build', () => {
      const app = appWithReleases('rel-a');
      for (const record of [agentTickValue(4242, 1, NOW), undefined, '{', JSON.stringify({ pid: 4242, seq: 1, at: NOW, build: { sha: 7 } })]) {
        const config = freshFixture(record);
        const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'darwin');
        assert.equal(result.level, 'FAIL', String(record));
        assert.equal(result.code, 'build-unknown', String(record));
        assert.match(result.message, SAFE_RESTART);
      assert.doesNotMatch(result.message, /kickstart/);
      }
    });

    it('a fresh heartbeat over an old tick, as a dev checkout --once leaves after the loop died, is not a current agent', () => {
      const app = appWithReleases('rel-a');
      const config = freshFixture(agentTickValue(4242, 9, NOW - 6 * 60 * 1_000, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, app.appDir, 'darwin');
      assert.equal(result.level, 'FAIL');
      assert.equal(result.code, 'build-unknown');
      assert.match(result.message, /older than 5 minutes/);
    });

    it('a current link naming a release with no dist asks for a reinstall, not a restart', () => {
      const app = appWithReleases('rel-a');
      const broken = join(app.appDir, '..', 'app2');
      mkdirSync(broken);
      symlinkSync('rel-gone', join(broken, 'current'));
      const config = freshFixture(agentTickValue(4242, 1, NOW, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW, broken, 'darwin');
      assert.equal(result.code, 'build-unknown');
      assert.match(result.message, /qlb release install/);
      assert.doesNotMatch(result.message, SAFE_RESTART);
    });

    it('auto:agent without an installed release does not compare builds', () => {
      const appDir = join(mkdtempSync(join(tmpdir(), 'qlb-auto-doctor-noapp-')), 'app');
      for (const record of [agentTickValue(4242, 1, NOW), undefined]) {
        const config = freshFixture(record);
        assert.equal(autoAgentCheck(config.dbPath, CUTOVER, NOW, appDir).level, 'PASS', String(record));
      }
    });

    it('a stale heartbeat still reports its age before the build', () => {
      const app = appWithReleases('rel-a', 'rel-b');
      const config = freshFixture(agentTickValue(4242, 1, NOW, { sha: 'rel-a', dist: app.dist('rel-a') }));
      const result = autoAgentCheck(config.dbPath, CUTOVER, NOW + 6 * 60 * 1_000, app.appDir);
      assert.match(result.message, /older than 5 minutes/);
    });

    it('auto:agent compares builds under a QLB_DB_PATH override', () => {
      const qlbHome = mkdtempSync(join(tmpdir(), 'qlb-auto-doctor-qlbhome-'));
      mkdirSync(join(qlbHome, 'app', 'rel-a', 'dist'), { recursive: true });
      mkdirSync(join(qlbHome, 'app', 'rel-b', 'dist'), { recursive: true });
      symlinkSync('rel-b', join(qlbHome, 'app', 'current'));
      // The store lives elsewhere, as under QLB_DB_PATH; the release tree still comes from QLB_HOME.
      const config = freshFixture(agentTickValue(4242, 1, NOW, { sha: 'rel-a', dist: realpathSync(join(qlbHome, 'app', 'rel-a', 'dist')) }));
      const saved = process.env.QLB_HOME;
      process.env.QLB_HOME = qlbHome;
      try {
        const result = autoAgentCheck(config.dbPath, CUTOVER, NOW);
        assert.equal(result.code, 'stale-build', result.message);
      } finally {
        process.env.QLB_HOME = saved;
      }
    });
  });
});
