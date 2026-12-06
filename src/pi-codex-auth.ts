import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type PiCredential = { access: string; refresh: string; accountId?: string };
type PiCredentialRead = { text: string; credential: PiCredential } | null;

/** Read one Pi credential without ever exposing its parsed contents in an error. */
function hasDanglingSymlinkComponent(path: string): boolean {
  for (let current = path; ;) {
    try {
      const status = lstatSync(current);
      if (!status.isSymbolicLink()) return false;
      try {
        statSync(current);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

function readPiCredentialOnce(path: string): PiCredentialRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A dangling symlink, including one on a parent directory, also reports
    // ENOENT from readFileSync. It is unavailable input, not an absent entry.
    if (hasDanglingSymlinkComponent(path)) throw error;
    return null;
  }

  let root: unknown;
  try {
    root = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Pi auth is invalid');
  }
  if (!isObject(root)) throw new Error('Pi auth is invalid');
  const entry = root['openai-codex'];
  if (entry === undefined) return null;
  if (!isObject(entry)
    || typeof entry.access !== 'string' || entry.access.length === 0
    || typeof entry.refresh !== 'string' || entry.refresh.length === 0
    || typeof entry.expires !== 'number' || !Number.isFinite(entry.expires)) {
    throw new Error('Pi OpenAI Codex entry is invalid');
  }
  return {
    text,
    credential: {
      access: entry.access,
      refresh: entry.refresh,
      ...(typeof entry.accountId === 'string' ? { accountId: entry.accountId } : {}),
    },
  };
}

/** Fails closed if the Pi credential changes between observations. */
export function readPiCredentialStable(path: string): PiCredential | null {
  const first = readPiCredentialOnce(path);
  const second = readPiCredentialOnce(path);
  if (first === null && second === null) return null;
  if (first === null || second === null || first.text !== second.text) throw new Error('Pi auth is unstable');
  return first.credential;
}

/** True when Pi's Codex entry is QLB's placeholder. Never formats the entry; any read error is false. */
export function piCodexEntryIsQlbPlaceholder(path: string): boolean {
  try {
    const root = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isObject(root) && isObject(root['openai-codex']) && root['openai-codex'].access === 'qlb-managed';
  } catch {
    return false;
  }
}
