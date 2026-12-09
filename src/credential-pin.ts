import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { CredentialBackendKind } from './credential-backends';

/** The config key holding the credential backend `qlb lifecycle init-greenfield` pinned this store to. */
export const CREDENTIAL_PIN_KEY = 'credentials.backend';

export interface CredentialPin {
  kind: 'linux-file';
  machineId: string;
  /** The id (`readLinuxCredentialKeyId`) of the `.credkey` present at init; it does not reveal the key. */
  keyId: string;
}

export type PinComparison = 'match' | 'credential-backend-changed' | 'credential-host-changed' | 'credential-key-foreign';

export type CredentialPinRefusal = 'credential-backend-unpinned' | Exclude<PinComparison, 'match'> | 'credential-backend-unverified';

/** A Linux credential call refused by the pin check (plan r3, C3). It exits 3 and never reads as an absent item. */
export class CredentialPinRefused extends Error {
  readonly exitCode = 3;

  constructor(readonly code: CredentialPinRefusal, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'CredentialPinRefused';
  }
}

export type StoredPin = { kind: 'absent' } | { kind: 'unreadable'; reason: string } | { kind: 'present'; value: unknown };

function reasonOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.message : String(error));
}

/** The pin row of the store at `dbPath`, read without creating or migrating it: absent with no store or no row. */
export function readStoredPin(dbPath: string): StoredPin {
  try {
    lstatSync(dbPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable', reason: reasonOf(error) };
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'config'").get() === undefined) return { kind: 'absent' };
      const row = db.prepare('SELECT value FROM config WHERE key = ?').get(CREDENTIAL_PIN_KEY) as { value: unknown } | undefined;
      return row === undefined ? { kind: 'absent' } : { kind: 'present', value: row.value };
    } finally {
      db.close();
    }
  } catch (error) {
    return { kind: 'unreadable', reason: reasonOf(error) };
  }
}

const MACHINE_ID = /^[0-9a-f]{32}$/;
const KEY_ID = /^[0-9a-f]{32}$/;
// machine-id(5): systemd keeps the id in /etc; D-Bus's copy is the documented fallback.
const MACHINE_ID_FILES = ['etc/machine-id', 'var/lib/dbus/machine-id'];

export function parseCredentialPin(raw: string): CredentialPin | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { kind, machineId, keyId } = value as Record<string, unknown>;
  return kind === 'linux-file' && typeof machineId === 'string' && MACHINE_ID.test(machineId) && typeof keyId === 'string' && KEY_ID.test(keyId)
    ? { kind, machineId, keyId }
    : null;
}

/** How a stored pin (null when malformed) compares with this host's backend, machine id and key id (null when there is no usable key). */
export function comparePin(pin: CredentialPin | null, host: { kind: CredentialBackendKind; machineId: string; keyId: string | null }): PinComparison {
  if (pin === null || pin.kind !== host.kind) return 'credential-backend-changed';
  if (pin.machineId !== host.machineId) return 'credential-host-changed';
  return pin.keyId === host.keyId ? 'match' : 'credential-key-foreign';
}

/**
 * This host's machine id under `root`: the first of `/etc/machine-id` and `/var/lib/dbus/machine-id` that holds one.
 * A missing or empty file falls through to the next; any other read error or content proves nothing, so the answer is null.
 */
export function readMachineId(root: string): string | null {
  for (const file of MACHINE_ID_FILES) {
    let text: string;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
    const id = text.trim();
    if (id === '') continue;
    return MACHINE_ID.test(id) ? id : null;
  }
  return null;
}
