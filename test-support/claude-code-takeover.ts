import { mkdirSync, mkdtempSync, rmdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withClaudeCredentialLocks, type HeldClaudeCredentialLocks } from '../src/cc-locks';

/**
 * Claude Code's proper-lockfile reclaims a lock it judged stale: it removes
 * the directory, creates its own and stamps it.
 */
export function claudeCodeTakesOver(lockDir: string): bigint {
  rmdirSync(lockDir);
  mkdirSync(lockDir);
  const stamped = new Date(Date.now() - 1_000);
  utimesSync(lockDir, stamped, stamped);
  return statSync(lockDir, { bigint: true }).mtimeNs;
}

/** Claude Code's two credential locks, held for real in a fresh config directory. */
export function scratchCredentialLocks(): <T>(fn: (held: HeldClaudeCredentialLocks) => Promise<T>) => Promise<T> {
  const configDir = mkdtempSync(join(tmpdir(), 'qlb-a1-'));
  return (fn) => withClaudeCredentialLocks({ configDir, env: {} }, fn);
}

type StatSync = (...args: any[]) => any;
const fsModule = require('node:fs') as { statSync: StatSync };

/**
 * Makes `statSync(lockDir)` report `pinned`'s dev and ino, as a filesystem
 * that gave the replacement directory the old inode would. Returns the restore.
 */
export function statReportsInode(lockDir: string, pinned: { dev: bigint; ino: bigint }): () => void {
  const original = fsModule.statSync;
  fsModule.statSync = (...args) => {
    const seen = original(...args);
    if (String(args[0]) !== lockDir) return seen;
    const big = typeof seen.ino === 'bigint';
    return { ...seen, dev: big ? pinned.dev : Number(pinned.dev), ino: big ? pinned.ino : Number(pinned.ino) };
  };
  return () => { fsModule.statSync = original; };
}
