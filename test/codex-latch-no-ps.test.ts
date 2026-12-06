import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { refreshActiveCodexLogin, type CodexActiveDeps } from '../src/codex-active';
import { codexWatchTick, reconcileCodexRecovery, reconcileCodexRecoveryLocked, runDueCodexWatches, switchCodex, type CodexSwitchDeps, type CodexWatch } from '../src/codex-switch';
import { codexSwitchBinding } from '../src/codex-switch-binding';
import { codexLatchClear } from '../src/commands/codex-latch';
import { defaultConfig } from '../src/config';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';

const NOW = 1_700_000_000_000;
const CLI = join(__dirname, '..', 'src', 'cli.js');

function testHome(): { home: string; ctx: CommandContext; close: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-latch-no-ps-'));
  const ctx: CommandContext = {
    stdout: () => {}, stderr: () => {},
    env: { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: home },
    config: defaultConfig(home), loadConfig: () => defaultConfig(home), home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return { home, ctx, close: () => rmSync(home, { recursive: true, force: true }) };
}

/** A store in the cutover phase, the one that admits `codex latch clear` and its settlement. */
function cutoverStore(dbPath: string): Store {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const store = openStore(dbPath);
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run('cutover', NOW - 10_000_000, NOW - 9_000_000);
  return store;
}

const psUnavailable = () => Promise.reject(new Error('spawn ps ENOENT'));

describe('qlb codex latch without ps (SAN-334)', () => {
  it('building the engine deps never reads the owner start time', async () => {
    const t = testHome();
    const store = openStore(t.ctx.config.dbPath);
    try {
      let reads = 0;
      const binding = codexSwitchBinding(t.ctx, { ownStartTime: () => { reads += 1; return psUnavailable(); } });
      const deps = await binding.switchDeps(store);
      assert.equal(reads, 0);
      assert.equal(deps.journalOwner, undefined);
    } finally { store.close(); t.close(); }
  });

  it('the latch settles recovery and due watches and decides when ps is unavailable', async () => {
    const t = testHome();
    const store = cutoverStore(t.ctx.config.dbPath);
    try {
      const switchDeps = await codexSwitchBinding(t.ctx, { ownStartTime: psUnavailable }).switchDeps(store);
      const settled: string[] = [];
      const outcome = await codexLatchClear({
        store, switchDeps, buildStamp: null, flagEnabled: false,
        reconcile: async (engine) => { settled.push('reconcile'); return reconcileCodexRecovery(engine); },
        runDueWatches: async (engine, now) => { settled.push('watches'); await runDueCodexWatches(engine, now); },
      }, { kind: 'probe' });
      assert.deepEqual(settled, ['reconcile', 'watches']);
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
    } finally { store.close(); t.close(); }
  });

  it('qlb codex latch clear, --initialize and --through decide end to end when ps fails', () => {
    const t = testHome();
    const bin = join(t.home, 'bin');
    mkdirSync(bin);
    // The only `ps` on PATH fails, as one that cannot run would. The switch and auth locks still try it for their owner
    // record and take '' when it fails; nothing else the latch runs reads it.
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'ps'), 0o755);
    cutoverStore(t.ctx.config.dbPath).close();
    const latch = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'codex', 'latch', 'clear', ...args, '--json'], {
      encoding: 'utf8', env: { HOME: t.home, QLB_HOME: t.home, QLB_TEST_MODE: '1', PATH: bin },
    });
    try {
      const probe = latch();
      assert.equal(probe.status, 0, probe.stderr);
      assert.deepEqual(JSON.parse(probe.stdout), { ok: true, kind: 'probe', latch: 'clear', newestStopId: null, blockers: [] });
      const initialize = latch('--initialize', '--reason', 'fixture');
      assert.equal(initialize.status, 3, initialize.stderr);
      assert.deepEqual(JSON.parse(initialize.stdout), { ok: false, reason: 'not-required' });
      const clear = latch('--through', '1', '--reason', 'fixture');
      assert.equal(clear.status, 3, clear.stderr);
      assert.deepEqual(JSON.parse(clear.stdout), { ok: false, reason: 'not-latched' });
    } finally { t.close(); }
  });
});

describe('the binding seals the attempt and journal directory it minted (SAN-334)', () => {
  it('an engine entry refuses a copy of the deps that replaces the attempt or the journal directory', async () => {
    const t = testHome();
    const store = cutoverStore(t.ctx.config.dbPath);
    try {
      const deps = await codexSwitchBinding(t.ctx, { ownStartTime: psUnavailable }).switchDeps(store);
      const forged: CodexSwitchDeps[] = [{ ...deps, attempt: 'forged-attempt' }, { ...deps, journalDir: join(t.home, 'forged') }];
      for (const copy of forged) {
        await assert.rejects(switchCodex(copy, { target: 'b:account', trigger: 'manual' }), /replaced the attempt or journal directory/);
        await assert.rejects(reconcileCodexRecovery(copy), /replaced the attempt or journal directory/);
        await assert.rejects(reconcileCodexRecoveryLocked(copy, () => {}), /replaced the attempt or journal directory/);
        await assert.rejects(codexWatchTick(copy, {} as CodexWatch), /replaced the attempt or journal directory/);
        await assert.rejects(runDueCodexWatches(copy, NOW), /replaced the attempt or journal directory/);
        await assert.rejects(refreshActiveCodexLogin(copy as CodexActiveDeps, { trigger: 'proactive-expiry' }), /replaced the attempt or journal directory/);
      }
      // A copy that keeps both, as the latch makes to add its store, still runs.
      assert.deepEqual(await reconcileCodexRecovery({ ...deps, store }), { state: 'clear' });
    } finally { store.close(); t.close(); }
  });
});
