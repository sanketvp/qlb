import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { credentialLineage, type OAuthCredential } from '../src/single-stash';
import { credential } from './claude-fixtures';
import { FileKeychain } from './file-keychain';

export const NOW = 1_730_000_000_000;
export const STASH_ID = 'san258-stash';
export const SUCCESSOR_MARKER = 'refresh-issued';

export const ANTHROPIC_CURRENT = credential('one', { expiresAt: NOW + 1_000 });
export const ANTHROPIC_SUCCESSOR = credential('issued', { expiresAt: NOW + 2_000 });
export const ANTHROPIC_CONSUMED = credentialFingerprint(ANTHROPIC_CURRENT)!;

export const SINGLE_CURRENT: OAuthCredential = { type: 'oauth', access: 'access-one', refresh: 'refresh-one', expires: NOW + 1_000 };
export const SINGLE_SUCCESSOR: OAuthCredential = { type: 'oauth', access: 'access-issued', refresh: SUCCESSOR_MARKER, expires: NOW + 2_000 };
export const SINGLE_CONSUMED = credentialLineage(SINGLE_CURRENT);

/** A cross-process Keychain whose missing items read as "item not found", like the real one. */
export class StashKillKeychain extends FileKeychain {
  constructor(path: string, private readonly options: { failUnclaimedWrites?: boolean; afterWrite?: () => void } = {}) {
    super(path);
  }

  override setSync(service: string, account: string, value: string): void {
    if (this.options.failUnclaimedWrites && service.includes(':unclaimed:')) throw new Error('fixture keychain write failed');
    super.setSync(service, account, value);
    this.options.afterWrite?.();
  }

  override getSync(service: string, account: string): string {
    try { return super.getSync(service, account); } catch { throw new Error(`keychain get failed for service=${service}: item not found`); }
  }

  override deleteSync(service: string, account: string): void {
    try { super.deleteSync(service, account); } catch { throw new Error(`keychain delete failed for service=${service}: item not found`); }
    this.options.afterWrite?.();
  }
}

function isCompleteBody(text: string): boolean {
  try { JSON.parse(text); } catch { return false; }
  return text.includes(SUCCESSOR_MARKER);
}

/** Every complete successor body on disk, outside the index, keyed by file name. */
export function successorFiles(stashDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== 'index') walk(join(dir, entry.name));
      } else if (isCompleteBody(readFileSync(join(dir, entry.name), 'utf8'))) {
        found.push(entry.name);
      }
    }
  };
  walk(stashDir);
  return found;
}

export function successorInKeychain(keychainPath: string): boolean {
  if (!existsSync(keychainPath)) return false;
  const items = JSON.parse(readFileSync(keychainPath, 'utf8')) as Record<string, string>;
  return Object.entries(items).some(([key, value]) => key.includes(':unclaimed:') && isCompleteBody(value));
}

export function tempNames(stashDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== 'index') walk(join(dir, entry.name));
      } else if (entry.name.includes('.tmp.')) {
        found.push(entry.name);
      }
    }
  };
  walk(stashDir);
  return found;
}
