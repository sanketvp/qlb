import { readFileSync } from 'node:fs';

export type PiPlaceholderFault = 'auth-json-missing' | 'auth-json-malformed' | 'placeholder-missing' | 'placeholder-replaced';

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function piPlaceholder(now = Date.now()): Record<string, unknown> {
  return { type: 'oauth', access: 'qlb-managed', refresh: '', expires: now + 10 * 365 * 24 * 60 * 60 * 1000 };
}

export function isPiPlaceholder(entry: unknown): boolean {
  return isObject(entry) && entry.access === 'qlb-managed' && entry.refresh === '' && entry.type === 'oauth';
}

export interface PiAuthState {
  fault: PiPlaceholderFault | null;
  auth: Record<string, unknown>;
}

export function readPiAuthState(authPath: string, key: string): PiAuthState {
  let auth: unknown;
  try {
    auth = JSON.parse(readFileSync(authPath, 'utf8'));
  } catch (error) {
    return { fault: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'auth-json-missing' : 'auth-json-malformed', auth: {} };
  }
  if (!isObject(auth)) return { fault: 'auth-json-malformed', auth: {} };
  if (!Object.prototype.hasOwnProperty.call(auth, key)) return { fault: 'placeholder-missing', auth };
  return { fault: isPiPlaceholder(auth[key]) ? null : 'placeholder-replaced', auth };
}
