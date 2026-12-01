import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { atomicWriteText, errno, publishTarget } from './fsutil';
import { qlbHomeDir } from './home';
import { keepReplacedPiAuth } from './pi-auth-backup';
import { piGateAuthKey, piOwnerFormats } from './pi-gate';
import { defaultPiMigratePaths, underAuthLock, withPiAuthLock, type AuthLockTiming } from './pi-migrate';
import { piPlaceholder, readPiAuthState, type PiAuthState, type PiPlaceholderFault } from './pi-placeholder';

export const PI_REPAIR_PROVIDERS = ['anthropic', 'openai-codex', 'xai', 'kimi-coding'] as const;
export type PiRepairProvider = (typeof PI_REPAIR_PROVIDERS)[number];

export interface PiRepairFacts {
  owner: 'malformed' | 'none' | 'v1' | 'v2';
  settled: boolean;
  fault: PiPlaceholderFault | null;
  exact: boolean;
}

export type PiRepairRefusal =
  | 'owner-file-malformed' | 'owner-entry-missing' | 'owner-file-legacy-v1' | 'auth-json-malformed' | 'migration-unfinished'
  | 'auth-json-number-inexact';

export type PiRepairDecision =
  | { kind: 'present' }
  | { kind: 'write'; fault: Exclude<PiPlaceholderFault, 'auth-json-malformed'> }
  | { kind: 'refuse'; code: PiRepairRefusal };

export function decidePiRepair({ owner, settled, fault, exact }: PiRepairFacts): PiRepairDecision {
  if (owner === 'malformed') return { kind: 'refuse', code: 'owner-file-malformed' };
  if (owner === 'none') return { kind: 'refuse', code: 'owner-entry-missing' };
  if (owner === 'v1') return { kind: 'refuse', code: 'owner-file-legacy-v1' };
  if (fault === null) return { kind: 'present' };
  if (fault === 'auth-json-malformed') return { kind: 'refuse', code: fault };
  if (!settled) return { kind: 'refuse', code: 'migration-unfinished' };
  return exact ? { kind: 'write', fault } : { kind: 'refuse', code: 'auth-json-number-inexact' };
}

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
  }
}

export interface PiRepairPaths {
  agentDir: string;
  authPath: string;
  journalDir: string;
  home: string;
}

export function piRepairPaths(piAuthJsonPath: string, home = qlbHomeDir()): PiRepairPaths {
  const agentDir = dirname(piAuthJsonPath);
  return { agentDir, authPath: join(agentDir, 'auth.json'), journalDir: defaultPiMigratePaths(home, piAuthJsonPath).journalPath, home };
}

function decimalValue(number: string): string {
  const [, whole = '', fraction = '', exponent = '0'] = /^-?(\d+)(?:\.(\d+))?(?:e(.+))?$/i.exec(number) ?? [];
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  return significant === '' ? '0' : `${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

function numbersSurviveRewrite(json: string): boolean {
  const tokens = json.match(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g) ?? [];
  return tokens.every((token) => token.startsWith('"') || decimalValue(token) === decimalValue(JSON.stringify(Number(token))));
}

function ownerClaim(agentDir: string, provider: PiRepairProvider): PiRepairFacts['owner'] {
  let formats: ReturnType<typeof piOwnerFormats>;
  try { formats = piOwnerFormats(agentDir, provider); } catch { return 'malformed'; }
  if (formats.includes('v1')) return 'v1';
  return formats.includes('v2') ? 'v2' : 'none';
}

function isAbsent(path: string): boolean {
  try { lstatSync(path); return false; } catch (error) { return errno(error) === 'ENOENT'; }
}

export function piOwnershipSettled(db: DatabaseSync, provider: PiRepairProvider, journalDir: string): boolean {
  if (!isAbsent(join(journalDir, `pi-migrate-${provider}.json`))) return false;
  try {
    const row = db.prepare('SELECT state, detail_json FROM migrations WHERE store = ?')
      .get(provider === 'anthropic' ? 'pi-pool' : `pi-${provider}`) as { state: unknown; detail_json: string } | undefined;
    if (row) {
      const detail: unknown = JSON.parse(row.detail_json);
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
      const { intent, rollbackDecision, handback } = detail as Record<string, unknown>;
      if (intent === 'rollback' || rollbackDecision != null || handback != null) return false;
      if (row.state === 'QLB_OWNED' || row.state === 'RETIRED') return true;
    }
    const migrated = db.prepare('SELECT value FROM config WHERE key = ?').get(`pi.${provider}.state`) as { value?: unknown } | undefined;
    return migrated?.value === 'migrated';
  } catch {
    return false;
  }
}

export function readPiRepairState(
  db: DatabaseSync, provider: PiRepairProvider, paths: PiRepairPaths,
): PiRepairFacts & PiAuthState & { key: string } {
  const key = piGateAuthKey(db, provider);
  const state = readPiAuthState(paths.authPath, key);
  return {
    owner: ownerClaim(paths.agentDir, provider),
    settled: piOwnershipSettled(db, provider, paths.journalDir),
    key,
    exact: numbersSurviveRewrite(state.bytes.toString('utf8')),
    ...state,
  };
}

function lockTarget(authPath: string): string {
  try { return publishTarget(authPath); } catch { return authPath; }
}

/**
 * Pi 1.4.0 locks the auth.json path and later versions lock its link target, so
 * a symlinked file needs both. Pi treats its own lock as live for 30 s.
 */
function withPiAuthLocks<T>(authPath: string, fn: (refresh: () => void) => T, timing: AuthLockTiming): T {
  const held = { staleMs: 35_000, ...timing };
  const target = lockTarget(authPath);
  return withPiAuthLock(authPath, (refreshLink) => target === authPath
    ? fn(refreshLink)
    : withPiAuthLock(target, (refreshTarget) => fn(() => { refreshLink(); refreshTarget(); }), held), held);
}

export type PiRepairResult =
  | { state: 'present' }
  | { state: 'repaired'; fault: PiPlaceholderFault; keptAt?: string }
  | { state: 'refused'; code: PiRepairRefusal };

export function repairPiPlaceholder(
  db: DatabaseSync, provider: PiRepairProvider, paths: PiRepairPaths, timing: AuthLockTiming = {},
): PiRepairResult {
  if (!existsSync(paths.agentDir)) return { state: 'refused', code: 'owner-entry-missing' };
  return underAuthLock((path, fn) => withPiAuthLocks(path, fn, timing), paths.authPath, (refresh) => {
    const { key, auth, bytes, ...facts } = readPiRepairState(db, provider, paths);
    const decision = decidePiRepair(facts);
    if (decision.kind === 'refuse') return { state: 'refused', code: decision.code };
    if (decision.kind === 'present') return { state: 'present' };

    let keptAt: string | undefined;
    if (decision.fault === 'placeholder-replaced') {
      refresh();
      keptAt = keepReplacedPiAuth(key, bytes, paths.home);
    }
    refresh();
    atomicWriteText(paths.authPath, `${JSON.stringify({ ...auth, [key]: piPlaceholder() }, null, 2)}\n`, { mode: 0o600 });
    return { state: 'repaired', fault: decision.fault, ...(keptAt === undefined ? {} : { keptAt }) };
  });
}
