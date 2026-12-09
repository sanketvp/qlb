import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { runReleaseCommand } from '../src/commands/release';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';

type Install = NonNullable<Parameters<typeof runReleaseCommand>[2]>['install'];

/** Runs `release install --sha rel-new` against a fake install and returns every line it printed. */
async function adviceFor(platform: NodeJS.Platform, phase: string | null): Promise<string[]> {
  const qlbHome = mkdtempSync(join(tmpdir(), 'qlb-release-advice-'));
  try {
    if (phase !== null) {
      const store = openStore(join(qlbHome, 'qlb.db'));
      try {
        (store as unknown as { db: DatabaseSync }).db.prepare('INSERT INTO lifecycle (state, began_at) VALUES (?, ?)').run(phase, 1_700_000_000_000);
      } finally { store.close(); }
    }
    const output: string[] = [];
    const ctx = {
      stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(`ERR:${line}`),
      env: { QLB_TEST_MODE: '1', QLB_HOME: qlbHome }, home: '~', config: { dbPath: 'unused.db' },
    } as unknown as CommandContext;
    const exit = await runReleaseCommand(['install', '--sha', 'rel-new'], ctx, {
      sourceDir: 'unused', shaForSource: () => 'unused', prune: () => {}, platform,
      install: (async () => ({ releaseDir: 'app/rel-new' })) as unknown as Install,
    });
    assert.equal(exit, 0, output.join('\n'));
    return output;
  } finally { rmSync(qlbHome, { recursive: true, force: true }); }
}

const LINUX_ADVICE = [
  'installed rel-new at app/rel-new',
  'If qlb auto install-agent installed qlb-auto.service, the running agent keeps the build it started with; stop and restart it as "Install a build later" in docs/LINUX-PORT-RUNBOOK.md describes:',
  '  systemctl --user stop qlb-auto',
  '  systemctl --user show -p MainPID --value qlb-auto    # repeat until it prints 0',
  '  node dist/cli.js release install    # just ran; next time stop the agent first',
  '  systemctl --user start qlb-auto',
  '  qlb auto ready    # must name a new pid',
  '  qlb doctor    # check auto:agent PASS; stale-build FAIL: the old build still runs, so stop it again',
];

/** The macOS text before SAN-398, byte for byte. */
const MAC_RELOAD = [
  '  launchctl kill SIGTERM gui/$(id -u)/com.modus.qlb-auto',
  '  launchctl print gui/$(id -u)/com.modus.qlb-auto    # repeat until it shows no pid = line',
  '  launchctl bootout gui/$(id -u)/com.modus.qlb-auto',
  '  node dist/cli.js release install    # just ran; next time stop the agent first',
  '  launchctl print gui/$(id -u)/com.modus.qlb-auto    # repeat until it fails',
  '  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.modus.qlb-auto.plist',
  '  qlb auto ready',
  '  qlb codex stage report    # its first line names build rel-new',
  '  qlb doctor    # check auto:agent PASS',
];
const MAC_CHECK = [
  '  node dist/cli.js release install    # just ran',
  '  qlb codex stage report    # its first line names build rel-new',
  '  qlb doctor    # auto:agent shows N/A',
];
const MAC_RUNBOOK = '"Install a build" in docs/CODEX-GO-LIVE-RUNBOOK.md';

describe('release install advice by platform (SAN-398)', () => {
  it('prints the systemd safe restart of qlb-auto on Linux in every phase, and no launchd step', async () => {
    for (const phase of [null, 'cutting-over', 'cutover', 'retired']) {
      const output = await adviceFor('linux', phase);
      assert.deepEqual(output, LINUX_ADVICE, String(phase));
      assert.doesNotMatch(output.join('\n'), /launchctl|kickstart|systemctl --user restart|SIGKILL|kill -9/, String(phase));
    }
  });

  it('keeps the macOS text byte for byte in each branch', async () => {
    assert.deepEqual(await adviceFor('darwin', 'cutover'), [
      'installed rel-new at app/rel-new',
      `phase=cutover: a running qlb-auto keeps the build it started with; stop and reload it as ${MAC_RUNBOOK} describes:`,
      ...MAC_RELOAD,
    ]);
    assert.deepEqual(await adviceFor('darwin', 'cutting-over'), [
      'installed rel-new at app/rel-new',
      `phase=cutting-over admits no qlb-auto tick, so ${MAC_RUNBOOK} skips the agent steps; check the install:`,
      ...MAC_CHECK,
    ]);
    assert.deepEqual(await adviceFor('darwin', null), [
      'installed rel-new at app/rel-new',
      `lifecycle phase unavailable; follow ${MAC_RUNBOOK} for the phase qlb codex stage report names.`,
      'In cutover or retired, stop and reload qlb-auto:', ...MAC_RELOAD,
      'In any other phase, no qlb-auto tick runs; check the install:', ...MAC_CHECK,
    ]);
  });
});
