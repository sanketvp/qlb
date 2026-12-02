import './runtime-guard';
import fs = require('node:fs');
import { LinuxEncryptedFileBackend } from '../src/credential-backends';

type Fs = { -readonly [K in keyof typeof fs]: (typeof fs)[K] };

const [mode, dir, filePath, value, ready, barrier] = process.argv.slice(2);
const mutableFs = fs as Fs;
const { fstatSync, fsyncSync, linkSync } = fs;

function crash(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

if (mode === 'crash-after-temp-write') {
  mutableFs.fsyncSync = (fd) => (fstatSync(fd).isFile() ? crash() : fsyncSync(fd));
} else if (mode === 'crash-before-link') {
  mutableFs.linkSync = () => crash();
} else if (mode === 'crash-after-link') {
  mutableFs.linkSync = (existingPath, newPath) => {
    linkSync(existingPath, newPath);
    crash();
  };
} else if (mode === 'race') {
  fs.writeFileSync(ready, '');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(barrier)) Atomics.wait(pause, 0, 0, 1);
}

new LinuxEncryptedFileBackend({ dir, filePath }).setSync('qlb-test-credkey', 'acct', value);
