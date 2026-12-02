import './runtime-guard';
import fs = require('node:fs');
import { join } from 'node:path';
import { LinuxEncryptedFileBackend } from '../src/credential-backends';

type Fs = { -readonly [K in keyof typeof fs]: (typeof fs)[K] };

const [mode, dir, filePath, value, ready, barrier, account = 'acct', op = 'set'] = process.argv.slice(2);
const mutableFs = fs as Fs;
const real = { ...fs };
const pause = new Int32Array(new SharedArrayBuffer(4));

function crash(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

function waitFor(path: string): void {
  while (!real.existsSync(path)) Atomics.wait(pause, 0, 0, 1);
}

function failLinks(): void {
  mutableFs.linkSync = () => { throw Object.assign(new Error('fixture link ENOTSUP'), { code: 'ENOTSUP' }); };
}

const COUNTED_CALLS = [
  'openSync', 'closeSync', 'writeSync', 'writeFileSync', 'fsyncSync', 'fchmodSync', 'chmodSync',
  'renameSync', 'mkdirSync', 'rmdirSync', 'rmSync', 'unlinkSync', 'readdirSync',
] as const;

if (mode === 'crash-at') {
  failLinks();
  if (barrier) process.umask(parseInt(barrier, 8));
  let remaining = Number(ready);
  for (const name of COUNTED_CALLS) {
    const original = real[name] as (...args: unknown[]) => unknown;
    (mutableFs as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const result = original(...args);
      remaining -= 1;
      if (remaining === 0) crash();
      return result;
    };
  }
} else if (mode === 'sync-gate') {
  failLinks();
  let count = 0;
  mutableFs.fsyncSync = (fd) => {
    const stat = real.fstatSync(fd);
    if (stat.isFile() && stat.size === 32) {
      count += 1;
      real.writeFileSync(join(ready, `ready-${count}`), '');
      const go = join(ready, `go-${count}`);
      waitFor(go);
      if (real.readFileSync(go, 'utf8') === 'fail') {
        throw Object.assign(new Error('fixture key fsync failure'), { code: 'EIO' });
      }
    }
    return real.fsyncSync(fd);
  };
} else if (mode === 'plain') {
  failLinks();
} else if (mode === 'race') {
  fs.writeFileSync(ready, '');
  waitFor(barrier);
}

const backend = new LinuxEncryptedFileBackend({ dir, filePath });
if (op === 'delete') backend.deleteSync('qlb-test-credkey', account);
else backend.setSync('qlb-test-credkey', account, value);
