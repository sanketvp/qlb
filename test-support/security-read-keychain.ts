import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeSlotBackend } from '../src/cc-slots';
import { LinuxEncryptedFileBackend, MacosKeychainBackend, markFakeExecutor } from '../src/credential-backends';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT } from '../src/keychain';

export function securityFailure(status: number, stderr: string): () => Error {
  return () => Object.assign(new Error(`Command failed: security find-generic-password\n${stderr}`), { status });
}

export const missingItem = securityFailure(44, 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
export const missingItemNoStderr = securityFailure(44, '');

export const otherReadFailures: ReadonlyArray<readonly [string, () => unknown]> = [
  ['a locked Keychain (status 36)', securityFailure(36, 'security: SecKeychainSearchCopyNext: User interaction is not allowed.\n')],
  ['a status-50 read failure', securityFailure(50, '')],
  ['a denied read (status 51)', securityFailure(51, 'security: SecKeychainSearchCopyNext: The user name or passphrase you entered is not correct.\n')],
  ['a cancelled access prompt (status 128)', securityFailure(128, '')],
  ['a timeout', () => Object.assign(new Error('spawnSync security ETIMEDOUT'), { code: 'ETIMEDOUT' })],
  ['an I/O error', () => Object.assign(new Error('read EIO'), { code: 'EIO' })],
];

export class MacosReadFailureKeychain extends MockKeychain {
  failure: (() => unknown) | null = null;
  readsBeforeFailure = 0;

  constructor(private readonly failingService: string) { super(); }

  override async get(service: string, account: string): Promise<string> {
    const failure = this.failure;
    if (!failure || service !== this.failingService) return super.get(service, account);
    if (this.readsBeforeFailure > 0) {
      this.readsBeforeFailure -= 1;
      return super.get(service, account);
    }
    return new MacosKeychainBackend({ execFileSync: markFakeExecutor(() => { throw failure(); }) }).get(service, account);
  }
}

export interface SlotItemScenario {
  label: string;
  make(service: string): { backend: ClaudeSlotBackend; breakRead(): Promise<void> };
}

function securityScenario(label: string, failure: () => unknown): SlotItemScenario {
  return {
    label,
    make(service) {
      const backend = new MacosReadFailureKeychain(service);
      return { backend, breakRead: async () => { backend.failure = failure; } };
    },
  };
}

export const removedSlotItem: readonly SlotItemScenario[] = [
  securityScenario('macOS security status 44', missingItem),
  securityScenario('macOS security status 44 with no stderr', missingItemNoStderr),
  {
    label: 'the in-memory backend with the item deleted',
    make(service) {
      const backend = new MockKeychain();
      return { backend, breakRead: () => backend.delete(service, QLB_KEYCHAIN_ACCOUNT) };
    },
  },
  {
    label: 'the Linux encrypted-file backend with the item deleted',
    make(service) {
      const backend = new LinuxEncryptedFileBackend({ dir: mkdtempSync(join(tmpdir(), 'qlb-linux-file-')) });
      return { backend, breakRead: () => backend.delete(service, QLB_KEYCHAIN_ACCOUNT) };
    },
  },
];

export const unreadableSlotItem: readonly SlotItemScenario[] = otherReadFailures.map(([label, failure]) => securityScenario(`macOS ${label}`, failure));
