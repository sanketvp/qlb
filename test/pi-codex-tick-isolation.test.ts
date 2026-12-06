import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { codexAutoTick } from '../src/auto/openai-codex';
import type { CodexUsageProbeDeps, CodexUsageProbeResult } from '../src/usage/openai-codex';
import { codexHome, NOW } from '../test-support/codex-auto-home';
import { dumpTables } from '../test-support/pi-codex-fixtures';

const SENTINELS = [
  { key: 'pi.codex.expectedAccount', value: 'sentinel-expected-account' },
  { key: 'pi.codex.observation', value: JSON.stringify({ v: 1, sentinel: 'observation' }) },
];

const isPiCodex = (row: unknown) => (row as { key: string }).key.startsWith('pi.codex.');

/** One flag-on, stage-started Codex tick on a fresh home, with or without the Pi Codex rows. */
async function tick(withSentinels: boolean) {
  const h = codexHome();
  try {
    h.stageStart(1);
    if (withSentinels) for (const { key, value } of SENTINELS) h.db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, value);
    const probes: unknown[] = [];
    const probeUsage = async (deps: CodexUsageProbeDeps): Promise<CodexUsageProbeResult> => {
      probes.push({ access: deps.auth?.tokens.access_token, account: deps.auth?.tokens.account_id });
      return { status: 200, source: 'wham', keys: ['primary'], windows: [{ bucket: 'primary', usedPct: 40, windowMin: 300, resetAt: NOW + 3_600_000 }] };
    };
    const deps = h.engineDeps(h.store);
    const report = await codexAutoTick({ switch: deps, active: deps, now: () => NOW, rng: () => 0.5, probeUsage },
      { cswapAlive: false, stop: new AbortController().signal, readStageLog: () => h.store.readCodexStageLog() });
    const tables = dumpTables(h.config.dbPath);
    const piCodex = tables.config!.filter(isPiCodex);
    // Opening the store stamps relogin.scrubbedAt from the wall clock, before the tick runs.
    const config = tables.config!.filter((row) => !isPiCodex(row))
      .map((row) => ((row as { key: string }).key === 'relogin.scrubbedAt' ? { ...(row as object), value: '<store open>' } : row));
    const state = JSON.parse(JSON.stringify({ ...tables, config }).replaceAll(h.root, '<root>')) as unknown;
    return { report, probes, posts: [...h.posts], state, piCodex };
  } finally {
    h.close();
  }
}

describe('the qlb auto Codex tick never reads the Pi Codex rows (r5.1 V5, I4b)', () => {
  it('two databases that differ only in pi.codex.* get the same requests and the same writes', async () => {
    const plain = await tick(false);
    const marked = await tick(true);
    for (const run of [plain, marked]) {
      assert.equal(run.report.scope, 'full', 'the tick reached its usage poll');
      assert.equal(run.probes.length, 1, 'the tick sent its usage probe');
    }
    assert.deepEqual(marked.report, plain.report);
    assert.deepEqual(marked.probes, plain.probes);
    assert.deepEqual(marked.posts, plain.posts);
    assert.deepEqual(marked.state, plain.state);
    assert.deepEqual(plain.piCodex, []);
    assert.deepEqual(marked.piCodex, SENTINELS, 'the Pi Codex rows survive the tick unchanged');
  });
});
