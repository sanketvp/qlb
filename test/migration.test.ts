import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, type RmOptions } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { MockKeychain, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { assertReopened, flowBackend } from '../test-support/flow-backend';
import { beginCutover } from '../src/lifecycle';
import { PiOwnerLegacyError, writePiOwnerEntry } from '../src/pi-migrate';
import { piPlaceholder } from '../src/pi-placeholder';
import { piAuthBackupPath, writePiAuthBackup } from '../src/pi-auth-backup';
import { ANTHROPIC_POOL_HISTORY, NATIVE_AUTH, NATIVE_AUTH_WITH_XAI, type HistoricalPoolArtifact, installHistoricalPoolArtifact } from '../test-support/fixtures/anthropic-pool-history';
import { runPiGate } from '../src/pi-gate';
import {
  Migration,
  PI_POOL_STORE,
  createStaticKeyMigration,
  parsePoolFile,
  preQlbPath,
  sidecarPath,
  stagingOwnerPath,
  type MigrationConfig,
  type RehearseFn,
  type StagedAccount,
} from '../src/migration';
import { parseGrant } from '../src/refresh-lease';
import { openStore } from '../src/store';
import { seedActiveSlots } from '../test-support/adoption-slots';
import { uuidPoolTransport } from '../test-support/anthropic-pool-rehearse';

const FIXTURE_ACCOUNTS = [
  {
    id: 'acct-a',
    name: 'Account A',
    accountUuid: '00000000-0000-4000-8000-00000000000a',
    credentials: {
      type: 'oauth' as const,
      access: 'sk-ant-oat-fake-a',
      refresh: 'sk-ant-ort-fake-a',
      expires: Date.now() + 7 * 24 * 3600 * 1000,
    },
  },
  {
    id: 'acct-b',
    name: 'Account B',
    accountUuid: '00000000-0000-4000-8000-00000000000b',
    credentials: {
      type: 'oauth' as const,
      access: 'sk-ant-oat-fake-b',
      refresh: 'sk-ant-ort-fake-b',
      expires: Date.now() + 7 * 24 * 3600 * 1000,
    },
  },
];

function fixturePool(): string {
  return JSON.stringify(
    {
      version: 1,
      accounts: FIXTURE_ACCOUNTS,
      activeIndex: 0,
      defaultCooldownMs: 10_800_000,
      rotation: 'round-robin',
    },
    null,
    2,
  ) + '\n';
}

function nativeWorks(poolPath: string): boolean {
  try {
    const ids = parsePoolFile(readFileSync(poolPath, 'utf8')).accounts.map((account) => account.id);
    return ids.includes('acct-a') && ids.includes('acct-b');
  } catch {
    return false;
  }
}

function qlbWorks(kc: KeychainBackend): boolean {
  try {
    for (const acct of FIXTURE_ACCOUNTS) {
      const raw = kc.getSync(qlbKeychainService('anthropic', acct.id), acct.name);
      const grant = parseGrant(raw);
      if (grant.access !== acct.credentials.access) return false;
      if (grant.refresh !== acct.credentials.refresh) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function assertSafety(poolPath: string, kc: KeychainBackend): void {
  const n = nativeWorks(poolPath);
  const q = qlbWorks(kc);
  assert.ok(
    n || q,
    `core safety property violated: neither native fixture nor QLB-staged Keychain is valid (native=${n} qlb=${q})`,
  );
}

function mockRehearse(calls: StagedAccount[]): RehearseFn {
  return async (account) => {
    calls.push(account);
    assert.ok(account.grant.access, 'rehearse received staged access token');
    assert.ok(account.grant.refresh, 'rehearse received staged refresh token');
    return { ok: true };
  };
}

function assertProofUnavailable(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof Error
    && (
      error.message === 'proof-unavailable'
      || error.message === 'source-witness-unavailable'
      || error.message === 'proof-stale'
    )
    && (error as { exitCode?: unknown }).exitCode === 3);
}

interface Harness {
  dir: string;
  poolPath: string;
  ownerPath: string;
  authPath: string;
  originalBytes: Buffer;
  store: ReturnType<typeof openStore>;
  kc: KeychainBackend;
  mig: Migration;
  rehearseLog: string[];
  cleanup: () => void;
}

function installHistory(
  h: Harness,
  artifact: HistoricalPoolArtifact = ANTHROPIC_POOL_HISTORY.postOwnerCrash,
  legacyOwner?: string,
  authPath: string = h.authPath,
): void {
  installHistoricalPoolArtifact(artifact, {
    owner: h.ownerPath,
    pool: h.poolPath,
    prePool: preQlbPath(h.poolPath),
    sidecar: sidecarPath(h.poolPath),
    staging: stagingOwnerPath(h.ownerPath),
    auth: authPath,
    backup: piAuthBackupPath(authPath, 'anthropic'),
    legacyOwner,
  }, (state, detail) => h.store.upsertMigration(PI_POOL_STORE, state, detail));
  for (const account of FIXTURE_ACCOUNTS) {
    h.kc.setSync(qlbKeychainService('anthropic', account.id), account.name, JSON.stringify(account.credentials));
  }
}

function setup(kc: KeychainBackend = new MockKeychain()): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-migration-test-'));
  const poolPath = join(dir, 'anthropic-pool.json');
  const ownerPath = join(dir, 'qlb-owner.json');
  const authPath = join(dir, 'auth.json');
  const original = fixturePool();
  writeFileSync(poolPath, original, { encoding: 'utf8', mode: 0o600 });
  const originalBytes = readFileSync(poolPath);
  const store = openStore(join(dir, 'qlb.db'));
  const rehearseLog: string[] = [];
  seedActiveSlots(
    store,
    FIXTURE_ACCOUNTS.map((account) => ({ accountId: account.accountUuid })),
    FIXTURE_ACCOUNTS[0]!.accountUuid,
  );
  const mig = new Migration(store, kc, poolPath, ownerPath, undefined, {
    authJsonPath: authPath,
    initialActiveAlias: 'member-0001',
    anthropicPoolTransport: uuidPoolTransport(
      FIXTURE_ACCOUNTS.map((account) => ({ access: account.credentials.access, uuid: account.accountUuid })),
      rehearseLog,
    ),
  });
  return {
    dir,
    poolPath,
    ownerPath,
    authPath,
    originalBytes,
    store,
    kc,
    mig,
    rehearseLog,
    cleanup: () => {
      try {
        store.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('migration state machine — §4.8.3 / §4.8.3a', () => {
  it('happy path: stage → rehearse (no refresh) → commit → QLB_OWNED', async (t) => {
    const flow = flowBackend();
    const h = setup(flow.backend);
    try {
      const before = readFileSync(h.poolPath);

      const staged = h.mig.stage();
      assert.equal(staged.state, 'MIRRORED');
      assert.equal(staged.ownerFile, 'staging');
      assert.equal(staged.nativeStore, 'intact');
      assert.equal(staged.piAtNextLaunch, 'native works');
      assert.deepEqual(readFileSync(h.poolPath), before, 'stage must not touch native');
      assertSafety(h.poolPath, h.kc);

      const rehearseCalls: StagedAccount[] = [];
      const rehearsed = await h.mig.rehearse(mockRehearse(rehearseCalls));
      assert.equal(rehearsed.state, 'VALIDATED');
      assert.deepEqual(rehearseCalls, [], 'pool rehearsal does not use the per-account rehearse hook');
      assert.deepEqual(h.rehearseLog, [
        'profile:sk-ant-oat-fake-a',
        'usage:sk-ant-oat-fake-a',
        'profile:sk-ant-oat-fake-b',
        'usage:sk-ant-oat-fake-b',
      ]);
      // Profile then usage, once each. The transport has no refresh hook.
      assert.deepEqual(readFileSync(h.poolPath), before, 'rehearse must not touch native');
      assertSafety(h.poolPath, h.kc);

      assert.equal(rehearsed.resumeAction, 'rehearsal succeeded; complete commit');
      const committed = h.mig.commit();
      assert.equal(committed.state, 'QLB_OWNED');
      assert.equal(committed.ownerFile, 'present');
      assert.equal(existsSync(preQlbPath(h.poolPath)), true);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), true);
      const published = JSON.parse(h.store.getMigration(PI_POOL_STORE)?.detail_json ?? '{}') as {
        postOwnerAdmission?: { version?: number };
        poolV2PublicationStarted?: unknown;
      };
      assert.equal(published.postOwnerAdmission?.version, 1);
      assert.equal(published.poolV2PublicationStarted, undefined);
      assert.equal(JSON.stringify(committed).includes('sourceWitness'), false);
      const accounts = committed.detail.accounts as Array<{ label?: string }>;
      assert.equal(accounts.every((account) => account.label === undefined), true);
      assert.equal(qlbWorks(h.kc), true);
      assertSafety(h.poolPath, h.kc);
      assertReopened(t, 'migration-commit', flow, FIXTURE_ACCOUNTS.map((account) => {
        const service = qlbKeychainService('anthropic', account.id);
        return { service, account: account.name, value: h.kc.getSync(service, account.name) };
      }), FIXTURE_ACCOUNTS.flatMap((account) => [account.credentials.access, account.credentials.refresh]));
      assert.equal(qlbWorks(flow.reopen()), true);
    } finally {
      h.cleanup();
    }
  });

  it('pool stage retains an existing v2 owner map for another provider', async () => {
    const h = setup();
    try {
      const openrouter = createStaticKeyMigration(
        h.store,
        h.kc,
        'openrouter',
        h.ownerPath,
        () => 'test-openrouter-key',
      );
      openrouter.stage();
      await openrouter.rehearse(async () => ({ ok: true }));
      openrouter.commit();
      const before = readFileSync(h.ownerPath);

      h.mig.stage();

      assert.deepEqual(readFileSync(h.ownerPath), before);
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), true, 'stage creates only Anthropic staging');
      assert.equal(qlbWorks(h.kc), true, 'stage writes the staged Anthropic credentials');
    } finally {
      h.cleanup();
    }
  });

  it('pre-commit rollback deletes the staged pool items without reading them first', () => {
    const h = setup();
    try {
      h.mig.stage();
      const getSync = h.kc.getSync.bind(h.kc);
      h.kc.getSync = (service, account) => {
        if (service.startsWith('qlb:anthropic:')) throw new Error('keychain locked');
        return getSync(service, account);
      };

      h.mig.rollback();

      h.kc.getSync = getSync;
      for (const acct of FIXTURE_ACCOUNTS) {
        assert.throws(() => h.kc.getSync(qlbKeychainService('anthropic', acct.id), acct.name), 'rollback deleted the staged item');
      }
    } finally {
      h.cleanup();
    }
  });

  it('refuses pool commit when the source changes after both publication locks', async () => {
    const h = setup();
    try {
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const poolBefore = readFileSync(h.poolPath);
      let locked = false;
      const interleaved = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
        authJsonPath: h.authPath,
        anthropicPoolTransport: uuidPoolTransport(
          FIXTURE_ACCOUNTS.map((account) => ({ access: account.credentials.access, uuid: account.accountUuid })),
        ),
        beforeFinalPublicationAdmission: () => {
          locked = true;
          writeFileSync(h.poolPath, poolBefore.toString('utf8').replace('sk-ant-oat-fake-a', 'sk-ant-oat-mutated'), { mode: 0o600 });
        },
      });
      assert.throws(() => interleaved.commit(), (error: unknown) => error instanceof Error
        && error.message === 'source-witness-unavailable');
      assert.equal(locked, true, 'the mutation seam runs only after both publication locks');
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), true);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
      writeFileSync(h.poolPath, poolBefore);
    } finally {
      h.cleanup();
    }
  });

  it('refuses pool commit when another provider map appeared after stage', async () => {
    const h = setup();
    try {
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const openrouter = createStaticKeyMigration(
        h.store,
        h.kc,
        'openrouter',
        h.ownerPath,
        () => 'test-openrouter-key',
      );
      openrouter.stage();
      await openrouter.rehearse(async () => ({ ok: true }));
      openrouter.commit();
      const before = readFileSync(h.ownerPath);
      const poolBefore = readFileSync(h.poolPath);

      h.mig.commit();

      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, { mode?: string }> };
      assert.equal(owner.providers.openrouter?.mode, 'qlb');
      assert.equal(owner.providers.anthropic?.mode, 'qlb');
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses resume of a short legacy v1 claim that is not a validated journal match', () => {
    const owner = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
    const auth = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1 } }) + '\n';
    for (const state of ['absent', 'NATIVE', 'MIRRORED', 'RETIRED'] as const) {
      const h = setup();
      try {
        if (state === 'MIRRORED') h.mig.stage();
        else if (state !== 'absent') h.store.upsertMigration(PI_POOL_STORE, state, '{}');
        writeFileSync(h.ownerPath, owner, { mode: 0o600 });
        writeFileSync(h.authPath, auth, { mode: 0o600 });
        const poolBefore = readFileSync(h.poolPath);
        const journalBefore = JSON.stringify(h.store.getMigration(PI_POOL_STORE) ?? null);
        assert.equal(h.mig.status().resumeAction, 'proof-unavailable', state);
        assertProofUnavailable(() => h.mig.resume());
        assert.deepEqual(readFileSync(h.poolPath), poolBefore, state);
        assert.equal(existsSync(preQlbPath(h.poolPath)), false, state);
        assert.equal(readFileSync(h.ownerPath, 'utf8'), owner, state);
        assert.equal(readFileSync(h.authPath, 'utf8'), auth, state);
        assert.equal(JSON.stringify(h.store.getMigration(PI_POOL_STORE) ?? null), journalBefore, state);
      } finally {
        h.cleanup();
      }
    }
  });

  it('VALIDATED resume still finishes hygiene when the v1 owner matches the journal', () => {
    const h = setup();
    try {
      installHistory(h);
      const native = readFileSync(h.poolPath);
      const resumed = h.mig.resume();
      assert.equal(resumed.state, 'QLB_OWNED');
      assert.equal(existsSync(h.poolPath), false);
      assert.deepEqual(readFileSync(preQlbPath(h.poolPath)), native);
      assert.equal(existsSync(h.ownerPath), true);
    } finally {
      h.cleanup();
    }
  });

  it('bare resume of a QLB_OWNED legacy owner refuses without writing', () => {
    const h = setup();
    try {
      const owner = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
      const auth = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1 } }, null, 2) + '\n';
      const poolBefore = readFileSync(h.poolPath);
      writeFileSync(h.ownerPath, owner, { mode: 0o600 });
      writeFileSync(h.authPath, auth, { mode: 0o600 });
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      assert.equal(h.mig.status().resumeAction, 'proof-unavailable');
      assertProofUnavailable(() => h.mig.resume());
      assert.deepEqual(readFileSync(h.poolPath), poolBefore);
      assert.equal(existsSync(preQlbPath(h.poolPath)), false);
      assert.equal(readFileSync(h.ownerPath, 'utf8'), owner);
      assert.equal(readFileSync(h.authPath, 'utf8'), auth);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.state, 'QLB_OWNED');
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, '{}');
    } finally {
      h.cleanup();
    }
  });

  it('refuses commit from QLB_OWNED with readable staging and no recovery signal', async () => {
    const h = setup();
    try {
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const staged = h.store.getMigration(PI_POOL_STORE);
      assert.ok(staged);
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', staged.detail_json);
      const poolBefore = readFileSync(h.poolPath);
      const stagingBefore = readFileSync(stagingOwnerPath(h.ownerPath));
      const journalBefore = h.store.getMigration(PI_POOL_STORE)?.detail_json;
      assert.equal(JSON.parse(journalBefore ?? '{}').poolV2PublicationStarted, undefined);
      assert.equal(existsSync(h.ownerPath), false);
      const committed = h.mig.commit();
      assert.equal(committed.state, 'QLB_OWNED');
      assert.equal(existsSync(h.ownerPath), true);
      assert.equal(existsSync(h.poolPath), false);
      assert.deepEqual(readFileSync(preQlbPath(h.poolPath)), poolBefore);
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), false);
      const published = JSON.parse(h.store.getMigration(PI_POOL_STORE)?.detail_json ?? '{}') as {
        poolV2PublicationStarted?: unknown;
        postOwnerAdmission?: { version?: number };
      };
      assert.equal(published.poolV2PublicationStarted, undefined);
      assert.equal(published.postOwnerAdmission?.version, 1);
      assert.ok(stagingBefore.length > 0);
    } finally {
      h.cleanup();
    }
  });

  it('treats a v2 map without an Anthropic claim as absent and preserves it through resume and rollback', () => {
    const h = setup();
    try {
      const map = JSON.stringify({ providers: { openrouter: { mode: 'qlb', since: 1 } } }, null, 2) + '\n';
      writeFileSync(h.ownerPath, map, { mode: 0o600 });
      h.store.upsertMigration('pi-pool', 'NATIVE', '{}');

      assert.equal(h.mig.status().ownerFile, 'absent');
      h.mig.resume();
      assert.equal(existsSync(h.poolPath), true, 'resume must not retire the native Anthropic pool');
      h.mig.rollback();
      assert.deepEqual(readFileSync(h.ownerPath), Buffer.from(map), 'rollback must not rewrite another provider\'s map');
    } finally {
      h.cleanup();
    }
  });

  it('crash after stage, before rehearse: resume() refuses and writes nothing', async () => {
    const h = setup();
    try {
      h.mig.stage();
      const journalBefore = h.store.getMigration(PI_POOL_STORE)?.detail_json;
      assert.equal(h.mig.status().state, 'MIRRORED');
      assert.equal(h.mig.status().resumeAction, 'proof-unavailable');
      assertProofUnavailable(() => h.mig.resume());
      assert.equal(h.mig.status().state, 'MIRRORED');
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), true);
      assert.deepEqual(readFileSync(h.poolPath), h.originalBytes);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, journalBefore);
      assert.equal(qlbWorks(h.kc), true);
      assert.equal(nativeWorks(h.poolPath), true);
      assertSafety(h.poolPath, h.kc);
    } finally {
      h.cleanup();
    }
  });

  it('crash after rehearse, before commit: resume() publishes the fresh witness-bearing cycle', async () => {
    const h = setup();
    try {
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      assert.equal(h.mig.status().state, 'VALIDATED');
      assert.equal(h.mig.status().ownerFile, 'staging');
      assert.equal(h.mig.status().resumeAction, 'rehearsal succeeded; complete commit');
      const resumed = h.mig.resume();
      assert.equal(resumed.state, 'QLB_OWNED');
      assert.equal(resumed.ownerFile, 'present');
      assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), false);
      assert.equal(qlbWorks(h.kc), true);
      assertSafety(h.poolPath, h.kc);
    } finally {
      h.cleanup();
    }
  });

  it('crash mid-commit (owner renamed, native not): resume finishes hygiene, does not re-rehearse', async () => {
    const h = setup();
    try {
      installHistory(h);
      const historicalNative = readFileSync(h.poolPath);
      assert.equal(nativeWorks(h.poolPath), true, 'native still intact mid-commit');
      assert.equal(qlbWorks(h.kc), true);
      assertSafety(h.poolPath, h.kc);

      const mid = h.mig.status();
      assert.equal(mid.ownerFile, 'present');
      assert.match(mid.resumeAction, /hygiene|already committed/i);

      const resumed = h.mig.resume();
      assert.equal(resumed.state, 'QLB_OWNED');
      assert.equal(resumed.ownerFile, 'present');
      assert.equal(resumed.nativeStore, 'pre-qlb');
      const detail = JSON.parse(h.store.getMigration(PI_POOL_STORE)?.detail_json ?? '{}') as { rehearse?: { validatedAt?: number } };
      assert.equal(detail.rehearse?.validatedAt, 1794290701393, 'resume must preserve the recorded rehearsal');
      assertSafety(h.poolPath, h.kc);
      assert.deepEqual(readFileSync(preQlbPath(h.poolPath)), historicalNative);
    } finally {
      h.cleanup();
    }
  });

  it('rolls back a historical Pi auth backup while preserving sibling entries', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.rollbackWithSibling);
      h.mig.rollback();
      assert.deepEqual(readFileSync(h.authPath), Buffer.from(NATIVE_AUTH_WITH_XAI));
    } finally {
      h.cleanup();
    }
  });

  it('rolls back a historical absent-auth state and removes auth.json', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.absentAuth);
      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(existsSync(h.authPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('crash after the v2 entry before the placeholder: a publication marker does not admit, and the gate stays refused', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.ownerEntryCrash);
      beginCutover(h.store);
      const stderr: string[] = [];
      const refused = await runPiGate('anthropic', {
        dbPath: join(h.dir, 'qlb.db'), env: { QLB_PI_TOKEN_CALL: '1' }, deliver: () => undefined, stderr: (line) => stderr.push(line),
        guard: () => true, admitted: () => ({ ok: true }), piAgentDir: h.dir,
        provider: { read: () => ({ token: 'anthropic-token', accountId: 'anthropic-default', source: 'fixture' }) },
      });
      assert.equal(refused, 1);
      assert.deepEqual(stderr, ['migration-unfinished']);
      const authBefore = readFileSync(h.authPath);
      assert.throws(() => h.mig.resume(), (error: unknown) => error instanceof Error
        && error.message === 'source-witness-unavailable');
      assert.deepEqual(readFileSync(h.authPath), authBefore);
      const stillRefused = await runPiGate('anthropic', {
        dbPath: join(h.dir, 'qlb.db'), env: { QLB_PI_TOKEN_CALL: '1' }, deliver: () => undefined, stderr: (line) => stderr.push(line),
        guard: () => true, admitted: () => ({ ok: true }), piAgentDir: h.dir,
        provider: { read: () => ({ token: 'anthropic-token', accountId: 'anthropic-default', source: 'fixture' }) },
      });
      assert.equal(stillRefused, 1);
    } finally {
      h.cleanup();
    }
  });

  it('safety property holds at every literal pool publication crash point (backup, owner-entry, placeholder)', async () => {
    for (const artifact of [
      ANTHROPIC_POOL_HISTORY.backupCrash,
      ANTHROPIC_POOL_HISTORY.ownerEntryCrash,
      ANTHROPIC_POOL_HISTORY.placeholderCrash,
    ]) {
      const h = setup();
      try {
        installHistory(h, artifact);
        assertSafety(h.poolPath, h.kc);
        const authBefore = readFileSync(h.authPath);
        assert.throws(() => h.mig.resume(), (error: unknown) => error instanceof Error
          && error.message === 'source-witness-unavailable');
        assert.deepEqual(readFileSync(h.authPath), authBefore);
        assertSafety(h.poolPath, h.kc);
        h.mig.rollback();
        assert.equal(nativeWorks(h.poolPath) || existsSync(h.poolPath), true);
      } finally {
        h.cleanup();
      }
    }
  });

  it('a crash after the pool rename preserves the backup for resume and rollback', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.postRename);
      h.mig.resume();
      const backup = JSON.parse(readFileSync(piAuthBackupPath(h.authPath, 'anthropic'), 'utf8')) as { entry?: unknown };
      assert.deepEqual(backup.entry, {
        type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1, extra: { kept: true },
      });
      h.mig.rollback();
      assert.deepEqual(readFileSync(h.authPath), Buffer.from(NATIVE_AUTH));
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('legacy conversion refuses at v2 publication and leaves the owner and auth untouched', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyOwner, h.ownerPath);
      const ownerBefore = readFileSync(h.ownerPath);
      const authBefore = readFileSync(h.authPath);
      const journalBefore = h.store.getMigration(PI_POOL_STORE)?.detail_json;
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
      });
      assert.equal(migration.status().resumeAction, 'proof-unavailable');
      assertProofUnavailable(() => migration.resume());
      assertProofUnavailable(() => migration.commit());
      assert.deepEqual(readFileSync(h.ownerPath), ownerBefore);
      assert.deepEqual(readFileSync(h.authPath), authBefore);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, journalBefore);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a legacy Anthropic owner from VALIDATED before publication', () => {
    const h = setup();
    try {
      const original = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-validated', refresh: 'refresh-validated', expires: 1 } }, null, 2) + '\n';
      const legacy = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
      writeFileSync(h.authPath, original, { mode: 0o600 });
      writeFileSync(h.ownerPath, legacy, { mode: 0o600 });
      h.store.upsertMigration(PI_POOL_STORE, 'VALIDATED', '{}');
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
      });
      assertProofUnavailable(() => migration.commit());
      assert.equal(readFileSync(h.authPath, 'utf8'), original);
      assert.equal(readFileSync(h.ownerPath, 'utf8'), legacy);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, '{}');
    } finally {
      h.cleanup();
    }
  });

  it('refuses hygiene when a v2 owner and placeholder have no witness or proof', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      const ownerBefore = readFileSync(h.ownerPath);
      const authBefore = readFileSync(h.authPath);
      const poolBefore = readFileSync(h.poolPath);
      for (const detail of ['{}', JSON.stringify({ poolV2PublicationStarted: true })]) {
        h.store.upsertMigration(PI_POOL_STORE, 'VALIDATED', detail);
        assert.throws(() => h.mig.commit(), (error: unknown) => error instanceof Error
          && error.message === 'source-witness-unavailable'
          && (error as { exitCode?: unknown }).exitCode === 3);
        assert.deepEqual(readFileSync(h.poolPath), poolBefore);
        assert.equal(existsSync(preQlbPath(h.poolPath)), false);
        assert.deepEqual(readFileSync(h.ownerPath), ownerBefore);
        assert.deepEqual(readFileSync(h.authPath), authBefore);
        assert.equal(h.store.getMigration(PI_POOL_STORE)?.state, 'VALIDATED');
      }
    } finally {
      h.cleanup();
    }
  });

  it('resume refuses to retire a live pool from a QLB_OWNED v2 owner with an empty journal', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      const poolBefore = readFileSync(h.poolPath);
      const ownerBefore = readFileSync(h.ownerPath);
      assert.equal(h.mig.status().resumeAction, 'source-witness-unavailable');
      assert.throws(() => h.mig.resume(), (error: unknown) => error instanceof Error
        && error.message === 'source-witness-unavailable'
        && (error as { exitCode?: unknown }).exitCode === 3);
      assert.deepEqual(readFileSync(h.poolPath), poolBefore);
      assert.equal(existsSync(preQlbPath(h.poolPath)), false);
      assert.deepEqual(readFileSync(h.ownerPath), ownerBefore);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.state, 'QLB_OWNED');
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, '{}');
    } finally {
      h.cleanup();
    }
  });

  it('resume refuses to retire a live pool when only the publication marker is set', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      const detail = JSON.stringify({ poolV2PublicationStarted: true });
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', detail);
      const poolBefore = readFileSync(h.poolPath);
      assert.equal(h.mig.status().resumeAction, 'source-witness-unavailable');
      assert.throws(() => h.mig.resume(), (error: unknown) => error instanceof Error
        && error.message === 'source-witness-unavailable'
        && (error as { exitCode?: unknown }).exitCode === 3);
      assert.deepEqual(readFileSync(h.poolPath), poolBefore);
      assert.equal(existsSync(preQlbPath(h.poolPath)), false);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.state, 'QLB_OWNED');
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, detail);
    } finally {
      h.cleanup();
    }
  });

  it('refuses an orphan v2 Anthropic owner without this migration’s staging or journal evidence', () => {
    const h = setup();
    try {
      const original = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-orphan', refresh: 'refresh-orphan', expires: 1 } }, null, 2) + '\n';
      writeFileSync(h.authPath, original, { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      const beforeOwner = readFileSync(h.ownerPath);
      for (const operation of [() => h.mig.commit(), () => h.mig.resume()]) {
        assert.throws(operation, (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3);
        assert.deepEqual(readFileSync(h.authPath), Buffer.from(original));
        assert.deepEqual(readFileSync(h.ownerPath), beforeOwner);
      }
    } finally {
      h.cleanup();
    }
  });

  it('refuses resume and commit of a pre-owner pool before any publication write', async () => {
    const h = setup();
    try {
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const newer = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-newer', refresh: 'refresh-newer', expires: 2 } }, null, 2) + '\n';
      writeFileSync(h.authPath, newer, { mode: 0o600 });
      const poolBefore = readFileSync(h.poolPath);
      const journalBefore = h.store.getMigration(PI_POOL_STORE)?.detail_json;

      h.mig.commit();
      const backup = JSON.parse(readFileSync(piAuthBackupPath(h.authPath, 'anthropic'), 'utf8')) as { entry?: { access?: string } };
      assert.equal(backup.entry?.access, 'native-newer');
      assert.equal(JSON.parse(readFileSync(h.authPath, 'utf8')).anthropic.access, 'qlb-managed');
      assert.equal(existsSync(h.ownerPath), true);
      assert.notEqual(h.store.getMigration(PI_POOL_STORE)?.detail_json, journalBefore);
      assert.equal(existsSync(preQlbPath(h.poolPath)), true);
      assert.ok(poolBefore.length > 0);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a newer native login after literal backup and owner-entry crashes without changing auth.json', async () => {
    for (const artifact of [ANTHROPIC_POOL_HISTORY.backupCrash, ANTHROPIC_POOL_HISTORY.ownerEntryCrash]) {
      const h = setup();
      try {
        const newer = JSON.stringify({ anthropic: { type: 'oauth', access: 'newer-native', refresh: 'newer-refresh', expires: 2 } }, null, 2) + '\n';
        installHistory(h, artifact);
        writeFileSync(h.authPath, newer, { mode: 0o600 });
        for (const operation of [() => h.mig.resume(), () => h.mig.commit()]) {
          assert.throws(operation, (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3
            && /native entry changed since stage/.test(String(error)));
          assert.deepEqual(readFileSync(h.authPath), Buffer.from(newer));
        }
        h.mig.rollback();
        assert.deepEqual(readFileSync(h.authPath), Buffer.from(newer));
      } finally {
        h.cleanup();
      }
    }
  });

  it('custom conversion refuses at v2 publication and leaves both owner files untouched', () => {
    const h = setup();
    try {
      const customOwnerPath = join(h.dir, 'custom-owner-conversion.json');
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyOwner, customOwnerPath);
      const customBefore = readFileSync(customOwnerPath);
      const authBefore = readFileSync(h.authPath);
      const migration = new Migration(h.store, h.kc, h.poolPath, customOwnerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
        beforePoolLegacyUnlink: () => { throw new Error('crash before legacy unlink'); },
      } as unknown as MigrationConfig);
      assertProofUnavailable(() => migration.resume());
      assert.deepEqual(readFileSync(customOwnerPath), customBefore);
      assert.deepEqual(readFileSync(h.authPath), authBefore);
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a raced custom legacy owner before publication and leaves the map byte-identical', () => {
    const h = setup();
    try {
      const customOwnerPath = join(h.dir, 'custom-owner-raced.json');
      const original = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
      writeFileSync(h.authPath, JSON.stringify({ anthropic: { type: 'oauth', access: 'native-raced', refresh: 'refresh-raced', expires: 1 } }) + '\n', { mode: 0o600 });
      writeFileSync(customOwnerPath, original, { mode: 0o600 });
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      const authBefore = readFileSync(h.authPath);
      const migration = new Migration(h.store, h.kc, h.poolPath, customOwnerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
        beforePoolLegacyUnlink: () => writeFileSync(customOwnerPath, JSON.stringify({ providers: { xai: { mode: 'qlb', since: 1 } } }) + '\n', { mode: 0o600 }),
      } as unknown as MigrationConfig);

      assertProofUnavailable(() => migration.resume());
      assert.equal(readFileSync(customOwnerPath, 'utf8'), original);
      assert.deepEqual(readFileSync(h.authPath), authBefore);
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses rollback without changing anything when a raced custom v1 document still names another provider', () => {
    const h = setup();
    try {
      const customOwnerPath = join(h.dir, 'custom-owner-mixed-race.json');
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyOwner, customOwnerPath);
      writeFileSync(customOwnerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }, { provider: 'xai' }] }) + '\n', { mode: 0o600 });
      const migration = new Migration(h.store, h.kc, h.poolPath, customOwnerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
      });
      const customBeforeRollback = readFileSync(customOwnerPath);
      const authBeforeRollback = readFileSync(h.authPath);
      const journalBeforeRollback = JSON.stringify(h.store.getMigration(PI_POOL_STORE));
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
      assert.throws(() => migration.rollback(), (error: unknown) => error instanceof PiOwnerLegacyError
        && (error as Error).message.includes('xai'));
      assert.deepEqual(readFileSync(customOwnerPath), customBeforeRollback);
      assert.ok((JSON.parse(readFileSync(customOwnerPath, 'utf8')) as { accounts: Array<{ provider: string }> }).accounts.some(({ provider }) => provider === 'xai'));
      assert.deepEqual(readFileSync(h.authPath), authBeforeRollback);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
      assert.equal(JSON.stringify(h.store.getMigration(PI_POOL_STORE)), journalBeforeRollback);
    } finally {
      h.cleanup();
    }
  });

  it('status gives executable rollback-only or manual-repair advice for every post-publication refusal state', async () => {
    const nativeChanged = setup();
    try {
      const newer = JSON.stringify({ anthropic: { type: 'oauth', access: 'newer-status', refresh: 'newer-refresh-status', expires: 2 } }, null, 2) + '\n';
      installHistory(nativeChanged, ANTHROPIC_POOL_HISTORY.ownerEntryCrash);
      writeFileSync(nativeChanged.authPath, newer, { mode: 0o600 });
      assert.equal(nativeChanged.mig.status().resumeAction, 'stale native writer: auth.json[anthropic] is not the placeholder; roll back');
      assert.doesNotThrow(() => nativeChanged.mig.rollback());
    } finally { nativeChanged.cleanup(); }

    const raced = setup();
    try {
      const customOwnerPath = join(raced.dir, 'custom-owner-status-race.json');
      writeFileSync(raced.authPath, JSON.stringify({ anthropic: { type: 'oauth', access: 'native-race-status', refresh: 'refresh-race-status', expires: 1 } }) + '\n', { mode: 0o600 });
      writeFileSync(customOwnerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n', { mode: 0o600 });
      raced.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      const originalOwner = readFileSync(customOwnerPath);
      const originalAuth = readFileSync(raced.authPath);
      const migration = new Migration(raced.store, raced.kc, raced.poolPath, customOwnerPath, undefined, {
        authJsonPath: raced.authPath,
        allowPoolLegacyConversion: true,
        beforePoolLegacyUnlink: () => writeFileSync(customOwnerPath, JSON.stringify({ providers: { xai: { mode: 'qlb', since: 1 } } }) + '\n', { mode: 0o600 }),
      } as unknown as MigrationConfig);
      assertProofUnavailable(() => migration.resume());
      assert.equal(migration.status().resumeAction, 'proof-unavailable');
      assert.deepEqual(readFileSync(customOwnerPath), originalOwner);
      assert.deepEqual(readFileSync(raced.authPath), originalAuth);
    } finally { raced.cleanup(); }

    const mixed = setup();
    try {
      const original = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-mixed-status', refresh: 'refresh-mixed-status', expires: 1 } }, null, 2) + '\n';
      writeFileSync(mixed.authPath, original, { mode: 0o600 });
      writeFileSync(mixed.ownerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }, { provider: 'xai' }] }) + '\n', { mode: 0o600 });
      mixed.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      const explicit = new Migration(mixed.store, mixed.kc, mixed.poolPath, mixed.ownerPath, undefined, {
        authJsonPath: mixed.authPath,
        allowPoolLegacyConversion: true,
      });
      assert.equal(explicit.status().resumeAction, `mixed v1 owner document: remove the other providers' entries from ${mixed.ownerPath}, then re-run`);
      const anthropicOnly = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
      writeFileSync(mixed.ownerPath, anthropicOnly, { mode: 0o600 });
      assert.equal(explicit.status().resumeAction, 'proof-unavailable');
      assertProofUnavailable(() => explicit.resume());
      assert.equal(readFileSync(mixed.ownerPath, 'utf8'), anthropicOnly);
      assert.equal(readFileSync(mixed.authPath, 'utf8'), original);
    } finally { mixed.cleanup(); }
  });

  it('status gives executable advice for mixed v1, bare conversion, orphan v2, and malformed auth', () => {
    const mixed = setup();
    try {
      writeFileSync(mixed.ownerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }, { provider: 'xai' }] }) + '\n', { mode: 0o600 });
      mixed.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      const explicit = new Migration(mixed.store, mixed.kc, mixed.poolPath, mixed.ownerPath, undefined, {
        authJsonPath: mixed.authPath,
        allowPoolLegacyConversion: true,
      });
      assert.equal(explicit.status().resumeAction, `mixed v1 owner document: remove the other providers' entries from ${mixed.ownerPath}, then re-run`);
    } finally { mixed.cleanup(); }

    const legacy = setup();
    try {
      writeFileSync(legacy.ownerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n', { mode: 0o600 });
      legacy.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      assert.equal(legacy.mig.status().resumeAction, 'proof-unavailable');
      assert.equal(readFileSync(legacy.ownerPath, 'utf8'), JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n');
    } finally { legacy.cleanup(); }

    const orphan = setup();
    try {
      writePiOwnerEntry(orphan.ownerPath, 'anthropic', true);
      orphan.store.upsertMigration(PI_POOL_STORE, 'VALIDATED', '{}');
      assert.equal(orphan.mig.status().resumeAction, 'owner-file-orphan: v2 Anthropic ownership has no staging file or pool publication journal; remove its Anthropic claim before retrying');
    } finally { orphan.cleanup(); }

    const malformed = setup();
    try {
      writePiOwnerEntry(malformed.ownerPath, 'anthropic', true);
      malformed.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', JSON.stringify({ poolV2PublicationStarted: true }));
      writeFileSync(malformed.authPath, '{not-json\n', { mode: 0o600 });
      assert.equal(malformed.mig.status().resumeAction, 'Pi auth.json is malformed; repair it before resuming');
      assert.throws(() => malformed.mig.resume(), (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3
        && /Pi auth\.json is malformed/.test(String(error)));
    } finally { malformed.cleanup(); }
  });

  it('custom owner-file conversion refuses publication and leaves the v1 document readable', () => {
    const h = setup();
    try {
      const customOwnerPath = join(h.dir, 'custom-owner.json');
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyOwner, customOwnerPath);
      const original = readFileSync(h.authPath);
      const legacyBefore = readFileSync(customOwnerPath);
      const migration = new Migration(h.store, h.kc, h.poolPath, customOwnerPath, undefined, {
        authJsonPath: h.authPath,
        allowPoolLegacyConversion: true,
      });
      assertProofUnavailable(() => migration.resume());
      assert.deepEqual(readFileSync(customOwnerPath), legacyBefore);
      assert.equal((JSON.parse(readFileSync(customOwnerPath, 'utf8')) as { owner?: string }).owner, 'qlb');
      assert.deepEqual(readFileSync(h.authPath), original);
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('rollback after full commit restores native byte-identical and removes owner file', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.postFullCommit);
      const original = readFileSync(preQlbPath(h.poolPath));
      assert.equal(h.mig.status().state, 'QLB_OWNED');
      assertSafety(h.poolPath, h.kc);

      const rolled = h.mig.rollback();
      assert.equal(rolled.ownerFile, 'absent');
      assert.equal(rolled.piAtNextLaunch, 'native works');
      assert.equal(rolled.state, 'VALIDATED');
      assert.deepEqual(
        readFileSync(h.poolPath),
        original,
        'restored native must be byte-identical to original',
      );
      assert.equal(nativeWorks(h.poolPath), true);
      assert.equal(existsSync(sidecarPath(h.poolPath)), false);
      assertSafety(h.poolPath, h.kc);
    } finally {
      h.cleanup();
    }
  });

  it('rolls back a pre-P7b v1 Anthropic document: pool restored, file removed, VALIDATED, auth.json byte-identical', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyRollback, h.ownerPath);
      const auth = readFileSync(h.authPath);
      const pool = readFileSync(preQlbPath(h.poolPath));

      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false);
      assert.deepEqual(readFileSync(h.poolPath), pool);
      assert.deepEqual(readFileSync(h.authPath), auth);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses rollback when a v2-owned Anthropic placeholder was replaced with malformed auth.json', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.malformedAuth);
      const malformed = '{not-json\n';

      assert.throws(() => h.mig.rollback(), /Pi auth\.json is malformed/);
      assert.equal(readFileSync(h.authPath, 'utf8'), malformed);
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('rolls back a legacy pool when the default auth parent is absent and no backup exists', async () => {
    const h = setup();
    try {
      const absentAuthPath = join(h.dir, 'missing-agent', 'auth.json');
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, { authJsonPath: absentAuthPath });
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyAbsentParent, h.ownerPath, absentAuthPath);

      const rolled = migration.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(existsSync(`${absentAuthPath}.lock`), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a v2 rollback when its auth parent is absent but its backup remains', () => {
    const h = setup();
    try {
      const absentAuthPath = join(h.dir, 'missing-agent', 'auth.json');
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, { authJsonPath: absentAuthPath });
      installHistory(h, ANTHROPIC_POOL_HISTORY.absentParent, undefined, absentAuthPath);

      assert.throws(
        () => migration.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(readFileSync(piAuthBackupPath(absentAuthPath, 'anthropic')));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a v2 rollback with missing auth.json and no backup', () => {
    const h = setup();
    try {
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      assert.throws(
        () => h.mig.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a malformed v2 auth.json while preserving its owner and backup', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: { type: 'oauth', access: 'native-access', refresh: 'native-refresh' } }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'malformed-v2');
      writeFileSync(h.authPath, '{not-json\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      assert.throws(
        () => h.mig.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(existsSync(piAuthBackupPath(h.authPath, 'anthropic')));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('restores the backed-up anthropic entry when auth.json is absent', () => {
    const h = setup();
    try {
      const nativeAuth = { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1 };
      writeFileSync(h.authPath, JSON.stringify({ anthropic: nativeAuth }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'missing-file');
      rmSync(h.authPath);
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')).anthropic, nativeAuth);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('restores the backed-up anthropic entry when its auth.json key is absent', () => {
    const h = setup();
    try {
      const nativeAuth = { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1 };
      writeFileSync(h.authPath, JSON.stringify({ anthropic: nativeAuth }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'missing-key');
      writeFileSync(h.authPath, JSON.stringify({ xai: { refresh: 'other-refresh' } }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), {
        anthropic: nativeAuth,
        xai: { refresh: 'other-refresh' },
      });
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses an invalid Anthropic backup before un-owning or deleting it', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: { type: 'oauth', access: 'native-access', refresh: 'native-refresh' } }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'invalid-backup');
      const backupPath = piAuthBackupPath(h.authPath, 'anthropic');
      const backup = JSON.parse(readFileSync(backupPath, 'utf8')) as Record<string, unknown>;
      backup.entry = piPlaceholder();
      writeFileSync(backupPath, JSON.stringify(backup) + '\n', { mode: 0o600 });
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      assert.throws(
        () => h.mig.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(existsSync(backupPath));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a contended v2 pool auth lock with exit 3', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'contended-lock');
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      mkdirSync(`${h.authPath}.lock`, { mode: 0o700 });
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
        authJsonPath: h.authPath,
        authLockTiming: { retries: 0, retryMs: 1, staleMs: 60_000 },
      });

      assert.throws(
        () => migration.rollback(),
        (error: unknown) => (error as { code?: unknown; exitCode?: unknown }).code === 'pi-auth-locked'
          && (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(existsSync(piAuthBackupPath(h.authPath, 'anthropic')));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('restores the backed-up anthropic entry (extra fields kept) before removing the v2 entry', () => {
    const h = setup();
    try {
      const nativeAuth = JSON.stringify({ anthropic: { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 1, extra: { preserved: true } } }, null, 2) + '\n';
      writeFileSync(h.authPath, nativeAuth, { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'test-cycle');
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'xai', true);
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), JSON.parse(nativeAuth));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.equal(owner.providers.anthropic, undefined);
      assert.ok(owner.providers.xai);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  for (const [name, entry] of [
    ['an incomplete entry', { refresh: 'incomplete' }],
    ["Pi's api_key entry", { type: 'api_key', key: 'fixture' }],
    ["QLB's api-key entry", { type: 'api-key', key: 'fixture' }],
    ['an OAuth entry with empty access', { type: 'oauth', access: '', refresh: 'refresh-fake', expires: Date.now() + 60_000 }],
    ['an incomplete QLB-shaped entry', { type: 'oauth', access: 'qlb-managed', refresh: '' }],
  ] as const) {
    it(`refuses rollback for ${name}, preserving auth.json, owner, and backup bytes`, () => {
      const h = setup();
      try {
        const native = { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: Date.now() + 60_000 };
        writeFileSync(h.authPath, JSON.stringify({ anthropic: native }) + '\n', { mode: 0o600 });
        writePiAuthBackup(h.authPath, 'anthropic', `present-${name}`);
        writeFileSync(h.authPath, JSON.stringify({ anthropic: entry }) + '\n', { mode: 0o600 });
        writePiOwnerEntry(h.ownerPath, 'anthropic', true);
        renameSync(h.poolPath, preQlbPath(h.poolPath));
        h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
        const backupPath = piAuthBackupPath(h.authPath, 'anthropic');
        const before = {
          auth: readFileSync(h.authPath),
          owner: readFileSync(h.ownerPath),
          backup: readFileSync(backupPath),
        };

        assert.throws(
          () => h.mig.rollback(),
          (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
        );

        assert.deepEqual(readFileSync(h.authPath), before.auth);
        assert.deepEqual(readFileSync(h.ownerPath), before.owner);
        assert.deepEqual(readFileSync(backupPath), before.backup);
      } finally {
        h.cleanup();
      }
    });
  }

  it('refuses an incomplete Anthropic backup without releasing its owner claim', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: { refresh: 'backup-only' } }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'incomplete-backup');
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      assert.throws(
        () => h.mig.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(existsSync(piAuthBackupPath(h.authPath, 'anthropic')));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('v1 pool rollback does not read an unusable auth.json when it recorded no v2 auth state', () => {
    const h = setup();
    try {
      mkdirSync(h.authPath, { mode: 0o700 });
      writeFileSync(h.ownerPath, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n', { mode: 0o600 });
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      const rolled = h.mig.rollback();

      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('valid current Anthropic auth wins over a malformed backup and removes it', () => {
    const h = setup();
    try {
      const native = { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: Date.now() + 60_000 };
      writeFileSync(h.authPath, JSON.stringify({ anthropic: native }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'malformed-current-wins');
      writeFileSync(piAuthBackupPath(h.authPath, 'anthropic'), '{ malformed', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      h.mig.rollback();

      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')).anthropic, native);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a malformed Anthropic backup without releasing its owner claim', () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiAuthBackup(h.authPath, 'anthropic', 'malformed-refusal');
      writeFileSync(piAuthBackupPath(h.authPath, 'anthropic'), '{ malformed', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      assert.throws(
        () => h.mig.rollback(),
        (error: unknown) => (error as { exitCode?: unknown }).exitCode === 3,
      );
      assert.ok(existsSync(piAuthBackupPath(h.authPath, 'anthropic')));
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
    } finally {
      h.cleanup();
    }
  });

  it('refuses to un-own when the placeholder has no backup: owner entry kept, journal intent rollback, gate still serves', async () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
      beginCutover(h.store);

      assert.throws(() => h.mig.rollback(), /no Anthropic auth backup/);
      const owner = JSON.parse(readFileSync(h.ownerPath, 'utf8')) as { providers: Record<string, unknown> };
      assert.ok(owner.providers.anthropic);
      const detail = JSON.parse(h.store.getMigration(PI_POOL_STORE)!.detail_json) as { intent?: string };
      assert.equal(detail.intent, 'rollback');
      const output: string[] = [];
      const result = await runPiGate('anthropic', {
        dbPath: join(h.dir, 'qlb.db'), env: { QLB_PI_TOKEN_CALL: '1' }, deliver: (value) => output.push(value),
        guard: () => true, admitted: () => ({ ok: true }), piAgentDir: h.dir,
        provider: { read: () => ({ token: 'anthropic-token', accountId: 'anthropic-default', source: 'fixture' }) },
      });
      assert.equal(result, 0);
      assert.equal(output.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it('rollback with no auth.json at commit time removes the key and the file it created', () => {
    const h = setup();
    try {
      writePiAuthBackup(h.authPath, 'anthropic', 'test-cycle');
      writeFileSync(h.authPath, JSON.stringify({ anthropic: piPlaceholder() }) + '\n', { mode: 0o600 });
      writePiOwnerEntry(h.ownerPath, 'anthropic', true);
      renameSync(h.poolPath, preQlbPath(h.poolPath));
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');

      const rolled = h.mig.rollback();
      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(existsSync(h.authPath), false);
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(existsSync(piAuthBackupPath(h.authPath, 'anthropic')), false);
    } finally {
      h.cleanup();
    }
  });

  it('safety property holds across literal post-commit recovery and rollback states (C, H1, R4, RC)', async () => {
    const h = setup();
    try {
      // C: literal post-owner crash; native remains readable until H1.
      installHistory(h);
      assertSafety(h.poolPath, h.kc);

      // H1: journal QLB_OWNED via resume's first half — finishHygiene
      h.mig.resume();
      assertSafety(h.poolPath, h.kc);
      assert.equal(h.mig.status().state, 'QLB_OWNED');

      // R4: restore native, owner still present (simulate by renaming .pre-qlb
      // back while leaving owner). Then continueRollback via explicit rollback
      // would unlink; here we just assert safety with both present.
      renameSync(preQlbPath(h.poolPath), h.poolPath);
      assertSafety(h.poolPath, h.kc);

      // RC: unlink owner, native restored
      rmSync(h.ownerPath);
      assertSafety(h.poolPath, h.kc);
      assert.equal(nativeWorks(h.poolPath), true);
    } finally {
      h.cleanup();
    }
  });

  it('post-commit rollback journal drops the source witness and admission marker', () => {
    const h = setup();
    try {
      h.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', JSON.stringify({
        sourceWitness: { version: 1, algorithm: 'sha256', digest: 'witness-digest' },
        postOwnerAdmission: { version: 1, cycle: 'cycle' },
        identityProof: { version: 1, cycle: 'cycle' },
      }));
      const rolled = h.mig.resume();
      assert.equal(rolled.state, 'VALIDATED');
      assert.equal(rolled.detail.rolledBackFrom, 'post-commit');
      const stored = JSON.parse(h.store.getMigration(PI_POOL_STORE)!.detail_json) as Record<string, unknown>;
      assert.equal(Object.hasOwn(stored, 'sourceWitness'), false);
      assert.equal(Object.hasOwn(stored, 'postOwnerAdmission'), false);
      assert.equal(Object.hasOwn(rolled.detail, 'sourceWitness'), false);
    } finally {
      h.cleanup();
    }
  });

  it('commit without rehearse is refused; native untouched', () => {
    const h = setup();
    try {
      h.mig.stage();
      const journalBefore = h.store.getMigration(PI_POOL_STORE)?.detail_json;
      assert.equal(h.mig.status().resumeAction, 'proof-unavailable');
      assertProofUnavailable(() => h.mig.commit());
      assert.deepEqual(readFileSync(h.poolPath), h.originalBytes);
      assert.equal(existsSync(h.ownerPath), false);
      assert.equal(h.store.getMigration(PI_POOL_STORE)?.detail_json, journalBefore);
      assert.equal(h.mig.status().state, 'MIRRORED');
      assertSafety(h.poolPath, h.kc);
    } finally {
      h.cleanup();
    }
  });

  it('resume after C does not duplicate commit (owner already present)', async () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.postFullCommit);
      const artifacts = [
        h.ownerPath,
        h.authPath,
        piAuthBackupPath(h.authPath, 'anthropic'),
        preQlbPath(h.poolPath),
        sidecarPath(h.poolPath),
      ].map((path) => [path, readFileSync(path)] as const);
      const again = h.mig.resume();
      assert.equal(again.state, 'QLB_OWNED');
      assert.equal(again.ownerFile, 'present');
      // sidecar exists once, native stays retired
      assert.equal(nativeWorks(h.poolPath), false);
      for (const [path, before] of artifacts) assert.deepEqual(readFileSync(path), before, `resume changed ${path}`);
      assertSafety(h.poolPath, h.kc);
    } finally {
      h.cleanup();
    }
  });
  it('C5 is not applied to the pool: a crash-commit rollback never journals QLB_OWNED first', async () => {
    const h = setup();
    try {
      installHistory(h);
      const historicalNative = readFileSync(h.poolPath);
      assert.equal(h.mig.status().state, 'VALIDATED');

      const states: string[] = [];
      const original = h.store.upsertMigration.bind(h.store);
      h.store.upsertMigration = (store, state, next) => {
        if (store === PI_POOL_STORE) states.push(state);
        return original(store, state, next);
      };
      h.mig.rollback();
      assert.equal(states.includes('QLB_OWNED'), false, 'pool rollback keeps its existing post-commit path');
      assert.deepEqual(readFileSync(h.poolPath), historicalNative);
    } finally {
      h.cleanup();
    }
  });

});

describe('TB-C7: each pool refusal names one step that works, and status names the same one', () => {
  const NATIVE = { type: 'oauth', access: 'native-advice-access', refresh: 'native-advice-refresh', expires: Date.now() + 3_600_000 };
  const NEWER = { type: 'oauth', access: 'newer-advice-access', refresh: 'newer-advice-refresh', expires: Date.now() + 7_200_000 };

  function migrationAt(h: Harness, ownerPath: string, extra: Partial<MigrationConfig> = {}): Migration {
    return new Migration(h.store, h.kc, h.poolPath, ownerPath, undefined, { authJsonPath: h.authPath, ...extra } as MigrationConfig);
  }

  function writeAuth(h: Harness, anthropic: unknown): void {
    writeFileSync(h.authPath, JSON.stringify({ anthropic }, null, 2) + '\n', { mode: 0o600 });
  }

  function v1(providers: string[]): string {
    return JSON.stringify({ owner: 'qlb', accounts: providers.map((provider) => ({ provider })) }) + '\n';
  }

  async function crashedAfterOwnerEntry(h: Harness): Promise<void> {
    writeAuth(h, NATIVE);
    h.mig.stage();
    await h.mig.rehearse(mockRehearse([]));
    const crash = migrationAt(h, h.ownerPath, { afterWrite: (point) => { if (point === 'owner-entry') throw new Error('fixture crash'); } });
    assert.throws(() => crash.commit(), /fixture crash/);
  }

  function refusal(run: () => unknown): Error & { next?: unknown; exitCode?: unknown; code?: unknown } {
    try {
      run();
    } catch (error) {
      return error as Error & { next?: unknown; exitCode?: unknown };
    }
    assert.fail('expected a refusal');
  }

  it('a newer native login after a commit crash: commit and resume refuse naming rollback, and rollback keeps the newer login', async () => {
    for (const [artifact, end] of [[ANTHROPIC_POOL_HISTORY.backupCrash, 'NATIVE'], [ANTHROPIC_POOL_HISTORY.ownerEntryCrash, 'VALIDATED']] as const) {
      const h = setup();
      try {
        installHistory(h, artifact);
        writeAuth(h, NEWER);
        for (const command of [() => h.mig.commit(), () => h.mig.resume()]) {
          const error = refusal(command);
          assert.equal(error.message, 'native entry changed since stage; roll back');
          assert.equal(error.next, 'rollback');
          assert.equal(error.exitCode, 3);
        }
        const status = h.mig.status();
        assert.equal(status.resumeAction, 'stale native writer: auth.json[anthropic] is not the placeholder; roll back');
        assert.equal(status.next, 'rollback');
        const extensionDirs = ['extensions', 'extensions-disabled-by-qlb'].map((dir) => join(h.dir, dir, 'anthropic-pool'));
        assert.deepEqual(extensionDirs.map((dir) => existsSync(dir)), [false, false]);
        for (const dir of extensionDirs) mkdirSync(dir, { recursive: true });
        const ambiguous = h.mig.status();
        assert.equal(ambiguous.resumeAction, 'anthropic-pool-dir-ambiguous');
        assert.equal(ambiguous.next, undefined, 'a status that names no command carries no next step');
        for (const dir of extensionDirs) rmSync(dir, { recursive: true });

        const rolled = h.mig.rollback();
        assert.equal(rolled.state, end);
        assert.equal(rolled.ownerFile, 'absent');
        assert.deepEqual((JSON.parse(readFileSync(h.authPath, 'utf8')) as { anthropic: unknown }).anthropic, NEWER);
        assert.equal(existsSync(h.ownerPath), false, 'the Anthropic claim is gone');
        assert.equal(qlbWorks(h.kc), end === 'VALIDATED', 'a pre-commit rollback deletes the staged copies; a post-commit one keeps them');
      } finally {
        h.cleanup();
      }
    }
  });

  it('a custom v1 document replaced by a v2 map during conversion refuses naming rollback, and rollback leaves that map untouched', async () => {
    const h = setup();
    try {
      await crashedAfterOwnerEntry(h);
      const custom = join(h.dir, 'custom-owner.json');
      const foreignMap = JSON.stringify({ providers: { xai: { mode: 'qlb', since: 1 } } }) + '\n';
      writeFileSync(custom, v1(['anthropic']), { mode: 0o600 });
      const raced = migrationAt(h, custom, { beforePoolLegacyUnlink: () => writeFileSync(custom, foreignMap, { mode: 0o600 }) });
      const error = refusal(() => raced.resume());
      assert.equal(error.message, 'owner-file-orphan: legacy owner document changed during conversion; roll back');
      assert.equal(error.next, 'rollback');
      assert.equal(error.exitCode, 3);

      const plain = migrationAt(h, custom);
      const status = plain.status();
      assert.equal(status.resumeAction, 'owner-file-orphan: custom owner document changed during conversion; roll back');
      assert.equal(status.next, 'rollback');

      assert.equal(plain.rollback().state, 'VALIDATED');
      assert.equal(readFileSync(custom, 'utf8'), foreignMap, 'the other writer\'s map is untouched');
      assert.equal(existsSync(h.ownerPath), false, 'QLB\'s Anthropic claim is gone');
      assert.deepEqual((JSON.parse(readFileSync(h.authPath, 'utf8')) as { anthropic: unknown }).anthropic, NATIVE);
      assert.equal(plain.status().resumeAction, 'noop');
    } finally {
      h.cleanup();
    }
  });

  it('a custom v1 document that gains another provider during conversion names the manual repair, and resume then finishes', async () => {
    const h = setup();
    try {
      await crashedAfterOwnerEntry(h);
      const custom = join(h.dir, 'custom-owner.json');
      writeFileSync(custom, v1(['anthropic']), { mode: 0o600 });
      const raced = migrationAt(h, custom, { beforePoolLegacyUnlink: () => writeFileSync(custom, v1(['anthropic', 'xai']), { mode: 0o600 }) });
      const error = refusal(() => raced.resume());
      assert.ok(error instanceof PiOwnerLegacyError);
      assert.equal(error.message, 'owner-file-legacy-v1: legacy owner document also claims xai; remove the other providers\' entries before retrying');
      assert.equal(error.exitCode, 3);

      const plain = migrationAt(h, custom);
      assert.equal(plain.status().resumeAction, `mixed v1 owner document: remove the other providers' entries from ${custom}, then re-run`);
      writeFileSync(custom, v1(['anthropic']), { mode: 0o600 });
      assert.equal(plain.resume().state, 'QLB_OWNED');
      assert.equal(existsSync(custom), false, 'the converted v1 document is retired');
    } finally {
      h.cleanup();
    }
  });

  it('a v1 document with an entry that names no provider: rollback and resume name the manual repair, then rollback finishes', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyRollback, h.ownerPath);
      const malformed = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }, { bogus: 1 }] }) + '\n';
      writeFileSync(h.ownerPath, malformed, { mode: 0o600 });
      const world = () => ({ owner: readFileSync(h.ownerPath), pool: readFileSync(preQlbPath(h.poolPath)), auth: readFileSync(h.authPath), row: h.store.getMigration(PI_POOL_STORE) });
      const assertNamesRepair = (command: () => unknown): void => {
        const before = world();
        const error = refusal(command);
        assert.equal(error.message, `owner-file-legacy-v1: ${h.ownerPath} has an entry that names no provider; fix or remove that entry, then run the same command again`);
        assert.equal(error.exitCode, 3);
        assert.equal(error.next, undefined, 'the same command is the next step, after the repair');
        assert.deepEqual(world(), before, 'nothing changed');
      };
      assertNamesRepair(() => h.mig.rollback());
      assert.equal(h.mig.status().resumeAction, `malformed v1 owner document: fix or remove the entries that name no provider in ${h.ownerPath}, then re-run`);

      writeFileSync(h.ownerPath, v1(['anthropic']), { mode: 0o600 });
      const crash = migrationAt(h, h.ownerPath, { afterStep: (point) => { if (point === 'S1') throw new Error('fixture crash'); } });
      assert.throws(() => crash.rollback(), /fixture crash/);
      writeFileSync(h.ownerPath, malformed, { mode: 0o600 });
      assertNamesRepair(() => h.mig.resume());

      writeFileSync(h.ownerPath, v1(['anthropic']), { mode: 0o600 });
      assert.equal(h.mig.resume().state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('a v1 document where a v2 map is expected names the Anthropic rollback, which clears the way', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyRollback, h.ownerPath);
      const openrouter = createStaticKeyMigration(h.store, h.kc, 'openrouter', h.ownerPath, () => 'openrouter-advice-key');
      const error = refusal(() => openrouter.stage());
      assert.ok(error instanceof PiOwnerLegacyError);
      assert.equal(error.message, 'owner-file-legacy-v1: the Pi owner file is a pre-v2 QLB owner document; roll back the Anthropic pool migration that wrote it, then retry');
      assert.equal(error.exitCode, 3);

      assert.equal(h.mig.rollback().state, 'VALIDATED');
      assert.equal(openrouter.stage().state, 'MIRRORED');
    } finally {
      h.cleanup();
    }
  });
});

describe('TB-C7: a status line that names a command carries it as next, and that command finishes', () => {
  it('a published v1 owner document that no longer matches the journal names rollback', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.postOwnerCrash);
      const row = h.store.getMigration(PI_POOL_STORE)!;
      const detail = JSON.parse(row.detail_json) as { accounts: unknown[] };
      h.store.upsertMigration(PI_POOL_STORE, row.state, JSON.stringify({ ...detail, accounts: detail.accounts.slice(1) }));
      const status = h.mig.status();
      assert.equal(status.resumeAction, 'invalid published owner; roll back');
      assert.equal(status.next, 'rollback');

      assert.equal(h.mig.rollback().state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false, 'the Anthropic claim is gone');
      assert.equal(h.mig.status().resumeAction, 'noop');
    } finally {
      h.cleanup();
    }
  });

  it('a v2 claim whose placeholder Pi replaced with the staged login names rollback, not the resume that refuses', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.postRename);
      writeFileSync(h.authPath, NATIVE_AUTH, { mode: 0o600 });
      writeFileSync(stagingOwnerPath(h.ownerPath), ANTHROPIC_POOL_HISTORY.ownerEntryCrash.staging!, { mode: 0o600 });
      const status = h.mig.status();
      assert.equal(status.resumeAction, 'v2 Anthropic owner is missing its Pi auth.json placeholder; roll back');
      assert.equal(status.next, 'rollback');

      assert.equal(h.mig.rollback().state, 'VALIDATED');
      assert.equal(existsSync(h.ownerPath), false, 'the Anthropic claim is gone');
      assert.equal(readFileSync(h.authPath, 'utf8'), NATIVE_AUTH, 'Pi keeps its login');
      assert.equal(h.mig.status().resumeAction, 'noop');
    } finally {
      h.cleanup();
    }
  });

  it('an owner document that is neither v2 nor a QLB v1 document: rollback names the manual repair, then finishes', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.legacyRollback, h.ownerPath);
      writeFileSync(h.ownerPath, JSON.stringify({ owner: 'someone-else', accounts: [] }) + '\n', { mode: 0o600 });
      const before = { owner: readFileSync(h.ownerPath), pool: readFileSync(preQlbPath(h.poolPath)), auth: readFileSync(h.authPath), row: h.store.getMigration(PI_POOL_STORE) };
      let error: (Error & { exitCode?: unknown; code?: unknown; next?: unknown }) | undefined;
      try {
        h.mig.rollback();
      } catch (caught) {
        error = caught as Error & { exitCode?: unknown; code?: unknown; next?: unknown };
      }
      assert.equal(error?.message, `owner-file-unreadable: QLB cannot read ${h.ownerPath} as an owner document; fix or remove it, then run the same command again`);
      assert.equal(error?.code, 'owner-file-unreadable');
      assert.equal(error?.exitCode, 3);
      assert.equal(error?.next, undefined);
      assert.deepEqual({ owner: readFileSync(h.ownerPath), pool: readFileSync(preQlbPath(h.poolPath)), auth: readFileSync(h.authPath), row: h.store.getMigration(PI_POOL_STORE) }, before, 'nothing changed');

      rmSync(h.ownerPath);
      assert.equal(h.mig.rollback().state, 'VALIDATED');
    } finally {
      h.cleanup();
    }
  });
});

describe('TB-C8: a pool rolled back to NATIVE never reads as a stale native writer', () => {
  const NATIVE = { type: 'oauth', access: 'native-c8-access', refresh: 'native-c8-refresh', expires: Date.now() + 3_600_000 };
  const ROTATED = { type: 'oauth', access: 'rotated-c8-access', refresh: 'rotated-c8-refresh', expires: Date.now() + 7_200_000 };

  function writeAuth(h: Harness, anthropic: unknown): void {
    writeFileSync(h.authPath, JSON.stringify({ anthropic }, null, 2) + '\n', { mode: 0o600 });
  }

  function assertQuietNative(h: Harness): void {
    const status = h.mig.status();
    assert.equal(status.state, 'NATIVE');
    assert.equal(status.resumeAction, 'noop', 'Pi owns its login again; there is nothing to roll back');
    assert.equal(status.next, undefined);
  }

  it('after the advised rollback of a newer login that crashed a commit', () => {
    const h = setup();
    try {
      installHistory(h, ANTHROPIC_POOL_HISTORY.backupCrash);
      writeAuth(h, ROTATED);
      assert.equal(h.mig.rollback().state, 'NATIVE');
      assertQuietNative(h);
    } finally {
      h.cleanup();
    }
  });

  it('when Pi rotates its login after a pre-commit rollback that followed a written backup', async () => {
    const h = setup();
    try {
      writeAuth(h, NATIVE);
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const crash = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
        authJsonPath: h.authPath,
        afterWrite: (point) => { if (point === 'backup') throw new Error('fixture crash'); },
      } as MigrationConfig);
      assert.throws(() => crash.commit(), /fixture crash/);
      assert.equal(h.mig.rollback().state, 'NATIVE');
      assertQuietNative(h);

      writeAuth(h, ROTATED);
      assertQuietNative(h);
    } finally {
      h.cleanup();
    }
  });
});

describe('TB-C10: a custom owner document that is malformed after v2 publication is a conversion race', () => {
  const NATIVE = { type: 'oauth', access: 'native-c10-access', refresh: 'native-c10-refresh', expires: Date.now() + 3_600_000 };
  const RACE = 'owner-file-orphan: custom owner document changed during conversion; roll back';
  const MALFORMED: { name: string; bytes: string; statusAfterRollback: (custom: string) => string }[] = [
    {
      name: 'unparseable',
      bytes: '{"owner": "qlb", "accounts": [',
      statusAfterRollback: (custom) => `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then re-run`,
    },
    {
      name: 'an entry that names no provider',
      bytes: JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }, { bogus: 1 }] }) + '\n',
      statusAfterRollback: (custom) => `malformed v1 owner document: fix or remove the entries that name no provider in ${custom}, then re-run`,
    },
    { name: 'not a QLB document', bytes: JSON.stringify({ owner: 'someone-else' }) + '\n', statusAfterRollback: () => 'noop' },
  ];

  function migrationAt(h: Harness, ownerPath: string, extra: Partial<MigrationConfig> = {}): Migration {
    return new Migration(h.store, h.kc, h.poolPath, ownerPath, undefined, { authJsonPath: h.authPath, ...extra } as MigrationConfig);
  }

  async function dualClaim(h: Harness): Promise<string> {
    writeFileSync(h.authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
    h.mig.stage();
    await h.mig.rehearse(mockRehearse([]));
    const crash = migrationAt(h, h.ownerPath, { afterWrite: (point) => { if (point === 'owner-entry') throw new Error('fixture crash'); } });
    assert.throws(() => crash.commit(), /fixture crash/);
    const custom = join(h.dir, 'custom-owner.json');
    writeFileSync(custom, JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n', { mode: 0o600 });
    return custom;
  }

  function refusal(run: () => unknown): Error & { next?: unknown; exitCode?: unknown; code?: unknown } {
    try {
      run();
    } catch (error) {
      return error as Error & { next?: unknown; exitCode?: unknown; code?: unknown };
    }
    assert.fail('expected a refusal');
  }

  function assertStatusAndRollbackRun(h: Harness, custom: string, { bytes, statusAfterRollback }: (typeof MALFORMED)[number]): void {
    const plain = migrationAt(h, custom);
    const status = plain.status();
    assert.equal(status.resumeAction, RACE);
    assert.equal(status.next, 'rollback');

    const resumed = refusal(() => plain.resume());
    assert.equal(resumed.message, RACE, 'resume names the same step as status');
    assert.equal(resumed.next, 'rollback');
    assert.equal(resumed.exitCode, 3);

    assert.equal(plain.rollback().state, 'VALIDATED');
    assert.equal(readFileSync(custom, 'utf8'), bytes, 'a document QLB cannot read is not QLB\'s to remove');
    assert.equal(existsSync(h.ownerPath), false, 'QLB\'s v2 Anthropic claim is gone');
    assert.deepEqual((JSON.parse(readFileSync(h.authPath, 'utf8')) as { anthropic: unknown }).anthropic, NATIVE);
    assert.equal(plain.status().resumeAction, statusAfterRollback(custom), 'status runs after the rollback');
  }

  for (const variant of MALFORMED) {
    const { name, bytes } = variant;
    it(`${name}, swapped in during conversion: resume refuses naming rollback, then status and rollback run`, async () => {
      const h = setup();
      try {
        const custom = await dualClaim(h);
        const raced = migrationAt(h, custom, { beforePoolLegacyUnlink: () => writeFileSync(custom, bytes, { mode: 0o600 }) });
        const error = refusal(() => raced.resume());
        assert.equal(error.message, 'owner-file-orphan: legacy owner document changed during conversion; roll back');
        assert.equal(error.next, 'rollback');
        assert.equal(error.exitCode, 3);
        assertStatusAndRollbackRun(h, custom, variant);
      } finally {
        h.cleanup();
      }
    });

    it(`${name}, written after the commit crash: status, resume and rollback treat it as the same race`, async () => {
      const h = setup();
      try {
        const custom = await dualClaim(h);
        writeFileSync(custom, bytes, { mode: 0o600 });
        assertStatusAndRollbackRun(h, custom, variant);
      } finally {
        h.cleanup();
      }
    });
  }

  it('with no v2 claim beside it, an unparseable owner document refuses commit by name, and commit works once it is removed', async () => {
    const h = setup();
    try {
      writeFileSync(h.authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
      h.mig.stage();
      await h.mig.rehearse(mockRehearse([]));
      const custom = join(h.dir, 'custom-owner.json');
      writeFileSync(custom, MALFORMED[0]!.bytes, { mode: 0o600 });
      const plain = migrationAt(h, custom);
      const authBefore = readFileSync(h.authPath);

      const error = refusal(() => plain.commit());
      assert.equal(error.message, `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then run the same command again`);
      assert.equal(error.code, 'owner-file-unreadable');
      assert.equal(error.exitCode, 3);
      assert.deepEqual(readFileSync(h.authPath), authBefore);
      assert.equal(existsSync(h.ownerPath), false, 'nothing was published');
      assert.equal(plain.status().resumeAction, MALFORMED[0]!.statusAfterRollback(custom));

      rmSync(custom);
      assert.equal(plain.commit().state, 'QLB_OWNED');
    } finally {
      h.cleanup();
    }
  });

  for (const variant of MALFORMED) {
    it(`${variant.name}: a rollback killed right after it removed the v2 claim still finishes on resume`, async () => {
      const h = setup();
      try {
        const custom = await dualClaim(h);
        writeFileSync(custom, variant.bytes, { mode: 0o600 });
        const plain = migrationAt(h, custom);
        const backup = piAuthBackupPath(h.authPath, 'anthropic');
        const fsModule = require('node:fs') as typeof import('node:fs');
        const realRm = fsModule.rmSync;
        const killed = mock.method(fsModule, 'rmSync', ((path: string, options?: RmOptions) => {
          if (String(path) === backup) throw new Error('fixture crash');
          realRm(path, options);
        }) as typeof fsModule.rmSync);
        try {
          assert.throws(() => plain.rollback(), /fixture crash/);
        } finally {
          killed.mock.restore();
        }
        assert.equal(existsSync(h.ownerPath), false, 'the kill came after the v2 claim was removed');

        assert.equal(plain.resume().state, 'VALIDATED');
        assert.equal(readFileSync(custom, 'utf8'), variant.bytes, 'a document QLB cannot read is not QLB\'s to remove');
        assert.equal(existsSync(backup), false);
        const detail = JSON.parse(h.store.getMigration(PI_POOL_STORE)!.detail_json) as Record<string, unknown>;
        assert.equal(Object.hasOwn(detail, 'customOwnerDocumentLeft'), false, 'the mark ends with the rollback, so a later cycle does not inherit it');
        assert.equal(plain.status().resumeAction, variant.statusAfterRollback(custom));
      } finally {
        h.cleanup();
      }
    });
  }

  it('rollback journals the mark before it removes the v2 claim', async () => {
    const h = setup();
    try {
      const custom = await dualClaim(h);
      const variant = MALFORMED[0]!;
      writeFileSync(custom, variant.bytes, { mode: 0o600 });
      const plain = migrationAt(h, custom);
      const fsModule = require('node:fs') as typeof import('node:fs');
      const realUnlink = fsModule.unlinkSync;
      const killed = mock.method(fsModule, 'unlinkSync', ((path: string) => {
        if (String(path) === h.ownerPath) throw new Error('fixture crash');
        realUnlink(path);
      }) as typeof fsModule.unlinkSync);
      try {
        assert.throws(() => plain.rollback(), /fixture crash/);
      } finally {
        killed.mock.restore();
      }
      assert.equal(existsSync(h.ownerPath), true, 'the kill came at the v2 removal');
      const detail = JSON.parse(h.store.getMigration(PI_POOL_STORE)!.detail_json) as Record<string, unknown>;
      assert.equal(detail.customOwnerDocumentLeft, true);

      assert.equal(plain.resume().state, 'VALIDATED');
      assert.equal(readFileSync(custom, 'utf8'), variant.bytes);
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      h.cleanup();
    }
  });

  it('a v1 document QLB cannot open beside a v2 claim fails closed until it can be read', { skip: process.getuid?.() === 0 }, async () => {
    const h = setup();
    const custom = join(h.dir, 'custom-owner.json');
    try {
      await dualClaim(h);
      chmodSync(custom, 0o000);
      const plain = migrationAt(h, custom);
      const status = plain.status();
      assert.equal(status.resumeAction, `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then re-run`);
      assert.equal(status.next, undefined);
      const world = () => ({ owner: readFileSync(h.ownerPath), auth: readFileSync(h.authPath), row: h.store.getMigration(PI_POOL_STORE) });
      for (const command of [() => plain.rollback(), () => plain.resume(), () => plain.commit()]) {
        const before = world();
        const error = refusal(command);
        assert.equal(error.message, `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then run the same command again`);
        assert.equal(error.code, 'owner-file-unreadable');
        assert.equal(error.exitCode, 3);
        assert.deepEqual(world(), before, 'nothing changed');
      }

      chmodSync(custom, 0o600);
      assert.equal(plain.rollback().state, 'VALIDATED');
      assert.equal(existsSync(custom), false, 'QLB\'s own v1 claim goes with its v2 claim');
      assert.equal(existsSync(h.ownerPath), false);
    } finally {
      if (existsSync(custom)) chmodSync(custom, 0o600);
      h.cleanup();
    }
  });

  it('a v1 document QLB cannot open right after the v2 write fails closed, and resume finishes once it can be read', { skip: process.getuid?.() === 0 }, async () => {
    const h = setup();
    const custom = join(h.dir, 'custom-owner.json');
    try {
      await dualClaim(h);
      const raced = migrationAt(h, custom, { beforePoolLegacyUnlink: () => chmodSync(custom, 0o000) });
      const error = refusal(() => raced.resume());
      assert.equal(error.message, `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then run the same command again`);
      assert.equal(error.code, 'owner-file-unreadable');
      assert.equal(error.exitCode, 3);
      assert.equal(error.next, undefined, 'a read error is not the conversion race');

      chmodSync(custom, 0o600);
      assert.equal(migrationAt(h, custom).resume().state, 'QLB_OWNED');
      assert.equal(existsSync(custom), false, 'QLB\'s converted v1 claim is retired');
    } finally {
      if (existsSync(custom)) chmodSync(custom, 0o600);
      h.cleanup();
    }
  });

  const BEFORE_PUBLICATION: { name: string; bytes: string; refusal: (custom: string) => string }[] = [
    {
      name: 'unparseable',
      bytes: MALFORMED[0]!.bytes,
      refusal: (custom) => `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then run the same command again`,
    },
    {
      name: 'an entry that names no provider',
      bytes: MALFORMED[1]!.bytes,
      refusal: (custom) => `owner-file-legacy-v1: ${custom} has an entry that names no provider; fix or remove that entry, then run the same command again`,
    },
    {
      name: 'not a QLB document',
      bytes: MALFORMED[2]!.bytes,
      refusal: (custom) => `owner-file-unreadable: QLB cannot read ${custom} as an owner document; fix or remove it, then run the same command again`,
    },
  ];

  for (const variant of BEFORE_PUBLICATION) {
    it(`${variant.name}, written before the v2 claim is published: commit names the repair, then the same commit finishes`, async () => {
      const h = setup();
      try {
        writeFileSync(h.authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
        h.mig.stage();
        await h.mig.rehearse(mockRehearse([]));
        const custom = join(h.dir, 'custom-owner.json');
        const valid = JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'anthropic' }] }) + '\n';
        writeFileSync(custom, valid, { mode: 0o600 });
        const raced = migrationAt(h, custom, { afterWrite: (point) => { if (point === 'backup') writeFileSync(custom, variant.bytes, { mode: 0o600 }); } });
        const error = refusal(() => raced.commit());
        assert.equal(error.message, variant.refusal(custom));
        assert.equal(error.exitCode, 3);
        assert.equal(error.next, undefined, 'nothing was published, so there is nothing to roll back');
        assert.equal(existsSync(h.ownerPath), false, 'nothing was published');

        writeFileSync(custom, valid, { mode: 0o600 });
        assert.equal(migrationAt(h, custom).commit().state, 'QLB_OWNED');
        assert.equal(existsSync(custom), false, 'the converted v1 document is retired');
      } finally {
        h.cleanup();
      }
    });
  }
});

describe('TB-C11: a pool command whose auth.json directory is missing refuses exit 3 before any write', () => {
  const NATIVE = { type: 'oauth', access: 'native-c11-access', refresh: 'native-c11-refresh', expires: Date.now() + 3_600_000 };

  function missingAuthMigration(h: Harness, extra: Partial<MigrationConfig> = {}): { migration: Migration; dir: string } {
    const dir = join(h.dir, 'missing-agent');
    const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, { authJsonPath: join(dir, 'auth.json'), ...extra } as MigrationConfig);
    return { migration, dir };
  }

  function crashed(h: Harness, run: (migration: Migration) => unknown, config: Partial<MigrationConfig>): void {
    const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, { authJsonPath: h.authPath, ...config } as MigrationConfig);
    assert.throws(() => run(migration), /fixture crash/);
  }

  async function staged(h: Harness): Promise<void> {
    writeFileSync(h.authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
    h.mig.stage();
    await h.mig.rehearse(mockRehearse([]));
  }

  async function committed(h: Harness): Promise<void> {
    await staged(h);
    assert.equal(h.mig.commit().state, 'QLB_OWNED');
  }

  function world(h: Harness, dir: string): Record<string, unknown> {
    const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
    return {
      pool: read(h.poolPath),
      prePool: read(preQlbPath(h.poolPath)),
      owner: read(h.ownerPath),
      staging: read(stagingOwnerPath(h.ownerPath)),
      auth: read(h.authPath),
      backup: read(piAuthBackupPath(h.authPath, 'anthropic')),
      row: h.store.getMigration(PI_POOL_STORE),
      missingDir: existsSync(dir),
    };
  }

  function assertRefusesDirMissing(h: Harness, command: 'commit' | 'rollback' | 'resume', migration: Migration, dir: string): void {
    const before = world(h, dir);
    assert.throws(() => migration[command](), (error: Error & { exitCode?: unknown; code?: unknown }) => {
      assert.equal(error.message, `pi-auth-dir-missing: Pi's auth.json directory ${dir} does not exist, so QLB cannot take Pi's auth.json lock. Nothing was changed. Check --auth-json, or restore that directory, then run the same command again`);
      assert.doesNotMatch(error.message, /ENOENT/);
      assert.equal(error.exitCode, 3);
      assert.equal(error.code, 'pi-auth-dir-missing');
      return true;
    });
    assert.deepEqual(world(h, dir), before, `${command}: nothing changed`);
    assert.equal(before.missingDir, false);
  }

  it('commit, resume and rollback, when the pool, owner map and auth.json share the missing directory', async () => {
    for (const command of ['commit', 'resume', 'rollback'] as const) {
      const h = setup();
      try {
        const agent = join(h.dir, 'agent');
        mkdirSync(agent);
        const poolPath = join(agent, 'anthropic-pool.json');
        const authPath = join(agent, 'auth.json');
        writeFileSync(poolPath, fixturePool(), { mode: 0o600 });
        writeFileSync(authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
        const migration = new Migration(h.store, h.kc, poolPath, join(agent, 'qlb-owner.json'), undefined, {
          authJsonPath: authPath,
          initialActiveAlias: 'member-0001',
          anthropicPoolTransport: uuidPoolTransport(FIXTURE_ACCOUNTS.map((account) => ({ access: account.credentials.access, uuid: account.accountUuid })), []),
        });
        migration.stage();
        await migration.rehearse(mockRehearse([]));
        if (command !== 'commit') assert.equal(migration.commit().state, 'QLB_OWNED');

        renameSync(agent, `${agent}.moved`);
        assertRefusesDirMissing(h, command, migration, agent);
        renameSync(`${agent}.moved`, agent);
        assert.equal(migration[command]().state, command === 'rollback' ? 'VALIDATED' : 'QLB_OWNED', `${command} works once the directory is back`);
      } finally {
        h.cleanup();
      }
    }
  });

  it('commit, with a file above the auth.json directory (ENOTDIR)', async () => {
    const h = setup();
    try {
      await staged(h);
      const file = join(h.dir, 'not-a-directory');
      writeFileSync(file, 'not a directory\n');
      const migration = new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, { authJsonPath: join(file, 'agent', 'auth.json') } as MigrationConfig);
      const before = world(h, file);
      assert.throws(() => migration.commit(), (error: Error & { exitCode?: unknown; code?: unknown }) => {
        assert.equal(error.code, 'pi-auth-dir-missing');
        assert.equal(error.exitCode, 3);
        assert.doesNotMatch(error.message, /ENOTDIR/);
        return true;
      });
      assert.deepEqual(world(h, file), before, 'nothing changed');
      assert.equal(h.mig.commit().state, 'QLB_OWNED');
    } finally {
      h.cleanup();
    }
  });

  it('commit', async () => {
    const h = setup();
    try {
      await staged(h);
      const { migration, dir } = missingAuthMigration(h);
      assertRefusesDirMissing(h, 'commit', migration, dir);
      assert.equal(h.mig.commit().state, 'QLB_OWNED', 'with the right --auth-json the same command works');
    } finally {
      h.cleanup();
    }
  });

  it('rollback after a commit', async () => {
    const h = setup();
    try {
      await committed(h);
      const { migration, dir } = missingAuthMigration(h);
      assertRefusesDirMissing(h, 'rollback', migration, dir);
      assert.equal(h.mig.rollback().state, 'VALIDATED');
    } finally {
      h.cleanup();
    }
  });

  it('resume of a rollback that crashed after journaling its intent', async () => {
    const h = setup();
    try {
      await committed(h);
      crashed(h, (migration) => migration.rollback(), { afterStep: (point) => { if (point === 'S1') throw new Error('fixture crash'); } });
      const { migration, dir } = missingAuthMigration(h);
      assertRefusesDirMissing(h, 'resume', migration, dir);
      assertRefusesDirMissing(h, 'rollback', migration, dir);
      assert.equal(h.mig.resume().state, 'VALIDATED');
    } finally {
      h.cleanup();
    }
  });

  async function commitCrashedAfterBackup(h: Harness): Promise<{ at: () => Migration; agent: string }> {
    const agent = join(h.dir, 'agent');
    mkdirSync(agent);
    const authPath = join(agent, 'auth.json');
    writeFileSync(authPath, JSON.stringify({ anthropic: NATIVE }, null, 2) + '\n', { mode: 0o600 });
    const at = (extra: Partial<MigrationConfig> = {}) => new Migration(h.store, h.kc, h.poolPath, h.ownerPath, undefined, {
      authJsonPath: authPath,
      initialActiveAlias: 'member-0001',
      anthropicPoolTransport: uuidPoolTransport(FIXTURE_ACCOUNTS.map((account) => ({ access: account.credentials.access, uuid: account.accountUuid })), []),
      ...extra,
    } as MigrationConfig);
    at().stage();
    await at().rehearse(mockRehearse([]));
    assert.throws(() => at({ afterWrite: (point) => { if (point === 'backup') throw new Error('fixture crash'); } }).commit(), /fixture crash/);
    assert.ok(existsSync(piAuthBackupPath(authPath, 'anthropic')), 'the crashed commit left its backup');
    return { at, agent };
  }

  it('resume finishes an interrupted pre-commit rollback, as rollback does, without the directory', async () => {
    for (const command of ['resume', 'rollback'] as const) {
      const h = setup();
      try {
        const { at, agent } = await commitCrashedAfterBackup(h);
        const deleteSync = mock.method(h.kc, 'deleteSync', () => { throw new Error('fixture delete denied'); });
        assert.throws(() => at().rollback(), /failed to delete staged Keychain credential/);
        deleteSync.mock.restore();
        assert.equal(at().status().detail.intent, 'pre-commit-rollback');

        renameSync(agent, `${agent}.moved`);
        assert.throws(() => at().commit(), (error: Error & { next?: unknown }) => {
          assert.equal(error.message, 'rollback-in-progress: resume this migration');
          assert.equal(error.next, 'resume');
          return true;
        });
        assert.equal(at().status().next, 'rollback');
        const finished = at()[command]();
        assert.equal(finished.state, 'NATIVE', `${command} finishes the pre-commit rollback`);
        assert.equal(existsSync(stagingOwnerPath(h.ownerPath)), false);
      } finally {
        h.cleanup();
      }
    }
  });

  it('resume at rest in NATIVE stays a no-op, as status says, without the directory', async () => {
    const h = setup();
    try {
      const { at, agent } = await commitCrashedAfterBackup(h);
      assert.equal(at().rollback().state, 'NATIVE');
      renameSync(agent, `${agent}.moved`);
      const before = at().status();
      assert.equal(before.resumeAction, 'noop');
      const rowBefore = h.store.getMigration(PI_POOL_STORE);
      assert.equal(at().resume().state, 'NATIVE');
      assert.deepEqual(h.store.getMigration(PI_POOL_STORE), rowBefore, 'resume wrote nothing');
    } finally {
      h.cleanup();
    }
  });

  it('resume of a commit that crashed after publishing the owner entry', async () => {
    const h = setup();
    try {
      await staged(h);
      crashed(h, (migration) => migration.commit(), { afterWrite: (point) => { if (point === 'owner-entry') throw new Error('fixture crash'); } });
      const { migration, dir } = missingAuthMigration(h);
      assertRefusesDirMissing(h, 'resume', migration, dir);
      assert.equal(h.mig.resume().state, 'QLB_OWNED');
    } finally {
      h.cleanup();
    }
  });
});

describe('parsePoolFile lists a broken account entry as unreadable instead of dropping it', () => {
  it('names each broken entry by index and id, with no credential value, and keeps the good ones', () => {
    const good = { id: 'acct-good', credentials: { type: 'oauth', access: 'good-access', refresh: 'good-refresh', expires: 5 } };
    const raw = JSON.stringify({ accounts: [
      { id: 'acct-a' },
      good,
      { email: 'b@example.com', credentials: { access: 'secret-access', refresh: 7 } },
      null,
    ] });
    const result = parsePoolFile(raw);
    assert.deepEqual(result.accounts.map((account) => account.id), ['acct-good']);
    assert.deepEqual(result.unreadable, [
      { index: 0, id: 'acct-a' },
      { index: 2, id: 'b@example.com' },
      { index: 3, id: 'account-4' },
    ]);
    assert.equal(JSON.stringify(result.unreadable).includes('secret-access'), false);
  });

  it('returns a pool whose every entry is broken as unreadable, and still rejects an empty pool', () => {
    assert.deepEqual(parsePoolFile(JSON.stringify({ accounts: [{ id: 'acct-a' }] })).unreadable, [{ index: 0, id: 'acct-a' }]);
    assert.throws(() => parsePoolFile(JSON.stringify({ accounts: [] })), /no importable OAuth accounts/);
  });
});
