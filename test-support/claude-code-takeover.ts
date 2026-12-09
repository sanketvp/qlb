import { mkdirSync, rmdirSync, statSync, utimesSync } from 'node:fs';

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
