import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runAuto, type LiveBinding } from '../src/auto';
import type { AnthropicTickResult } from '../src/auto/anthropic';
import type { CodexTickBinding } from '../src/auto/openai-codex';
import { runAutoCommand } from '../src/commands/auto';
import { resolveConfig } from '../src/config';
import { LINUX_PORT_TEST_STAGE, type LinuxPortSite } from '../src/linux-stage';
import type { CommandContext } from '../src/registry';
import { startCollecting } from '../test-support/child-output';
import { codexHome } from '../test-support/codex-auto-home';
import { withProcessSite } from '../test-support/process-site';

const stay = { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } as const;

/** One flag-on `qlb auto --once` pass at `site`, with an Anthropic tick and a Codex binding that only record. */
async function once(site?: LinuxPortSite): Promise<{ events: string[]; lines: string[] }> {
  const events: string[] = [];
  const lines: string[] = [];
  const live = {
    store: { setConfig: (key: string) => { events.push(`heartbeat:${key}`); } },
    close: () => {},
    reconcile: async () => { events.push('anthropic:reconcile'); },
    poll: async () => { events.push('anthropic:poll'); return []; },
    tick: async (): Promise<AnthropicTickResult> => { events.push('anthropic:tick'); return { decision: stay }; },
  } as unknown as LiveBinding;
  const codex: CodexTickBinding = {
    close: () => {},
    tick: async () => { events.push('codex:tick'); return { scope: 'maintenance', reason: 'no-stage-start' }; },
  };
  await runAuto({ once: true }, {
    assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], now: () => 100,
    log: (line) => { lines.push(line); }, makeLiveBinding: () => live, codexFlagEnabled: true,
    makeCodexBinding: () => { events.push('codex:build'); return codex; },
    ...(site === undefined ? {} : { linuxSite: site }),
  });
  return { events, lines };
}

describe('qlb auto at the Linux port stages', () => {
  it('at m1 runs the Anthropic tick and refuses the Codex tick with linux-m2-pending', async () => {
    const { events, lines } = await once({ platform: 'linux', stage: 'm1' });
    assert.deepEqual(events, ['anthropic:reconcile', 'anthropic:poll', 'anthropic:tick', 'heartbeat:auto.heartbeatAt']);
    assert.deepEqual(lines, ['auto: codex refused: linux-m2-pending', 'auto: stay(unknown)']);
  });

  it('at m2, and on macOS at any stage, runs the Codex tick after the Anthropic tick', async () => {
    for (const site of [{ platform: 'linux', stage: 'm2' }, { platform: 'darwin', stage: 'dark' }, { platform: 'darwin', stage: 'm1' }] as const) {
      const { events, lines } = await once(site);
      assert.deepEqual(events.slice(-2), ['codex:build', 'codex:tick'], JSON.stringify(site));
      assert.deepEqual(lines, ['auto: stay(unknown)', 'auto: codex(maintenance,no-stage-start)'], JSON.stringify(site));
    }
  });

  it('a caller that passes no site gets this process\'s site, so it cannot skip the stage check (SAN-405)', async () => {
    const { events, lines } = await withProcessSite({ platform: 'linux', stage: 'm1' }, () => once());
    assert.deepEqual(events, ['anthropic:reconcile', 'anthropic:poll', 'anthropic:tick', 'heartbeat:auto.heartbeatAt']);
    assert.deepEqual(lines, ['auto: codex refused: linux-m2-pending', 'auto: stay(unknown)']);
    const mac = await withProcessSite({ platform: 'darwin', stage: 'dark' }, () => once());
    assert.deepEqual(mac.events.slice(-2), ['codex:build', 'codex:tick']);
  });

  it('the auto command hands runAuto this process\'s site', async () => {
    const home = process.env.QLB_HOME!;
    const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
    const config = resolveConfig({ argv: [], env, home, warn: () => {} });
    const ctx: CommandContext = {
      stdout: () => {}, stderr: () => {}, env, config, loadConfig: () => config, home,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
    const global = globalThis as Record<symbol, unknown>;
    const seen: unknown[] = [];
    try {
      global[LINUX_PORT_TEST_STAGE] = 'm1';
      const code = await runAutoCommand(['--dry-run'], ctx, {
        acquireFlock: async () => { throw new Error('a dry run takes no lock'); },
        runAuto: async (_options, dependencies) => {
          seen.push(dependencies.linuxSite);
          return { ticks: 1, decisions: [], executed: [] };
        },
      });
      assert.equal(code, 0);
    } finally {
      delete global[LINUX_PORT_TEST_STAGE];
    }
    assert.deepEqual(seen, [{ platform: process.platform, stage: 'm1' }]);
  });

  it('qlb auto --once on a Linux build at m1 exits 0 and records its Anthropic heartbeat', async () => {
    const h = codexHome();
    try {
      const preload = (name: string): string => join(__dirname, '..', 'test-support', `${name}.js`);
      const child = spawn(process.execPath, [
        '--disable-warning=ExperimentalWarning', '--require', preload('linux-platform'), '--require', preload('linux-port-m1'),
        join(__dirname, '..', 'src', 'cli.js'), 'auto', '--once', '--json',
      ], { env: { QLB_TEST_MODE: '1', QLB_HOME: h.root, HOME: h.root }, stdio: ['ignore', 'pipe', 'pipe'] });
      const result = await startCollecting(child).result();
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /linux-port-dark|linux-m2-pending/);
      const db = new DatabaseSync(h.config.dbPath, { readOnly: true });
      try {
        assert.ok(db.prepare("SELECT value FROM config WHERE key = 'auto.heartbeatAt'").get(), 'the Anthropic tick wrote its heartbeat');
      } finally { db.close(); }
    } finally { h.close(); }
  });
});
