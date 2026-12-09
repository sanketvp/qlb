import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runAuto, type LiveBinding } from '../src/auto';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import { productionCodexTickBinding } from '../src/auto/openai-codex';
import { codexHome, NOW } from '../test-support/codex-auto-home';

/** The store's busy timeout is 5 s; a Codex store open that waits on the writer before the next pass is armed shows here. */
const ARM_BOUND_MS = 1_000;

function term() {
  let handler: (() => void) | undefined;
  return {
    on: (_signal: string, value: () => void) => { handler = value; },
    removeListener: (_signal: string, value: () => void) => { if (handler === value) handler = undefined; },
    emit: () => handler?.(),
  };
}

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the Codex tick never delays the next Anthropic pass', () => {
  it('a writer holding the store from the Anthropic heartbeat does not delay arming the next pass, and the Codex tick runs after it', async () => {
    const h = codexHome();
    const writer = new DatabaseSync(h.config.dbPath);
    const events: string[] = [];
    let heartbeatAt: number | undefined;
    let armedAt: number | undefined;
    const signals = term();
    const live = {
      store: {
        setConfig: (key: string) => {
          if (key !== 'auto.heartbeatAt' || heartbeatAt !== undefined) return;
          heartbeatAt = performance.now();
          writer.exec('BEGIN IMMEDIATE');
          events.push('writer:begin');
        },
      },
      close: () => {},
      reconcile: async () => {},
      poll: async () => [],
      tick: async (): Promise<AnthropicTickResult> => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
    } as unknown as LiveBinding;
    try {
      let arms = 0;
      await runAuto({}, {
        env: h.ctx.env, home: h.root, config: h.config,
        assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], now: () => NOW,
        log: (line) => { events.push(`log:${line}`); },
        signals,
        makeLiveBinding: () => live,
        codexFlagEnabled: true,
        makeCodexBinding: () => {
          events.push('codex:build');
          return productionCodexTickBinding(h.ctx, {
            now: () => NOW, flagEnabled: true, makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
          });
        },
        setTimeout: ((callback: () => void) => {
          arms += 1;
          if (arms === 1) {
            armedAt = performance.now();
            events.push('armed');
            writer.exec('ROLLBACK');
            events.push('writer:end');
            // The first pass's Codex tick starts after the arm; the second pass starts once it has logged.
            void until(() => events.some((event) => event.startsWith('log:auto: codex')), 10_000).then(callback, callback);
          } else {
            signals.emit();
            callback();
          }
          return {} as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout,
        clearTimeout: () => {},
      });
      assert.ok(heartbeatAt !== undefined && armedAt !== undefined, JSON.stringify(events));
      const delay = armedAt - heartbeatAt;
      assert.ok(delay < ARM_BOUND_MS, `arming the next pass took ${Math.round(delay)} ms after the heartbeat: ${JSON.stringify(events)}`);
      assert.deepEqual(events.slice(0, 7), [
        'writer:begin', 'log:auto: stay(unknown)', 'armed', 'writer:end', 'codex:build', 'log:auto: codex(maintenance,no-stage-start)', 'log:auto: stay(unknown)',
      ]);
    } finally {
      writer.close();
      h.close();
    }
  });

  it('building the production Codex binding opens no store; its first tick does', async () => {
    const h = codexHome();
    const writer = new DatabaseSync(h.config.dbPath);
    try {
      writer.exec('BEGIN IMMEDIATE');
      const started = performance.now();
      const binding = productionCodexTickBinding(h.ctx, {
        now: () => NOW, flagEnabled: true, makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
      });
      const built = performance.now() - started;
      writer.exec('ROLLBACK');
      assert.ok(built < ARM_BOUND_MS, `building the binding took ${Math.round(built)} ms`);
      try {
        const report = await binding.tick({ cswapAlive: false, cancel: { stop: new AbortController().signal, exit: new AbortController().signal, exitDue: () => false } });
        assert.deepEqual(report, { scope: 'maintenance', reason: 'no-stage-start' });
      } finally { binding.close(); }
    } finally {
      writer.close();
      h.close();
    }
  });

  it('a store still busy when the Codex tick opens it is a logged Codex tick error, never an Anthropic one', async () => {
    const h = codexHome();
    const writer = new DatabaseSync(h.config.dbPath);
    const lines: string[] = [];
    const live = {
      store: { setConfig: (key: string) => { if (key === 'auto.heartbeatAt' && !writer.isTransaction) writer.exec('BEGIN IMMEDIATE'); } },
      close: () => {},
      reconcile: async () => {},
      poll: async () => [],
      tick: async (): Promise<AnthropicTickResult> => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
    } as unknown as LiveBinding;
    try {
      const result = await runAuto({ once: true }, {
        env: h.ctx.env, home: h.root, config: h.config,
        assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], now: () => NOW,
        log: (line) => { lines.push(line); },
        makeLiveBinding: () => live,
        codexFlagEnabled: true,
        makeCodexBinding: () => productionCodexTickBinding(h.ctx, {
          now: () => NOW, flagEnabled: true, makeEngineDeps: async (store, cancel) => h.engineDeps(store, {}, cancel),
        }),
      });
      assert.equal(result.ticks, 1);
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex tick error: database is locked']);
    } finally {
      if (writer.isTransaction) writer.exec('ROLLBACK');
      writer.close();
      h.close();
    }
  });
});
