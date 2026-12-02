import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import {
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  lutimesSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

type Fsutil = {
  atomicWriteBytes(path: string, data: Uint8Array, options?: { mode?: number; followSymlinks?: boolean }): number;
  atomicWriteText(path: string, text: string, options?: { mode?: number; followSymlinks?: boolean; reportEveryFailure?: boolean; syncDirectory?: (dir: string) => void }): number;
  fsyncDirSync(dir: string, platform?: NodeJS.Platform): void;
  fsyncDirIfSupported(dir: string): void;
  publishTarget(path: string): string;
  listStrayTemps(dir: string, options?: { isProcessAlive?: (pid: number) => boolean }): string[];
  sweepStrayTemps(dir: string, options?: { isProcessAlive?: (pid: number) => boolean }): number;
};

// Kept as require so this red-first test compiles before src/fsutil.ts exists.
const fsutil = require('../src/fsutil') as Fsutil;
const mutableFs = require('node:fs') as {
  closeSync: typeof closeSync;
  openSync: typeof openSync;
  renameSync: typeof renameSync;
  fchmodSync: typeof fchmodSync;
  fsyncSync: typeof fsyncSync;
  fstatSync: typeof fstatSync;
  statSync: typeof statSync;
};

function fixture(): string {
  return mkdtempSync(join(tmpdir(), 'qlb-fsutil-'));
}

function withFixture(run: (dir: string) => void): void {
  const dir = fixture();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('fsutil atomic publish primitives', () => {
  it('publishes by rename, returns its fd inode, and has no fallible path stat after rename', () => withFixture((dir) => {
    const target = join(dir, '.claude.json');
    writeFileSync(target, 'old');
    const before = statSync(target).ino;
    const originalRename = mutableFs.renameSync;
    const originalFstat = mutableFs.fstatSync;
    const originalStat = mutableFs.statSync;
    const calls: string[] = [];
    let inode: number;
    mutableFs.fstatSync = ((fd: number) => {
      calls.push('fstat');
      return originalFstat(fd);
    }) as typeof fstatSync;
    mutableFs.renameSync = ((...args: Parameters<typeof renameSync>) => {
      calls.push('rename');
      return originalRename(...args);
    }) as typeof renameSync;
    mutableFs.statSync = (() => {
      throw new Error('post-rename stat must not run');
    }) as typeof statSync;
    try {
      inode = fsutil.atomicWriteText(target, 'new');
    } finally {
      mutableFs.fstatSync = originalFstat;
      mutableFs.renameSync = originalRename;
      mutableFs.statSync = originalStat;
    }

    assert.deepEqual(calls, ['fstat', 'rename']);
    assert.equal(readFileSync(target, 'utf8'), 'new');
    assert.equal(inode!, statSync(target).ino);
    assert.notEqual(inode!, before);
    assert.deepEqual(readdirSync(dir), ['.claude.json']);
  }));

  it('leaves the destination untouched and removes its temp when rename fails', () => withFixture((dir) => {
    const target = join(dir, 'config.json');
    writeFileSync(target, 'old');
    const original = mutableFs.renameSync;
    mutableFs.renameSync = () => {
      const error = new Error('injected rename failure') as NodeJS.ErrnoException;
      error.code = 'ENOSPC';
      throw error;
    };
    try {
      assert.throws(() => fsutil.atomicWriteText(target, 'new'));
    } finally {
      mutableFs.renameSync = original;
    }
    assert.equal(readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(readdirSync(dir), ['config.json']);
  }));

  it('creates the temp private before any chmod and honors the requested final mode', () => withFixture((dir) => {
    const target = join(dir, 'secret.json');
    const original = mutableFs.fchmodSync;
    let creationMode: number | undefined;
    mutableFs.fchmodSync = (fd, mode) => {
      creationMode = fstatSync(fd).mode & 0o777;
      return original(fd, mode);
    };
    try {
      fsutil.atomicWriteText(target, '{}', { mode: 0o640 });
    } finally {
      mutableFs.fchmodSync = original;
    }
    assert.equal(creationMode, 0o600);
    assert.equal(statSync(target).mode & 0o777, 0o640);
  }));

  it('aborts before publishing when setting the final mode fails', () => withFixture((dir) => {
    const target = join(dir, 'secret.json');
    writeFileSync(target, 'old');
    const original = mutableFs.fchmodSync;
    mutableFs.fchmodSync = () => {
      const error = new Error('fchmod denied') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      throw error;
    };
    try {
      assert.throws(() => fsutil.atomicWriteText(target, 'new'), { code: 'EPERM' });
    } finally {
      mutableFs.fchmodSync = original;
    }
    assert.equal(readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(readdirSync(dir), ['secret.json']);
  }));

  it('cleans up after an interrupted fsync', () => withFixture((dir) => {
    const target = join(dir, 'config.json');
    writeFileSync(target, 'old');
    const original = mutableFs.fsyncSync;
    mutableFs.fsyncSync = () => { throw new Error('interrupted'); };
    try {
      assert.throws(() => fsutil.atomicWriteText(target, 'new'));
    } finally {
      mutableFs.fsyncSync = original;
    }
    assert.equal(readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(readdirSync(dir), ['config.json']);
  }));

  it('tolerates unsupported fsync but surfaces real fsync errors', () => withFixture((dir) => {
    const target = join(dir, 'config.json');
    const original = mutableFs.fsyncSync;
    mutableFs.fsyncSync = () => {
      const error = new Error('unsupported') as NodeJS.ErrnoException;
      error.code = 'EINVAL';
      throw error;
    };
    try {
      fsutil.atomicWriteText(target, 'new');
    } finally {
      mutableFs.fsyncSync = original;
    }
    assert.equal(readFileSync(target, 'utf8'), 'new');

    mutableFs.fsyncSync = () => {
      const error = new Error('io failure') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    };
    try {
      assert.throws(() => fsutil.atomicWriteText(target, 'newer'));
    } finally {
      mutableFs.fsyncSync = original;
    }
    assert.equal(readFileSync(target, 'utf8'), 'new');
  }));

  for (const step of ['openSync', 'fsyncSync'] as const) {
    it(`a directory ${step} error is always reported, unless the caller asked to sync only where supported`, (t) => withFixture((dir) => {
      let code = '';
      t.mock.method(mutableFs, step, () => { throw Object.assign(new Error('sync failed'), { code }); });
      for (code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EPERM']) {
        assert.throws(() => fsutil.fsyncDirSync(dir), { code });
        fsutil.fsyncDirIfSupported(dir);
      }
      for (code of ['EIO', 'EACCES', 'ENOENT']) {
        assert.throws(() => fsutil.fsyncDirSync(dir), { code });
        assert.throws(() => fsutil.fsyncDirIfSupported(dir), { code });
      }
    }));
  }

  it('a directory close error is always reported', (t) => withFixture((dir) => {
    const { closeSync } = mutableFs;
    let code = '';
    t.mock.method(mutableFs, 'closeSync', (fd: number) => { closeSync(fd); throw Object.assign(new Error('close failed'), { code }); });
    for (code of ['EINVAL', 'EPERM', 'EIO']) {
      assert.throws(() => fsutil.fsyncDirSync(dir), { code });
      assert.throws(() => fsutil.fsyncDirIfSupported(dir), { code });
    }
  }));

  it('the strict directory sync does nothing on Windows, which cannot fsync a directory (#508)', (t) => withFixture((dir) => {
    t.mock.method(mutableFs, 'openSync', () => { throw Object.assign(new Error('opened a directory on Windows'), { code: 'EISDIR' }); });
    fsutil.fsyncDirSync(dir, 'win32');
  }));

  it('a durable write syncs the directory the rename landed in, after the rename', () => withFixture((dir) => {
    const real = join(dir, 'real');
    require('node:fs').mkdirSync(real);
    writeFileSync(join(real, 'config.json'), 'old');
    symlinkSync(join(real, 'config.json'), join(dir, 'config.json'));
    const synced: Array<[string, string]> = [];
    fsutil.atomicWriteText(join(dir, 'config.json'), 'new', {
      reportEveryFailure: true,
      syncDirectory: (path) => { synced.push([path, readFileSync(join(real, 'config.json'), 'utf8')]); },
    });
    assert.deepEqual(synced, [[realpathSync.native(real), 'new']]);
  }));

  it('a durable write that cannot sync its directory fails with the file published and no temp left', () => withFixture((dir) => {
    const target = join(dir, 'config.json');
    assert.throws(() => fsutil.atomicWriteText(target, 'new', {
      reportEveryFailure: true,
      syncDirectory: () => { throw Object.assign(new Error('fixture directory sync failure'), { code: 'EIO' }); },
    }), { code: 'EIO' });
    assert.equal(readFileSync(target, 'utf8'), 'new');
    assert.deepEqual(readdirSync(dir), ['config.json']);
  }));

  it('a durable write reports a content fsync the filesystem does not support', (t) => withFixture((dir) => {
    const target = join(dir, 'config.json');
    writeFileSync(target, 'old');
    t.mock.method(mutableFs, 'fsyncSync', () => { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }); });
    assert.throws(() => fsutil.atomicWriteText(target, 'new', { reportEveryFailure: true, syncDirectory: () => {} }), { code: 'EINVAL' });
    assert.equal(readFileSync(target, 'utf8'), 'old');
  }));

  it('does not create a missing parent', () => withFixture((dir) => {
    const parent = join(dir, 'missing');
    assert.throws(() => fsutil.atomicWriteText(join(parent, 'config.json'), '{}'), { code: 'ENOENT' });
    assert.throws(() => statSync(parent), { code: 'ENOENT' });
  }));

  it('round-trips bytes', () => withFixture((dir) => {
    const target = join(dir, 'blob.bin');
    const payload = Buffer.from(Array.from({ length: 76800 }, (_, index) => index % 256));
    fsutil.atomicWriteBytes(target, payload);
    assert.deepEqual(readFileSync(target), payload);
  }));

  it('writes through a symlink and preserves it', () => withFixture((dir) => {
    const tracked = join(dir, 'tracked.json');
    const link = join(dir, '.claude.json');
    writeFileSync(tracked, 'old');
    symlinkSync(tracked, link);

    fsutil.atomicWriteText(link, 'new');

    assert.equal(readFileSync(tracked, 'utf8'), 'new');
    assert.equal(statSync(link).isSymbolicLink(), false, 'stat follows links');
    assert.equal(require('node:fs').lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(dir).sort(), ['.claude.json', 'tracked.json']);
  }));

  it('follows a relative two-hop symlink chain', () => withFixture((dir) => {
    const real = join(dir, 'real');
    require('node:fs').mkdirSync(real);
    const final = join(real, 'final.json');
    writeFileSync(final, 'old');
    symlinkSync(join('real', 'final.json'), join(dir, 'hop2'));
    symlinkSync('hop2', join(dir, 'hop1'));

    fsutil.atomicWriteText(join(dir, 'hop1'), 'new');

    assert.equal(readFileSync(final, 'utf8'), 'new');
    assert.equal(fsutil.publishTarget(join(dir, 'hop1')), realpathSync.native(final));
  }));

  it('writes a dangling symlink at its intended final referent', () => withFixture((dir) => {
    const gone = join(dir, 'gone');
    require('node:fs').mkdirSync(gone);
    const link = join(dir, '.claude.json');
    const destination = join(gone, 'config.json');
    symlinkSync(destination, link);

    fsutil.atomicWriteText(link, '{}');

    assert.equal(require('node:fs').lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(destination, 'utf8'), '{}');
  }));

  it('replaces rather than follows a link when followSymlinks is false', () => withFixture((dir) => {
    const target = join(dir, 'target.json');
    const link = join(dir, 'export.json');
    writeFileSync(target, 'untouched');
    symlinkSync(target, link);

    fsutil.atomicWriteText(link, 'export', { followSymlinks: false });

    assert.equal(require('node:fs').lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(link, 'utf8'), 'export');
    assert.equal(readFileSync(target, 'utf8'), 'untouched');
  }));

  it('refuses a symlink loop hidden behind dotdot without creating a temp', () => withFixture((dir) => {
    const victim = join(dir, 'victim.json');
    const loop = join(dir, 'loop');
    const config = join(dir, 'config.json');
    writeFileSync(victim, 'victim');
    symlinkSync('loop', loop);
    symlinkSync('loop/../victim.json', config);

    assert.throws(() => fsutil.atomicWriteText(config, '{}'), { code: 'ELOOP' });

    assert.equal(readFileSync(victim, 'utf8'), 'victim');
    assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'loop', 'victim.json']);
  }));

  it('refuses a symlink loop without creating a temp', () => withFixture((dir) => {
    const loop = join(dir, 'loop.json');
    symlinkSync('loop.json', loop);

    assert.throws(() => fsutil.atomicWriteText(loop, '{}'), { code: 'ELOOP' });

    assert.deepEqual(readdirSync(dir), ['loop.json']);
  }));

  it('returns a plain path unchanged from publishTarget', () => withFixture((dir) => {
    const target = join(dir, 'plain.json');
    assert.equal(fsutil.publishTarget(target), target);
    writeFileSync(target, 'x');
    assert.equal(fsutil.publishTarget(target), target);
  }));

  it('keeps temporary names bounded for destinations near NAME_MAX', () => withFixture((dir) => {
    const target = join(dir, `${'x'.repeat(245)}.cswap`);
    writeFileSync(target, 'old');
    fsutil.atomicWriteText(target, 'new');
    assert.equal(readFileSync(target, 'utf8'), 'new');
    assert.deepEqual(readdirSync(dir), [`${'x'.repeat(245)}.cswap`]);
  }));

  it('sweeps only exact old createTemp names and never follows symlinks', () => withFixture((dir) => {
    const oldTemp = join(dir, '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp');
    const freshTemp = join(dir, '.qlb-other.31415.bbbbbbbbbbbbbbbb.tmp');
    const protectedTarget = join(dir, 'protected.json');
    const tempSymlink = join(dir, '.qlb-link.31415.cccccccccccccccc.tmp');
    writeFileSync(oldTemp, 'orphan');
    writeFileSync(freshTemp, 'live writer');
    writeFileSync(protectedTarget, 'keep');
    symlinkSync(protectedTarget, tempSymlink);
    const old = new Date(Date.now() - 61_000);
    utimesSync(oldTemp, old, old);

    assert.equal(fsutil.sweepStrayTemps(dir, { isProcessAlive: () => false }), 1);
    assert.deepEqual(readdirSync(dir).sort(), ['.qlb-link.31415.cccccccccccccccc.tmp', '.qlb-other.31415.bbbbbbbbbbbbbbbb.tmp', 'protected.json']);
    assert.equal(lstatSync(tempSymlink).isSymbolicLink(), true);
    assert.equal(readFileSync(protectedTarget, 'utf8'), 'keep');
  }));

  it('lists exactly the temps sweep would remove without deleting them', () => withFixture((dir) => {
    const removable = join(dir, '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp');
    const live = join(dir, '.qlb-other.31416.bbbbbbbbbbbbbbbb.tmp');
    writeFileSync(removable, 'orphan');
    writeFileSync(live, 'live writer');
    const old = new Date(Date.now() - 61_000);
    utimesSync(removable, old, old);
    utimesSync(live, old, old);
    const options = { isProcessAlive: (pid: number) => pid === 31416 };

    assert.deepEqual(fsutil.listStrayTemps(dir, options), [removable]);
    assert.equal(readFileSync(removable, 'utf8'), 'orphan');
    assert.equal(fsutil.sweepStrayTemps(dir, options), 1);
    assert.equal(readFileSync(live, 'utf8'), 'live writer');
    assert.equal(fsutil.sweepStrayTemps(dir, options), 0);
  }));

  it('leaves unrelated old look-alike names untouched', () => withFixture((dir) => {
    const lookAlikes = [
      '.qlb-notes.tmp',
      '.qlb-config.json.31415.short.tmp',
      '.qlb-config.json.031415.aaaaaaaaaaaaaaaa.tmp',
      '.qlb-config.json.31415.AAAAAAAAAAAAAAAA.tmp',
      '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp.bak',
      '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp-extra',
    ];
    const old = new Date(Date.now() - 61_000);
    for (const name of lookAlikes) {
      const path = join(dir, name);
      writeFileSync(path, 'keep');
      utimesSync(path, old, old);
    }

    const probed: number[] = [];
    assert.equal(fsutil.sweepStrayTemps(dir, { isProcessAlive: (pid) => { probed.push(pid); return false; } }), 0);
    assert.deepEqual(readdirSync(dir).sort(), lookAlikes.sort());
    assert.deepEqual(probed, []);
  }));

  it('keeps an old temp whose owner pid is live beyond the grace period', () => withFixture((dir) => {
    const temp = join(dir, '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp');
    writeFileSync(temp, 'live writer');
    const old = new Date(Date.now() - 61_000);
    utimesSync(temp, old, old);
    const probed: number[] = [];

    assert.equal(fsutil.sweepStrayTemps(dir, {
      isProcessAlive: (pid) => {
        probed.push(pid);
        return pid === 31415;
      },
    }), 0);
    assert.deepEqual(probed, [31415]);
    assert.equal(readFileSync(temp, 'utf8'), 'live writer');
  }));

  it('removes an old temp whose owner pid is dead', () => withFixture((dir) => {
    const temp = join(dir, '.qlb-config.json.31415.aaaaaaaaaaaaaaaa.tmp');
    writeFileSync(temp, 'orphan');
    const old = new Date(Date.now() - 61_000);
    utimesSync(temp, old, old);

    assert.equal(fsutil.sweepStrayTemps(dir, { isProcessAlive: () => false }), 1);
    assert.deepEqual(readdirSync(dir), []);
  }));

  const DAY_MS = 24 * 60 * 60_000;

  function plantTemp(dir: string, name: string, ageMs: number): string {
    const path = join(dir, name);
    writeFileSync(path, 'temp');
    const when = new Date(Date.now() - ageMs);
    utimesSync(path, when, when);
    return path;
  }

  function countingProbe(alive: boolean | 'throw') {
    const probed: number[] = [];
    return {
      probed,
      isProcessAlive: (pid: number) => {
        probed.push(pid);
        if (alive === 'throw') throw new Error('probe failed');
        return alive;
      },
    };
  }

  it('sweeps a legacy pid-less temp older than 24 hours by age alone, never probing a pid', () => withFixture((dir) => {
    const legacy = plantTemp(dir, '.qlb-config.json.aaaaaaaaaaaaaaaa.tmp', DAY_MS + 60_000);
    // STRAY_TEMP rejects a leading-zero pid, so this is a legacy stem, never a pid.
    const digitStem = plantTemp(dir, '.qlb-config.json.031415.bbbbbbbbbbbbbbbb.tmp', DAY_MS + 60_000);
    const probe = countingProbe(true);

    assert.deepEqual(fsutil.listStrayTemps(dir, probe).sort(), [legacy, digitStem].sort());
    assert.equal(fsutil.sweepStrayTemps(dir, probe), 2);
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(probe.probed, []);
  }));

  it('keeps a legacy pid-less temp older than 60 seconds but younger than 24 hours', () => withFixture((dir) => {
    plantTemp(dir, '.qlb-config.json.aaaaaaaaaaaaaaaa.tmp', DAY_MS - 60_000);
    plantTemp(dir, '.qlb-config.json.031415.bbbbbbbbbbbbbbbb.tmp', 61_000);
    const probe = countingProbe(false);

    assert.deepEqual(fsutil.listStrayTemps(dir, probe), []);
    assert.equal(fsutil.sweepStrayTemps(dir, probe), 0);
    assert.equal(readdirSync(dir).length, 2);
    assert.deepEqual(probe.probed, []);
  }));

  it('keeps a legacy-named symlink older than 24 hours', () => withFixture((dir) => {
    const target = join(dir, 'protected.json');
    writeFileSync(target, 'keep');
    const link = join(dir, '.qlb-link.aaaaaaaaaaaaaaaa.tmp');
    symlinkSync(target, link);
    const when = new Date(Date.now() - DAY_MS - 60_000);
    lutimesSync(link, when, when);

    assert.equal(fsutil.sweepStrayTemps(dir, countingProbe(false)), 0);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), 'keep');
  }));

  for (const [alive, kept] of [[true, true], [false, false], ['throw', true]] as const) {
    it(`checks an ambiguous legacy/current name by pid even past 24 hours (probe ${alive} -> ${kept ? 'kept' : 'swept'})`, () => withFixture((dir) => {
      // A legacy stem "x.123" is byte-identical to a live pid-123 writer's temp.
      const temp = plantTemp(dir, '.qlb-x.123.aaaaaaaaaaaaaaaa.tmp', DAY_MS + 60_000);
      const probe = countingProbe(alive);

      assert.equal(fsutil.sweepStrayTemps(dir, probe), kept ? 0 : 1);
      assert.deepEqual(readdirSync(dir), kept ? ['.qlb-x.123.aaaaaaaaaaaaaaaa.tmp'] : []);
      assert.deepEqual(probe.probed, [123]);
      if (kept) assert.equal(readFileSync(temp, 'utf8'), 'temp');
    }));
  }
});
