import '../test-support/runtime-guard';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ClaudeCodeLockTimeout, codexAuthLockDir, withCodexAuthLock } from '../src/cc-locks';
import { codexLockPaths, withCodexSlotLocks, withCodexSwitchLock } from '../src/codex-consume';
import { isProcIdentity, sightProcess, type IdentitySource } from '../src/process-sighting';
import { procStartedBefore } from '../test-support/fake-proc';

const A = 'a:account';
const LONG_AGO = 'Mon Jan 1 00:00:00 2001';

/** The pid of a process that has exited and been reaped. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok(child.pid !== undefined);
  return child.pid;
}

async function ownLstart(source?: IdentitySource): Promise<string> {
  const sighting = await sightProcess(process.pid, source === undefined ? {} : { source });
  assert.equal(sighting.state, 'running');
  return sighting.lstart;
}

/** What this host's reader records for an earlier process that held this process's pid. */
async function startedBeforeThisProcess(): Promise<string> {
  const own = await ownLstart();
  return isProcIdentity(own) ? procStartedBefore(own) : LONG_AGO;
}

/** A lock directory left as a holder `pid` started at `lstart` leaves it when it is killed: its owner token, fresh mtime. */
function strand(lockDir: string, pid: number, lstart: string): void {
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, `.qlb-owner-${pid}-${randomBytes(16).toString('hex')}`), lstart);
}

describe('a Codex refresh lock whose holder is gone is taken at once (Kimi P1 on #616)', () => {
  let root: string;
  let dbPath: string;
  let paths: { consume: string; switch: string; auth: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-owner-'));
    dbPath = join(root, 'qlb.db');
    paths = { ...codexLockPaths(dbPath, A), auth: codexAuthLockDir({ home: root }) };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const slotLocks = (timeoutMs: number) => withCodexSlotLocks(dbPath, A, { home: root, timeoutMs }, () => 'ran', { timeoutMs });

  it('takes the consume, switch and auth locks a killed holder left, without waiting for them to go stale', async () => {
    const dead = await exitedPid();
    for (const lock of [paths.consume, paths.switch, paths.auth]) strand(lock, dead, LONG_AGO);
    const started = Date.now();
    assert.equal(await slotLocks(5_000), 'ran');
    assert.ok(Date.now() - started < 5_000);
    for (const lock of [paths.consume, paths.switch, paths.auth]) assert.equal(existsSync(lock), false, lock);
  });

  it('takes a lock whose pid now belongs to a process that started later', async () => {
    strand(paths.switch, process.pid, await startedBeforeThisProcess());
    assert.equal(await withCodexSwitchLock(dbPath, () => 'ran', { timeoutMs: 5_000 }), 'ran');
  });

  it('keeps a lock its holder still holds', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => { locked = resolve; });
    const holder = withCodexSwitchLock(dbPath, async () => { locked(); await released; });
    await holding;
    let ran = false;
    await assert.rejects(withCodexSwitchLock(dbPath, () => { ran = true; }, { timeoutMs: 800 }), ClaudeCodeLockTimeout);
    assert.equal(ran, false);
    release();
    await holder;
  });

  it('keeps a lock whose recorded holder is this running process', async () => {
    strand(paths.auth, process.pid, await ownLstart());
    await assert.rejects(withCodexAuthLock({ home: root, timeoutMs: 800 }, () => 'ran'), ClaudeCodeLockTimeout);
    assert.equal(readdirSync(paths.auth).length, 1);
  });

  it('keeps a lock with no recorded start time while its pid runs, and takes it once the pid is gone', async () => {
    strand(paths.consume, process.pid, '');
    await assert.rejects(slotLocks(800), ClaudeCodeLockTimeout);
    rmSync(paths.consume, { recursive: true });
    strand(paths.consume, await exitedPid(), '');
    assert.equal(await slotLocks(5_000), 'ran');
  });

  it('never takes a lock with no owner token, or with anything but owner tokens, early', async () => {
    mkdirSync(paths.switch, { recursive: true });
    await assert.rejects(withCodexSwitchLock(dbPath, () => 'ran', { timeoutMs: 800 }), ClaudeCodeLockTimeout);
    strand(paths.switch, await exitedPid(), LONG_AGO);
    writeFileSync(join(paths.switch, 'foreign'), '');
    await assert.rejects(withCodexSwitchLock(dbPath, () => 'ran', { timeoutMs: 800 }), ClaudeCodeLockTimeout);
  });

  it('lets one contender at a time take a dead holder\'s lock', async () => {
    strand(paths.switch, await exitedPid(), LONG_AGO);
    let inside = 0;
    let most = 0;
    const contend = () => withCodexSwitchLock(dbPath, async () => {
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 100));
      inside -= 1;
    }, { timeoutMs: 5_000 });
    await Promise.all([contend(), contend(), contend()]);
    assert.equal(most, 1);
  });

  describe('a holder is gone only when signal 0 finds no such pid, or ps cleanly shows a later start (Kimi P1 on #616 at 63eae3b)', () => {
    /** A `ps` that runs `script`, alone on the PATH of a contender process that reads `ps` on every host and tries to take the auth lock. */
    async function contend(script: string, timeoutMs: number): Promise<string> {
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const child = spawn(process.execPath, [join(__dirname, '..', 'test-support', 'codex-lock-contender.js'), root, String(timeoutMs)], {
        env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root, PATH: bin, QLB_TEST_PROCESS_IDENTITY: 'ps' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const code = await new Promise((resolve) => child.once('close', resolve));
      assert.equal(code, 0, stderr);
      return stdout.trim();
    }

    const REFUSED = "echo 'ps: permission denied' >&2; exit 1";
    const LATER = "echo 'Tue Jan  2 00:00:00 2024'";

    for (const [name, script] of [['refused (status 1, on stderr)', REFUSED], ['status 1 alone', 'exit 1']] as const) {
      it(`keeps a running holder's lock when its ps lookup fails with ${name}`, async () => {
        strand(paths.auth, process.pid, await ownLstart('ps'));
        const [token] = readdirSync(paths.auth);
        assert.equal(await contend(script, 1_500), 'waited');
        assert.deepEqual(readdirSync(paths.auth), [token]);
      });
    }

    for (const [name, script] of [['refused', REFUSED], ['status 2', 'exit 2'], ['output it cannot read', 'echo garbage']] as const) {
      it(`takes a lock whose holder signal 0 finds gone at once, even when ps answers ${name}`, async () => {
        strand(paths.auth, await exitedPid(), LONG_AGO);
        assert.equal(await contend(script, 5_000), 'acquired');
        assert.equal(existsSync(paths.auth), false);
      });
    }

    it('takes a running pid\'s lock when ps cleanly shows it started later than the token records', async () => {
      strand(paths.auth, process.pid, LONG_AGO);
      assert.equal(await contend(LATER, 5_000), 'acquired');
    });

    for (const [name, script] of [
      ['prints output it cannot read', 'echo garbage'],
      ['fails with status 2', 'exit 2'],
      ['shows a later start but also writes to stderr', `${LATER}; echo 'ps: warning' >&2`],
    ] as const) {
      it(`keeps a running pid's lock when ps ${name}`, async () => {
        strand(paths.auth, process.pid, LONG_AGO);
        const [token] = readdirSync(paths.auth);
        assert.equal(await contend(script, 1_500), 'waited');
        assert.deepEqual(readdirSync(paths.auth), [token]);
      });
    }
  });

  it('records the holder\'s pid and start time in its owner token', async () => {
    const lstart = await ownLstart();
    await withCodexSwitchLock(dbPath, () => {
      const tokens = readdirSync(paths.switch);
      assert.equal(tokens.length, 1);
      assert.match(tokens[0], new RegExp(`^\\.qlb-owner-${process.pid}-[0-9a-f]+$`));
      assert.equal(readFileSync(join(paths.switch, tokens[0]), 'utf8'), lstart);
    });
  });
});
