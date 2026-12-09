import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createRawCredentialBackend } from '../src/credential-backends';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { checkReopened, FLOW_BACKEND_ENV, flowBackend, type FlowBackend } from '../test-support/flow-backend';

const SRC = join(__dirname, '..', '..', 'src');
const SERVICE = qlbKeychainService('anthropic', 'flow-account');
const SECRET = 'flow-refresh-marker-7f3a';

describe('flowBackend()', () => {
  it('is the encrypted file store on Linux', (t) => {
    const { backend } = flowBackend();
    // CI greps this line: it proves the Linux leg ran the bound flows on the file store.
    t.diagnostic(`flow backend: ${backend.kind}`);
    if (process.platform === 'linux') assert.equal(backend.kind, 'linux-file');
  });

  it('keeps what a flow wrote for a fresh backend, encrypted on disk', () => {
    const flow = flowBackend();
    const value = JSON.stringify({ claudeAiOauth: { refreshToken: SECRET } });
    flow.backend.setSync(SERVICE, QLB_KEYCHAIN_ACCOUNT, value);
    assert.equal(checkReopened(flow, [{ service: SERVICE, account: QLB_KEYCHAIN_ACCOUNT, value }], [SECRET]), flow.backend.kind === 'linux-file');
    if (flow.backend.kind === 'linux-file') assert.notEqual(flow.reopen(), flow.backend);
  });

  it('rejects a store file that holds a credential in clear', () => {
    const value = JSON.stringify({ refreshToken: SECRET });
    const clear = { algo: 'aes-256-gcm', items: { [`${SERVICE}\0${QLB_KEYCHAIN_ACCOUNT}`]: { data: value } } };
    const backend = { getSync: () => value } as unknown as FlowBackend['backend'];
    const flow: FlowBackend = { backend, reopen: () => backend, storeText: () => JSON.stringify(clear) };
    assert.throws(() => checkReopened(flow, [{ service: SERVICE, account: QLB_KEYCHAIN_ACCOUNT, value }], [SECRET]), /in clear/);
  });
});

describe('production and the flow backend variable', () => {
  it('no source file reads it', () => {
    const readers = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.ts') && readFileSync(join(SRC, path), 'utf8').includes(FLOW_BACKEND_ENV));
    assert.deepEqual(readers, []);
  });

  it('backend selection ignores it, in test mode and out of it', () => {
    const host = {
      platform: 'linux' as const,
      homedir: () => '/nonexistent-flow-home',
      execFileSync: () => { throw new Error('no command runs'); },
    };
    const forced = { [FLOW_BACKEND_ENV]: 'linux-file' };
    const production = createRawCredentialBackend(host, { env: forced });
    assert.equal(production.kind, 'linux-file');
    assert.throws(() => production.getSync('qlb:anthropic:flow-account', 'qlb'), { code: 'credential-backend-unpinned' }, 'production still runs the pin check');
    assert.equal(createRawCredentialBackend(host, { env: { ...forced, QLB_TEST_MODE: '1' } }).kind, 'test-memory');
  });
});
