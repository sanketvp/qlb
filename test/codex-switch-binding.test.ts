import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { sendCodexRefresh } from '../src/codex-consume';
import { list as listCodexSessions, provenLiveness } from '../src/codex-sessions';
import { readBuildStamp } from '../src/codex-stop';
import { CODEX_SWITCH_COMMAND_ENABLED, type CodexSwitchDeps, type CodexSwitchResult } from '../src/codex-switch';
import { codexSwitchBinding, producedByCodexSwitchBinding } from '../src/codex-switch-binding';
import { codexSwitchJournalDir } from '../src/codex-switch-journal';
import { productionCodexLatchDeps } from '../src/commands/codex-latch';
import { productionVerifyL13Deps } from '../src/commands/codex-verify-l13';
import { createSwitchOpenAiCodexCommand } from '../src/commands/switch-openai-codex';
import { defaultConfig } from '../src/config';
import { listCswapProcesses } from '../src/cswap-processes';
import type { CommandContext } from '../src/registry';
import { openStore, type Store } from '../src/store';

const REPO_ROOT = join(__dirname, '..', '..');

function testHome(): { home: string; ctx: CommandContext; stdout: string[]; close: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-switch-binding-'));
  const stdout: string[] = [];
  const ctx: CommandContext = {
    stdout: (line) => stdout.push(line), stderr: () => {},
    env: { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: join(home, 'qlb') },
    config: defaultConfig(home), loadConfig: () => defaultConfig(home), home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  return { home, ctx, stdout, close: () => rmSync(home, { recursive: true, force: true }) };
}

async function withStore<T>(fn: (t: ReturnType<typeof testHome>, store: Store) => Promise<T>): Promise<T> {
  const t = testHome();
  const store = openStore(t.ctx.config.dbPath);
  try { return await fn(t, store); } finally { store.close(); t.close(); }
}

describe('the production Codex switch binding (CX4)', () => {
  it('the production binding reads the process incarnation only when a journal needs it', async () => {
    await withStore(async (t, store) => {
      const deps = await codexSwitchBinding(t.ctx).switchDeps(store);
      assert.equal(deps.journalOwner, undefined);
      // This process's real start identity, in the form the journal's same-process check compares.
      const lstart = await deps.ownStartTime?.() ?? '';
      assert.equal(await provenLiveness({ pid: process.pid, lstart }), 'alive', lstart);
    });
  });

  it('the binding hands the engine the injected start-time reader', async () => {
    await withStore(async (t, store) => {
      const deps = await codexSwitchBinding(t.ctx, { ownStartTime: async () => '' }).switchDeps(store);
      assert.equal(await deps.ownStartTime?.(), '');
    });
  });

  it('two bindings built for two switches carry different attempt ids', async () => {
    await withStore(async (t, store) => {
      const binding = codexSwitchBinding(t.ctx);
      const first = await binding.switchDeps(store);
      const second = await binding.switchDeps(store);
      assert.notEqual(first.attempt, second.attempt);
      assert.notEqual(first, second);
      let n = 0;
      const counted = codexSwitchBinding(t.ctx, { randomUUID: () => `attempt-${++n}` });
      assert.deepEqual([(await counted.switchDeps(store)).attempt, (await counted.switchDeps(store)).attempt], ['attempt-1', 'attempt-2']);
    });
  });

  it('the binding wires the real engine dependencies, and its locks and journal are the ones the switch uses', async () => {
    await withStore(async (t, store) => {
      const binding = codexSwitchBinding(t.ctx);
      const deps = await binding.switchDeps(store);
      assert.equal(deps.store, store);
      assert.equal(deps.dbPath, store.dbPath);
      assert.equal(deps.journalDir, codexSwitchJournalDir({ env: t.ctx.env }));
      assert.equal(deps.journalDir, binding.journalDir);
      assert.equal(deps.authLockOptions, binding.authLockOptions);
      assert.equal(binding.authLockOptions.env, t.ctx.env);
      assert.equal(deps.flagEnabled, CODEX_SWITCH_COMMAND_ENABLED);
      assert.equal(binding.flagEnabled, CODEX_SWITCH_COMMAND_ENABLED);
      assert.equal(codexSwitchBinding(t.ctx, { enabled: true }).flagEnabled, true);
      assert.equal(deps.buildStamp, readBuildStamp());
      assert.equal(deps.list, listCodexSessions);
      assert.equal(deps.liveness, provenLiveness);
      assert.equal(deps.transport, sendCodexRefresh);
      assert.equal(deps.cswapProcesses, listCswapProcesses);
      // Lifecycle id 0 is the synthetic pre-cutover row: no lifecycle.
      assert.equal(deps.lifecycleId?.(), null);
      assert.deepEqual(await deps.admitted?.('manual'), { ok: false, reason: 'phase-pre-cutover' });
      assert.equal(producedByCodexSwitchBinding(binding), true);
      assert.equal(producedByCodexSwitchBinding(deps), true);
      assert.equal(producedByCodexSwitchBinding(binding.withLocks), true);
      assert.equal(producedByCodexSwitchBinding({ ...deps }), false);
    });
  });

  it('a caller cannot override the attempt or journal directory of the deps or the binding', async () => {
    await withStore(async (t, store) => {
      const binding = codexSwitchBinding(t.ctx);
      const deps = await binding.switchDeps(store);
      const { attempt, journalDir } = deps;
      assert.throws(() => { (deps as { attempt: string }).attempt = 'forged-attempt'; }, TypeError);
      assert.throws(() => { (deps as { journalDir?: string }).journalDir = join(t.home, 'forged'); }, TypeError);
      assert.throws(() => { (binding as { journalDir: string }).journalDir = join(t.home, 'forged'); }, TypeError);
      assert.throws(() => { (binding as { switchDeps: unknown }).switchDeps = async () => deps; }, TypeError);
      assert.deepEqual([deps.attempt, deps.journalDir, binding.journalDir], [attempt, journalDir, journalDir]);
    });
  });

  it('the binding carries the caller\'s auto log, so no caller copies its deps to add one', async () => {
    await withStore(async (t, store) => {
      const lines: string[] = [];
      const deps = await codexSwitchBinding(t.ctx, { autoLog: (line) => lines.push(line) }).switchDeps(store);
      deps.autoLog?.('codex:fixture');
      assert.deepEqual(lines, ['codex:fixture']);
      assert.equal((await codexSwitchBinding(t.ctx).switchDeps(store)).autoLog, undefined);
    });
  });

  it('the switch command switches with deps the production binding built, one fresh set per run', async () => {
    await withStore(async (t, store) => {
      const seen: CodexSwitchDeps[] = [];
      const command = createSwitchOpenAiCodexCommand({
        enabled: true,
        openStore: () => openStore(store.dbPath),
        switchCodex: async (deps) => {
          seen.push(deps);
          return { outcome: 'refused', from: null, reason: 'fixture' } as CodexSwitchResult;
        },
      });
      assert.equal(await command.execute!(['b:account'], t.ctx), 3);
      assert.equal(await command.execute!(['b:account'], t.ctx), 3);
      assert.equal(seen.length, 2);
      for (const deps of seen) {
        assert.equal(producedByCodexSwitchBinding(deps), true);
        assert.equal(deps.flagEnabled, true);
        assert.equal(deps.journalOwner, undefined);
        assert.equal(await provenLiveness({ pid: process.pid, lstart: await deps.ownStartTime?.() ?? '' }), 'alive');
      }
      assert.notEqual(seen[0]!.attempt, seen[1]!.attempt);
    });
  });

  it('codex latch uses the production binding', async () => {
    const t = testHome();
    try {
      const deps = await productionCodexLatchDeps(t.ctx);
      try {
        assert.equal(producedByCodexSwitchBinding(deps.switchDeps), true);
        assert.equal(deps.switchDeps.dbPath, deps.store.dbPath);
        assert.equal(deps.switchDeps.journalDir, codexSwitchJournalDir({ env: t.ctx.env }));
        assert.equal(deps.switchDeps.authLockOptions?.env, t.ctx.env);
        assert.equal(deps.flagEnabled, CODEX_SWITCH_COMMAND_ENABLED);
        assert.equal(deps.buildStamp, readBuildStamp());
      } finally { deps.store.close(); }
    } finally { t.close(); }
  });

  it('codex verify-l13 locks, journals and reads the flag through the production binding', () => {
    const t = testHome();
    try {
      const deps = productionVerifyL13Deps(t.ctx);
      assert.equal(producedByCodexSwitchBinding(deps.withLock), true);
      assert.equal(deps.journalDir, codexSwitchJournalDir({ env: t.ctx.env }));
      assert.equal(deps.flagEnabled, CODEX_SWITCH_COMMAND_ENABLED);
      assert.equal(deps.now, Date.now);
    } finally { t.close(); }
  });

  it('no production module but the binding can build Codex switch deps or their locks and journal', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith('.ts')) files.push(relative(REPO_ROOT, path));
      }
    };
    walk(join(REPO_ROOT, 'src'));
    const source = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8');

    // `readLive` and `cswapProcesses` are the two engine fields only a full CodexSwitchDeps builder sets;
    // the engine module declares them and receives its deps.
    const builders = files.filter((file) => file !== 'src/codex-switch.ts'
      && /\bcswapProcesses\s*:/.test(source(file)) && /\breadLive\s*:/.test(source(file)));
    assert.deepEqual(builders, ['src/codex-switch-binding.ts']);

    // The binding's consumers take the engine deps, the locks and the journal directory only from it.
    const consumers = ['src/commands/switch-openai-codex.ts', 'src/commands/codex-latch.ts', 'src/commands/codex-verify-l13.ts', 'src/auto/openai-codex.ts'];
    const raw = /\b(codexSwitchJournalDir|withCodexSwitchLocks?\(\s*\{|withCodexAuthLock|authLockOptions\s*:|CodexSlots|platformKeychain|ownStartTime|randomUUID|sendCodexRefresh|listCswapProcesses|provenLiveness)/;
    for (const file of consumers) assert.equal(raw.exec(source(file))?.[0], undefined, `${file} builds a switch dependency itself`);

    // A copy of the binding's deps never replaces the attempt or the journal directory it minted.
    const override = /\.\.\.\s*[\w.]*(?:deps|Deps|engine|Engine)\s*,[^}]*\b(?:attempt|journalDir)\s*[:,}]/;
    for (const copy of ['{ ...deps, store, attempt: next }', '{ ...deps, attempt }', '{ ...engine, journalDir: dir }', '{ ...this.switchDeps, journalDir }']) {
      assert.equal(override.test(copy), true, copy);
    }
    assert.equal(override.test('{ ...deps.journalOptions, journalDir: deps.journalDir }'), false);
    const overriders = files.filter((file) => file !== 'src/codex-switch-binding.ts' && override.test(source(file)));
    assert.deepEqual(overriders, []);
  });
});
