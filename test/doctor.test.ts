import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { CONFIG_ENV_VARS, defaultConfig } from '../src/config';
import { createCommandRunner, doctorQlb, inspectHelperSigning, inspectProviders, registeredDoctorChecks, verifyHelperIdentity } from '../src/diagnostics';
import { discoverChecks } from '../src/registry';
import { MACOS_SECURITY_BIN, MACOS_SECURITY_TIMEOUT_MS, MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { listStashes, recordStash } from '../src/unclaimed-index';
import { persistStash } from '../src/single-stash';
import { validatedAdvisoryMessage } from '../src/migration-health';
import { openStore } from '../src/store';
import { listHealthLog } from '../src/health-log';
import { KeychainClientDisabledInTests, KeychainClientNotStarted, KeychainRequestStillWaiting } from '../src/keychain-client';

async function doctorReport(
  home: string,
  seed: (store: ReturnType<typeof openStore>) => void,
) {
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  seed(store);
  store.close();
  return doctorQlb(config, {
    command: (_command, args) => args[0] === 'list-keychains' ? 'ok' : '',
    hostCommand: () => '',
  });
}

function setClaudeLifecycle(dbPath: string, state: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO lifecycle (state, began_at) VALUES (?, ?)').run(state, 1);
  } finally {
    db.close();
  }
}

function addClaudeSlot(dbPath: string, accountId = 'account'): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO claude_slots (account_id, slot_num, config_json, fingerprint, added_at)
      VALUES (?, 1, '{}', 'fixture', 1)`).run(accountId);
  } finally {
    db.close();
  }
}

async function withTestQlbHome<T>(home: string, operation: () => Promise<T>): Promise<T> {
  const previousTestMode = process.env.QLB_TEST_MODE;
  const previousQlbHome = process.env.QLB_HOME;
  process.env.QLB_TEST_MODE = '1';
  process.env.QLB_HOME = home;
  try {
    return await operation();
  } finally {
    if (previousTestMode === undefined) delete process.env.QLB_TEST_MODE;
    else process.env.QLB_TEST_MODE = previousTestMode;
    if (previousQlbHome === undefined) delete process.env.QLB_HOME;
    else process.env.QLB_HOME = previousQlbHome;
  }
}

describe('qlb doctor', () => {
  it('WARNs for each Linux libsecret stash reservation whose body is operationally unreadable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-libsecret-stash-'));
    const stashRoot = join(home, '.qlb', 'unclaimed');
    const unreadableId = 'linux-operational';
    const readableId = 'body-readable';
    const fallbackReadableId = 'fallback-readable';
    const fallbackMalformedId = 'fallback-malformed';
    const credentialText = 'fixture-credential-must-not-appear';
    class LinuxLibsecretFake extends MockKeychain {
      override getSync(service: string, account: string): string {
        if (service === qlbKeychainService('xai', `unclaimed:${unreadableId}`) ||
          service === qlbKeychainService('xai', `unclaimed:${fallbackReadableId}`) ||
          service === qlbKeychainService('xai', `unclaimed:${fallbackMalformedId}`)) {
          throw new Error('secret-tool exit 1');
        }
        return super.getSync(service, account);
      }
    }
    const keychain = Object.assign(new LinuxLibsecretFake(), { kind: 'linux-libsecret' }) as unknown as KeychainBackend;
    try {
      await withTestQlbHome(home, async () => {
      await recordStash(stashRoot, {
        provider: 'xai', accountId: 'default', stashId: unreadableId, consumedFp: 'sha256:lineage', location: 'keychain', createdAt: 1,
      });
      await recordStash(stashRoot, {
        provider: 'xai', accountId: 'default', stashId: readableId, consumedFp: 'sha256:lineage', location: 'keychain', createdAt: 2,
      });
      await recordStash(stashRoot, {
        provider: 'xai', accountId: 'default', stashId: fallbackReadableId, consumedFp: 'sha256:lineage', location: 'file', createdAt: 3,
      });
      await recordStash(stashRoot, {
        provider: 'xai', accountId: 'default', stashId: fallbackMalformedId, consumedFp: 'sha256:lineage', location: 'file', createdAt: 4,
      });
      keychain.setSync(qlbKeychainService('xai', `unclaimed:${readableId}`), QLB_KEYCHAIN_ACCOUNT, JSON.stringify({
        credential: { access: credentialText, refresh: credentialText }, consumedFp: 'sha256:lineage',
      }));
      mkdirSync(join(stashRoot, 'xai'), { recursive: true });
      writeFileSync(join(stashRoot, 'xai', `${fallbackReadableId}.json`), JSON.stringify({
        credential: { access: credentialText, refresh: credentialText }, consumedFp: 'sha256:lineage',
      }));
      writeFileSync(join(stashRoot, 'xai', `${fallbackMalformedId}.json`), '{');

      const report = await doctorQlb(defaultConfig(home), {
        command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', keychain,
      });
      const warning = report.checks.find((check) => check.name.includes(unreadableId));
      assert.equal(warning?.level, 'WARN');
      assert.match(warning?.message ?? '', /xai/);
      assert.match(warning?.message ?? '', new RegExp(unreadableId));
      assert.match(warning?.message ?? '', /unlock your login keyring \(GNOME Keyring \/ KWallet\), then run qlb doctor again/);
      assert.equal(report.checks.some((check) => check.name.includes(readableId)), false);
      assert.equal(report.checks.some((check) => check.name.includes(fallbackReadableId)), false);
      assert.equal(report.checks.find((check) => check.name.includes(fallbackMalformedId))?.level, 'WARN');
      assert.doesNotMatch(JSON.stringify(report), new RegExp(credentialText));
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads the single-stash root when the doctor db path is overridden', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-libsecret-overridden-db-'));
    const stashRoot = join(home, '.qlb', 'unclaimed');
    class FallbackOnlyLibsecretFake extends MockKeychain {
      override getSync(service: string, account: string): string {
        if (service.includes(':unclaimed:')) throw new Error('secret-tool exit 1');
        return super.getSync(service, account);
      }

      override setSync(service: string, account: string, value: string): void {
        if (service.includes(':unclaimed:')) throw new Error('secret-tool exit 1');
        super.setSync(service, account, value);
      }
    }
    const keychain = Object.assign(new FallbackOnlyLibsecretFake(), { kind: 'linux-libsecret' }) as unknown as KeychainBackend;
    try {
      await withTestQlbHome(home, async () => {
        await persistStash('xai', { access: 'fixture-access', refresh: 'fixture-refresh' }, 'sha256:lineage', keychain, { home });
        const [entry] = await listStashes(stashRoot, 'xai', 'default');
        assert.ok(entry);
        writeFileSync(join(stashRoot, 'xai', `${entry.stashId}.json`), '{');
        const report = await doctorQlb({ ...defaultConfig(home), dbPath: join(home, 'overridden', 'qlb.sqlite') }, {
          command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', keychain,
        });
        assert.equal(report.checks.find((check) => check.name.includes(entry.stashId))?.level, 'WARN');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('WARNs when a successful Linux libsecret stash lookup returns a malformed record', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-libsecret-malformed-keychain-'));
    const stashRoot = join(home, '.qlb', 'unclaimed');
    const stashId = 'malformed-keychain-record';
    const keychain = Object.assign(new MockKeychain(), { kind: 'linux-libsecret' }) as unknown as KeychainBackend;
    try {
      await withTestQlbHome(home, async () => {
        await recordStash(stashRoot, {
          provider: 'xai', accountId: 'default', stashId, consumedFp: 'sha256:lineage', location: 'keychain', createdAt: 1,
        });
        keychain.setSync(qlbKeychainService('xai', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT, '{');
        const report = await doctorQlb(defaultConfig(home), {
          command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', keychain,
        });
        const warning = report.checks.find((check) => check.name.includes(stashId));
        assert.equal(warning?.level, 'WARN');
        assert.match(warning?.message ?? '', /xai/);
        assert.match(warning?.message ?? '', new RegExp(stashId));
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('WARNs when a Linux libsecret provider stash index cannot be read', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-libsecret-index-'));
    const stashRoot = join(home, '.qlb', 'unclaimed');
    const malformedIndexText = 'fixture-index-content-must-not-appear';
    const keychain = Object.assign(new MockKeychain(), { kind: 'linux-libsecret' }) as unknown as KeychainBackend;
    try {
      await withTestQlbHome(home, async () => {
      mkdirSync(join(stashRoot, 'index', 'xai'), { recursive: true });
      writeFileSync(join(stashRoot, 'index', 'xai', 'malformed.json'), malformedIndexText);

      const report = await doctorQlb(defaultConfig(home), {
        command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', keychain,
      });
      const warning = report.checks.find((check) => check.name === 'stash:libsecret:xai');
      assert.equal(warning?.level, 'WARN');
      assert.match(warning?.message ?? '', /stash index could not be read/);
      assert.match(warning?.message ?? '', /xai/);
      assert.doesNotMatch(JSON.stringify(report), new RegExp(malformedIndexText));
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('qlb doctor lists kept copies without reading their bytes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-kept-copies-'));
    const service = 'qlb:xai:kept:2026-10-30T12:00:00.000Z';
    class KeptListingKeychain extends MockKeychain {
      override getSync(candidate: string, account: string): string {
        if (candidate.includes(':kept:')) throw new Error('kept copy bytes must not be read');
        return super.getSync(candidate, account);
      }

      listServices(): string[] { return [service]; }
    }
    const report = await doctorQlb(defaultConfig(home), {
      command: () => 'ok', hostCommand: () => '', keychain: new KeptListingKeychain(),
    });
    const keychain = report.checks.find((check) => check.name === 'keychain');
    assert.equal(keychain?.level, 'PASS');
    assert.deepEqual(keychain?.detail, { keptCopies: [service] });
    assert.match(keychain?.message ?? '', new RegExp(service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'plain output names the copy');
  });

  it('qlb doctor kept-copy listing never lowers the keychain row off macOS', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-kept-copies-linux-'));
    // A non-test backend; enumeration here would fail and WARN if attempted.
    const keychain = Object.assign(new MockKeychain(), { kind: 'linux-file' }) as unknown as MockKeychain;
    const report = await doctorQlb(defaultConfig(home), {
      command: (_file, args) => { if (args.includes('dump-keychain')) throw new Error('enumeration attempted'); return 'ok'; },
      hostCommand: () => '', hostPlatform: 'linux', keychain,
    });
    const row = report.checks.find((check) => check.name === 'keychain');
    assert.doesNotMatch(row?.message ?? '', /kept-cop/);
    assert.equal(row?.detail, undefined);
  });

  it('qlb doctor lists kept copies through its injected command runner', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-kept-copies-command-'));
    const service = 'qlb:kimi-coding:kept:2026-10-30T12:00:00.000Z';
    const keychain = Object.assign(new MockKeychain(), { kind: 'macos-keychain' }) as unknown as MockKeychain;
    const report = await doctorQlb(defaultConfig(home), {
      command: (_file, args) => args.includes('dump-keychain') ? `    "svce"<blob>="${service}"\n` : 'ok',
      hostCommand: () => '', hostPlatform: 'darwin', keychain,
    });
    assert.deepEqual(report.checks.find((check) => check.name === 'keychain')?.detail, { keptCopies: [service] });
  });

  it('WARNs when kept-copy enumeration is unavailable without leaking dump output', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-kept-copies-unavailable-'));
    const dumpFragment = 'fixture-dump-content-must-not-leak';
    class UnavailableListingKeychain extends MockKeychain {
      listServices(): string[] { throw new Error(dumpFragment); }
    }
    const report = await doctorQlb(defaultConfig(home), {
      command: () => 'ok', hostCommand: () => '', keychain: new UnavailableListingKeychain(),
    });
    const keychain = report.checks.find((check) => check.name === 'keychain');
    assert.equal(keychain?.level, 'WARN');
    assert.match(keychain?.message ?? '', /kept-copy enumeration is unavailable/);
    assert.doesNotMatch(keychain?.message ?? '', new RegExp(dumpFragment));
  });

  it('passes SQLite integrity and WARNs for an in-flight MIRRORED migration', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-test-'));
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('pi-pool', 'MIRRORED', JSON.stringify({ qlbAccountIds: ['acct-a'] }));
    });
    assert.equal(report.checks.find((check) => check.name === 'sqlite')?.level, 'PASS');
    const migration = report.checks.find((check) => check.name === 'migrations');
    assert.equal(migration?.level, 'WARN');
    assert.match(migration?.message ?? '', /pi-pool=MIRRORED/);
    // overall can be FAIL when unrelated hermes/pi machine checks fail; this case only asserts sqlite + migrations.
  });

  it('T-DOC-1: VALIDATED is advisory WARN, not complete/terminal/rolled-back', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-validated-'));
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('pi-pool', 'VALIDATED', JSON.stringify({
        qlbAccountIds: ['acct-a'],
        rolledBackFrom: 'post-commit',
        ownerFilePath: join(home, '.pi', 'agent', 'qlb-owner.json'),
      }));
    });
    const migration = report.checks.find((check) => check.name === 'migrations');
    assert.equal(migration?.level, 'WARN');
    const expected = validatedAdvisoryMessage('pi-pool', 1);
    assert.match(migration?.message ?? '', new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(migration?.message ?? '', /terminal/i);
    assert.match(migration?.message ?? '', /not distinguished/);
  });

  it('WARNs for pre-switch VALIDATED with owner file present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-validated-mid-'));
    const ownerDir = join(home, '.pi', 'agent');
    mkdirSync(ownerDir, { recursive: true });
    const ownerFile = join(ownerDir, 'qlb-owner.json');
    writeFileSync(ownerFile, '{"owner":"qlb"}\n');
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('pi-pool', 'VALIDATED', JSON.stringify({
        qlbAccountIds: ['acct-a'],
        ownerFilePath: ownerFile,
      }));
    });
    const migration = report.checks.find((check) => check.name === 'migrations');
    assert.equal(migration?.level, 'WARN');
    assert.match(migration?.message ?? '', /prune-protected/);
  });

  it('WARNs untrusted VALIDATED JSON with the reason token', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-validated-badjson-'));
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('pi-pool', 'VALIDATED', 'not-json');
    });
    const migration = report.checks.find((check) => check.name === 'migrations');
    assert.equal(migration?.level, 'WARN');
    assert.match(migration?.message ?? '', /untrusted \(malformed_json\)/);
  });

  it('native-retirement RETIRED with valid shape is not stuck (N1)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-retired-'));
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('claude-code', 'RETIRED', JSON.stringify({
        retiredAt: Date.now(),
        retiredPath: '/tmp/cc',
        backupPath: '/tmp/cc.pre-qlb',
        sidecarPath: '/tmp/cc.pre-qlb.sidecar.json',
        fingerprint: 'ab'.repeat(32),
      }));
    });
    const migration = report.checks.find((check) => check.name === 'migrations');
    assert.equal(migration?.level, 'PASS');
  });

  it('WARNs when recovery marker is present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-recovery-'));
    const report = await doctorReport(home, (store) => {
      store.setConfig('migrations.recovery_pending', '1');
    });
    const recovery = report.checks.find((check) => check.name === 'recovery');
    assert.equal(recovery?.level, 'WARN');
    assert.equal(
      recovery?.message,
      'recovery marker present — destructive maintenance refused until reconciled',
    );
  });

  it('a pending recovery makes the S64 verdict FAIL and is listed in failing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-recovery-s64-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.setConfig('migrations.recovery_pending', '1');
    store.close();

    const report = await doctorQlb(config, {
      appendHealthLog: true, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    const [row] = listHealthLog(config.dbPath);
    assert.equal(report.checks.find((check) => check.name === 'recovery')?.name, 'recovery');
    assert.equal(report.s64.overall, 'FAIL');
    assert.equal(row?.overall, 'FAIL');
    assert.equal((JSON.parse(row!.failingJson) as Array<{ name: string }>).some((entry) => entry.name === 'recovery'), true);
  });

  it('emits recorded Keychain matrix and live-item authorization results on darwin', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-recorded-'));
    const values = new Map<string, string>([
      ['keychain.helperCheckResult', 'ok'],
      ['keychain.helperCheckPrompted', 'false'],
      ['keychain.helperCheckAt', '123'],
      ['keychain.helperCheckBinaryHash', 'binary-hash'],
      ['keychain.helperCheckIdentityHash', 'identity-hash'],
      ['keychain.liveItemsReadAuthorizedAt', '123'],
      ['keychain.liveItemsReadAuthorizedIdentityHash', 'identity-hash'],
    ]);
    const green = await doctorQlb(defaultConfig(home), {
      command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', configReader: (key) => values.get(key) ?? null,
      helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'binary-hash', identityHash: 'identity-hash' }),
      helperIdentityVerifier: () => ({ trusted: true }), now: () => 124,
    });
    assert.equal(green.checks.find((check) => check.name === 'keychain:helper')?.level, 'PASS');
    assert.equal(green.checks.find((check) => check.name === 'keychain:live-items-authorized')?.level, 'PASS');

    values.set('keychain.helperCheckPrompted', 'true');
    values.delete('keychain.liveItemsReadAuthorizedAt');
    const blocked = await doctorQlb(defaultConfig(home), {
      command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', configReader: (key) => values.get(key) ?? null,
      helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'binary-hash', identityHash: 'identity-hash' }),
      helperIdentityVerifier: () => ({ trusted: true }), now: () => 124,
    });
    assert.equal(blocked.checks.find((check) => check.name === 'keychain:helper')?.level, 'FAIL');
    assert.equal(blocked.checks.find((check) => check.name === 'keychain:live-items-authorized')?.level, 'WARN');
  });

  it('fails the helper doctor row when the recorded pin does not verify', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-pin-'));
    const values = new Map<string, string>([
      ['keychain.helperCheckResult', 'ok'],
      ['keychain.helperCheckPrompted', 'false'],
      ['keychain.helperCheckAt', '123'],
      ['keychain.helperCheckBinaryHash', 'binary-hash'],
      ['keychain.helperCheckIdentityHash', 'identity-hash'],
    ]);
    let pin: string | undefined;
    const report = await doctorQlb(defaultConfig(home), {
      command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', configReader: (key) => values.get(key) ?? null,
      helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'binary-hash', identityHash: 'identity-hash' }),
      helperIdentityVerifier: (_path, candidate) => {
        pin = candidate;
        return { trusted: false, reason: 'pinned leaf certificate did not verify' };
      },
      now: () => 124,
    });
    assert.equal(pin, 'identity-hash');
    assert.equal(report.checks.find((check) => check.name === 'keychain:helper')?.level, 'FAIL');
  });

  it('asks for a retry, not a rebuild, when the helper codesign check does not finish', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-codesign-timeout-'));
    const helper = join(home, 'qlb-keychain-helper');
    writeFileSync(helper, 'fixture helper');
    const timedOut = () => ({ status: 0, error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
    const signed = { authority: 'QLB Keychain Helper', binaryHash: 'binary-hash', identityHash: 'identity-hash' };
    const recorded = new Map<string, string>([
      ['keychain.helperCheckResult', 'ok'],
      ['keychain.helperCheckPrompted', 'false'],
      ['keychain.helperCheckAt', '123'],
      ['keychain.helperCheckBinaryHash', 'binary-hash'],
      ['keychain.liveItemsReadAuthorizedAt', '123'],
      ['keychain.liveItemsReadAuthorizedIdentityHash', 'identity-hash'],
    ]);
    const pinned = new Map([...recorded, ['keychain.helperCheckIdentityHash', 'c'.repeat(40)]]);
    try {
      for (const [values, helperSigning] of [
        [recorded, () => inspectHelperSigning(helper, timedOut)],
        [pinned, () => signed],
      ] as const) {
        const report = await doctorQlb(defaultConfig(home), {
          command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', configReader: (key) => values.get(key) ?? null,
          helperSigning,
          helperIdentityVerifier: (_path, pin) => verifyHelperIdentity(helper, pin, timedOut),
          now: () => 124,
        });
        assert.deepEqual(report.checks.find((check) => check.name === 'keychain:helper'), {
          name: 'keychain:helper', level: 'FAIL', message: 'helper check incomplete: codesign timed out after 5 s; retry',
        });
        assert.doesNotMatch(report.checks.find((check) => check.name === 'keychain:live-items-authorized')!.message, /different helper identity/);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('bounds the production security command runner', () => {
    let timeoutMs: number | undefined;
    const run = createCommandRunner((_file, _args, options) => {
      timeoutMs = options?.timeout;
      return '';
    });

    assert.equal(run('/fake/security', ['list-keychains']), '');
    assert.equal(timeoutMs, MACOS_SECURITY_TIMEOUT_MS);
  });

  it('reports a timed out Keychain probe as WARN, never PASS', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-keychain-timeout-'));
    const timeout = Object.assign(new Error('fake security timed out'), { code: 'ETIMEDOUT' });
    const calls: Array<{ file: string; args: readonly string[]; timeout: number | undefined }> = [];
    const report = await doctorQlb(defaultConfig(home), {
      command: createCommandRunner((file, args, options) => {
        calls.push({ file, args, timeout: options?.timeout });
        throw timeout;
      }),
    });
    const probe = calls.find((call) => call.args.join(' ') === 'list-keychains -d user');
    assert.equal(probe?.file, MACOS_SECURITY_BIN);
    assert.equal(probe?.timeout, 5_000);
    assert.ok(calls.every((call) => call.timeout === 5_000), JSON.stringify(calls));
    const keychain = report.checks.find((check) => check.name === 'keychain');
    const openrouter = report.providers.find((provider) => provider.provider === 'openrouter');

    assert.equal(keychain?.level, 'WARN');
    assert.match(keychain?.message ?? '', /timed out after 5s/);
    assert.equal(openrouter?.level, 'WARN');
    assert.equal(openrouter?.message, 'security find-generic-password timed out after 5s');
    assert.doesNotMatch(openrouter?.message ?? '', /credential source not found/);
    assert.doesNotMatch(openrouter?.example ?? '', /security add-generic-password/);
  });

  it('uses fresh QLB Anthropic polls instead of the legacy cache and warns when they age out', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-anthropic-polls-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    const nowS = Math.floor(Date.now() / 1000);
    store.recordUsagePollResult('anthropic', 'account', {
      attemptedAt: nowS,
      status: 'ok',
      readings: {
        '5h': { usedPct: 1, fetchedAt: nowS * 1000, source: 'poll', confidence: 'authoritative' },
      },
    });
    store.close();
    addClaudeSlot(config.dbPath);
    setClaudeLifecycle(config.dbPath, 'cutover');

    const fresh = inspectProviders(config, () => 'ok').find((provider) => provider.provider === 'anthropic');
    assert.equal(fresh?.level, 'PASS');
    assert.equal(fresh?.source, config.dbPath);

    const staleConfig = defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-anthropic-stale-')));
    const staleStore = openStore(staleConfig.dbPath);
    staleStore.recordUsagePollResult('anthropic', 'account', {
      attemptedAt: nowS - 3601,
      status: 'ok',
      readings: {
        '5h': { usedPct: 1, fetchedAt: (nowS - 3601) * 1000, source: 'poll', confidence: 'authoritative' },
      },
    });
    staleStore.recordUsagePollResult('anthropic', 'account', { attemptedAt: nowS, status: 'usage-fetch-failed' });
    staleStore.close();
    addClaudeSlot(staleConfig.dbPath);
    setClaudeLifecycle(staleConfig.dbPath, 'retired');

    const stale = inspectProviders(staleConfig, () => 'ok').find((provider) => provider.provider === 'anthropic');
    assert.equal(stale?.level, 'WARN');
    assert.equal(stale?.source, staleConfig.dbPath);
    assert.match(stale?.message ?? '', /QLB usage readings are stale; qlb auto refreshes them/);
    assert.doesNotMatch(stale?.message ?? '', /credential source not found/);
  });

  it('surfaces waiting and not-started Keychain errors for the fixed OpenRouter row', () => {
    const config = defaultConfig(mkdtempSync(join(tmpdir(), 'qlb-doctor-openrouter-errors-')));
    for (const error of [
      new KeychainRequestStillWaiting('pi-openrouter'),
      new KeychainClientNotStarted('pi-openrouter', 'lock directory is not private'),
      new KeychainClientDisabledInTests(),
    ]) {
      const openrouter = inspectProviders(config, () => { throw error; })
        .find((provider) => provider.provider === 'openrouter');
      assert.equal(openrouter?.message, error.message);
    }
  });

  it('uses the C-swap cache again after Claude rolls back', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-anthropic-rollback-'));
    const config = defaultConfig(home);
    mkdirSync(join(home, '.claude-swap-backup', 'cache'), { recursive: true });
    writeFileSync(config.cswapSequencePath, JSON.stringify({ sequence: [1], activeAccountNumber: 1, accounts: { 1: {} } }));
    writeFileSync(config.cswapUsagePath, JSON.stringify({ schemaVersion: 2, accounts: { 1: { lastGood: { five_hour: { pct: 1 } } } } }));
    const store = openStore(config.dbPath);
    store.recordUsagePollResult('anthropic', 'account', { attemptedAt: Math.floor(Date.now() / 1000), status: 'ok' });
    store.close();
    setClaudeLifecycle(config.dbPath, 'rolled-back');

    const provider = inspectProviders(config, () => 'ok').find((entry) => entry.provider === 'anthropic');
    assert.equal(provider?.level, 'PASS');
    assert.equal(provider?.source, `${config.cswapSequencePath} + ${config.cswapUsagePath}`);
  });

  it('does not treat C-swap cache as fresh when the existing QLB lifecycle is unreadable', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-anthropic-lifecycle-error-'));
    const config = defaultConfig(home);
    mkdirSync(join(home, '.claude-swap-backup', 'cache'), { recursive: true });
    writeFileSync(config.cswapSequencePath, JSON.stringify({ sequence: [1], activeAccountNumber: 1, accounts: { 1: {} } }));
    writeFileSync(config.cswapUsagePath, JSON.stringify({ schemaVersion: 2, accounts: { 1: { lastGood: { five_hour: { pct: 1 } } } } }));
    const store = openStore(config.dbPath);
    store.close();
    const db = new DatabaseSync(config.dbPath);
    try {
      db.exec('DROP TABLE lifecycle');
    } finally {
      db.close();
    }

    const provider = inspectProviders(config, () => 'ok').find((entry) => entry.provider === 'anthropic');
    assert.equal(provider?.level, 'WARN');
    assert.equal(provider?.source, config.dbPath);
    assert.match(provider?.message ?? '', /QLB usage store unavailable/);
    assert.doesNotMatch(provider?.message ?? '', /credential source not found/);
  });

  it('reports an unreadable QLB-owned usage store instead of checking C-swap', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-anthropic-store-error-'));
    const config = defaultConfig(home);
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = new DatabaseSync(config.dbPath);
    try {
      db.exec('CREATE TABLE lifecycle (id INTEGER PRIMARY KEY, state TEXT NOT NULL, began_at INTEGER NOT NULL, closed_at INTEGER)');
      db.prepare("INSERT INTO lifecycle (state, began_at) VALUES ('retired', 1)").run();
    } finally {
      db.close();
    }

    const provider = inspectProviders(config, () => 'ok').find((entry) => entry.provider === 'anthropic');
    assert.equal(provider?.level, 'WARN');
    assert.equal(provider?.source, config.dbPath);
    assert.match(provider?.message ?? '', /QLB usage store unavailable/);
    assert.doesNotMatch(provider?.message ?? '', /credential source not found/);
  });

  it('reports the fixed pi-openrouter source and pinned security binary', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-openrouter-default-'));
    const config = defaultConfig(home);
    const calls: Array<{ command: string; args: string[] }> = [];
    const providers = inspectProviders(config, (command, args) => {
      calls.push({ command, args });
      return args[0] === 'find-generic-password' ? 'test-key' : 'ok';
    });
    const openrouter = providers.find((provider) => provider.provider === 'openrouter');

    assert.equal(openrouter?.level, 'PASS');
    assert.equal(openrouter?.source.includes('pi-openrouter'), true);
    assert.deepEqual(calls[0], {
      command: '/usr/bin/security',
      args: ['find-generic-password', '-s', 'pi-openrouter', '-w'],
    });
  });

  it('reports a non-default OpenRouter Keychain service as unsupported without a setup hint', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-openrouter-unsupported-'));
    const config = { ...defaultConfig(home), openrouterKeychainService: 'other-service' };
    const providers = inspectProviders(config, () => {
      throw new Error('unsupported service must not be probed');
    });
    const openrouter = providers.find((provider) => provider.provider === 'openrouter');

    assert.equal(openrouter?.level, 'WARN');
    assert.match(openrouter?.message ?? '', /only pi-openrouter is supported/);
    assert.doesNotMatch(openrouter?.message ?? '', /credential source not found|security add-generic-password/);
    assert.doesNotMatch(openrouter?.example ?? '', /security add-generic-password/);
  });

  it('omits pool account labels and the source witness from stuck migration detail', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-witness-'));
    const label = 'pool-label-must-not-leak@example.com';
    const digest = 'witness-digest-must-not-leak';
    const commitment = 'commitment-digest-must-not-leak';
    const report = await doctorReport(home, (store) => {
      store.upsertMigration('pi-pool', 'MIRRORED', JSON.stringify({
        accounts: [{ id: 'acct', provider: 'anthropic', label, fingerprint: 'abc' }],
        sourceWitness: { version: 1, algorithm: 'sha256', digest },
        binding: { completeSetCommitment: { version: 1, memberCount: 1, digest: commitment } },
      }));
    });
    const body = JSON.stringify(report.checks.find((check) => check.name === 'migrations'));
    assert.equal(body.includes(label), false);
    assert.equal(body.includes(digest), false);
    assert.equal(body.includes(commitment), false);
    assert.equal(body.includes('pi-pool'), true);
    rmSync(home, { recursive: true, force: true });
  });

  it('returns FAIL for a corrupt SQLite store', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-corrupt-test-'));
    const config = defaultConfig(home);
    mkdirSync(join(home, '.qlb'), { recursive: true });
    writeFileSync(config.dbPath, 'not sqlite');

    const report = await doctorQlb(config, { command: () => 'ok', hostCommand: () => '' });
    assert.equal(report.overall, 'FAIL');
    assert.equal(report.checks.find((check) => check.name === 'sqlite')?.level, 'FAIL');
  });

  it('keeps a single sqlite FAIL when an older migrations schema cannot be queried', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-old-schema-'));
    const config = defaultConfig(home);
    mkdirSync(join(home, '.qlb'), { recursive: true });
    const db = new DatabaseSync(config.dbPath);
    db.exec('CREATE TABLE migrations (store TEXT, state TEXT)');
    db.close();

    const report = await doctorQlb(config, { command: () => 'ok', hostCommand: () => '' });
    const sqlite = report.checks.filter((check) => check.name === 'sqlite');
    assert.equal(sqlite.length, 1);
    assert.equal(sqlite[0]?.level, 'FAIL');
    assert.match(sqlite[0]?.message ?? '', /detail_json/);
  });

  it('keeps a failed integrity result when a later schema query fails', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-integrity-schema-'));
    const config = defaultConfig(home);
    mkdirSync(join(home, '.qlb'), { recursive: true });
    new DatabaseSync(config.dbPath).close();
    const sqlite = require('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    const OriginalDatabaseSync = sqlite.DatabaseSync;
    sqlite.DatabaseSync = class IntegrityFailingDatabase extends OriginalDatabaseSync {
      override prepare(sql: string) {
        if (sql === 'PRAGMA integrity_check') {
          return { get: () => ({ integrity_check: 'fixture corruption' }) } as unknown as ReturnType<DatabaseSync['prepare']>;
        }
        if (sql.includes("sqlite_master WHERE type='table' AND name='migrations'")) {
          return { get: () => ({ name: 'migrations' }) } as unknown as ReturnType<DatabaseSync['prepare']>;
        }
        if (sql === 'SELECT store, state, detail_json FROM migrations') {
          throw new Error('fixture schema query failed');
        }
        return super.prepare(sql);
      }
    } as typeof DatabaseSync;
    try {
      const report = await doctorQlb(config, { command: () => 'ok', hostCommand: () => '' });
      const sqliteCheck = report.checks.find((check) => check.name === 'sqlite');
      assert.equal(sqliteCheck?.level, 'FAIL');
      assert.equal(sqliteCheck?.message, 'PRAGMA integrity_check failed; database query failed: fixture schema query failed');
      assert.deepEqual(sqliteCheck?.detail, {
        integrity: { integrity_check: 'fixture corruption' },
        queryError: 'fixture schema query failed',
      });
    } finally {
      sqlite.DatabaseSync = OriginalDatabaseSync;
    }
  });

  it('returns runtime checks and a registry FAIL when discovery cannot load', () => {
    const runtime = [{ name: 'sqlite', level: 'PASS' as const, message: 'fixture runtime check' }];
    const missing = join(mkdtempSync(join(tmpdir(), 'qlb-doctor-missing-checks-')), 'checks');
    const report = registeredDoctorChecks(runtime, () => discoverChecks(missing));

    assert.deepEqual(report.slice(0, -1), runtime);
    const registry = report.at(-1);
    assert.equal(registry?.name, 'doctor:registry');
    assert.equal(registry?.level, 'FAIL');
    assert.match(registry?.message ?? '', /ENOENT/);
  });

  it('fails the registry closed when no check definitions load', () => {
    const report = registeredDoctorChecks([], () => []);

    assert.equal(report.length, 1);
    assert.equal(report[0]?.name, 'doctor:registry');
    assert.equal(report[0]?.level, 'FAIL');
    assert.match(report[0]?.message ?? '', /no check definitions/);
  });

  it('fails the build gate closed for doctor registry manifest drift', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-doctor-registry-gate-'));
    const manifest = join(__dirname, '..', '..', 'test', 'wiring', 'checks.d');
    const checks = join(root, 'dist', 'checks');
    const script = join(root, 'scripts', 'check-doctor-registry-manifest.cjs');
    mkdirSync(checks, { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'test', 'wiring'), { recursive: true });
    cpSync(manifest, join(root, 'test', 'wiring', 'checks.d'), { recursive: true });
    cpSync(join(__dirname, '..', '..', 'scripts', 'check-doctor-registry-manifest.cjs'), script);
    cpSync(join(__dirname, '..', '..', 'dist', 'registry.js'), join(root, 'dist', 'registry.js'));

    const writeChecks = (omit: string[] = [], extra?: { name: string; prefix?: string }, wrongPrefix = false) => {
      rmSync(checks, { recursive: true, force: true });
      mkdirSync(checks);
      for (const name of readdirSync(manifest)) {
        if (omit.includes(name)) continue;
        const prefix = wrongPrefix && name === 'hermes:seam' ? '' : readFileSync(join(manifest, name), 'utf8').trim();
        writeFileSync(join(checks, `${name}.js`), `module.exports.default = ${JSON.stringify(prefix === '' ? { name } : { name, prefix })};\n`);
      }
      if (extra) writeFileSync(join(checks, `${extra.name}.js`), `module.exports.default = ${JSON.stringify(extra)};\n`);
      return spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    };

    assert.equal(writeChecks().status, 0);
    const missing = writeChecks(['recovery']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /missing recovery/);
    const unexpected = writeChecks([], { name: 'fixture:extra' });
    assert.notEqual(unexpected.status, 0);
    assert.match(unexpected.stderr, /unexpected fixture:extra/);
    const prefixMismatch = writeChecks([], undefined, true);
    assert.notEqual(prefixMismatch.status, 0);
    assert.match(prefixMismatch.stderr, /missing hermes:seam \(prefix hermes:seam\)/);
    assert.match(prefixMismatch.stderr, /unexpected hermes:seam/);
    const windows = spawnSync(process.execPath, ['-e', `Object.defineProperty(process, 'platform', { value: 'win32' }); require(${JSON.stringify(script)});`], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(windows.status, 0, windows.stderr);
    assert.match(windows.stderr, /doctor registry manifest check skipped on Windows/);
  });

  it('keeps runtime rows and appends one registry FAIL when doctor:registry is not defined', () => {
    const runtime = [
      { name: 'sqlite', level: 'PASS' as const, message: 'fixture sqlite' },
      { name: 'not:registered', level: 'WARN' as const, message: 'fixture unregistered' },
    ];
    const withoutRegistry = discoverChecks().filter((check) => check.name !== 'doctor:registry');
    const empty = registeredDoctorChecks(runtime, () => []);
    const partial = registeredDoctorChecks(runtime, () => withoutRegistry);

    assert.deepEqual(empty.slice(0, -1), runtime);
    for (const report of [empty, partial]) {
      for (const row of runtime) assert.ok(report.includes(row), `runtime row kept: ${row.name}`);
      assert.equal(report.filter((check) => check.name === 'doctor:registry').length, 1);
      const registry = report.at(-1);
      assert.equal(registry?.name, 'doctor:registry');
      assert.equal(registry?.level, 'FAIL');
      assert.match(registry?.message ?? '', /doctor:registry/);
      assert.match(registry?.message ?? '', /unregistered not:registered/);
    }
    assert.match(empty.at(-1)?.message ?? '', /unregistered sqlite/);
  });

  it('qlb doctor appends exactly one health_log row per run with the S64 overall and the blocking rows', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-log-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const now = 1_700_000_000_000;
    const db = new DatabaseSync(config.dbPath);
    try {
      db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end, release_sha, drill_done_at)
        VALUES ('cutover', ?, ?, ?, 'fixture-release', ?)`)
        .run(now - 2, now - 1, now + 1, now);
    } finally { db.close(); }

    const report = await doctorQlb(config, {
      appendHealthLog: true, now: () => now, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    const rows = listHealthLog(config.dbPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, report.healthLogId);
    assert.equal(rows[0]?.overall, report.s64.overall);
    assert.equal(rows[0]?.phase, 'cutover');
    assert.equal(rows[0]?.releaseSha, 'fixture-release');
    const failing = JSON.parse(rows[0]!.failingJson) as Array<{ name?: string; provider?: string }>;
    assert.deepEqual(failing.map((row) => row.name ?? row.provider).sort(), ['auto:agent']);
  });

  it('inside the window lifecycle:drill and auto:parked WARNs append a PASS health row', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-advisory-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.setConfig('auto.anthropic.parkedUntil', String(1_700_000_100_000));
    store.setConfig('auto.heartbeatAt', String(1_700_000_000_000));
    store.close();
    const now = 1_700_000_000_000;
    const db = new DatabaseSync(config.dbPath);
    try {
      db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end)
        VALUES ('cutover', ?, ?, ?)`).run(now - 2, now + 1 - 7 * 24 * 60 * 60 * 1000, now + 1);
    } finally { db.close(); }

    const report = await doctorQlb(config, {
      appendHealthLog: true, now: () => now, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    assert.equal(report.checks.find((check) => check.name === 'lifecycle:drill')?.level, 'WARN');
    assert.equal(report.checks.find((check) => check.name === 'auto:parked')?.level, 'WARN');
    assert.equal(listHealthLog(config.dbPath)[0]?.overall, 'PASS');
  });

  it('after window_end a lifecycle:window WARN appends a PASS health row', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-window-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.setConfig('auto.heartbeatAt', String(1_700_000_000_000));
    store.close();
    const now = 1_700_000_000_000;
    const db = new DatabaseSync(config.dbPath);
    try {
      db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end, drill_done_at)
        VALUES ('cutover', ?, ?, ?, ?)`).run(now - 3, now - 1 - 7 * 24 * 60 * 60 * 1000, now - 1, now - 1);
    } finally { db.close(); }

    const report = await doctorQlb(config, {
      appendHealthLog: true, now: () => now, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    assert.deepEqual(report.checks.find((check) => check.name === 'lifecycle:window'),
      { name: 'lifecycle:window', level: 'WARN', message: 'cutover window has ended; run report cutover' });
    assert.equal(listHealthLog(config.dbPath)[0]?.overall, 'PASS');
  });

  it('a keychain:helper WARN appends a FAIL health row', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-helper-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const report = await doctorQlb(config, {
      appendHealthLog: true,
      command: () => 'ok', hostCommand: () => '', hostPlatform: 'darwin', piProcessList: () => '',
      configReader: () => null,
      helperSigning: () => ({ authority: 'QLB Keychain Helper', binaryHash: 'fixture', identityHash: 'fixture' }),
    });
    assert.equal(report.checks.find((check) => check.name === 'keychain:helper')?.level, 'WARN');
    const [row] = listHealthLog(config.dbPath);
    assert.equal(row?.overall, 'FAIL');
    assert.equal((JSON.parse(row!.failingJson) as Array<{ name: string }>).some((entry) => entry.name === 'keychain:helper'), true);
  });

  it('a run with a dead slot appends FAIL with that slot in dead_slots_json', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-dead-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const now = 1_700_000_000_000;
    const db = new DatabaseSync(config.dbPath);
    try {
      db.prepare(`INSERT INTO lifecycle (state, began_at, cutover_at, window_end, drill_done_at)
        VALUES ('cutover', ?, ?, ?, ?)`).run(now - 2, now - 1, now + 1, now);
      db.prepare(`INSERT INTO claude_slots (account_id, slot_num, config_json, dead, added_at)
        VALUES ('dead-slot', 1, '{}', 1, ?)`).run(now);
    } finally { db.close(); }
    await doctorQlb(config, { appendHealthLog: true, now: () => now, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '' });
    const [row] = listHealthLog(config.dbPath);
    assert.equal(row?.overall, 'FAIL');
    assert.deepEqual(JSON.parse(row!.deadSlotsJson), ['dead-slot']);
  });

  it('a clean run stores dead_slots_json []', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-clean-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    await doctorQlb(config, { appendHealthLog: true, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '' });
    assert.deepEqual(JSON.parse(listHealthLog(config.dbPath)[0]!.deadSlotsJson), []);
  });

  it('reports a failed health-log append on stderr without adding a check row', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-log-failure-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const db = new DatabaseSync(config.dbPath);
    try {
      db.exec('DROP TABLE health_log');
    } finally { db.close(); }

    // Node <26 prints an ExperimentalWarning for node:sqlite on stderr; keep stderr assertions exact.
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, QLB_DB_PATH: config.dbPath },
    });
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    const report = JSON.parse(result.stdout) as {
      overall: string;
      checks: Array<{ name: string; level: string }>;
      providers: Array<{ level: string }>;
      healthLogError?: string;
    };
    assert.match(report.healthLogError ?? '', /no such table: health_log/);
    assert.equal(report.checks.some((check) => check.name === 'health-log'), false);
    const expectedOverall = [...report.checks, ...report.providers].some((row) => row.level === 'FAIL')
      ? 'FAIL'
      : [...report.checks, ...report.providers].some((row) => row.level === 'WARN') ? 'WARN' : 'PASS';
    assert.equal(report.overall, expectedOverall);
    assert.equal(result.stderr.trim().split('\n').length, 1);
    assert.match(result.stderr, /^qlb doctor: warning: health log was not appended: no such table: health_log\n$/);
  });

  it('qlb doctor silently skips health history for missing and non-v5 stores', async () => {
    const missingHome = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-missing-'));
    const missing = await doctorQlb(defaultConfig(missingHome), {
      appendHealthLog: true, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    assert.equal(missing.healthLogId, undefined);
    assert.equal(missing.healthLogError, undefined);
    const missingCli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: missingHome, HOME: missingHome, QLB_DB_PATH: defaultConfig(missingHome).dbPath },
    });
    assert.ok(missingCli.status === 0 || missingCli.status === 1, missingCli.stderr);
    assert.equal(missingCli.stderr, '');

    const legacyHome = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-legacy-'));
    const legacyConfig = defaultConfig(legacyHome);
    mkdirSync(dirname(legacyConfig.dbPath), { recursive: true });
    const legacyDb = new DatabaseSync(legacyConfig.dbPath);
    try {
      legacyDb.exec('PRAGMA user_version = 4');
    } finally { legacyDb.close(); }
    const legacy = await doctorQlb(legacyConfig, {
      appendHealthLog: true, command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
    });
    assert.equal(legacy.healthLogId, undefined);
    assert.equal(legacy.healthLogError, undefined);
    const legacyCli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: legacyHome, HOME: legacyHome, QLB_DB_PATH: legacyConfig.dbPath },
    });
    assert.ok(legacyCli.status === 0 || legacyCli.status === 1, legacyCli.stderr);
    assert.equal(legacyCli.stderr, '');
  });

  it('doctorQlb without appendHealthLog writes no row', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-health-readonly-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.close();
    const report = await doctorQlb(config, { command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '' });
    assert.equal(report.healthLogId, undefined);
    assert.deepEqual(listHealthLog(config.dbPath), []);
  });

  it('doctorQlb warns about a Pi session started in the deployment second and passes one second later', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-pi-stale-'));
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    store.setConfig('pi.deployedAt', String(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000));
    store.close();
    const row = async (startedAt: string) => {
      const report = await doctorQlb(config, {
        command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => `  101 ${startedAt} pi\n`,
      });
      return report.checks.find((entry) => entry.name === 'pi:stale-sessions');
    };

    const warned = await row('Sat Oct 25 12:00:00 2025');
    assert.equal(warned?.level, 'WARN');
    assert.deepEqual(warned?.detail, [{ pid: 101, startedAt: 'Sat Oct 25 12:00:00 2025' }]);
    assert.equal((await row('Sat Oct 25 12:00:01 2025'))?.level, 'PASS');
  });

  it('doctor stdout and --json redact a token-shaped check message', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-cli-redact-'));
    const token = 'sk-abcdefghijklmnopqr';
    const env = {
      ...process.env,
      QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home,
      QLB_DB_PATH: join(home, `${token}.sqlite`),
    };
    const cli = join(__dirname, '..', 'src', 'cli.js');
    const run = (args: string[]): string => {
      try {
        return execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 60_000 });
      } catch (error) {
        return String((error as { stdout?: string }).stdout ?? '');
      }
    };
    for (const args of [['doctor'], ['doctor', '--json']]) {
      const output = run(args);
      assert.match(output, /\[redacted\]/);
      assert.doesNotMatch(output, new RegExp(token));
    }
  });

  it('doctor redacts a token-shaped value in a check name and in provider source, envVar and example', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-doctor-field-redact-'));
    const config = defaultConfig(home);
    const token = 'sk-abcdefghijklmnopqr';
    const store = openStore(config.dbPath);
    store.upsertAccount(token, 'xai', 'fixture');
    store.upsertMigration('pi-xai', 'QLB_OWNED', JSON.stringify({ accounts: [{ id: token }] }));
    store.close();

    const originalEnvVar = CONFIG_ENV_VARS.piAuthJsonPath;
    try {
      CONFIG_ENV_VARS.piAuthJsonPath = token;
      const report = await doctorQlb({ ...config, piAuthJsonPath: token }, {
        command: () => 'ok', hostCommand: () => '', hostPlatform: 'linux', piProcessList: () => '',
      });
      const check = report.checks.find((entry) => entry.name.startsWith('native-sync:'));
      const provider = report.providers.find((entry) => entry.provider === 'xai');
      assert.equal(check?.name, 'native-sync:[redacted]');
      assert.equal(provider?.source, '[redacted] (xai entry)');
      assert.equal(provider?.envVar, '[redacted]');
      assert.match(provider?.example ?? '', /\[redacted\]/);
      assert.doesNotMatch(JSON.stringify(report), new RegExp(token));
    } finally {
      CONFIG_ENV_VARS.piAuthJsonPath = originalEnvVar;
    }

    const cli = join(__dirname, '..', 'src', 'cli.js');
    const env = {
      ...process.env,
      QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, QLB_DB_PATH: config.dbPath,
      QLB_PI_AUTH_JSON_PATH: join(home, `${token}.json`),
    };
    for (const args of [['doctor'], ['doctor', '--json']]) {
      const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 60_000 });
      assert.ok(result.status === 0 || result.status === 1, result.stderr);
      assert.match(result.stdout, /\[redacted\]/);
      assert.doesNotMatch(result.stdout, new RegExp(token));
    }
  });

  it('returns a report with a registry WARN for unregistered and duplicate check names', () => {
    const report = registeredDoctorChecks([
      { name: 'not:registered', level: 'PASS', message: 'unexpected' },
      { name: 'sqlite', level: 'PASS', message: 'first' },
      { name: 'sqlite', level: 'FAIL', message: 'second' },
      { name: 'native-sync:account-1', level: 'WARN', message: 'drift' },
      { name: 'hermes:seam:anthropic_route_is_oauth', level: 'PASS', message: 'present' },
    ]);

    assert.equal(report.filter((check) => check.name === 'not:registered').length, 1);
    assert.equal(report.filter((check) => check.name === 'sqlite').length, 2);
    assert.equal(report.find((check) => check.name === 'native-sync:account-1')?.level, 'WARN');
    assert.equal(report.find((check) => check.name === 'hermes:seam:anthropic_route_is_oauth')?.level, 'PASS');
    const registry = report.find((check) => check.name === 'doctor:registry');
    assert.equal(registry?.level, 'WARN');
    assert.match(registry?.message ?? '', /not:registered/);
    assert.match(registry?.message ?? '', /duplicate sqlite/);
  });
});
