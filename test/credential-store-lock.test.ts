import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import childProcess = require('node:child_process');
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { LinuxEncryptedFileBackend } from '../src/credential-backends';

const SERVICE = 'qlb-test-credkey';
const CHILD = join(process.cwd(), 'dist-test', 'test-support', 'credkey-child.js');
const LOST_KEY = /credential key file .*\.credkey is missing but .*credentials-linux\.json holds saved credentials.*restore/;

const readOrEmpty = (read: () => string) => {
  try {
    return read();
  } catch {
    return '';
  }
};
const bootId = () => readOrEmpty(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
const ownNamespace = (kind: string) => readOrEmpty(() => readlinkSync(`/proc/self/ns/${kind}`));
const deadPid = () => childProcess.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
const lockLeftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('.credkey.lock') || name.startsWith('.qlb-.credkey.'));
const STAGED = '.credkey.lock.';
const age = (path: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  utimesSync(path, then, then);
};

describe('Linux credential store: lost key (SAN-271)', () => {
  it('a missing key beside saved credentials is refused on read and save, and neither file changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-lostkey-'));
    new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'saved', 'saved-credential');
    const backend = new LinuxEncryptedFileBackend({ dir });
    const store = readFileSync(backend.filePath);
    rmSync(backend.keyPath);

    assert.throws(() => backend.getSync(SERVICE, 'saved'), LOST_KEY);
    assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), LOST_KEY);

    assert.equal(existsSync(backend.keyPath), false);
    assert.deepEqual(readFileSync(backend.filePath), store);
  });

  it('a short key beside saved credentials is refused with the same remedy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-shortkey-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    writeFileSync(backend.keyPath, Buffer.alloc(16), { mode: 0o600 });

    assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), /\.credkey is not 32 bytes but .*credentials-linux\.json holds saved credentials.*restore/);
  });

  it('a missing key beside a credentials file that cannot be parsed is refused, and no key is created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-lostkey-garbled-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    writeFileSync(backend.filePath, '{"version":1,"algo":"aes-256-gcm","items":{', { mode: 0o600 });

    assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), LOST_KEY);
    assert.throws(() => backend.getSync(SERVICE, 'acct'), LOST_KEY);

    assert.equal(existsSync(backend.keyPath), false);
    assert.equal(readFileSync(backend.filePath, 'utf8'), '{"version":1,"algo":"aes-256-gcm","items":{');
  });

  it('a missing key beside a credentials file with no credentials left gets a new key, and the next save decrypts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-lostkey-empty-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'gone', 'old-credential');
    backend.deleteSync(SERVICE, 'gone');
    rmSync(backend.keyPath);

    backend.setSync(SERVICE, 'acct', 'credential');

    assert.equal(readFileSync(backend.keyPath).length, 32);
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
  });
});

describe('Linux credential store: concurrent saves (SAN-271)', () => {
  const start = (args: string[]) => {
    const child = childProcess.spawn(process.execPath, [CHILD, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const done = new Promise<number | null>((resolveExit) => child.on('close', (code) => resolveExit(code)));
    return { done, stderr: () => stderr };
  };

  const runTogether = async (dir: string, jobs: Array<{ account: string; value: string; op: 'set' | 'delete' }>) => {
    const barrier = join(dir, 'go');
    const filePath = join(dir, 'credentials-linux.json');
    const children = jobs.map((job, index) => {
      const ready = join(dir, `ready-${index}`);
      return { ready, ...start(['race', dir, filePath, job.value, ready, barrier, job.account, job.op]) };
    });
    while (!children.every((child) => existsSync(child.ready))) await new Promise((r) => setTimeout(r, 5));
    writeFileSync(barrier, '');
    for (const child of children) assert.equal(await child.done, 0, child.stderr());
  };

  it('8 processes saving different accounts at once all land, and every one decrypts', async () => {
    for (let round = 0; round < 5; round += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-saves-'));
      const accounts = Array.from({ length: 8 }, (_, index) => `acct-${index}`);
      await runTogether(dir, accounts.map((account) => ({ account, value: `credential-${account}`, op: 'set' })));

      const reader = new LinuxEncryptedFileBackend({ dir });
      for (const account of accounts) assert.equal(reader.getSync(SERVICE, account), `credential-${account}`, `round ${round}`);
      assert.deepEqual(lockLeftovers(dir), []);
    }
  });

  it('4 deletes and 4 saves at once: every delete sticks and every save lands', async () => {
    for (let round = 0; round < 5; round += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-mixed-'));
      const seed = new LinuxEncryptedFileBackend({ dir });
      for (let index = 0; index < 4; index += 1) seed.setSync(SERVICE, `old-${index}`, `old-credential-${index}`);

      await runTogether(dir, [
        ...Array.from({ length: 4 }, (_, index) => ({ account: `old-${index}`, value: '', op: 'delete' as const })),
        ...Array.from({ length: 4 }, (_, index) => ({ account: `new-${index}`, value: `new-credential-${index}`, op: 'set' as const })),
      ]);

      const reader = new LinuxEncryptedFileBackend({ dir });
      for (let index = 0; index < 4; index += 1) {
        assert.throws(() => reader.getSync(SERVICE, `old-${index}`), /item not found/, `round ${round}`);
        assert.equal(reader.getSync(SERVICE, `new-${index}`), `new-credential-${index}`, `round ${round}`);
      }
    }
  });
});

describe('Linux credential store: killed saves (SAN-271)', () => {
  it('a lock whose holder pid now belongs to a different running process does not block saves', { skip: process.platform !== 'linux' && 'process start times come from /proc' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-reused-pid-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    mkdirSync(join(dir, '.credkey.lock'));
    writeFileSync(join(dir, '.credkey.lock', `${process.pid}.${'0'.repeat(16)}`), `${bootId()} ${ownNamespace('pid')} ${ownNamespace('time')} 1`);

    const begun = performance.now();
    backend.setSync(SERVICE, 'acct', 'credential');
    assert.ok(performance.now() - begun < 2_000, 'the save waited on a holder whose pid was reused');
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
    assert.deepEqual(lockLeftovers(dir), []);
  });

  for (const [label, identity] of [
    ['boot', () => `00000000-0000-0000-0000-000000000000 ${ownNamespace('pid')} ${ownNamespace('time')} 1`],
    ['pid namespace', () => `${bootId()} pid:[1] ${ownNamespace('time')} 1`],
    ['time namespace', () => `${bootId()} ${ownNamespace('pid')} time:[1] 1`],
  ] as const) {
    it(`a holder recorded from another ${label} is waited for even when its pid is not running here, and the timeout names the remedy`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-other-scope-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      backend.setSync(SERVICE, 'saved', 'saved-credential');
      const store = readFileSync(backend.filePath);
      mkdirSync(join(dir, '.credkey.lock'));
      writeFileSync(join(dir, '.credkey.lock', `${deadPid()}.${'0'.repeat(16)}`), identity());

      assert.throws(
        () => backend.setSync(SERVICE, 'acct', 'credential'),
        /credential key lock .*\.credkey\.lock is still held by .*; if no QLB process is using .*, remove .*\.credkey\.lock/,
      );
      assert.deepEqual(readFileSync(backend.filePath), store);
    });
  }

  it('a save keeps the staged lock directory of a waiter recorded from another pid namespace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-other-ns-staged-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const owner = `${deadPid()}.${'0'.repeat(16)}`;
    mkdirSync(join(dir, `.credkey.lock.${owner}`));
    writeFileSync(join(dir, `.credkey.lock.${owner}`, owner), `${bootId()} pid:[1] ${ownNamespace('time')} 1`);

    backend.setSync(SERVICE, 'acct', 'credential');

    assert.deepEqual(lockLeftovers(dir), [`.credkey.lock.${owner}`]);
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
  });

  it('a save goes ahead when a dead waiter\'s staged lock directory disappears while it is being swept', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-sweep-race-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    const staged = join(dir, `.credkey.lock.${deadPid()}.${'0'.repeat(16)}`);
    mkdirSync(staged);
    const fs = require('node:fs') as typeof import('node:fs');
    const { lstatSync } = fs;
    t.mock.method(fs, 'lstatSync', ((path: string, ...rest: unknown[]) => {
      if (path === staged) rmSync(staged, { recursive: true, force: true });
      return (lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.lstatSync);

    backend.setSync(SERVICE, 'acct', 'credential');

    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
    assert.deepEqual(lockLeftovers(dir), []);
  });

  it('a kill at any step of a save leaves the old store or the new one, and the next save goes ahead with nothing left behind', () => {
    let completed = false;
    let killed = 0;
    for (let step = 1; step <= 300 && !completed; step += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-kill-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      backend.setSync(SERVICE, 'saved', 'saved-credential');

      const child = childProcess.spawnSync(
        process.execPath,
        [CHILD, 'crash-at', dir, backend.filePath, 'new-credential', String(step), '22', 'acct'],
        { encoding: 'utf8' },
      );
      completed = child.status === 0;
      if (!completed) {
        assert.equal(child.signal, 'SIGKILL', `step ${step}: ${child.stderr}`);
        killed += 1;
      }

      const reader = new LinuxEncryptedFileBackend({ dir });
      assert.equal(reader.getSync(SERVICE, 'saved'), 'saved-credential', `step ${step}`);
      if (completed) assert.equal(reader.getSync(SERVICE, 'acct'), 'new-credential');
      else {
        try {
          assert.equal(reader.getSync(SERVICE, 'acct'), 'new-credential', `step ${step}`);
        } catch (err) {
          assert.match((err as Error).message, /item not found/, `step ${step}`);
        }
      }

      const begun = performance.now();
      backend.setSync(SERVICE, 'next', `after-step-${step}`);
      assert.ok(performance.now() - begun < 2_000, `step ${step}: the next save waited on a dead holder`);
      assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'next'), `after-step-${step}`);
      const ownerless = lockLeftovers(dir);
      for (const name of ownerless) {
        assert.ok(name.startsWith(STAGED) && !existsSync(join(dir, name, name.slice(STAGED.length))), `step ${step}: ${name}`);
        age(join(dir, name), 2 * 60 * 60_000);
      }
      if (ownerless.length > 0) backend.setSync(SERVICE, 'aged', `after-step-${step}`);
      assert.deepEqual(lockLeftovers(dir), [], `step ${step}`);
    }
    assert.equal(completed, true);
    assert.ok(killed > 5);
  });
});

describe('Linux credential store: staged lock directories still being built', () => {
  for (const [step, umask] of [['mkdirSync', 0o077], ['writeFileSync', 0o077], ['mkdirSync', 0o177]] as const) {
    it(`a save whose pid looks dead to a concurrent sweep during its staged ${step} under umask ${umask.toString(8)} still lands`, (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-building-'));
      new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'saved', 'saved-credential');
      const fs = require('node:fs') as typeof import('node:fs');
      const real = (fs[step] as (...args: unknown[]) => unknown).bind(fs);
      const kill = process.kill.bind(process);
      let foreign = false;
      let swept = false;
      t.mock.method(process, 'kill', ((pid: number, signal?: string | number) => {
        if (foreign && pid === process.pid && signal === 0) throw Object.assign(new Error('fixture ESRCH'), { code: 'ESRCH' });
        return kill(pid, signal);
      }) as typeof process.kill);
      const sweep = () => {
        swept = true;
        foreign = true;
        try {
          new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'other', 'other-credential');
        } finally {
          foreign = false;
        }
      };
      t.mock.method(fs, step, ((path: string, ...rest: unknown[]) => {
        const staging = !swept && (step === 'mkdirSync' ? basename(path) : basename(dirname(path))).startsWith(STAGED);
        if (!staging) return real(path, ...rest);
        if (step === 'mkdirSync') {
          const made = real(path, ...rest);
          sweep();
          return made;
        }
        real(path, '', ...rest.slice(1));
        sweep();
        return real(path, ...rest);
      }) as never);

      const previous = process.umask(umask);
      try {
        new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'acct', 'credential');
      } finally {
        process.umask(previous);
      }

      assert.equal(swept, true);
      const reader = new LinuxEncryptedFileBackend({ dir });
      assert.equal(reader.getSync(SERVICE, 'acct'), 'credential');
      assert.equal(reader.getSync(SERVICE, 'other'), 'other-credential');
      assert.deepEqual(lockLeftovers(dir), []);
    });
  }

  for (const [label, ageMs, kept] of [
    ['younger than an hour is kept', 59 * 60_000, true],
    ['older than an hour is removed', 61 * 60_000, false],
  ] as const) {
    it(`a dead saver's staged lock directory with no owner file ${label}`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-ownerless-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      const staged = `${STAGED}${deadPid()}.${'0'.repeat(16)}`;
      mkdirSync(join(dir, staged));
      age(join(dir, staged), ageMs);

      backend.setSync(SERVICE, 'acct', 'credential');

      assert.deepEqual(lockLeftovers(dir), kept ? [staged] : []);
      assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
    });
  }
});

describe('Linux credential store: modes (SAN-244)', () => {
  it('a read restores the store directory to 0700', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-dir-mode-'));
    new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'acct', 'credential');
    chmodSync(dir, 0o755);

    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');

    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it('the lock owner file stays readable by its owner under a umask that removes owner read', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credstore-owner-mode-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const fs = require('node:fs') as typeof import('node:fs');
    const { renameSync } = fs;
    const ownerModes: number[] = [];
    t.mock.method(fs, 'renameSync', ((from: string, to: string) => {
      if (to === `${backend.keyPath}.lock`) {
        for (const name of readdirSync(from)) ownerModes.push(statSync(join(from, name)).mode & 0o777);
      }
      return renameSync(from, to);
    }) as typeof fs.renameSync);
    const previous = process.umask(0o477);
    try {
      backend.setSync(SERVICE, 'acct', 'credential');
    } finally {
      process.umask(previous);
    }
    assert.ok(ownerModes.length > 0);
    assert.deepEqual([...new Set(ownerModes)], [0o600]);
  });
});
