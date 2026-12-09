import type { CredentialBackendKind } from './credential-backends';

/** The config key holding the credential backend `qlb lifecycle init-greenfield` pinned this store to. */
export const CREDENTIAL_PIN_KEY = 'credentials.backend';

export interface CredentialPin {
  kind: 'linux-file';
  machineId: string;
  /** `linuxCredentialKeyId` of the `.credkey` present at init; it does not reveal the key. */
  keyId: string;
}

export type PinComparison = 'match' | 'credential-backend-changed' | 'credential-host-changed' | 'credential-key-foreign';

export function parseCredentialPin(_raw: string): CredentialPin | null {
  throw new Error('not implemented');
}

export function comparePin(_pin: CredentialPin | null, _host: { kind: CredentialBackendKind; machineId: string; keyId: string | null }): PinComparison {
  throw new Error('not implemented');
}

/** This host's machine id from `/etc/machine-id`, else `/var/lib/dbus/machine-id`, under `root`; null when neither proves one. */
export function readMachineId(_root: string): string | null {
  throw new Error('not implemented');
}
