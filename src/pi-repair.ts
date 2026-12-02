import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import { atomicWriteText, isAbsent } from './fsutil';
import { qlbHomeDir } from './home';
import { keepReplacedPiAuth, replacedPiAuthDir } from './pi-auth-backup';
import { readPiPlaceholder } from './pi-gate';
import { underAuthLock, withPiAuthLock, type AuthLockTiming } from './pi-migrate';
import { mayLieInside, piPlaceholder, resolvePiAuthLockPaths, type PiPlaceholderRefusal, type PiPlaceholderVerdict, type RepairablePiFault } from './pi-placeholder';

export const PI_REPAIR_PROVIDERS = ['anthropic', 'openai-codex', 'xai', 'kimi-coding'] as const;
export type PiRepairProvider = (typeof PI_REPAIR_PROVIDERS)[number];

export type PiRepairRefusal = PiPlaceholderRefusal | 'auth-json-changed';

export function piRepairAdvice(code: PiRepairRefusal, provider: PiRepairProvider): string {
  switch (code) {
    case 'owner-file-malformed': return 'restore a valid Pi owner file';
    case 'owner-entry-missing': return `QLB does not own ${provider} in Pi`;
    case 'owner-file-legacy-v1':
      return `a v1 owner claim keeps Pi's own ${provider} login, so there is no placeholder to repair; for shadow-login-missing run pi --no-extensions, then /login`;
    case 'auth-json-malformed': return `restore a valid Pi auth.json at a path that can be resolved, then run qlb pi repair ${provider}`;
    case 'migration-unfinished': return `a migration or rollback of ${provider} is unfinished; finish it first (docs/CLI.md, qlb pi repair)`;
    case 'auth-json-in-backup-dir':
      return `make Pi's auth.json lead to a file outside ~/.qlb/backups/pi-replaced, where QLB keeps copies of it (docs/CLI.md, qlb pi repair), then run qlb pi repair ${provider}`;
    case 'auth-json-number-inexact':
      return `a rewrite would change a number in Pi's auth.json; correct that number, then run qlb pi repair ${provider}`;
    case 'auth-json-changed': return `Pi's auth.json moved or changed during the repair and was not written; run qlb pi repair ${provider} again`;
  }
}

export function piPlaceholderFix(verdict: Exclude<PiPlaceholderVerdict, { kind: 'present' }>, provider: PiRepairProvider): string {
  return verdict.kind === 'refused' ? piRepairAdvice(verdict.code, provider) : `qlb pi repair ${provider}`;
}

export interface PiRepairPaths {
  agentDir: string;
  home: string;
}

export function piRepairPaths(piAuthJsonPath: string, home = qlbHomeDir()): PiRepairPaths {
  return { agentDir: dirname(piAuthJsonPath), home };
}

function holdsBytes(path: string, bytes: Buffer): boolean {
  try { return readFileSync(path).equals(bytes); } catch { return false; }
}

/**
 * Pi before 1.5.1 locks the auth.json path and later versions lock its link
 * target, so a symlinked file needs both. Pi treats its own lock as live for 30 s.
 */
function withPiAuthLocks<T>(authPath: string, target: string, fn: (refresh: () => void) => T, timing: AuthLockTiming): T {
  const held = { staleMs: 35_000, ...timing };
  return withPiAuthLock(authPath, (refreshLink) => target === authPath
    ? fn(refreshLink)
    : withPiAuthLock(target, (refreshTarget) => fn(() => { refreshLink(); refreshTarget(); }), held), held);
}

class AuthJsonChanged extends Error {}

export type PiRepairResult =
  | { state: 'present' }
  | { state: 'repaired'; fault: RepairablePiFault; keptAt?: string }
  | { state: 'refused'; code: PiRepairRefusal; keptAt?: string };

function withoutRepair(verdict: Exclude<PiPlaceholderVerdict, { kind: 'repairable' }>): PiRepairResult {
  return verdict.kind === 'present' ? { state: 'present' } : { state: 'refused', code: verdict.code };
}

export function repairPiPlaceholder(
  db: DatabaseSync, provider: PiRepairProvider, paths: PiRepairPaths, timing: AuthLockTiming = {},
): PiRepairResult {
  const authPath = join(paths.agentDir, 'auth.json');
  const lockPaths = resolvePiAuthLockPaths(authPath);
  const backupDir = replacedPiAuthDir(paths.home);
  if (lockPaths === null || mayLieInside(backupDir, lockPaths.target)) {
    const { verdict } = readPiPlaceholder(db, provider, paths.agentDir, paths.home);
    return verdict.kind === 'repairable' ? { state: 'refused', code: 'auth-json-changed' } : withoutRepair(verdict);
  }
  const { path, target } = lockPaths;
  const unmoved = () => isDeepStrictEqual(resolvePiAuthLockPaths(authPath), lockPaths);

  return underAuthLock((locked, fn) => withPiAuthLocks(locked, target, fn, timing), path, (refresh) => {
    if (!unmoved()) return { state: 'refused', code: 'auth-json-changed' };
    const { verdict, key, auth, bytes } = readPiPlaceholder(db, provider, dirname(path), paths.home, target);
    if (verdict.kind !== 'repairable') return withoutRepair(verdict);

    let keptAt: string | undefined;
    if (verdict.code === 'placeholder-replaced') {
      refresh();
      keptAt = keepReplacedPiAuth(key, bytes, paths.home);
    }
    const kept = keptAt === undefined ? {} : { keptAt };
    const unchanged = () => unmoved() && !mayLieInside(backupDir, target)
      && (verdict.code === 'auth-json-missing' ? isAbsent(target) : holdsBytes(target, bytes));
    try {
      atomicWriteText(target, `${JSON.stringify({ ...auth, [key]: piPlaceholder() }, null, 2)}\n`, {
        mode: 0o600, followSymlinks: false, reportEveryFailure: true,
        beforeRename: () => {
          refresh();
          if (!unchanged()) throw new AuthJsonChanged('auth-json-changed');
        },
      });
    } catch (error) {
      if (error instanceof AuthJsonChanged) return { state: 'refused', code: 'auth-json-changed', ...kept };
      throw Object.assign(error as Error, kept);
    }
    return { state: 'repaired', fault: verdict.code, ...kept };
  });
}
