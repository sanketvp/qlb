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
import { sightProcess } from '../src/process-sighting';

const A = 'a:account';
const LONG_AGO = 'Mon Jan 1 00:00:00 2001';

/** The pid of a process that has exited and been reaped. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok(child.pid !== undefined);
  return child.pid;
}

async function ownLstart(): Promise<string> {
  const sighting = await sightProcess(process.pid);
  assert.equal(sighting.state, 'running');
  return sighting.lstart;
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
    strand(paths.switch, process.pid, LONG_AGO);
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
