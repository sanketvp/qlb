import './runtime-guard';
import { type renameSync } from 'node:fs';

// Publishes one live Claude login and SIGKILLs itself at the named crash point.
const [home, point, credentials] = process.argv.slice(2) as [string, 'before-rename' | 'after-rename', string];

if (point === 'after-rename') {
  const fs = require('node:fs') as { renameSync: typeof renameSync };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    process.kill(process.pid, 'SIGKILL');
  };
}

const { writeLiveClaudeFile } = require('../src/cc-live-file') as typeof import('../src/cc-live-file');
writeLiveClaudeFile(credentials, {
  home,
  env: {},
  assertLocksHeld: () => {
    if (point === 'before-rename') process.kill(process.pid, 'SIGKILL');
  },
});
