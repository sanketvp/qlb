import '../test-support/runtime-guard';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { sightProcess } from '../src/process-sighting';

const LONG_AGO = 'Mon Jan 1 00:00:00 2001';
const LATER = 'Tue Jan  2 00:00:00 2024';
const REFUSED = "echo 'ps: permission denied' >&2; exit 1";
const LEFT_ALONE = /QLB cannot tell whether process \d+, which wrote it, still runs, so it is left alone/;

interface Decisions {
  probe: string;
  sessions: number | string;
  doctor: { level: string; message: string } | string;
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok(child.pid !== undefined);
  return child.pid;
}

/** This process's start as `ps` shows it: these cases model `ps` answers, so they pin the macOS reader on every host. */
async function ownLstart(): Promise<string> {
  const sighting = await sightProcess(process.pid, { source: 'ps' });
  assert.equal(sighting.state, 'running');
  return sighting.lstart;
}

/** Runs `test-support/<child>` with `script` as the only `ps` on its PATH, a fresh root as its first argument, and returns its stdout. */
async function underFakePs(script: string, child: string, args: string[] = []): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'qlb-owner-liveness-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const running = spawn(process.execPath, [join(__dirname, '..', 'test-support', child), root, ...args], {
      env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root, PATH: bin, QLB_TEST_PROCESS_IDENTITY: 'ps' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    running.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    running.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const code = await new Promise((resolve) => running.once('close', resolve));
    assert.equal(code, 0, stderr);
    return stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What the Codex journal probe, the Codex old-account scan and the Claude doctor row decide about `owner` when `ps` runs `script`. */
async function decide(script: string, owner: { pid: number; lstart: string }): Promise<Decisions> {
  return JSON.parse(await underFakePs(script, 'owner-liveness-child.js', [String(owner.pid), owner.lstart])) as Decisions;
}

function level(decisions: Decisions): string {
  return typeof decisions.doctor === 'string' ? decisions.doctor : decisions.doctor.level;
}

/** The Claude doctor row still fails the unfinished journal, but leaves it to its owner instead of sending the operator to resolve. */
function assertLeftAlone(decisions: Decisions): void {
  assert.equal(level(decisions), 'FAIL', JSON.stringify(decisions.doctor));
  assert.match(JSON.stringify(decisions.doctor), LEFT_ALONE);
  assert.doesNotMatch(JSON.stringify(decisions.doctor), /journal resolve/);
}

describe('a journal or session owner is gone only when signal 0 finds no such pid, or ps cleanly shows a later start (SAN-344)', () => {
  const unproven = [
    ['fails with status 1 and permission denied on stderr', REFUSED],
    ['fails with status 1 alone', 'exit 1'],
    ['fails with status 2', 'exit 2'],
    ['prints output it cannot read', 'echo garbage'],
  ] as const;

  for (const [name, script] of unproven) {
    it(`keeps a running owner's Codex journal, Codex session and Claude journal when ps ${name}`, async () => {
      const decisions = await decide(script, { pid: process.pid, lstart: await ownLstart() });
      assert.equal(decisions.probe, 'in-progress', 'the Codex journal is not handed to recovery');
      assert.equal(decisions.sessions, 1, 'the Codex session is still reported on the old account');
      assertLeftAlone(decisions);
    });
  }

  it('keeps a running owner whose ps start matches but who also wrote to stderr', async () => {
    const lstart = await ownLstart();
    const decisions = await decide(`echo '${lstart}'; echo 'ps: warning' >&2`, { pid: process.pid, lstart });
    assert.equal(decisions.probe, 'in-progress');
    assert.equal(decisions.sessions, 1);
    assertLeftAlone(decisions);
  });

  for (const [name, script] of [...unproven, ['prints a later start', `echo '${LATER}'`]] as const) {
    it(`treats an owner whose pid signal 0 finds gone as gone, even when ps ${name}`, async () => {
      const decisions = await decide(script, { pid: await exitedPid(), lstart: LONG_AGO });
      assert.equal(decisions.probe, 'orphaned');
      assert.equal(decisions.sessions, 0);
      assert.equal(level(decisions), 'FAIL', JSON.stringify(decisions.doctor));
      assert.match(JSON.stringify(decisions.doctor), /unfinished Claude switch journal .*journal resolve/);
    });
  }

  it('keeps an owner when ps cleanly shows the same start, and lets it go when ps cleanly shows a later one', async () => {
    const lstart = await ownLstart();
    const same = await decide(`echo '${lstart}'`, { pid: process.pid, lstart });
    assert.deepEqual([same.probe, same.sessions, level(same)], ['in-progress', 1, 'PASS']);
    const reused = await decide(`echo '${LATER}'`, { pid: process.pid, lstart: LONG_AGO });
    assert.deepEqual([reused.probe, reused.sessions, level(reused)], ['orphaned', 0, 'FAIL']);
    assert.match(JSON.stringify(reused.doctor), /journal resolve/);
  });
});

describe('this process\'s own start time (SAN-344)', () => {
  it('is empty while ps cannot show it, and read again on the next call', async () => {
    const failsOnce = [
      `if [ -f "$0.ran" ]; then echo 'S    ${LATER}'; exit 0; fi`,
      ': > "$0.ran"',
      REFUSED,
    ].join('\n');
    assert.deepEqual(JSON.parse(await underFakePs(failsOnce, 'own-start-child.js')), ['', 'Tue Jan 2 00:00:00 2024']);
  });
});
