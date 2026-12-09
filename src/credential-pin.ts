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

export class CredentialPinRefused extends Error {
  readonly exitCode = 3;

  constructor(readonly code: CredentialPinRefusal, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'CredentialPinRefused';
  }
}

/**
 * Rethrows the credential pin refusal `error` is, or was caused by. A catch that reads a failed credential call as
 * absent, unreadable or another outcome calls this first, so a refusal keeps its code and exit 3. Only the Linux file
 * store raises one, so the catch keeps its macOS outcomes.
 */
export function rethrowPinRefusal(error: unknown): void {
  const refusal = pinRefusalOf(error);
  if (refusal !== null) throw refusal;
}

/** 3 for a credential pin refusal, else `otherwise`: the exit status a command keeps for its other failures. */
export function pinRefusalExitCode(error: unknown, otherwise: number): number {
  return pinRefusalOf(error) === null ? otherwise : 3;
}

/** The credential pin refusal `error` is, or was caused by; null when it is neither. */
export function pinRefusalOf(error: unknown): CredentialPinRefused | null {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === 'object' && current !== null && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    if (current instanceof CredentialPinRefused) return current;
    seen.add(current);
  }
  return null;
}

export type StoredPin = { kind: 'absent' } | { kind: 'unreadable'; reason: string } | { kind: 'present'; value: unknown };

function reasonOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.message : String(error));
}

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

/** How a stored pin (null when malformed) compares with this host's backend, machine id (null when unreadable) and key id (null when there is no usable key). */
export function comparePin(pin: CredentialPin | null, host: { kind: CredentialBackendKind; machineId: string | null; keyId: string | null }): PinComparison {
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
