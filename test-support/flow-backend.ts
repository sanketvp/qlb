import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  credentialItemKey,
  LINUX_CREDENTIALS_FILENAME,
  LinuxEncryptedFileBackend,
  type CredentialBackend,
} from '../src/credential-backends';
import { MockKeychain } from '../src/keychain';

/** `linux-file` runs the bound flows on the real file backend off Linux too. Nothing in `src/` reads it. */
export const FLOW_BACKEND_ENV = 'QLB_TEST_FLOW_BACKEND';

export type FlowBackendKind = 'linux-file' | 'test-memory';

export function flowBackendKind(): FlowBackendKind {
  return process.platform === 'linux' || process.env[FLOW_BACKEND_ENV] === 'linux-file' ? 'linux-file' : 'test-memory';
}

export interface FlowBackend {
  readonly backend: CredentialBackend;
  /** A new backend over the same store, as the next process would open it. */
  reopen(): CredentialBackend;
  /** The store file's text, or null for the in-memory backend. */
  storeText(): string | null;
}

/** The credential backend a flow test runs on: on Linux the encrypted file store in a private temp dir, elsewhere the mock. */
export function flowBackend(): FlowBackend {
  if (flowBackendKind() === 'test-memory') {
    const backend = new MockKeychain();
    return { backend, reopen: () => backend, storeText: () => null };
  }
  const dir = join(mkdtempSync(join(process.env.QLB_HOME!, 'flow-backend-')), 'store');
  const open = (): CredentialBackend => new LinuxEncryptedFileBackend({ dir });
  return { backend: open(), reopen: open, storeText: () => readFileSync(join(dir, LINUX_CREDENTIALS_FILENAME), 'utf8') };
}

export interface FlowItem { service: string; account: string; value: string }

/** A fresh backend reads each item's value, and the store file holds each item encrypted and none of `secrets` in clear. */
export function assertReopened(flow: FlowBackend, items: readonly FlowItem[], secrets: readonly string[]): void {
  const fresh = flow.reopen();
  for (const item of items) assert.equal(fresh.getSync(item.service, item.account), item.value, `${item.service} after reopening the store`);
  const text = flow.storeText();
  if (process.platform === 'linux') assert.notEqual(text, null, 'a Linux flow runs on the file store');
  if (text === null) return;
  const stored = JSON.parse(text) as { algo?: unknown; items?: Record<string, { data?: unknown }> };
  assert.equal(stored.algo, 'aes-256-gcm');
  for (const item of items) {
    assert.equal(typeof stored.items?.[credentialItemKey(item.service, item.account)]?.data, 'string', `${item.service} is in the store file`);
  }
  for (const secret of secrets) assert.equal(text.includes(secret), false, 'the store file holds a credential in clear');
}
