import '../test-support/runtime-guard';
// Runs the Codex tick and the resync of every provider in-process, as a Linux build does from stage m2.
import '../test-support/linux-port-open';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';

import { streamWithAuthRetry } from '../extensions/qlb-pi/auth-retry';
import { isAuthFailureText, isAuthHttpStatus } from '../extensions/qlb-pi/outcome';
import { doctorQlb } from '../src/diagnostics';
import { codexSlotIdFromAccessToken, type CodexAuthDocument } from '../src/codex-auth';
import { defaultConfig } from '../src/config';
import { MockKeychain, NativeOpenRouterKeyNotFoundError, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import {
  ADAPTER_ACCOUNT_IDS,
  ADAPTER_ACCOUNT_LABELS,
  type ApiKeyPayload,
} from '../src/migration';
import {
  attemptWithNativeResyncRetry,
  bindDetectAndResync,
  createNativeCredentialReader,
  detectAndResyncFromNative,
  inspectOwnedNativeDrift,
  nativeResyncAuditEntry,
  parseResyncCredential,
  type ResyncCredential,
  type ResyncResult,
} from '../src/native-resync';
import { setPolicy } from '../src/policy';
import { sharedSingleGrantCoords } from '../src/single-grant-ownership';
import { LoopbackProxy } from '../src/proxy';
import { parseGrant } from '../src/refresh-lease';
import { openStore } from '../src/store';
import type { Grant } from '../src/types';
import { OPEN_PORT_SITE } from '../test-support/proxy-identity';

const temps: string[] = [];
after(() => {
  // files under tmpdir are leftover fixtures; nothing to close besides stores in tests
  void temps;
});

function grant(access: string, refresh = 'refresh-1'): Grant {
  return {
    access,
    refresh,
    expires: Date.now() + 60_000,
    generation: 0,
  };
}

function apiKey(access: string): ApiKeyPayload {
  return { type: 'api-key', access };
}

function singleGrantJournal(
  provider: 'xai' | 'kimi-coding',
  keychain?: unknown,
  fields: Record<string, unknown> = {},
): string {
  const account: Record<string, unknown> = {
    id: ADAPTER_ACCOUNT_IDS[provider],
    provider,
    label: ADAPTER_ACCOUNT_LABELS[provider],
    fingerprint: 'fixture',
  };
  if (keychain !== undefined) account.keychain = keychain;
  return JSON.stringify({ ...fields, accounts: [account] });
}

describe('detectAndResyncFromNative', () => {
  it('writes native credential when it differs from QLB copy and returns resynced: true', async () => {
    const kc = new MockKeychain();
    const owned = grant('qlb-access', 'qlb-refresh');
    const native = grant('native-access', 'native-refresh');
    let writes = 0;
    let written: ResyncCredential | null = null;
    const result = await detectAndResyncFromNative('xai', 'xai-default', {
      keychain: kc,
      readNativeCredential: async () => native,
      readOwnedCredential: async () => owned,
      writeOwnedCredential: async (_kc, _id, cred) => {
        writes += 1;
        written = cred;
      },
    });
    assert.equal(result.resynced, true);
    assert.match(result.reason, /differed/);
    assert.equal(writes, 1);
    assert.ok(written);
    assert.equal((written as Grant).access, 'native-access');
    assert.equal((written as Grant).refresh, 'native-refresh');
    assert.equal((written as Grant).writtenBy, 'native-resync');
  });

  it('does not write when native matches QLB copy (genuine revocation signal)', async () => {
    const kc = new MockKeychain();
    const cred = grant('same-access', 'same-refresh');
    let writes = 0;
    const result = await detectAndResyncFromNative('anthropic', 'acct-1', {
      keychain: kc,
      readNativeCredential: async () => cred,
      readOwnedCredential: async () => ({ ...cred }),
      writeOwnedCredential: async () => {
        writes += 1;
      },
    });
    assert.equal(result.resynced, false);
    assert.match(result.reason, /genuine revocation/);
    assert.equal(writes, 0);
  });

  it('returns resynced: false and never throws when native credential is unreadable', async () => {
    const kc = new MockKeychain();
    let writes = 0;
    const thrown = await detectAndResyncFromNative('kimi-coding', 'kimi-default', {
      keychain: kc,
      readNativeCredential: async () => {
        throw new Error('simulated native read error');
      },
      readOwnedCredential: async () => grant('owned'),
      writeOwnedCredential: async () => {
        writes += 1;
      },
    });
    assert.equal(thrown.resynced, false);
    assert.match(thrown.reason, /unreadable/);
    assert.equal(writes, 0);

    const missing = await detectAndResyncFromNative('openrouter', 'openrouter-default', {
      keychain: kc,
      readNativeCredential: async () => null,
      readOwnedCredential: async () => apiKey('owned-key'),
      writeOwnedCredential: async () => {
        writes += 1;
      },
    });
    assert.equal(missing.resynced, false);
    assert.match(missing.reason, /native credential not found/);
    assert.equal(writes, 0);
  });

  it('resyncs OpenRouter API keys by access-token fingerprint, not OAuth Grant shape', async () => {
    const kc = new MockKeychain();
    let written: ResyncCredential | null = null;
    const result = await detectAndResyncFromNative('openrouter', 'openrouter-default', {
      keychain: kc,
      readNativeCredential: async () => apiKey('sk-or-native'),
      readOwnedCredential: async () => apiKey('sk-or-owned'),
      writeOwnedCredential: async (_kc, _id, cred) => {
        written = cred;
      },
    });
    assert.equal(result.resynced, true);
    assert.ok(written);
    assert.equal((written as ApiKeyPayload).type, 'api-key');
    assert.equal((written as ApiKeyPayload).access, 'sk-or-native');
  });
});

describe('attemptWithNativeResyncRetry — retry once, never loop', () => {
  it('on 401, resyncs once and retries; a second 401 does not resync again', async () => {
    const attempts: string[] = [];
    let resyncCalls = 0;
    const audits: ResyncResult[] = [];
    let cred = 'old-token';

    const { result, resyncAttempted, retried } = await attemptWithNativeResyncRetry({
      attempt: async () => {
        attempts.push(cred);
        return { status: 401 as number, token: cred };
      },
      isAuthFailure: (r) => r.status === 401,
      resync: async () => {
        resyncCalls += 1;
        cred = 'new-token';
        return { resynced: true, reason: 'native differed' };
      },
      onResync: (r) => audits.push(r),
    });

    assert.equal(retried, true);
    assert.equal(resyncCalls, 1);
    assert.deepEqual(attempts, ['old-token', 'new-token']);
    assert.equal(result.status, 401);
    assert.equal(result.token, 'new-token');
    assert.equal(resyncAttempted?.resynced, true);
    assert.equal(audits.length, 1);
  });

  it('does not retry when resync reports identical credentials (genuine revocation)', async () => {
    let attempts = 0;
    let resyncCalls = 0;
    const { result, retried, resyncAttempted } = await attemptWithNativeResyncRetry({
      attempt: async () => {
        attempts += 1;
        return { status: 401 };
      },
      isAuthFailure: (r) => r.status === 401,
      resync: async () => {
        resyncCalls += 1;
        return {
          resynced: false,
          reason: 'native credential identical to QLB copy (genuine revocation; re-auth required)',
        };
      },
    });
    assert.equal(attempts, 1);
    assert.equal(resyncCalls, 1);
    assert.equal(retried, false);
    assert.equal(result.status, 401);
    assert.equal(resyncAttempted?.resynced, false);
  });

  it('does not resync at all on a non-auth failure', async () => {
    let resyncCalls = 0;
    const { retried, resyncAttempted, result } = await attemptWithNativeResyncRetry({
      attempt: async () => ({ status: 500 }),
      isAuthFailure: (r) => r.status === 401,
      resync: async () => {
        resyncCalls += 1;
        return { resynced: true, reason: 'should not run' };
      },
    });
    assert.equal(result.status, 500);
    assert.equal(retried, false);
    assert.equal(resyncAttempted, null);
    assert.equal(resyncCalls, 0);
  });

  it('audit entry distinguishes recovered-via-resync from genuine failure', () => {
    const recovered = nativeResyncAuditEntry({
      provider: 'anthropic',
      accountId: 'acct-1',
      result: { resynced: true, reason: 'native credential differed' },
    });
    const genuine = nativeResyncAuditEntry({
      provider: 'anthropic',
      accountId: 'acct-1',
      result: {
        resynced: false,
        reason: 'native credential identical to QLB copy (genuine revocation; re-auth required)',
      },
    });
    assert.equal(recovered.kind, 'native_resync');
    assert.equal(recovered.resynced, true);
    assert.equal(genuine.kind, 'native_resync');
    assert.equal(genuine.resynced, false);
    assert.match(String(genuine.reason), /genuine revocation/);
    assert.notEqual(recovered.resynced, genuine.resynced);
  });
});

describe('qlb-pi streamWithAuthRetry', () => {
  async function* events(
    list: unknown[],
  ): AsyncGenerator<unknown> {
    for (const e of list) yield e;
  }

  it('retries the stream exactly once after a resynced 401, and does not loop on a second 401', async () => {
    let starts = 0;
    let resyncCalls = 0;
    const pushed: unknown[] = [];
    const audits: Array<{ resynced: boolean; reason: string }> = [];
    let access = 'old';

    const result = await streamWithAuthRetry({
      readAccess: () => access,
      startStream: (tok) => {
        starts += 1;
        return events([
          {
            type: 'error',
            reason: 'error',
            error: {
              errorMessage: `401 OAuth access token has been revoked (token=${tok})`,
            },
          },
        ]);
      },
      resync: async () => {
        resyncCalls += 1;
        access = 'new';
        return { resynced: true, reason: 'native differed' };
      },
      onEvent: (e) => pushed.push(e),
      onResync: (r) => audits.push(r),
    });

    assert.equal(starts, 2);
    assert.equal(resyncCalls, 1);
    assert.equal(result.retried, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(pushed.length, 1, 'first-attempt 401 events discarded after resync');
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.resynced, true);
    assert.match(String((pushed[0] as { error?: { errorMessage?: string } }).error?.errorMessage), /token=new/);
  });

  it('surfaces the original 401 and does not retry when resync reports genuine revocation', async () => {
    let starts = 0;
    const pushed: unknown[] = [];
    const result = await streamWithAuthRetry({
      readAccess: () => 'same',
      startStream: () => {
        starts += 1;
        return events([
          {
            type: 'error',
            reason: 'error',
            error: { errorMessage: '401 OAuth access token has been revoked' },
          },
        ]);
      },
      resync: async () => ({
        resynced: false,
        reason: 'native credential identical to QLB copy (genuine revocation; re-auth required)',
      }),
      onEvent: (e) => pushed.push(e),
      onResync: () => undefined,
    });
    assert.equal(starts, 1);
    assert.equal(result.retried, false);
    assert.equal(result.outcome, 'failed');
    assert.equal(pushed.length, 1);
  });
});

describe('createNativeCredentialReader (temp files only)', () => {
  it('reads all 5 provider shapes from injected paths / fake OpenRouter key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-native-'));
    temps.push(dir);
    const pool = join(dir, 'anthropic-pool.json');
    const auth = join(dir, 'auth.json');
    writeFileSync(
      pool,
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: 'acct-a',
            email: 'a@example.com',
            credentials: {
              type: 'oauth',
              access: 'anth-access',
              refresh: 'anth-refresh',
              expires: 9,
            },
          },
        ],
      }) + '\n',
    );
    writeFileSync(
      auth,
      JSON.stringify({
        xai: { type: 'oauth', access: 'xai-a', refresh: 'xai-r', expires: 9 },
        'kimi-coding': { type: 'oauth', access: 'kimi-a', refresh: 'kimi-r', expires: 9 },
        'openai-codex': { type: 'oauth', access: 'codex-a', refresh: 'codex-r', expires: 9 },
      }) + '\n',
    );
    // The isolation preload denies this production reader by default. This
    // dedicated unit fixture opts in only for paths beneath its temp root.
    process.env.QLB_TEST_NATIVE_READER_ROOT = dir;
    try {
      const read = createNativeCredentialReader({
        poolFilePath: pool,
        authJsonPath: auth,
        readOpenRouterKey: () => 'sk-or-fake',
      });
      const anth = await read('anthropic', 'acct-a');
      const xai = await read('xai', ADAPTER_ACCOUNT_IDS.xai);
      const kimi = await read('kimi-coding', ADAPTER_ACCOUNT_IDS['kimi-coding']);
      const codex = await read('openai-codex', ADAPTER_ACCOUNT_IDS['openai-codex']);
      const or = await read('openrouter', ADAPTER_ACCOUNT_IDS.openrouter);
      assert.equal(anth && 'access' in anth ? anth.access : null, 'anth-access');
      assert.equal(xai && 'access' in xai ? xai.access : null, 'xai-a');
      assert.equal(kimi && 'access' in kimi ? kimi.access : null, 'kimi-a');
      assert.equal(codex && 'access' in codex ? codex.access : null, 'codex-a');
      assert.ok(or && 'type' in or && or.type === 'api-key');
      assert.equal(or.access, 'sk-or-fake');
    } finally {
      delete process.env.QLB_TEST_NATIVE_READER_ROOT;
    }
  });

  const jwt = (payload: Record<string, unknown>): string =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

  it('matches a slot-id Codex takeover by the S29 derivation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-slot-'));
    temps.push(dir);
    const auth = join(dir, 'auth.json');
    writeFileSync(
      auth,
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: jwt({
            'https://api.openai.com/auth': {
              chatgpt_user_id: 'user-1',
              chatgpt_account_id: 'claim-account',
            },
          }),
          refresh: 'codex-r',
          expires: 9,
          accountId: 'acct-1',
        },
      }) + '\n',
    );
    process.env.QLB_TEST_NATIVE_READER_ROOT = dir;
    try {
      const read = createNativeCredentialReader({ poolFilePath: join(dir, 'unused'), authJsonPath: auth });
      assert.ok(await read('openai-codex', 'user-1:acct-1'));
    } finally {
      delete process.env.QLB_TEST_NATIVE_READER_ROOT;
    }
  });

  it('still matches a bare-id Codex takeover whose token lacks chatgpt_user_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-legacy-'));
    temps.push(dir);
    const auth = join(dir, 'auth.json');
    writeFileSync(
      auth,
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: jwt({
            'https://api.openai.com/auth': { chatgpt_account_id: 'claim-account' },
          }),
          refresh: 'codex-r',
          expires: 9,
          accountId: 'acct-1',
        },
      }) + '\n',
    );
    process.env.QLB_TEST_NATIVE_READER_ROOT = dir;
    try {
      const read = createNativeCredentialReader({ poolFilePath: join(dir, 'unused'), authJsonPath: auth });
      assert.ok(await read('openai-codex', 'acct-1'));
    } finally {
      delete process.env.QLB_TEST_NATIVE_READER_ROOT;
    }
  });

  it('does not match a slot-id Codex takeover for a different user', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-other-user-'));
    temps.push(dir);
    const auth = join(dir, 'auth.json');
    writeFileSync(
      auth,
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: jwt({
            'https://api.openai.com/auth': {
              chatgpt_user_id: 'user-2',
              chatgpt_account_id: 'claim-account',
            },
          }),
          refresh: 'codex-r',
          expires: 9,
          accountId: 'acct-1',
        },
      }) + '\n',
    );
    process.env.QLB_TEST_NATIVE_READER_ROOT = dir;
    try {
      const read = createNativeCredentialReader({ poolFilePath: join(dir, 'unused'), authJsonPath: auth });
      assert.equal(await read('openai-codex', 'user-1:acct-1'), null);
    } finally {
      delete process.env.QLB_TEST_NATIVE_READER_ROOT;
    }
  });
});

describe('bindDetectAndResync + MockKeychain', () => {
  const jwt = (payload: Record<string, unknown>): string =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

  it('does not resync a QLB placeholder in auth.json over the owned xai grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-placeholder-'));
    temps.push(dir);
    const authPath = join(dir, 'auth.json');
    writeFileSync(authPath, JSON.stringify({ xai: { type: 'oauth', access: 'qlb-managed', refresh: '' } }) + '\n');
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    const service = qlbKeychainService('xai', id);
    store.upsertAccount(id, 'xai', label);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
    kc.setSync(service, label, JSON.stringify({ ...grant('owned'), generation: 7 }));
    const readNativeCredential = createNativeCredentialReader({ poolFilePath: join(dir, 'unused'), authJsonPath: authPath });
    const result = await bindDetectAndResync({ store, keychain: kc, readNativeCredential })(id, 'xai');
    assert.equal(result.resynced, false, result.reason);
    const stored = parseGrant(kc.getSync(service, label));
    assert.equal(stored.generation, 7, 'the owned generation is unchanged');
    assert.equal(stored.access, 'owned', 'the QLB placeholder is never written to Keychain');
    store.close();
  });

  it('does not resync xai from its provider key when its journaled grok key is a QLB placeholder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-custom-auth-key-'));
    temps.push(dir);
    const authPath = join(dir, 'auth.json');
    writeFileSync(authPath, JSON.stringify({
      grok: { type: 'oauth', access: 'qlb-managed', refresh: '' },
      xai: { type: 'oauth', access: 'native-xai-access', refresh: 'native-xai-refresh', expires: 1 },
    }) + '\n');
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    const service = qlbKeychainService('xai', id);
    store.upsertAccount(id, 'xai', label);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai', undefined, { authJsonKey: 'grok' }));
    kc.setSync(service, label, JSON.stringify({ ...grant('owned'), generation: 7 }));
    const keychainBefore = kc.getSync(service, label);
    const readNativeCredential = createNativeCredentialReader({ poolFilePath: join(dir, 'unused'), authJsonPath: authPath });
    const result = await bindDetectAndResync({ store, keychain: kc, readNativeCredential })(id, 'xai');
    assert.equal(result.resynced, false, result.reason);
    assert.equal(kc.getSync(service, label), keychainBefore, 'the QLB-owned Keychain item is unchanged');
    assert.equal(parseGrant(kc.getSync(service, label)).generation, 7, 'the owned generation is unchanged');
    store.close();
  });

  it('overwrites the QLB Keychain item for a drifted xai grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-bind-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    store.upsertAccount(id, 'xai', label);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
    kc.setSync(qlbKeychainService('xai', id), label, JSON.stringify(grant('old')));
    const fn = bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant('new'),
    });
    const result = await fn(id, 'xai');
    assert.equal(result.resynced, true);
    const stored = parseGrant(kc.getSync(qlbKeychainService('xai', id), label));
    assert.equal(stored.access, 'new');
    store.close();
  });

  it('native-resync does not write an account the provider\'s journal does not list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-unlisted-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    for (const id of ['acct-a', 'acct-b']) {
      store.upsertAccount(id, 'anthropic', id);
      kc.setSync(qlbKeychainService('anthropic', id), id, JSON.stringify(grant('old')));
    }
    store.upsertMigration('pi-pool', 'QLB_OWNED', JSON.stringify({
      accounts: [{ id: 'acct-a', provider: 'anthropic', label: 'acct-a', fingerprint: 'fixture' }],
    }));
    const fn = bindDetectAndResync({ store, keychain: kc, readNativeCredential: async () => grant('new') });

    const unlisted = await fn('acct-b', 'anthropic');
    assert.equal(unlisted.resynced, false, unlisted.reason);
    assert.match(unlisted.reason ?? '', /not exclusively QLB-owned/);
    assert.equal(parseGrant(kc.getSync(qlbKeychainService('anthropic', 'acct-b'), 'acct-b')).access, 'old');
    const listed = await fn('acct-a', 'anthropic');
    assert.equal(listed.resynced, true, listed.reason);
    assert.equal(parseGrant(kc.getSync(qlbKeychainService('anthropic', 'acct-a'), 'acct-a')).access, 'new');

    const xaiId = ADAPTER_ACCOUNT_IDS.xai;
    const xaiLabel = ADAPTER_ACCOUNT_LABELS.xai;
    store.upsertAccount(xaiId, 'xai', xaiLabel);
    kc.setSync(qlbKeychainService('xai', xaiId), xaiLabel, JSON.stringify(grant('old')));
    const journal = JSON.parse(singleGrantJournal('xai')) as { accounts: Array<Record<string, unknown>> };
    journal.accounts[0].id = 'xai-other';
    store.upsertMigration('pi-xai', 'QLB_OWNED', JSON.stringify(journal));
    const xai = await fn(xaiId, 'xai');
    assert.equal(xai.resynced, false, xai.reason);
    assert.match(xai.reason ?? '', /not exclusively QLB-owned/);
    assert.equal(parseGrant(kc.getSync(qlbKeychainService('xai', xaiId), xaiLabel)).access, 'old');
    store.close();
  });

  it('T-W1 native-resync never stamps K_m below G and fences an unreadable K_m', async () => {
    const cases = [
      { name: 'missing K_m is created at G', owned: undefined as number | undefined, unreadable: false, resynced: true, generation: 7 },
      { name: 'K_m behind G is raised to G', owned: 5, unreadable: false, resynced: true, generation: 7 },
      { name: 'unreadable K_m is not treated as absent', owned: 7, unreadable: true, resynced: false, generation: 7 },
    ];
    for (const c of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-floor-'));
      temps.push(dir);
      const store = openStore(join(dir, 'qlb.db'));
      const kc = new MockKeychain();
      const id = ADAPTER_ACCOUNT_IDS.xai;
      const label = ADAPTER_ACCOUNT_LABELS.xai;
      const service = qlbKeychainService('xai', id);
      store.upsertAccount(id, 'xai', label);
      assert.equal(store.casGrantGeneration(id, 0, 7), 1);
      store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
      if (c.owned !== undefined) kc.setSync(service, label, JSON.stringify({ ...grant('old'), generation: c.owned }));
      if (c.unreadable) {
        const getSync = kc.getSync.bind(kc);
        kc.getSync = (svc: string, account: string) => {
          if (svc === service) throw new Error('keychain helper timed out');
          return getSync(svc, account);
        };
      }
      const fn = bindDetectAndResync({ store, keychain: kc, readNativeCredential: async () => ({ ...grant('new'), generation: 0 }) });
      const result = await fn(id, 'xai');
      assert.equal(result.resynced, c.resynced, `${c.name}: ${result.reason}`);
      if (c.unreadable) delete (kc as { getSync?: unknown }).getSync;
      const stored = parseGrant(kc.getSync(service, label));
      assert.equal(stored.generation, c.generation, c.name);
      assert.equal(stored.access, c.resynced ? 'new' : 'old', c.name);
      store.close();
    }
  });

  it('T-W1 native-resync preserves a legal ahead K_m generation and fences changed state', async () => {
    const fixtures = [
      {
        name: 'legal C3 K_m generation ahead of G is preserved',
        ownedGeneration: 8,
        mutate: (
          _store: ReturnType<typeof openStore>,
          _id: string,
          _keychain: MockKeychain,
          _label: string,
        ) => undefined,
        resynced: true,
        persistedAccess: 'new',
      },
      {
        name: 'moved generation fences the write',
        ownedGeneration: 7,
        mutate: (store: ReturnType<typeof openStore>, id: string) => {
          const generation = store.getGrantGeneration(id);
          if (generation === null) throw new Error('missing fixture generation');
          assert.equal(store.casGrantGeneration(id, generation, generation + 1), 1);
        },
        resynced: false,
        persistedAccess: 'old',
      },
      {
        name: 'marker added after the outer read fences the write',
        ownedGeneration: 7,
        mutate: (store: ReturnType<typeof openStore>, _id: string) => {
          store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai', undefined, { intent: 'rollback' }));
        },
        resynced: false,
        persistedAccess: 'old',
      },
      {
        name: 'changed K_m with the same G fences a delayed resync',
        ownedGeneration: 7,
        mutate: (
          _store: ReturnType<typeof openStore>,
          id: string,
          keychain: MockKeychain,
          label: string,
        ) => {
          keychain.setSync(
            qlbKeychainService('xai', id),
            label,
            JSON.stringify({ ...grant('newer'), generation: 7 }),
          );
        },
        resynced: false,
        persistedAccess: 'newer',
      },
    ];

    for (const fixture of fixtures) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-w1-'));
      temps.push(dir);
      const store = openStore(join(dir, 'qlb.db'));
      const kc = new MockKeychain();
      const id = ADAPTER_ACCOUNT_IDS.xai;
      const label = ADAPTER_ACCOUNT_LABELS.xai;
      store.upsertAccount(id, 'xai', label);
      assert.equal(store.casGrantGeneration(id, 0, 7), 1);
      store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
      kc.setSync(
        qlbKeychainService('xai', id),
        label,
        JSON.stringify({ ...grant('old'), generation: fixture.ownedGeneration }),
      );

      const runImmediate = store.runImmediate.bind(store);
      store.runImmediate = function <T>(fn: () => T): T {
        fixture.mutate(store, id, kc, label);
        return runImmediate(fn);
      };

      const result = await bindDetectAndResync({
        store,
        keychain: kc,
        readNativeCredential: async () => grant('new'),
      })(id, 'xai');

      assert.equal(result.resynced, fixture.resynced, fixture.name);
      const persisted = parseGrant(kc.getSync(qlbKeychainService('xai', id), label));
      assert.equal(persisted.access, fixture.persistedAccess, fixture.name);
      assert.equal(persisted.generation, fixture.ownedGeneration, fixture.name);
      store.close();
    }
  });

  it('reports a missing account row without writing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-missing-account-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    kc.setSync(qlbKeychainService('xai', id), id, JSON.stringify(grant('old')));
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));

    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant('new'),
    })(id, 'xai');

    assert.equal(result.resynced, false);
    assert.match(result.reason, /account row is missing/);
    assert.equal(
      parseGrant(kc.getSync(qlbKeychainService('xai', id), id)).access,
      'old',
    );
    store.close();
  });

  it('slot-id resync with no accounts row reports missing-account and writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-slot-missing-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = 'u1:a1';
    const service = qlbKeychainService('openai-codex', id);
    const access = jwt({
      'https://api.openai.com/auth': { chatgpt_user_id: 'u1', chatgpt_account_id: 'a1' },
    });
    const slot: CodexAuthDocument = {
      tokens: { id_token: 'slot-id', access_token: 'slot-access', refresh_token: 'slot-refresh', account_id: 'a1' },
    };
    const slotSerialized = JSON.stringify(slot);
    kc.setSync(service, QLB_KEYCHAIN_ACCOUNT, slotSerialized);
    store.upsertMigration('pi-openai-codex', 'QLB_OWNED', JSON.stringify({ accounts: [{ id }] }));
    const accountsBefore = store.listAccounts();
    const migrationsBefore = store.listMigrations();
    let writes = 0;
    const setSync = kc.setSync.bind(kc);
    kc.setSync = (writeService, account, value) => {
      writes += 1;
      setSync(writeService, account, value);
    };

    assert.equal(codexSlotIdFromAccessToken(access), id);
    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant(access),
    })(id, 'openai-codex');

    assert.equal(result.resynced, false);
    assert.match(result.reason, /account row is missing/);
    assert.equal(writes, 0);
    assert.equal(kc.getSync(service, QLB_KEYCHAIN_ACCOUNT), slotSerialized);
    assert.throws(() => kc.getSync(service, id));
    assert.deepEqual(store.listAccounts(), accountsBefore);
    assert.deepEqual(store.listMigrations(), migrationsBefore);
    store.close();
  });

  it('a Codex resync never writes under the slot account name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-slot-account-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = 'u1:a1';
    const service = qlbKeychainService('openai-codex', id);
    const access = jwt({
      'https://api.openai.com/auth': { chatgpt_user_id: 'u1', chatgpt_account_id: 'a1' },
    });
    const slot: CodexAuthDocument = {
      tokens: { id_token: 'slot-id', access_token: 'slot-access', refresh_token: 'slot-refresh', account_id: 'a1' },
    };
    const slotSerialized = JSON.stringify(slot);
    kc.setSync(service, QLB_KEYCHAIN_ACCOUNT, slotSerialized);
    store.upsertAccount(id, 'openai-codex', QLB_KEYCHAIN_ACCOUNT);
    store.upsertMigration('pi-openai-codex', 'QLB_OWNED', JSON.stringify({ accounts: [{ id }] }));
    const keychainBefore = [...(kc as unknown as { items: Map<string, string> }).items.entries()];
    const generationBefore = store.getGrantGeneration(id);

    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant(access),
    })(id, 'openai-codex');

    assert.equal(result.resynced, false);
    assert.match(result.reason, /refusing to write a Codex resync credential under the slot account name/);
    assert.deepEqual([...(kc as unknown as { items: Map<string, string> }).items.entries()], keychainBefore);
    assert.equal(store.getGrantGeneration(id), generationBefore);
    store.close();
  });

  it('slot-id resync never touches the slot document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-codex-slot-owned-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = 'u1:a1';
    const service = qlbKeychainService('openai-codex', id);
    const access = jwt({
      'https://api.openai.com/auth': { chatgpt_user_id: 'u1', chatgpt_account_id: 'a1' },
    });
    const slot: CodexAuthDocument = {
      tokens: { id_token: 'slot-id', access_token: 'slot-access', refresh_token: 'slot-refresh', account_id: 'a1' },
    };
    const slotSerialized = JSON.stringify(slot);
    kc.setSync(service, QLB_KEYCHAIN_ACCOUNT, slotSerialized);
    store.upsertAccount(id, 'openai-codex', id);
    store.upsertMigration('pi-openai-codex', 'QLB_OWNED', JSON.stringify({ accounts: [{ id }] }));

    assert.equal(codexSlotIdFromAccessToken(access), id);
    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant(access),
    })(id, 'openai-codex');

    assert.equal(result.resynced, true, result.reason);
    assert.equal(kc.getSync(service, QLB_KEYCHAIN_ACCOUNT), slotSerialized);
    const written = parseGrant(kc.getSync(service, id));
    assert.equal(written.access, access);
    assert.equal(written.writtenBy, 'native-resync');
    store.close();
  });

  it('T-W2 native-resync refuses while a hand-back marker is set or the journal is not QLB_OWNED', async () => {
    const cases = [
      { name: 'MIRRORED row with an existing copy', state: 'MIRRORED', detail: singleGrantJournal('xai'), owned: true },
      { name: 'rollback intent', state: 'QLB_OWNED', detail: singleGrantJournal('xai', undefined, { intent: 'rollback' }), owned: true },
      { name: 'rollback decision', state: 'QLB_OWNED', detail: singleGrantJournal('xai', undefined, { rollbackDecision: {} }), owned: true },
      { name: 'hand-back marker', state: 'QLB_OWNED', detail: singleGrantJournal('xai', undefined, { handback: {} }), owned: true },
      { name: 'shared-item rollback intent', state: 'QLB_OWNED', detail: singleGrantJournal('xai', sharedSingleGrantCoords('xai'), { intent: 'rollback' }), owned: true },
      { name: 'MIRRORED row with a missing copy', state: 'MIRRORED', detail: singleGrantJournal('xai'), owned: false },
    ];

    for (const fixture of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-w2-'));
      temps.push(dir);
      const store = openStore(join(dir, 'qlb.db'));
      const kc = new MockKeychain();
      const id = ADAPTER_ACCOUNT_IDS.xai;
      const label = ADAPTER_ACCOUNT_LABELS.xai;
      store.upsertAccount(id, 'xai', label);
      store.upsertMigration('pi-xai', fixture.state, fixture.detail);
      if (fixture.owned) {
        kc.setSync(qlbKeychainService('xai', id), label, JSON.stringify(grant('old')));
      }

      const result = await bindDetectAndResync({
        store,
        keychain: kc,
        readNativeCredential: async () => grant('new'),
      })(id, 'xai');

      assert.equal(result.resynced, false, fixture.name);
      assert.match(result.reason, /not exclusively QLB-owned/, fixture.name);
      if (fixture.owned) {
        assert.equal(
          parseGrant(kc.getSync(qlbKeychainService('xai', id), label)).access,
          'old',
          fixture.name,
        );
      } else {
        assert.throws(() => kc.getSync(qlbKeychainService('xai', id), label), fixture.name);
      }
      store.close();
    }

    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-w2-allowed-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    store.upsertAccount(id, 'xai', label);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant('new'),
    })(id, 'xai');

    assert.equal(result.resynced, true);
    assert.equal(
      parseGrant(kc.getSync(qlbKeychainService('xai', id), label)).access,
      'new',
      'a missing copy may be created only for a marker-free QLB_OWNED row',
    );
    store.close();
  });

  it('T-KC8 native-resync reads and writes the Keychain item the generic journal records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-journal-shared-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    const shared = sharedSingleGrantCoords('xai');
    const legacyService = qlbKeychainService('xai', id);
    const legacyBefore = JSON.stringify({ ...grant('legacy'), generation: 7 });
    store.upsertAccount(id, 'xai', label);
    assert.equal(store.casGrantGeneration(id, 0, 7), 1);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai', shared));
    kc.setSync(legacyService, label, legacyBefore);
    kc.setSync(shared.service, shared.account, JSON.stringify({ ...grant('shared'), generation: 7 }));

    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant('native'),
    })(id, 'xai');

    assert.equal(result.resynced, true, result.reason);
    assert.equal(kc.getSync(legacyService, label), legacyBefore);
    const written = parseGrant(kc.getSync(shared.service, shared.account));
    assert.equal(written.access, 'native');
    assert.equal(written.generation, 8);
    assert.equal(written.writtenBy, 'native-resync');
    assert.equal(store.getGrantGeneration(id), 8);
    store.close();

    const raceDir = mkdtempSync(join(tmpdir(), 'qlb-resync-journal-shared-race-'));
    temps.push(raceDir);
    const raceStore = openStore(join(raceDir, 'qlb.db'));
    const raceKc = new MockKeychain();
    raceStore.upsertAccount(id, 'xai', label);
    assert.equal(raceStore.casGrantGeneration(id, 0, 7), 1);
    raceStore.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai', shared));
    const raceSharedBefore = JSON.stringify({ ...grant('shared'), generation: 7 });
    const raceLegacyBefore = JSON.stringify({ ...grant('legacy'), generation: 7 });
    raceKc.setSync(shared.service, shared.account, raceSharedBefore);
    raceKc.setSync(legacyService, label, raceLegacyBefore);
    const runImmediate = raceStore.runImmediate.bind(raceStore);
    raceStore.runImmediate = function <T>(fn: () => T): T {
      assert.equal(raceStore.bumpGrantGeneration(id, 7), 1);
      return runImmediate(fn);
    };

    const raced = await bindDetectAndResync({
      store: raceStore,
      keychain: raceKc,
      readNativeCredential: async () => grant('native'),
    })(id, 'xai');

    assert.equal(raced.resynced, false, raced.reason);
    assert.equal(raceKc.getSync(shared.service, shared.account), raceSharedBefore);
    assert.equal(raceKc.getSync(legacyService, label), raceLegacyBefore);
    raceStore.close();
  });

  it('T-KC8b native-resync with an unresolvable generic journal writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-resync-journal-invalid-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    const kc = new MockKeychain();
    const id = ADAPTER_ACCOUNT_IDS.xai;
    const label = ADAPTER_ACCOUNT_LABELS.xai;
    const shared = sharedSingleGrantCoords('xai');
    const legacyService = qlbKeychainService('xai', id);
    const sharedBefore = JSON.stringify({ ...grant('shared'), generation: 0 });
    const legacyBefore = JSON.stringify({ ...grant('legacy'), generation: 0 });
    store.upsertAccount(id, 'xai', label);
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai', { ...shared, extra: true }));
    kc.setSync(shared.service, shared.account, sharedBefore);
    kc.setSync(legacyService, label, legacyBefore);

    const result = await bindDetectAndResync({
      store,
      keychain: kc,
      readNativeCredential: async () => grant('native'),
    })(id, 'xai');

    assert.equal(result.resynced, false, result.reason);
    assert.equal(kc.getSync(shared.service, shared.account), sharedBefore);
    assert.equal(kc.getSync(legacyService, label), legacyBefore);
    store.close();
  });

  it('native-resync refuses a generic journal with more than one account and writes nothing', async () => {
    for (const provider of ['xai', 'kimi-coding'] as const) {
      const dir = mkdtempSync(join(tmpdir(), `qlb-resync-journal-multi-${provider}-`));
      temps.push(dir);
      const store = openStore(join(dir, 'qlb.db'));
      const kc = new MockKeychain();
      const id = ADAPTER_ACCOUNT_IDS[provider];
      const label = ADAPTER_ACCOUNT_LABELS[provider];
      const shared = sharedSingleGrantCoords(provider);
      const legacyService = qlbKeychainService(provider, id);
      const sharedBefore = JSON.stringify({ ...grant('shared'), generation: 0 });
      const legacyBefore = JSON.stringify({ ...grant('legacy'), generation: 0 });
      const journal = JSON.parse(singleGrantJournal(provider, shared)) as { accounts: unknown[] };
      journal.accounts.push(journal.accounts[0]);
      store.upsertAccount(id, provider, label);
      store.upsertMigration(`pi-${provider}`, 'QLB_OWNED', JSON.stringify(journal));
      kc.setSync(shared.service, shared.account, sharedBefore);
      kc.setSync(legacyService, label, legacyBefore);

      const result = await bindDetectAndResync({
        store,
        keychain: kc,
        readNativeCredential: async () => grant('native'),
      })(id, provider);

      assert.equal(result.resynced, false, `${provider}: ${result.reason}`);
      assert.equal(kc.getSync(shared.service, shared.account), sharedBefore, provider);
      assert.equal(kc.getSync(legacyService, label), legacyBefore, provider);
      store.close();
    }
  });
});

function journalInventory(
  rows: Array<{ id: string; provider: string; label: string }>,
): string {
  return JSON.stringify({
    qlbAccountIds: rows.map((row) => row.id),
    accounts: rows,
  });
}

describe('inspectOwnedNativeDrift (read-only)', () => {
  it('warns when copies differ and passes when they match, without writing', async () => {
    let writes = 0;
    const reports = await inspectOwnedNativeDrift({
      accounts: [
        { id: 'xai-default', provider: 'xai', label: 'Grok (xAI)' },
        { id: 'acct-a', provider: 'anthropic', label: 'a@example.com' },
        { id: 'claude-switch', provider: 'anthropic', label: 'claude@example.com' },
      ],
      migrations: [
        {
          store: 'pi-xai',
          state: 'QLB_OWNED',
          detail_json: journalInventory([
            { id: 'xai-default', provider: 'xai', label: 'Grok (xAI)' },
          ]),
        },
        {
          store: 'pi-pool',
          state: 'QLB_OWNED',
          detail_json: journalInventory([
            { id: 'acct-a', provider: 'anthropic', label: 'a@example.com' },
          ]),
        },
      ],
      readNativeCredential: async (provider) =>
        provider === 'xai' ? grant('native') : grant('same'),
      readOwnedCredential: async (provider) => {
        writes += 1;
        return provider === 'xai' ? grant('owned') : grant('same');
      },
    });
    const xai = reports.find((r) => r.accountId === 'xai-default');
    const anth = reports.find((r) => r.accountId === 'acct-a');
    assert.equal(xai?.level, 'WARN');
    assert.equal(xai?.matches, false);
    assert.equal(anth?.level, 'PASS');
    assert.equal(anth?.matches, true);
    assert.equal(reports.some((report) => report.accountId === 'claude-switch'), false);
    assert.equal(writes, 2);
  });

  it('reports a missing owned copy as not found and an unreadable copy as unreadable', async () => {
    const secret = 'owned-secret-value';
    const reads: string[] = [];
    const reports = await inspectOwnedNativeDrift({
      accounts: [
        { id: 'pool-ok', provider: 'anthropic', label: 'ok@example.com' },
        { id: 'pool-missing', provider: 'anthropic', label: 'missing@example.com' },
        { id: 'pool-unreadable', provider: 'anthropic', label: 'bad@example.com' },
        { id: 'pool-absent-error', provider: 'anthropic', label: 'gone@example.com' },
        { id: 'claude-switch', provider: 'anthropic', label: 'claude@example.com' },
        { id: 'imported-leftover', provider: 'anthropic', label: 'old-import@example.com' },
      ],
      migrations: [{
        store: 'pi-pool',
        state: 'QLB_OWNED',
        detail_json: journalInventory([
          { id: 'pool-ok', provider: 'anthropic', label: 'ok@example.com' },
          { id: 'pool-missing', provider: 'anthropic', label: 'missing@example.com' },
          { id: 'pool-unreadable', provider: 'anthropic', label: 'bad@example.com' },
          { id: 'pool-absent-error', provider: 'anthropic', label: 'gone@example.com' },
        ]),
      }],
      readNativeCredential: async () => grant(secret),
      readOwnedCredential: async (_provider, accountId) => {
        reads.push(accountId);
        if (accountId === 'pool-ok') return grant(secret);
        if (accountId === 'pool-missing') return null;
        if (accountId === 'pool-absent-error') {
          throw new Error('keychain get failed for service=qlb:anthropic:pool-absent-error account=gone@example.com: item not found');
        }
        throw new Error('keychain get failed: interaction not allowed');
      },
    });

    const byId = new Map(reports.map((report) => [report.accountId, report]));
    assert.deepEqual(reads, ['pool-ok', 'pool-missing', 'pool-unreadable', 'pool-absent-error']);
    assert.equal(byId.get('pool-ok')?.level, 'PASS');
    assert.equal(byId.get('pool-ok')?.matches, true);
    assert.equal(byId.get('pool-missing')?.level, 'WARN');
    assert.match(byId.get('pool-missing')?.message ?? '', /QLB Keychain copy not found/);
    assert.doesNotMatch(byId.get('pool-missing')?.message ?? '', /unreadable/);
    assert.equal(byId.get('pool-unreadable')?.level, 'WARN');
    assert.match(byId.get('pool-unreadable')?.message ?? '', /QLB Keychain copy unreadable/);
    assert.doesNotMatch(byId.get('pool-unreadable')?.message ?? '', /not found/);
    assert.match(byId.get('pool-absent-error')?.message ?? '', /QLB Keychain copy not found/);
    assert.equal(byId.has('claude-switch'), false);
    assert.equal(byId.has('imported-leftover'), false);
    assert.equal(JSON.stringify(reports).includes(secret), false);
  });

  it('does not scan provider rows when the owned journal inventory cannot be trusted', async () => {
    const cases = [
      '{}',
      JSON.stringify({
        qlbAccountIds: ['pool-ok'],
        accounts: [{ id: 'claude-switch', provider: 'anthropic', label: 'claude@example.com' }],
      }),
    ];
    for (const detail of cases) {
      let reads = 0;
      const reports = await inspectOwnedNativeDrift({
        accounts: [
          { id: 'pool-ok', provider: 'anthropic', label: 'ok@example.com' },
          { id: 'claude-switch', provider: 'anthropic', label: 'claude@example.com' },
        ],
        migrations: [{ store: 'pi-pool', state: 'QLB_OWNED', detail_json: detail }],
        readNativeCredential: async () => {
          reads += 1;
          return grant('native');
        },
        readOwnedCredential: async () => {
          reads += 1;
          return grant('native');
        },
      });
      assert.deepEqual(reports, [], detail);
      assert.equal(reads, 0, detail);
    }
  });
});

describe('openai-codex JWT credential parsing', () => {
  it('reads a tokens.access_token Keychain payload without reporting unreadable', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWNvZGV4LTEifQ.sig';
    const payload = JSON.stringify({
      tokens: {
        access_token: jwt,
        refresh_token: 'rt-codex',
        id_token: jwt,
        account_id: 'acct-codex-1',
      },
    });
    const parsed = parseResyncCredential(payload);
    assert.equal(parsed.access, jwt);
    assert.ok(!('type' in parsed && (parsed as { type?: string }).type === 'api-key'));
  });

  it('doctor native-sync compares an openai-codex JWT credential stored under accountId not email label', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-codex-jwt-'));
    temps.push(home);
    const cfg = defaultConfig(home);
    const accountId = 'acct-codex-1';
    const emailLabel = 'codex-user@example.com';
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWNvZGV4LTEifQ.sig';
    const store = openStore(cfg.dbPath);
    store.upsertAccount(accountId, 'openai-codex', emailLabel);
    store.upsertMigration('pi-openai-codex', 'QLB_OWNED', journalInventory([
      { id: accountId, provider: 'openai-codex', label: emailLabel },
    ]));
    store.close();

    const kc = new MockKeychain();
    const cred = JSON.stringify({
      tokens: {
        access_token: jwt,
        refresh_token: 'rt-codex',
        id_token: jwt,
        account_id: accountId,
      },
    });
    kc.setSync(qlbKeychainService('openai-codex', accountId), accountId, cred);

    const report = await doctorQlb(cfg, {
      command: () => 'ok',
      hostCommand: () => '',
      keychain: kc,
      readNativeCredential: async () => parseResyncCredential(cred),
    });
    const check = report.checks.find((c) => c.name === `native-sync:${accountId}`);
    assert.ok(check, JSON.stringify(report.checks));
    assert.notEqual(check.level, 'WARN');
    assert.equal(check.level, 'PASS');
    const detail = check.detail as { provider: string; matches?: boolean };
    assert.equal(detail.matches, true);
    assert.doesNotMatch(JSON.stringify(check), /unreadable/);
  });
});

describe('qlb doctor native-sync checks', () => {
  it('T-KC9 doctor native-sync compares the Keychain item the generic journal records', async () => {
    for (const provider of ['xai', 'kimi-coding'] as const) {
      const home = mkdtempSync(join(tmpdir(), `qlb-doctor-journal-${provider}-`));
      temps.push(home);
      const cfg = defaultConfig(home);
      const id = ADAPTER_ACCOUNT_IDS[provider];
      const label = ADAPTER_ACCOUNT_LABELS[provider];
      const shared = sharedSingleGrantCoords(provider);
      const store = openStore(cfg.dbPath);
      store.upsertAccount(id, provider, label);
      store.upsertMigration('pi-' + provider, 'QLB_OWNED', singleGrantJournal(provider, shared));
      store.close();

      const kc = new MockKeychain();
      kc.setSync(shared.service, shared.account, JSON.stringify(grant('shared-copy')));
      const legacy = { service: qlbKeychainService(provider, id), account: label };
      kc.setSync(legacy.service, legacy.account, JSON.stringify(grant('legacy-decoy')));
      const getSync = kc.getSync.bind(kc);
      const reads: Array<{ service: string; account: string }> = [];
      kc.getSync = ((service: string, account: string) => {
        reads.push({ service, account });
        return getSync(service, account);
      }) as typeof kc.getSync;

      const report = await doctorQlb(cfg, {
        command: () => 'ok',
        hostCommand: () => '',
        keychain: kc,
        readNativeCredential: async () => grant('shared-copy'),
      });
      const check = report.checks.find((row) => row.name === `native-sync:${id}`);
      assert.ok(check, JSON.stringify(report.checks));
      assert.equal(check.level, 'PASS');
      assert.deepEqual(reads, [shared]);

      const invalidHome = mkdtempSync(join(tmpdir(), `qlb-doctor-journal-invalid-${provider}-`));
      temps.push(invalidHome);
      const invalidCfg = defaultConfig(invalidHome);
      const invalidStore = openStore(invalidCfg.dbPath);
      invalidStore.upsertAccount(id, provider, label);
      invalidStore.upsertMigration(
        'pi-' + provider,
        'QLB_OWNED',
        singleGrantJournal(provider, { ...shared, extra: true }),
      );
      invalidStore.close();

      const invalidReads: Array<{ service: string; account: string }> = [];
      const invalidKc = new MockKeychain();
      const invalidGetSync = invalidKc.getSync.bind(invalidKc);
      invalidKc.getSync = ((service: string, account: string) => {
        invalidReads.push({ service, account });
        return invalidGetSync(service, account);
      }) as typeof invalidKc.getSync;
      const invalidReport = await doctorQlb(invalidCfg, {
        command: () => 'ok',
        hostCommand: () => '',
        keychain: invalidKc,
        readNativeCredential: async () => grant('shared-copy'),
      });
      const invalidCheck = invalidReport.checks.find((row) => row.name === `native-sync:${id}`);
      assert.ok(invalidCheck, JSON.stringify(invalidReport.checks));
      assert.equal(invalidCheck.level, 'WARN');
      assert.match(invalidCheck.message, /QLB Keychain copy unreadable/);
      assert.deepEqual(invalidReads, []);
    }
  });

  it('doctor native-sync refuses a generic journal with more than one account', async () => {
    for (const provider of ['xai', 'kimi-coding'] as const) {
      const home = mkdtempSync(join(tmpdir(), `qlb-doctor-journal-multi-${provider}-`));
      temps.push(home);
      const cfg = defaultConfig(home);
      const id = ADAPTER_ACCOUNT_IDS[provider];
      const label = ADAPTER_ACCOUNT_LABELS[provider];
      const shared = sharedSingleGrantCoords(provider);
      const journal = JSON.parse(singleGrantJournal(provider, shared)) as { accounts: unknown[] };
      journal.accounts.push(journal.accounts[0]);
      const store = openStore(cfg.dbPath);
      store.upsertAccount(id, provider, label);
      store.upsertMigration('pi-' + provider, 'QLB_OWNED', JSON.stringify(journal));
      store.close();

      const kc = new MockKeychain();
      kc.setSync(shared.service, shared.account, JSON.stringify(grant('shared-copy')));
      const getSync = kc.getSync.bind(kc);
      const reads: Array<{ service: string; account: string }> = [];
      kc.getSync = ((service: string, account: string) => {
        reads.push({ service, account });
        return getSync(service, account);
      }) as typeof kc.getSync;

      const report = await doctorQlb(cfg, {
        command: () => 'ok',
        hostCommand: () => '',
        keychain: kc,
        readNativeCredential: async () => grant('shared-copy'),
      });
      const check = report.checks.find((row) => row.name === `native-sync:${id}`);
      assert.ok(check, JSON.stringify(report.checks));
      assert.equal(check.level, 'WARN');
      assert.match(check.message, /QLB Keychain copy unreadable/);
      assert.deepEqual(reads, []);
    }
  });

  it('reports drift for a QLB_OWNED account without writing Keychain', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-resync-'));
    temps.push(home);
    const cfg = defaultConfig(home);
    const store = openStore(cfg.dbPath);
    store.upsertAccount('xai-default', 'xai', 'Grok (xAI)');
    store.upsertMigration('pi-xai', 'QLB_OWNED', singleGrantJournal('xai'));
    store.close();
    const kc = new MockKeychain();
    kc.setSync(
      qlbKeychainService('xai', 'xai-default'),
      'Grok (xAI)',
      JSON.stringify(grant('qlb-copy')),
    );
    const report = await doctorQlb(cfg, {
      command: () => 'ok',
      hostCommand: () => '',
      keychain: kc,
      readNativeCredential: async () => grant('native-copy'),
    });
    const check = report.checks.find((c) => c.name === 'native-sync:xai-default');
    assert.ok(check);
    assert.equal(check.level, 'WARN');
    assert.match(check.message, /DIFFERS from native/);
    const still = parseResyncCredential(
      kc.getSync(qlbKeychainService('xai', 'xai-default'), 'Grok (xAI)'),
    );
    assert.equal(still.access, 'qlb-copy');
  });

  it('checks pi-pool members only and does not treat a Claude Code qlb item as the migration copy', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-pool-members-'));
    temps.push(home);
    const cfg = defaultConfig(home);
    const owned = [
      { id: 'pool-label', label: 'pool-label@example.com', status: 'validated' },
      { id: 'pool-id', label: 'pool-id@example.com', status: 'validated' },
      { id: 'pool-missing', label: 'pool-missing@example.com', status: 'imported-unvalidated' },
      { id: 'pool-unreadable', label: 'pool-unreadable@example.com', status: 'validated' },
      { id: 'pool-drift', label: 'pool-drift@example.com', status: 'validated' },
      { id: 'pool-qlb-only', label: 'pool-qlb-only@example.com', status: 'validated' },
    ] as const;
    const outsiders = [
      { id: 'claude-switch', label: 'claude-switch@example.com', status: 'active' },
      { id: 'imported-leftover', label: 'imported-leftover@example.com', status: 'imported-unvalidated' },
      { id: 'older-anthropic', label: 'older-anthropic@example.com', status: 'active' },
    ] as const;
    const match = 'native-match-token';
    const ownedDrift = 'owned-drift-token';
    const nativeDrift = 'native-drift-token';
    const claudeSlot = 'claude-slot-token';
    const qlbOnly = 'qlb-only-token';
    const store = openStore(cfg.dbPath);
    for (const account of owned) store.upsertAccount(account.id, 'anthropic', account.label, account.status);
    for (const account of outsiders) store.upsertAccount(account.id, 'anthropic', account.label, account.status);
    store.upsertAccount('xai-default', 'xai', 'Grok (xAI)');
    store.upsertMigration('pi-pool', 'QLB_OWNED', journalInventory(
      owned.map((account) => ({ id: account.id, provider: 'anthropic', label: account.label })),
    ));
    store.close();

    const kc = new MockKeychain();
    const driftCopy = JSON.stringify(grant(ownedDrift));
    kc.setSync(qlbKeychainService('anthropic', 'pool-label'), 'pool-label@example.com', JSON.stringify(grant(match)));
    kc.setSync(qlbKeychainService('anthropic', 'pool-id'), 'pool-id', JSON.stringify(grant(match)));
    kc.setSync(qlbKeychainService('anthropic', 'pool-drift'), 'pool-drift@example.com', driftCopy);
    kc.setSync(qlbKeychainService('anthropic', 'pool-qlb-only'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(grant(qlbOnly)));
    kc.setSync(qlbKeychainService('anthropic', 'claude-switch'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(grant(claudeSlot)));
    const getSync = kc.getSync.bind(kc);
    const setSync = kc.setSync.bind(kc);
    const reads: Array<{ service: string; account: string }> = [];
    let writes = 0;
    kc.getSync = ((service: string, account: string) => {
      reads.push({ service, account });
      if (service === qlbKeychainService('anthropic', 'pool-unreadable')) {
        throw new Error(`keychain get failed for service=${service} account=${account}: interaction not allowed`);
      }
      return getSync(service, account);
    }) as typeof kc.getSync;
    kc.setSync = ((service: string, account: string, value: string) => {
      writes += 1;
      setSync(service, account, value);
    }) as typeof kc.setSync;

    const nativeReads: string[] = [];
    const report = await doctorQlb(cfg, {
      command: () => 'ok',
      hostCommand: () => '',
      keychain: kc,
      readNativeCredential: async (_provider, accountId) => {
        nativeReads.push(accountId);
        return grant(accountId === 'pool-drift' ? nativeDrift : match);
      },
    });

    const nativeSync = report.checks.filter((check) => check.name.startsWith('native-sync:'));
    const byName = new Map(nativeSync.map((check) => [check.name, check]));
    assert.deepEqual(
      nativeSync.map((check) => check.name).sort(),
      owned.map((account) => `native-sync:${account.id}`).sort(),
    );
    assert.equal(byName.get('native-sync:pool-label')?.level, 'PASS');
    assert.equal((byName.get('native-sync:pool-label')?.detail as { matches?: boolean }).matches, true);
    assert.equal(byName.get('native-sync:pool-id')?.level, 'PASS');
    assert.equal(byName.get('native-sync:pool-drift')?.level, 'WARN');
    assert.match(byName.get('native-sync:pool-drift')?.message ?? '', /DIFFERS from native/);
    assert.equal(byName.get('native-sync:pool-missing')?.level, 'WARN');
    assert.match(byName.get('native-sync:pool-missing')?.message ?? '', /QLB Keychain copy not found/);
    assert.doesNotMatch(byName.get('native-sync:pool-missing')?.message ?? '', /unreadable/);
    assert.equal(byName.get('native-sync:pool-unreadable')?.level, 'WARN');
    assert.match(byName.get('native-sync:pool-unreadable')?.message ?? '', /QLB Keychain copy unreadable/);
    assert.doesNotMatch(byName.get('native-sync:pool-unreadable')?.message ?? '', /not found/);
    assert.equal(byName.get('native-sync:pool-qlb-only')?.level, 'WARN');
    assert.match(byName.get('native-sync:pool-qlb-only')?.message ?? '', /QLB Keychain copy not found/);
    for (const account of outsiders) {
      assert.equal(byName.has(`native-sync:${account.id}`), false, account.id);
    }
    assert.equal(byName.has('native-sync:xai-default'), false);
    assert.deepEqual([...nativeReads].sort(), owned.map((account) => account.id).sort());
    assert.deepEqual(
      reads.filter((read) => read.service === qlbKeychainService('anthropic', 'pool-label')).map((read) => read.account),
      ['pool-label@example.com'],
    );
    assert.deepEqual(
      reads.filter((read) => read.service === qlbKeychainService('anthropic', 'pool-id')).map((read) => read.account),
      ['pool-id@example.com', 'pool-id'],
    );
    assert.deepEqual(
      reads.filter((read) => read.service === qlbKeychainService('anthropic', 'pool-qlb-only')).map((read) => read.account),
      ['pool-qlb-only@example.com', 'pool-qlb-only'],
    );
    assert.deepEqual(
      reads.filter((read) => read.service === qlbKeychainService('anthropic', 'pool-missing')).map((read) => read.account),
      ['pool-missing@example.com', 'pool-missing'],
    );
    assert.deepEqual(
      reads.filter((read) => read.service === qlbKeychainService('anthropic', 'pool-unreadable')).map((read) => read.account),
      ['pool-unreadable@example.com'],
    );
    for (const account of outsiders) {
      assert.equal(reads.some((read) => read.service === qlbKeychainService('anthropic', account.id)), false, account.id);
    }
    assert.equal(reads.some((read) => read.account === QLB_KEYCHAIN_ACCOUNT), false);
    assert.equal(writes, 0);
    const serialized = JSON.stringify(nativeSync);
    for (const secret of [match, ownedDrift, nativeDrift, claudeSlot, qlbOnly]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    assert.equal(
      getSync(qlbKeychainService('anthropic', 'pool-drift'), 'pool-drift@example.com'),
      driftCopy,
    );
  });
});

describe('proxy retry-once wiring on upstream 401', () => {
  async function listenMock(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<{ server: http.Server; url: string }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${addr.port}` };
  }

  async function post(
    port: number,
    token: string,
  ): Promise<{ status: number; json: unknown }> {
    const payload = Buffer.from(JSON.stringify({ model: 'claude-sonnet-5--qlb-high', messages: [] }));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/v1/messages',
          method: 'POST',
          headers: {
            host: `127.0.0.1:${port}`,
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'content-length': payload.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: unknown = text;
            try {
              json = JSON.parse(text);
            } catch {
              // keep
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it('retries the same request once after a resync, and does not resync on the second 401', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-proxy-resync-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    store.upsertAccount('acct-a', 'anthropic', 'acct-a');
    for (const bucket of ['5h', '7d'] as const) {
      store.upsertSnapshot('acct-a', bucket, {
        usedPct: 10,
        source: 'provider-poll',
        confidence: 'authoritative',
        fetchedAt: Date.now(),
      });
    }
    setPolicy(store, {
      harness: 'claude-code',
      virtualModel: 'claude-sonnet-5--qlb-high',
      realModel: 'claude-sonnet-5',
      effort: 'high',
    });

    const seen: string[] = [];
    const mock = await listenMock((req, res) => {
      const auth = String(req.headers.authorization ?? '');
      seen.push(auth);
      req.resume();
      req.on('end', () => {
        if (auth === 'Bearer new-token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'OAuth access token has been revoked' }));
        }
      });
    });

    let cred = 'old-token';
    let resyncCalls = 0;
    const proxy = new LoopbackProxy({
      site: OPEN_PORT_SITE,
      store,
      infoPath: join(dir, 'proxy.json'),
      idleTimeoutMs: 60_000,
      getCredentialForAccount: async () => cred,
      resyncFromNative: async () => {
        resyncCalls += 1;
        cred = 'new-token';
        return { resynced: true, reason: 'native credential differed' };
      },
      upstreams: { anthropicBase: mock.url, codexBase: mock.url },
    });
    await proxy.start();
    try {
      const r = await post(proxy.proxyInfo.port, proxy.proxyInfo.token);
      assert.equal(r.status, 200);
      assert.deepEqual(seen, ['Bearer old-token', 'Bearer new-token']);
      assert.equal(resyncCalls, 1);
      const modes = store.listDecisions().map((d) => d.mode);
      assert.ok(modes.includes('native_resync'));
      assert.ok(modes.includes('proxy'));
      const resyncRow = store.listDecisions().find((d) => d.mode === 'native_resync');
      assert.ok(resyncRow);
      const snap = JSON.parse(resyncRow.snapshot_json) as { kind: string; resynced: boolean };
      assert.equal(snap.kind, 'native_resync');
      assert.equal(snap.resynced, true);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('records genuine revocation (resynced: false) and does not retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-proxy-revoke-'));
    temps.push(dir);
    const store = openStore(join(dir, 'qlb.db'));
    store.upsertAccount('acct-a', 'anthropic', 'acct-a');
    for (const bucket of ['5h', '7d'] as const) {
      store.upsertSnapshot('acct-a', bucket, {
        usedPct: 10,
        source: 'provider-poll',
        confidence: 'authoritative',
        fetchedAt: Date.now(),
      });
    }
    setPolicy(store, {
      harness: 'claude-code',
      virtualModel: 'claude-sonnet-5--qlb-high',
      realModel: 'claude-sonnet-5',
      effort: 'high',
    });
    let hits = 0;
    let resyncCalls = 0;
    const mock = await listenMock((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'revoked' }));
      });
    });
    const proxy = new LoopbackProxy({
      site: OPEN_PORT_SITE,
      store,
      infoPath: join(dir, 'proxy.json'),
      idleTimeoutMs: 60_000,
      getCredentialForAccount: async () => 'same-token',
      resyncFromNative: async () => {
        resyncCalls += 1;
        return {
          resynced: false,
          reason: 'native credential identical to QLB copy (genuine revocation; re-auth required)',
        };
      },
      upstreams: { anthropicBase: mock.url, codexBase: mock.url },
    });
    await proxy.start();
    try {
      const r = await post(proxy.proxyInfo.port, proxy.proxyInfo.token);
      assert.equal(r.status, 401);
      assert.equal(hits, 1);
      assert.equal(resyncCalls, 1);
      const resyncRow = store.listDecisions().find((d) => d.mode === 'native_resync');
      assert.ok(resyncRow);
      const snap = JSON.parse(resyncRow.snapshot_json) as { resynced: boolean; kind: string };
      assert.equal(snap.kind, 'native_resync');
      assert.equal(snap.resynced, false);
      assert.match(resyncRow.reason, /genuine revocation/);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });
});

describe('auth-failure classifiers', () => {
  it('detects 401 HTTP status and revoked-token stream text, not generic 400s', () => {
    assert.equal(isAuthHttpStatus(401), true);
    assert.equal(isAuthHttpStatus(403), false);
    assert.equal(isAuthHttpStatus(200), false);
    assert.equal(isAuthFailureText('401 OAuth access token has been revoked'), true);
    assert.equal(isAuthFailureText('invalid_grant'), true);
    assert.equal(
      isAuthFailureText(
        '400 {"type":"error","error":{"message":"Third-party apps now draw from your extra usage"}}',
      ),
      false,
    );
  });
});


describe('an unreadable native store is not an absent one', () => {
  const secret = 'native-secret-access';

  async function withFixture<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-native-unreadable-'));
    temps.push(dir);
    process.env.QLB_TEST_NATIVE_READER_ROOT = dir;
    try {
      return await run(dir);
    } finally {
      delete process.env.QLB_TEST_NATIVE_READER_ROOT;
    }
  }

  it('reads a missing pool file, auth.json and OpenRouter item as absent', async () => {
    await withFixture(async (dir) => {
      const read = createNativeCredentialReader({
        poolFilePath: join(dir, 'pool.json'),
        authJsonPath: join(dir, 'auth.json'),
        readOpenRouterKey: () => {
          throw new NativeOpenRouterKeyNotFoundError('pi-openrouter');
        },
      });
      assert.equal(await read('anthropic', 'acct-a'), null);
      assert.equal(await read('xai', ADAPTER_ACCOUNT_IDS.xai), null);
      assert.equal(await read('openrouter', ADAPTER_ACCOUNT_IDS.openrouter), null);

      const loggedOut = join(dir, 'logged-out-auth.json');
      writeFileSync(loggedOut, JSON.stringify({ 'kimi-coding': { type: 'oauth', access: 'kimi-a', refresh: 'kimi-r', expires: 9 } }));
      const emptyPool = join(dir, 'empty-pool.json');
      writeFileSync(emptyPool, JSON.stringify({ version: 1, accounts: [] }));
      const readLoggedOut = createNativeCredentialReader({ poolFilePath: emptyPool, authJsonPath: loggedOut });
      assert.equal(await readLoggedOut('xai', ADAPTER_ACCOUNT_IDS.xai), null);
      assert.equal(await readLoggedOut('anthropic', 'acct-a'), null);
    });
  });

  it('rejects an unreadable or malformed store with its code and no file contents', async () => {
    await withFixture(async (dir) => {
      const poolDir = join(dir, 'pool-dir');
      mkdirSync(poolDir);
      const malformedPool = join(dir, 'malformed-pool.json');
      writeFileSync(malformedPool, `{"accounts":[{"id":"acct-a","credentials":{"access":"${secret}"`);
      const authDir = join(dir, 'auth-dir');
      mkdirSync(authDir);
      const malformedAuth = join(dir, 'malformed-auth.json');
      writeFileSync(malformedAuth, `{"xai":{"access":"${secret}"`);
      const denied = () => {
        throw Object.assign(new Error('security: user interaction is not allowed'), { status: 36 });
      };
      for (const [provider, accountId, poolFilePath, authJsonPath, code] of [
        ['anthropic', 'acct-a', poolDir, authDir, 'EISDIR'],
        ['anthropic', 'acct-a', malformedPool, authDir, 'malformed'],
        ['xai', ADAPTER_ACCOUNT_IDS.xai, poolDir, authDir, 'EISDIR'],
        ['xai', ADAPTER_ACCOUNT_IDS.xai, poolDir, malformedAuth, 'malformed'],
        ['openrouter', ADAPTER_ACCOUNT_IDS.openrouter, poolDir, authDir, 'keychain'],
      ] as const) {
        const read = createNativeCredentialReader({ poolFilePath, authJsonPath, readOpenRouterKey: denied });
        await assert.rejects(read(provider, accountId), (error: Error) => {
          assert.equal(error.message, `native store unreadable: ${code}`);
          return true;
        }, `${provider} ${code}`);
      }
    });
  });

  it('warns that an unreadable Anthropic pool is unreadable instead of passing it as not present', async () => {
    await withFixture(async (dir) => {
      const pool = join(dir, 'pool.json');
      writeFileSync(pool, `{"accounts":[{"id":"acct-a","credentials":{"access":"${secret}"`);
      const accounts = [{ id: 'acct-a', provider: 'anthropic', label: 'a@example.com' }];
      const drift = (poolFilePath: string) => inspectOwnedNativeDrift({
        accounts,
        migrations: [{ store: 'pi-pool', state: 'QLB_OWNED', detail_json: journalInventory(accounts) }],
        readNativeCredential: createNativeCredentialReader({ poolFilePath, authJsonPath: join(dir, 'auth.json') }),
        readOwnedCredential: async () => grant('owned'),
      });

      const [unreadable] = await drift(pool);
      assert.equal(unreadable?.level, 'WARN');
      assert.equal(unreadable?.message, 'QLB_OWNED account acct-a (anthropic): native store unreadable: malformed');
      assert.equal(JSON.stringify(unreadable).includes(secret), false);

      const [absent] = await drift(join(dir, 'missing.json'));
      assert.equal(absent?.level, 'PASS');
      assert.match(absent?.message ?? '', /native store not present/);
    });
  });

  it('reads a pool entry with broken credentials as unreadable, not absent', async () => {
    await withFixture(async (dir) => {
      const good = { id: 'acct-b', credentials: { type: 'oauth', access: 'good-access', refresh: 'good-refresh', expires: 9 } };
      const brokenEntries: Array<[string, unknown]> = [
        ['no credentials', { id: 'acct-a' }],
        ['numeric access', { id: 'acct-a', credentials: { access: 7, refresh: secret } }],
        ['numeric refresh', { id: 'acct-a', credentials: { access: secret, refresh: 7 } }],
        ['null entry', null],
      ];
      for (const [shape, broken] of brokenEntries) {
        const pool = join(dir, 'pool.json');
        writeFileSync(pool, JSON.stringify({ accounts: [broken, good] }));
        const read = createNativeCredentialReader({ poolFilePath: pool, authJsonPath: join(dir, 'auth.json') });

        const accounts = [
          { id: 'acct-a', provider: 'anthropic', label: 'a@example.com' },
          { id: 'acct-b', provider: 'anthropic', label: 'b@example.com' },
        ];
        const reports = await inspectOwnedNativeDrift({
          accounts,
          migrations: [{ store: 'pi-pool', state: 'QLB_OWNED', detail_json: journalInventory(accounts) }],
          readNativeCredential: read,
          readOwnedCredential: async (_provider, accountId) => grant(accountId === 'acct-b' ? 'good-access' : 'owned'),
        });
        const brokenRow = reports.find((report) => report.accountId === 'acct-a');
        assert.equal(brokenRow?.level, 'WARN', shape);
        assert.equal(brokenRow?.message, 'QLB_OWNED account acct-a (anthropic): native store unreadable: pool-entry-unreadable', shape);
        assert.equal(reports.find((report) => report.accountId === 'acct-b')?.matches, true, shape);
        assert.equal(JSON.stringify(reports).includes(secret), false, shape);

        assert.equal(accessOfGrant(await read('anthropic', 'acct-b')), 'good-access', shape);
        await assert.rejects(read('anthropic', 'acct-z'), /native store unreadable: pool-entry-unreadable/, shape);

        let writes = 0;
        const resync = await detectAndResyncFromNative('anthropic', 'acct-a', {
          keychain: new MockKeychain(),
          readNativeCredential: () => read('anthropic', 'acct-a'),
          readOwnedCredential: async () => grant('owned'),
          writeOwnedCredential: async () => {
            writes += 1;
          },
        });
        assert.equal(resync.resynced, false, shape);
        assert.equal(writes, 0, shape);
        assert.match(resync.reason, /native credential unreadable for anthropic\/acct-a: native store unreadable: pool-entry-unreadable/, shape);
        assert.equal(resync.reason.includes(secret), false, shape);
      }
    });
  });
});

function accessOfGrant(credential: ResyncCredential | null): string | undefined {
  return credential && 'access' in credential ? credential.access : undefined;
}
