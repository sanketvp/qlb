import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
