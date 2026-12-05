import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { parseArgs, prepareCommandArgv, runMigrate } from '../src/app';
import { config } from '../src/config';
import { piPlaceholder } from '../src/pi-placeholder';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import {
  ADAPTER_ACCOUNT_IDS,
  createSingleGrantMigration,
  createStaticKeyMigration,
  stagingOwnerPath,
  type MigrationConfig,
} from '../src/migration';
import {
  createDrillFixture,
  cutOver,
  dropQlbRestoreSources,
  expireQlbGrant,
  gate,
  nativeGrant,
  readJson,
  refusal,
  stageAndRehearse,
  statusJson,
  writeAuthEntry,
  type DrillFixture,
  type DrillProvider,
  type OAuthProvider,
} from '../test-support/pi-rollback-scenarios';

let fx: DrillFixture | undefined;
afterEach(() => { fx?.close(); fx = undefined; });

function fixture(rootPrefix?: string): DrillFixture {
  fx = createDrillFixture(rootPrefix);
  return fx;
}

function destination(provider: DrillProvider): string {
  return qlbKeychainService(provider, 'default');
}

function readItem(service: string): string | undefined {
  try {
    return platformKeychain.getSync(service, QLB_KEYCHAIN_ACCOUNT);
  } catch {
    return undefined;
  }
}

function plant(service: string, value: string): void {
  platformKeychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, value);
}

function keptStash(provider: OAuthProvider, cleanedAt: number): string {
  return qlbKeychainService(provider, `kept:${new Date(cleanedAt).toISOString()}`);
}

function keychainWith(overrides: Partial<Pick<KeychainBackend, 'getSync' | 'setSync' | 'deleteSync'>>): KeychainBackend {
  return Object.assign(Object.create(platformKeychain) as KeychainBackend, overrides);
}

function singleGrant(f: DrillFixture, provider: OAuthProvider, keychain: KeychainBackend, config: Omit<MigrationConfig, 'kind' | 'provider' | 'authJsonKey'> = {}) {
  return createSingleGrantMigration(f.store, keychain, provider, f.authJsonPath, f.ownerPath, provider, config);
}

function stagedGrantBytes(provider: OAuthProvider): string {
  const grant = nativeGrant(provider, 'native', 4_102_444_800_000);
  return JSON.stringify({
    access: grant.access,
    refresh: grant.refresh,
    expires: grant.expires,
    generation: 0,
    writtenBy: 'migrate-stage',
    extra: { type: 'oauth', authJsonKey: provider },
  });
}

async function keptCopy(f: DrillFixture, provider: OAuthProvider): Promise<{ kept: string; cleanedAt: number }> {
  await cutOver(f, provider);
  writeAuthEntry(f, provider, nativeGrant(provider, 'relogin'));
  const migration = f.migration(provider);
  migration.rollback();
  const lastRollback = (statusJson(migration).detail as { lastRollback?: { keychainDisposition?: string; cleanedAt?: number } }).lastRollback;
  assert.equal(lastRollback?.keychainDisposition, 'keep');
  const kept = readItem(destination(provider));
  assert.ok(kept, 'the hand-back kept QLB\'s copy in the shared item');
  return { kept, cleanedAt: lastRollback.cleanedAt as number };
}

function assertNothingStaged(f: DrillFixture, provider: DrillProvider): void {
  assert.equal(f.store.getMigration(`pi-${provider}`), null, 'no journal row');
  assert.equal(existsSync(stagingOwnerPath(f.ownerPath, provider)), false, 'no staging owner file');
  assert.equal(f.store.getAccount(ADAPTER_ACCOUNT_IDS[provider]), null, 'no account row');
}

describe('migrate stage: an occupied qlb:<p>:default item is never destroyed', () => {
  for (const provider of ['xai', 'kimi-coding', 'openrouter'] as const) {
    it(`${provider}: an item this migration cannot account for refuses destination-occupied and changes nothing`, () => {
      const f = fixture();
      const foreign = JSON.stringify({ unrelated: 'pre-existing' });
      plant(destination(provider), foreign);

      const refused = refusal(() => f.migration(provider).stage());

      assert.match(refused.message, /^destination-occupied: /);
      assert.ok(refused.message.includes(`${destination(provider)} (account qlb)`), refused.message);
      assert.equal(refused.exitCode, 3);
      assert.equal(readItem(destination(provider)), foreign, 'the item is byte-identical');
      assertNothingStaged(f, provider);
    });
  }

  it('xai: an item byte-identical to the staged copy is no loss, so stage proceeds', () => {
    const f = fixture();
    const grant = nativeGrant('xai', 'native', 4_102_444_800_000);
    writeAuthEntry(f, 'xai', grant);
    const identical = stagedGrantBytes('xai');
    plant(destination('xai'), identical);

    const status = f.migration('xai').stage();

    assert.equal(status.state, 'MIRRORED');
    assert.equal(readItem(destination('xai')), identical);
  });

  it('openrouter: an item byte-identical to the staged copy is no loss, so stage proceeds', () => {
    const f = fixture();
    const identical = JSON.stringify({ type: 'api-key', access: 'openrouter-native-key', writtenBy: 'migrate-stage' });
    plant(destination('openrouter'), identical);

    assert.equal(f.migration('openrouter').stage().state, 'MIRRORED');
    assert.equal(readItem(destination('openrouter')), identical);
  });

  it('kimi-coding: re-staging from MIRRORED replaces this migration\'s own staged copy', () => {
    const f = fixture();
    f.migration('kimi-coding').stage();
    const first = readItem(destination('kimi-coding'));
    writeAuthEntry(f, 'kimi-coding', nativeGrant('kimi-coding', 'rotated'));

    assert.equal(f.migration('kimi-coding').stage().state, 'MIRRORED');

    const second = readItem(destination('kimi-coding'));
    assert.notEqual(second, first);
    assert.match(second ?? '', /kimi-coding-rotated-refresh/);
  });

  it('openrouter: re-staging from MIRRORED replaces this migration\'s own staged copy', () => {
    const f = fixture();
    createStaticKeyMigration(f.store, platformKeychain, 'openrouter', f.ownerPath, () => 'older-native-key').stage();
    assert.match(readItem(destination('openrouter')) ?? '', /older-native-key/);

    assert.equal(f.migration('openrouter').stage().state, 'MIRRORED');
    assert.match(readItem(destination('openrouter')) ?? '', /openrouter-native-key/);
  });

  it('a Keychain read that fails with anything but not-found refuses keychain-unavailable and changes nothing', () => {
    const f = fixture();
    const keychain = keychainWith({
      getSync: (service, account) => {
        if (service === destination('xai')) throw new Error('keychain locked');
        return platformKeychain.getSync(service, account);
      },
    });

    const refused = refusal(() => singleGrant(f, 'xai', keychain).stage());

    assert.match(refused.message, /^keychain-unavailable/);
    assert.equal(refused.exitCode, 3);
    assert.equal(readItem(destination('xai')), undefined);
    assertNothingStaged(f, 'xai');
  });
});

describe('migrate stage over a copy a hand-back kept (OQ-7 c1)', () => {
  it('stashes the kept copy at qlb:<p>:kept:<ISO cleanedAt>, then stages; pre-commit rollback leaves the stash', async () => {
    const f = fixture();
    const { kept, cleanedAt } = await keptCopy(f, 'kimi-coding');

    const staged = f.migration('kimi-coding').stage();

    assert.equal(staged.state, 'MIRRORED');
    assert.equal(readItem(keptStash('kimi-coding', cleanedAt)), kept, 'the kept copy is preserved byte-identical');
    assert.match(readItem(destination('kimi-coding')) ?? '', /kimi-coding-relogin-refresh/, 'stage wrote Pi\'s current login');

    const rolledBack = f.migration('kimi-coding').rollback();

    assert.equal(rolledBack.state, 'NATIVE');
    assert.equal(readItem(destination('kimi-coding')), undefined, 'pre-commit rollback deleted the staged copy');
    assert.equal(readItem(keptStash('kimi-coding', cleanedAt)), kept, 'the kept copy survives the rollback');
  });

  it('a crash after the stash re-runs to one stash equal to the kept copy', async () => {
    const f = fixture();
    const { kept, cleanedAt } = await keptCopy(f, 'xai');
    const crashing = f.migration('xai', {
      afterStep: (point) => { if ((point as string) === 'S1-kept-stash') throw new Error('crash'); },
    });

    assert.throws(() => crashing.stage(), /crash/);
    assert.equal(readItem(keptStash('xai', cleanedAt)), kept);
    assert.equal(readItem(destination('xai')), kept, 'the crash came before the stage write');

    assert.equal(f.migration('xai').stage().state, 'MIRRORED');
    assert.equal(readItem(keptStash('xai', cleanedAt)), kept);
    assert.match(readItem(destination('xai')) ?? '', /xai-relogin-refresh/);
  });

  it('a stash already holding different bytes refuses kept-copy-stash-occupied and changes nothing', async () => {
    const f = fixture();
    const { kept, cleanedAt } = await keptCopy(f, 'xai');
    const other = JSON.stringify({ unrelated: 'other-stash' });
    plant(keptStash('xai', cleanedAt), other);
    const before = f.store.getMigration('pi-xai');

    const refused = refusal(() => f.migration('xai').stage());

    assert.match(refused.message, /^kept-copy-stash-occupied: /);
    assert.equal(refused.exitCode, 3);
    assert.equal(readItem(destination('xai')), kept);
    assert.equal(readItem(keptStash('xai', cleanedAt)), other);
    assert.deepEqual(f.store.getMigration('pi-xai'), before, 'the journal is unchanged');
  });

  it('a stash write that does not read back refuses kept-copy-stash-unverified and leaves no stash', async () => {
    const f = fixture();
    const { kept, cleanedAt } = await keptCopy(f, 'xai');
    const before = f.store.getMigration('pi-xai');
    const keychain = keychainWith({
      setSync: (service, account, value) => platformKeychain.setSync(service, account, service.includes(':kept:') ? 'torn' : value),
    });

    const refused = refusal(() => singleGrant(f, 'xai', keychain).stage());

    assert.match(refused.message, /^kept-copy-stash-unverified/);
    assert.equal(refused.exitCode, 3);
    assert.equal(readItem(keptStash('xai', cleanedAt)), undefined);
    assert.equal(readItem(destination('xai')), kept);
    assert.deepEqual(f.store.getMigration('pi-xai'), before, 'the journal is unchanged');
  });
});

describe('a refreshed grant that a hand-back kept is never destroyed by a later sitting', () => {
  async function refreshedKeptGrant(f: DrillFixture): Promise<{ refreshed: string; cleanedAt: number }> {
    await cutOver(f, 'xai');
    expireQlbGrant('xai');
    const served = await gate(f, 'xai');
    assert.equal(served.code, 0, served.stderr.join('\n'));
    const refreshed = readItem(destination('xai'));
    assert.match(refreshed ?? '', /"writtenBy":"single-consume"/);
    writeAuthEntry(f, 'xai', nativeGrant('xai', 'relogin'));
    const rolledBack = f.migration('xai').rollback();
    const lastRollback = (statusJson(f.migration('xai')).detail as { lastRollback?: { keychainDisposition?: string; cleanedAt?: number } }).lastRollback;
    assert.equal(rolledBack.state, 'NATIVE');
    assert.equal(lastRollback?.keychainDisposition, 'keep');
    assert.equal(readItem(destination('xai')), refreshed, 'the refreshed grant exists only in the shared item');
    return { refreshed: refreshed as string, cleanedAt: lastRollback.cleanedAt as number };
  }

  it('stage, a failed rehearse and rollback leave the refreshed grant preserved', async () => {
    const f = fixture();
    const { refreshed, cleanedAt } = await refreshedKeptGrant(f);

    f.migration('xai').stage();
    await assert.rejects(f.migration('xai').rehearse(async () => ({ ok: false, error: 'rehearse HTTP 401' })));
    assert.equal(f.migration('xai').rollback().state, 'NATIVE');

    assert.equal(readItem(keptStash('xai', cleanedAt)), refreshed);
  });

  it('a crash after the MIRRORED journal leaves the refreshed grant stashed, and stage runs again', async () => {
    const f = fixture();
    const { refreshed, cleanedAt } = await refreshedKeptGrant(f);
    const crashing = f.migration('xai', {
      afterStep: (point) => { if (point === 'S1-stage') throw new Error('crash'); },
    });

    assert.throws(() => crashing.stage(), /crash/);
    assert.equal(statusJson(f.migration('xai')).state, 'MIRRORED');
    assert.equal(readItem(keptStash('xai', cleanedAt)), refreshed);

    assert.equal(f.migration('xai').stage().state, 'MIRRORED');
    assert.equal(f.migration('xai').rollback().state, 'NATIVE');

    assert.equal(readItem(destination('xai')), undefined);
    assert.equal(readItem(keptStash('xai', cleanedAt)), refreshed);
  });
});

describe('an interrupted re-stage recovers by running stage again', () => {
  it('kimi-coding: a crash after the MIRRORED journal of a second stage does not block the next one', () => {
    const f = fixture();
    f.migration('kimi-coding').stage();
    writeAuthEntry(f, 'kimi-coding', nativeGrant('kimi-coding', 'rotated'));
    const crashing = f.migration('kimi-coding', {
      afterStep: (point) => { if (point === 'S1-stage') throw new Error('crash'); },
    });

    assert.throws(() => crashing.stage(), /crash/);

    assert.equal(f.migration('kimi-coding').stage().state, 'MIRRORED');
    assert.match(readItem(destination('kimi-coding')) ?? '', /kimi-coding-rotated-refresh/);
    assert.equal(f.migration('kimi-coding').rollback().state, 'NATIVE');
    assert.equal(readItem(destination('kimi-coding')), undefined);
  });
});

describe('pre-commit rollback deletes only the copy this migration staged', () => {
  it('xai: a MIRRORED journal whose item holds another credential refuses re-stage, and rollback leaves the item', () => {
    const f = fixture();
    f.migration('xai').stage();
    const other = JSON.stringify({ ...JSON.parse(readItem(destination('xai')) as string), refresh: 'xai-other-refresh', writtenBy: 'single-consume' });
    plant(destination('xai'), other);

    assert.match(refusal(() => f.migration('xai').stage()).message, /^destination-occupied: /);
    assert.equal(f.migration('xai').rollback().state, 'NATIVE');
    assert.equal(readItem(destination('xai')), other);
  });

  for (const access of ['someone-elses-key', 'openrouter-native-key']) {
    it(`openrouter: a rollback at rest leaves an item it did not stage (${access})`, () => {
      const f = fixture();
      f.migration('openrouter').stage();
      assert.equal(f.migration('openrouter').rollback().state, 'NATIVE');
      assert.equal(readItem(destination('openrouter')), undefined, 'the staged copy was deleted');
      const foreign = JSON.stringify({ type: 'api-key', access, writtenBy: 'pi-migrate' });
      plant(destination('openrouter'), foreign);

      f.migration('openrouter').rollback();

      assert.equal(readItem(destination('openrouter')), foreign);
    });
  }
});

describe('stage guard edge cases', () => {
  it('a kept-copy stash read that fails with anything but not-found refuses keychain-unavailable and writes nothing', async () => {
    const f = fixture();
    const { kept } = await keptCopy(f, 'xai');
    const before = f.store.getMigration('pi-xai');
    const keychain = keychainWith({
      getSync: (service, account) => {
        if (service.includes(':kept:')) throw new Error('keychain locked');
        return platformKeychain.getSync(service, account);
      },
    });

    const refused = refusal(() => singleGrant(f, 'xai', keychain).stage());

    assert.match(refused.message, /^keychain-unavailable/);
    assert.equal(readItem(destination('xai')), kept);
    assert.deepEqual(f.store.getMigration('pi-xai'), before);
  });

  for (const [name, account, disposition] of [
    ['a keep journal that names the legacy per-account item', {}, 'keep'],
    ['a journal whose hand-back deleted its copy', { keychain: { service: 'qlb:xai:default', account: 'qlb' } }, 'delete'],
  ] as const) {
    it(`${name} does not authorize replacing the shared item`, () => {
      const f = fixture();
      f.store.upsertMigration('pi-xai', 'NATIVE', JSON.stringify({
        accounts: [{ id: ADAPTER_ACCOUNT_IDS.xai, provider: 'xai', label: 'Grok (xAI)', fingerprint: 'fp', ...account }],
        lastRollback: { keychainDisposition: disposition, cleanedAt: 1 },
      }));
      const foreign = JSON.stringify({ unrelated: 'pre-existing' });
      plant(destination('xai'), foreign);

      assert.match(refusal(() => f.migration('xai').stage()).message, /^destination-occupied: /);
      assert.equal(readItem(destination('xai')), foreign);
      assert.equal(readItem(keptStash('xai', 1)), undefined);
    });
  }
});

describe('no-restore-source names a resume command that works from that state', () => {
  function splitLikeShell(command: string): string[] {
    const words = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
    return words.split('\0').slice(0, -1);
  }

  for (const confirm of [true, false]) {
    it(`advice ${confirm ? 'with' : 'without'} --confirm-real-cutover parses to the same migration and resumes it`, async () => {
      mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });
      const f = fixture("qlb tb drill it's-");
      await cutOver(f, 'xai');
      dropQlbRestoreSources(f, 'xai');
      const db = relative(process.cwd(), f.dbPath);
      const argv = ['migrate', 'rollback', '--provider', 'xai', '--auth-json', f.authJsonPath, '--owner-file', f.ownerPath, '--db', db];
      if (confirm) argv.push('--confirm-real-cutover');
      const rollbackOpts = parseArgs(prepareCommandArgv(['node', 'qlb', ...argv]));

      const processArgv = process.argv;
      process.argv = ['node', 'qlb', '--db-path', db, ...argv];
      const error = await runMigrate(rollbackOpts as Parameters<typeof runMigrate>[0]).then(
        () => assert.fail('expected no-restore-source'),
        (err: unknown) => err as Error & { exitCode?: unknown },
      ).finally(() => { process.argv = processArgv; });
      assert.match(error.message, /^no-restore-source: /);
      assert.equal(error.exitCode, 3);
      const command = /`([^`]+)`$/.exec(error.message)?.[1];
      assert.ok(command, error.message);

      const words = splitLikeShell(command);
      assert.deepEqual(words.slice(0, 5), ['qlb', '--db-path', f.dbPath, 'migrate', 'resume'], 'global config flags are echoed as absolute paths');
      const resumeOpts = parseArgs(prepareCommandArgv(['node', ...words]));
      assert.deepEqual(resumeOpts, { ...rollbackOpts, sub: 'resume', db: f.dbPath } as typeof rollbackOpts);

      const relogin = nativeGrant('xai', 'relogin');
      writeAuthEntry(f, 'xai', relogin);
      assert.equal(await runMigrate(resumeOpts as Parameters<typeof runMigrate>[0]), 0);

      assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
      assert.deepEqual(readJson(f.authJsonPath).xai, relogin, 'the native login is kept');
    });
  }
});

describe('pre-commit rollback keeps the staged copy when Pi no longer holds a login', () => {
  function withoutRefresh(f: DrillFixture, provider: OAuthProvider): Record<string, unknown> {
    const { refresh: _refresh, ...entry } = readJson<Record<string, Record<string, unknown>>>(f.authJsonPath)[provider] ?? {};
    return entry;
  }

  for (const provider of ['xai', 'kimi-coding'] as const) {
    for (const [state, entry] of [
      ['entry missing', () => undefined],
      ['refresh missing or empty', (f: DrillFixture) => withoutRefresh(f, provider)],
      ['QLB placeholder', () => piPlaceholder()],
    ] as const) {
      it(`${provider}: ${state} after rehearse refuses commit, rollback and resume, and keeps the item`, async () => {
        const f = fixture();
        await stageAndRehearse(f.migration(provider));
        const staged = readItem(destination(provider));
        assert.ok(staged);
        writeAuthEntry(f, provider, entry(f));

        const commit = refusal(() => f.migration(provider).commit());
        assert.match(commit.message, new RegExp(`^native entry missing since stage: Pi's auth.json has no usable ${provider} login \\(${state}\\)`));
        assert.ok(commit.message.includes(`then \`qlb migrate rollback --provider ${provider}\` or stage again`), commit.message);

        const rollback = refusal(() => f.migration(provider).rollback());
        assert.match(rollback.message, new RegExp(`^pi-login-missing: Pi's auth.json has no usable ${provider} login \\(${state}\\)`));
        assert.ok(rollback.message.includes(`${destination(provider)} (account qlb)`), rollback.message);
        assert.equal(rollback.exitCode, 3);
        const resume = refusal(() => f.migration(provider).resume());
        assert.match(resume.message, /^native entry missing since stage: /, 'resume of a staged VALIDATED migration goes forward to commit');
        assert.ok(resume.message.includes(`then \`qlb migrate rollback --provider ${provider}\` or stage again`), resume.message);
        assert.equal(readItem(destination(provider)), staged, 'the staged copy is kept');
        assert.equal(statusJson(f.migration(provider)).state, 'VALIDATED');

        writeAuthEntry(f, provider, nativeGrant(provider, 'relogin'));
        assert.equal(f.migration(provider).rollback().state, 'NATIVE');
        assert.equal(readItem(destination(provider)), undefined, 'with a login back in Pi, rollback deletes the staged copy');
      });
    }
  }

  it('resume of a MIRRORED migration takes the pre-commit rollback path and refuses the same way', () => {
    const f = fixture();
    f.migration('kimi-coding').stage();
    const staged = readItem(destination('kimi-coding'));
    writeAuthEntry(f, 'kimi-coding', undefined);

    const refused = refusal(() => f.migration('kimi-coding').resume());

    assert.match(refused.message, /^pi-login-missing: Pi's auth.json has no usable kimi-coding login \(entry missing\)/);
    assert.equal(refused.exitCode, 3);
    assert.equal(readItem(destination('kimi-coding')), staged);
    assert.equal(statusJson(f.migration('kimi-coding')).state, 'MIRRORED');
  });

  it('with no staged copy left to lose, a missing Pi login does not block rollback', async () => {
    const f = fixture();
    await stageAndRehearse(f.migration('xai'));
    writeAuthEntry(f, 'xai', undefined);
    platformKeychain.deleteSync(destination('xai'), QLB_KEYCHAIN_ACCOUNT);

    assert.equal(f.migration('xai').rollback().state, 'NATIVE');
  });

  it('a changed but usable Pi login still reads as changed, and rollback deletes the staged copy', async () => {
    const f = fixture();
    await stageAndRehearse(f.migration('xai'));
    writeAuthEntry(f, 'xai', nativeGrant('xai', 'relogin'));

    assert.match(refusal(() => f.migration('xai').commit()).message, /^native entry changed since stage; re-run stage$/);
    assert.equal(f.migration('xai').rollback().state, 'NATIVE');
    assert.equal(readItem(destination('xai')), undefined);
  });
});

describe('stage refuses when Pi holds no usable login, so the only copy of the grant survives', () => {
  const gaps = [
    ['entry missing', () => undefined],
    ['refresh missing or empty', () => ({ type: 'oauth', access: 'pi-access', refresh: '', expires: 4_102_444_800_000 })],
    ['QLB placeholder', () => piPlaceholder()],
  ] as const;

  function assertStageRefusedKeeping(f: DrillFixture, provider: OAuthProvider, state: string, staged: string | undefined): void {
    const journal = f.store.getMigration(`pi-${provider}`)?.detail_json;
    const refused = refusal(() => f.migration(provider).stage());
    assert.match(refused.message, new RegExp(`^pi-login-missing: Pi's auth.json has no usable ${provider} login \\(${state}\\)`));
    assert.ok(refused.message.includes('Log in to Pi natively'), refused.message);
    assert.equal(refused.exitCode, 3);
    assert.equal(readItem(destination(provider)), staged, 'the item is byte-identical');
    assert.equal(f.store.getMigration(`pi-${provider}`)?.detail_json, journal, 'the journal is unchanged');
  }

  for (const provider of ['xai', 'kimi-coding'] as const) {
    for (const [state, entry] of gaps) {
      it(`${provider}: ${state} — stage, rehearse, lose the login, commit and rollback refuse, then stage refuses too`, async () => {
        const f = fixture();
        await stageAndRehearse(f.migration(provider));
        const staged = readItem(destination(provider));
        assert.ok(staged);
        writeAuthEntry(f, provider, entry());
        refusal(() => f.migration(provider).commit());
        refusal(() => f.migration(provider).rollback());

        assertStageRefusedKeeping(f, provider, state, staged);
        assert.equal(statusJson(f.migration(provider)).state, 'VALIDATED');
        assert.ok(existsSync(stagingOwnerPath(f.ownerPath, provider)), 'the staging owner file stays');

        writeAuthEntry(f, provider, nativeGrant(provider, 'relogin'));
        assert.equal(f.migration(provider).rollback().state, 'NATIVE', 'with a login back in Pi, rollback runs');
      });
    }

    it(`${provider}: stage run straight after rehearse over a QLB placeholder refuses and keeps the item`, async () => {
      const f = fixture();
      await stageAndRehearse(f.migration(provider));
      const staged = readItem(destination(provider));
      writeAuthEntry(f, provider, piPlaceholder());

      assertStageRefusedKeeping(f, provider, 'QLB placeholder', staged);
      assert.equal(statusJson(f.migration(provider)).state, 'VALIDATED');
    });

    it(`${provider}: re-stage from MIRRORED over a QLB placeholder refuses and keeps the item`, () => {
      const f = fixture();
      f.migration(provider).stage();
      const staged = readItem(destination(provider));
      assert.ok(staged);
      writeAuthEntry(f, provider, piPlaceholder());

      assertStageRefusedKeeping(f, provider, 'QLB placeholder', staged);
      assert.equal(statusJson(f.migration(provider)).state, 'MIRRORED');
    });

    it(`${provider}: a first stage over a QLB placeholder refuses and stages nothing`, () => {
      const f = fixture();
      writeAuthEntry(f, provider, piPlaceholder());

      assertStageRefusedKeeping(f, provider, 'QLB placeholder', undefined);
      assertNothingStaged(f, provider);
    });
  }

  for (const key of ['', '   '] as const) {
    it(`openrouter: an empty native key (${JSON.stringify(key)}) after rehearse refuses re-stage and keeps the item`, async () => {
      const f = fixture();
      await stageAndRehearse(f.migration('openrouter'));
      const staged = readItem(destination('openrouter'));
      assert.ok(staged);
      const empty = createStaticKeyMigration(f.store, platformKeychain, 'openrouter', f.ownerPath, () => key);

      assert.throws(() => empty.stage());
      assert.equal(readItem(destination('openrouter')), staged, 'the item is byte-identical');
      assert.equal(statusJson(f.migration('openrouter')).state, 'VALIDATED');
    });
  }
});
