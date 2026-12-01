import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { errno, isAbsent } from './fsutil';

export const REPAIRABLE_PI_FAULTS = ['auth-json-missing', 'placeholder-missing', 'placeholder-replaced'] as const;
export type RepairablePiFault = (typeof REPAIRABLE_PI_FAULTS)[number];
export type PiPlaceholderFault = RepairablePiFault | 'auth-json-malformed' | 'auth-json-number-inexact';

export interface PiPlaceholderFacts {
  owner: 'malformed' | 'none' | 'v1' | 'v2';
  settled: boolean;
  fault: PiPlaceholderFault | null;
}

export type PiPlaceholderRefusal =
  | 'owner-file-malformed' | 'owner-entry-missing' | 'owner-file-legacy-v1' | 'auth-json-malformed' | 'migration-unfinished'
  | 'auth-json-number-inexact';

export type PiPlaceholderVerdict =
  | { kind: 'present' }
  | { kind: 'repairable'; code: RepairablePiFault }
  | { kind: 'refused'; code: PiPlaceholderRefusal };

export function classifyPiPlaceholder({ owner, settled, fault }: PiPlaceholderFacts): PiPlaceholderVerdict {
  if (owner === 'malformed') return { kind: 'refused', code: 'owner-file-malformed' };
  if (owner === 'none') return { kind: 'refused', code: 'owner-entry-missing' };
  if (owner === 'v1') return { kind: 'refused', code: 'owner-file-legacy-v1' };
  if (fault === null) return { kind: 'present' };
  if (fault === 'auth-json-malformed') return { kind: 'refused', code: fault };
  if (!settled) return { kind: 'refused', code: 'migration-unfinished' };
  if (fault === 'auth-json-number-inexact') return { kind: 'refused', code: fault };
  return { kind: 'repairable', code: fault };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function piPlaceholder(now = Date.now()): Record<string, unknown> {
  return { type: 'oauth', access: 'qlb-managed', refresh: '', expires: now + 10 * 365 * 24 * 60 * 60 * 1000 };
}

export function isPiPlaceholder(entry: unknown): boolean {
  return isObject(entry) && entry.access === 'qlb-managed' && entry.refresh === '' && entry.type === 'oauth';
}

function decimalValue(number: string): string {
  const [, whole = '', fraction = '', exponent = '0'] = /^-?(\d+)(?:\.(\d+))?(?:e(.+))?$/i.exec(number) ?? [];
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  return significant === '' ? '0' : `${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

function numbersSurviveRewrite(json: string): boolean {
  const tokens = json.replace(/\\./g, '').match(/"[^"]*"|-?\d[\d.eE+-]*/g) ?? [];
  return tokens.every((token) => token.startsWith('"') || decimalValue(token) === decimalValue(JSON.stringify(Number(token))));
}

export interface PiAuthState {
  fault: PiPlaceholderFault | null;
  auth: Record<string, unknown>;
  bytes: Buffer;
}

export interface PiAuthLocation {
  link: string;
  target: string;
}

/**
 * Where auth.json is, with no link left to follow, so that both paths Pi may
 * lock are known. Null when that cannot be established, even if the file can
 * be read.
 */
export function locatePiAuth(authPath: string): PiAuthLocation | null {
  try {
    const link = join(realpathSync.native(dirname(authPath)), basename(authPath));
    const linked = !isAbsent(link) && lstatSync(link).isSymbolicLink();
    return { link, target: linked ? realpathSync.native(link) : link };
  } catch {
    return null;
  }
}

export function readPiAuthState(authPath: string, key: string): PiAuthState {
  const unreadable = { auth: {}, bytes: Buffer.alloc(0) };
  const located = locatePiAuth(authPath) !== null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(authPath);
  } catch (error) {
    const missing = located && errno(error) === 'ENOENT';
    return { fault: missing ? 'auth-json-missing' : 'auth-json-malformed', ...unreadable };
  }
  const text = bytes.toString('utf8');
  let auth: unknown;
  try {
    auth = JSON.parse(text);
  } catch {
    return { fault: 'auth-json-malformed', ...unreadable };
  }
  if (!isObject(auth)) return { fault: 'auth-json-malformed', ...unreadable };
  const present = Object.prototype.hasOwnProperty.call(auth, key);
  if (present && isPiPlaceholder(auth[key])) return { fault: null, auth, bytes };
  if (!located) return { fault: 'auth-json-malformed', ...unreadable };
  if (!numbersSurviveRewrite(text)) return { fault: 'auth-json-number-inexact', auth, bytes };
  return { fault: present ? 'placeholder-replaced' : 'placeholder-missing', auth, bytes };
}

export function piOwnershipSettled(db: DatabaseSync, provider: string, journalDir: string): boolean {
  if (!isAbsent(join(journalDir, `pi-migrate-${provider}.json`))) return false;
  try {
    const row = db.prepare('SELECT state, detail_json FROM migrations WHERE store = ?')
      .get(provider === 'anthropic' ? 'pi-pool' : `pi-${provider}`) as { state: unknown; detail_json: string } | undefined;
    if (row) {
      const detail: unknown = JSON.parse(row.detail_json);
      if (!isObject(detail)) return false;
      const { intent, rollbackDecision, handback } = detail;
      if (intent === 'rollback' || rollbackDecision != null || handback != null) return false;
      if (row.state === 'QLB_OWNED' || row.state === 'RETIRED') return true;
    }
    const migrated = db.prepare('SELECT value FROM config WHERE key = ?').get(`pi.${provider}.state`) as { value?: unknown } | undefined;
    return migrated?.value === 'migrated';
  } catch {
    return false;
  }
}
