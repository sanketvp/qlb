import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import { atomicWriteText, isAbsent } from './fsutil';
import { qlbHomeDir } from './home';
import { keepReplacedPiAuth } from './pi-auth-backup';
import { readPiPlaceholder } from './pi-gate';
import { defaultPiMigratePaths, underAuthLock, withPiAuthLock, type AuthLockTiming } from './pi-migrate';
import { piPlaceholder, type PiPlaceholderRefusal, type PiPlaceholderVerdict, type RepairablePiFault } from './pi-placeholder';

export const PI_REPAIR_PROVIDERS = ['anthropic', 'openai-codex', 'xai', 'kimi-coding'] as const;
export type PiRepairProvider = (typeof PI_REPAIR_PROVIDERS)[number];

export type PiRepairRefusal = PiPlaceholderRefusal | 'auth-json-changed';

export function piRepairAdvice(code: PiRepairRefusal, provider: PiRepairProvider): string {
  switch (code) {
    case 'owner-file-malformed': return 'restore a valid Pi owner file';
    case 'owner-entry-missing': return `QLB does not own ${provider} in Pi`;
    case 'owner-file-legacy-v1':
      return `a v1 owner claim keeps Pi's own ${provider} login, so there is no placeholder to repair; for shadow-login-missing run pi --no-extensions, then /login`;
    case 'auth-json-malformed': return `restore a valid Pi auth.json, then run qlb pi repair ${provider}`;
    case 'migration-unfinished': return `a migration or rollback of ${provider} is unfinished; finish it first (docs/CLI.md, qlb pi repair)`;
    case 'auth-json-number-inexact':
      return `a rewrite would change a number in Pi's auth.json; correct that number, then run qlb pi repair ${provider}`;
    case 'auth-json-changed': return `Pi's auth.json moved or changed during the repair and was not written; run qlb pi repair ${provider} again`;
  }
}

/** The next step for a placeholder that is not there. */
export function piPlaceholderFix(verdict: Exclude<PiPlaceholderVerdict, { kind: 'present' }>, provider: PiRepairProvider): string {
  return verdict.kind === 'refused' ? piRepairAdvice(verdict.code, provider) : `qlb pi repair ${provider}`;
}

export interface PiRepairPaths {
  agentDir: string;
  journalDir: string;
  home: string;
}

export function piRepairPaths(piAuthJsonPath: string, home = qlbHomeDir()): PiRepairPaths {
  return { agentDir: dirname(piAuthJsonPath), journalDir: defaultPiMigratePaths(home, piAuthJsonPath).journalPath, home };
}

/** Where the agent directory's auth.json is, with no link left to follow. `target` is null when its own link cannot be resolved. */
interface PiAuthLocation {
  agentDir: string;
  link: string;
  target: string | null;
}

function locatePiAuth(path: string): PiAuthLocation | null {
  let agentDir: string;
  try { agentDir = realpathSync.native(path); } catch { return null; }
  const link = join(agentDir, 'auth.json');
  try {
    return { agentDir, link, target: lstatSync(link).isSymbolicLink() ? realpathSync.native(link) : link };
  } catch {
    return { agentDir, link, target: isAbsent(link) ? link : null };
  }
}

function holdsBytes(path: string, bytes: Buffer): boolean {
  try { return readFileSync(path).equals(bytes); } catch { return false; }
}

/**
 * Pi 1.4.0 locks the auth.json path and later versions lock its link target, so
 * a symlinked file needs both. Pi treats its own lock as live for 30 s.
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

export function repairPiPlaceholder(
  db: DatabaseSync, provider: PiRepairProvider, paths: PiRepairPaths, timing: AuthLockTiming = {},
): PiRepairResult {
  const location = locatePiAuth(paths.agentDir);
  if (location === null) {
    const { verdict } = readPiPlaceholder(db, provider, paths.agentDir, paths.journalDir);
    return { state: 'refused', code: verdict.kind === 'refused' ? verdict.code : 'auth-json-changed' };
  }
  const { agentDir, link } = location;
  const target = location.target ?? link;
  const unmoved = () => isDeepStrictEqual(locatePiAuth(paths.agentDir), location);

  return underAuthLock((path, fn) => withPiAuthLocks(path, target, fn, timing), link, (refresh) => {
    if (!unmoved()) return { state: 'refused', code: 'auth-json-changed' };
    const { verdict, key, auth, bytes } = readPiPlaceholder(db, provider, agentDir, paths.journalDir, target);
    if (verdict.kind === 'refused') return { state: 'refused', code: verdict.code };
    if (verdict.kind === 'present') return { state: 'present' };

    let keptAt: string | undefined;
    if (verdict.code === 'placeholder-replaced') {
      refresh();
      keptAt = keepReplacedPiAuth(key, bytes, paths.home);
    }
    const kept = keptAt === undefined ? {} : { keptAt };
    const unchanged = () => unmoved() && (verdict.code === 'auth-json-missing' ? isAbsent(target) : holdsBytes(target, bytes));
    try {
      atomicWriteText(target, `${JSON.stringify({ ...auth, [key]: piPlaceholder() }, null, 2)}\n`, {
        mode: 0o600, followSymlinks: false, requireSync: true,
        beforeRename: () => {
          refresh();
          if (!unchanged()) throw new AuthJsonChanged();
        },
      });
    } catch (error) {
      if (error instanceof AuthJsonChanged) return { state: 'refused', code: 'auth-json-changed', ...kept };
      throw error;
    }
    return { state: 'repaired', fault: verdict.code, ...kept };
  });
}
