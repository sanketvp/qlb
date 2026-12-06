import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';

import { exitCodeForError, parseArgs, prepareCommandArgv, runMigrate } from '../src/app';
import { config } from '../src/config';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { MigratePathError, planMigratePath } from '../src/migrate-paths';
import { createSingleGrantMigration, PI_POOL_STORE, stagingOwnerPath } from '../src/migration';
import { legacyPiAuthBackupPath, piAuthBackupPath, piAuthBackupRoot } from '../src/pi-auth-backup';
import { openStoreConnection } from '../src/store';
import { seedActiveSlots } from '../test-support/adoption-slots';
import { createDrillFixture, stageAndRehearse, type DrillFixture } from '../test-support/pi-rollback-scenarios';

const IDENTITY_REFUSAL = /^unsafe-migrate-path: recorded migration path identity differs; explicit recovery required/;

let fx: DrillFixture | undefined;
afterEach(() => { fx?.close(); fx = undefined; });

type Aliased = { f: DrillFixture; root: string; alias: string; auth: string; owner: string };

/** The drill fixture's Pi directory, also reached through `<root>/alias -> <root>/.pi/agent`. */
function aliasedFixture(): Aliased {
  mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });
  const f = createDrillFixture('qlb-path-identity-');
  fx = f;
  const root = dirname(f.dbPath);
  const alias = join(root, 'alias');
  symlinkSync(f.agentDir, alias);
  return { f, root, alias, auth: join(alias, 'auth.json'), owner: join(alias, 'qlb-owner.json') };
}

async function cli(f: DrillFixture, argv: string[]): Promise<number> {
  const full = [...argv, '--db', relative(process.cwd(), f.dbPath)];
  const processArgv = process.argv;
  process.argv = ['node', 'qlb', ...full];
  try {
    return await runMigrate(parseArgs(prepareCommandArgv(['node', 'qlb', ...full])) as Parameters<typeof runMigrate>[0]);
  } finally {
    process.argv = processArgv;
  }
}

async function cliRefusal(f: DrillFixture, argv: string[]): Promise<Error> {
  return cli(f, argv).then(
    () => assert.fail('expected a refusal'),
    (error: unknown) => error as Error,
  );
}

function walk(dir: string, root: string, out: Record<string, string>): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('qlb.db')) continue;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) out[relative(root, path)] = `-> ${readlinkSync(path)}`;
    else if (entry.isDirectory()) {
      out[`${relative(root, path)}/`] = '';
      walk(path, root, out);
    } else out[relative(root, path)] = `${lstatSync(path).mode.toString(8)} ${readFileSync(path, 'utf8')}`;
  }
}

/** Every file, link, mode, journal row, account row and Keychain item the migration could change. */
function world(a: Aliased): unknown {
  const files: Record<string, string> = {};
  walk(a.root, a.root, files);
  const backups: Record<string, string> = {};
  walk(piAuthBackupRoot(), piAuthBackupRoot(), backups);
  const protectedFiles: Record<string, string> = {};
  walk(dirname(config.piAuthJsonPath), dirname(config.piAuthJsonPath), protectedFiles);
  const db = openStoreConnection(a.f.dbPath, true);
  try {
    let item: string | null = null;
    try { item = platformKeychain.getSync(qlbKeychainService('xai', 'default'), QLB_KEYCHAIN_ACCOUNT); } catch { item = null; }
    return {
      files,
      backups,
      protectedFiles,
      item,
      journal: db.prepare('SELECT * FROM migrations ORDER BY store').all(),
      accounts: db.prepare('SELECT * FROM accounts ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

describe('TB-C12 (P7g-4): a changed durable path identity refuses before any write', () => {
  it('29 migrate refuses an existing durable path identity that canonicalization would change', async () => {
    const a = aliasedFixture();
    // A run before path plans recorded the alias spelling and hashed its backup under it.
    const seeded = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', a.auth, a.owner);
    await stageAndRehearse(seeded);
    assert.equal(seeded.commit().state, 'QLB_OWNED');
    const before = world(a);

    for (const sub of ['rollback', 'resume', 'commit']) {
      const error = await cliRefusal(a.f, ['migrate', sub, '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]);
      assert.match(error.message, IDENTITY_REFUSAL, sub);
      assert.ok(error.message.includes(a.owner), `${sub}: names the recorded spelling: ${error.message}`);
      assert.ok(error.message.includes(join(realpathSync(a.f.agentDir), 'qlb-owner.json')), `${sub}: names the prepared path: ${error.message}`);
      assert.match(error.message, /recorded through a link before this check .* needs a manual recovery/, `${sub}: names the case no spelling can continue`);
      assert.equal(exitCodeForError(error), 2, sub);
      assert.deepEqual(world(a), before, `${sub}: journal, backup, owner, auth.json, accounts and Keychain are unchanged`);
    }
  });

  it('a cycle backup recorded under another auth identity refuses even when the journal paths match', async () => {
    const a = aliasedFixture();
    const seeded = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', a.auth, a.owner);
    await stageAndRehearse(seeded);
    assert.equal(seeded.commit().state, 'QLB_OWNED');
    const physicalAgent = realpathSync(a.f.agentDir);
    const row = a.f.store.getMigration('pi-xai')!;
    const detail = JSON.parse(row.detail_json ?? '{}') as Record<string, unknown>;
    a.f.store.upsertMigration('pi-xai', row.state, JSON.stringify({
      ...detail,
      poolFilePath: join(physicalAgent, 'auth.json'),
      ownerFilePath: join(physicalAgent, 'qlb-owner.json'),
    }));
    const before = world(a);

    const error = await cliRefusal(a.f, ['migrate', 'rollback', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]);
    assert.match(error.message, IDENTITY_REFUSAL);
    assert.match(error.message, /backup/);
    assert.equal(exitCodeForError(error), 2);
    assert.deepEqual(world(a), before);
  });

  it('a directory link re-pointed between stage and commit refuses commit and writes nothing on either side', async () => {
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const staged = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', join(physicalAgent, 'auth.json'), join(physicalAgent, 'qlb-owner.json'));
    await stageAndRehearse(staged);
    const elsewhere = join(a.root, 'elsewhere');
    cpSync(a.f.agentDir, elsewhere, { recursive: true });
    rmSync(a.alias);
    symlinkSync(elsewhere, a.alias);
    const before = world(a);

    const error = await cliRefusal(a.f, ['migrate', 'commit', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]);
    assert.match(error.message, IDENTITY_REFUSAL);
    assert.equal(exitCodeForError(error), 2);
    assert.deepEqual(world(a), before, 'neither the staged directory nor the new link target changed');
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'VALIDATED');
  });

  it('a directory link re-pointed between two stages refuses the second stage', async () => {
    const a = aliasedFixture();
    const args = ['migrate', 'stage', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner];
    assert.equal(await cli(a.f, args), 0);
    const elsewhere = join(a.root, 'elsewhere');
    cpSync(a.f.agentDir, elsewhere, { recursive: true });
    rmSync(a.alias);
    symlinkSync(elsewhere, a.alias);
    const before = world(a);

    const error = await cliRefusal(a.f, args);
    assert.match(error.message, IDENTITY_REFUSAL);
    assert.equal(exitCodeForError(error), 2);
    assert.deepEqual(world(a), before);
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'MIRRORED');
  });

  it('a directory link re-pointed between stage and rehearse refuses rehearse before its probe', async () => {
    const a = aliasedFixture();
    assert.equal(await cli(a.f, ['migrate', 'stage', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]), 0);
    const elsewhere = join(a.root, 'elsewhere');
    cpSync(a.f.agentDir, elsewhere, { recursive: true });
    rmSync(a.alias);
    symlinkSync(elsewhere, a.alias);
    const before = world(a);
    const owner = planMigratePath(a.owner, { flag: '--owner-file', entryLeaf: true });
    const pathPlan = {
      owner,
      ownerMapAuth: planMigratePath(join(dirname(owner.physical), 'auth.json'), { flag: 'owner-map auth.json' }),
      native: planMigratePath(a.auth, { flag: '--auth-json' }),
    };
    const migration = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', pathPlan.native.physical, owner.physical, 'xai', { pathPlan });
    let probes = 0;

    const error = await Promise.resolve()
      .then(() => migration.rehearse(async () => { probes += 1; return { ok: true }; }))
      .then(() => assert.fail('expected a refusal'), (caught: unknown) => caught as Error);
    assert.match(error.message, IDENTITY_REFUSAL);
    assert.equal(probes, 0);
    assert.deepEqual(world(a), before);
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'MIRRORED');
  });

  it('the same physical paths continue the migration they recorded', async () => {
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const staged = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', join(physicalAgent, 'auth.json'), join(physicalAgent, 'qlb-owner.json'));
    await stageAndRehearse(staged);

    assert.equal(await cli(a.f, ['migrate', 'commit', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]), 0);
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'QLB_OWNED');
  });
});

const fsModule = require('node:fs') as typeof import('node:fs');

function protectedDir(): string {
  return dirname(config.piAuthJsonPath);
}

function assertPathRefusal(error: Error, detail: RegExp): void {
  assert.ok(error instanceof MigratePathError, `${error.name}: ${error.message}`);
  assert.match(error.message, /^unsafe-migrate-path: /);
  assert.match(error.message, detail);
  assert.equal(exitCodeForError(error), 2);
}

/** Every directory a CLI run creates whose name ends in `.lock`, in order. */
async function locksTaken<T>(run: () => Promise<T>, onLock: (lock: string) => void = () => {}): Promise<{ result: T; locks: string[] }> {
  const mkdir = fsModule.mkdirSync;
  const locks: string[] = [];
  const spy = mock.method(fsModule, 'mkdirSync', ((path: string, options?: unknown) => {
    const made = mkdir(path, options as never);
    if (String(path).endsWith('.lock')) {
      locks.push(String(path));
      onLock(String(path));
    }
    return made;
  }) as never);
  try {
    return { result: await run(), locks };
  } finally {
    spy.mock.restore();
  }
}

type ProviderCase = { provider: 'xai' | 'anthropic' | 'openrouter'; argv: (a: Aliased, ownerDir: string) => string[] };

const PROVIDER_CASES: ProviderCase[] = [
  {
    provider: 'xai',
    argv: (a, ownerDir) => ['--auth-json', a.f.authJsonPath, '--owner-file', join(ownerDir, 'custom-owner.json')],
  },
  {
    provider: 'anthropic',
    argv: (a, ownerDir) => ['--pool-file', join(a.f.agentDir, 'anthropic-pool.json'), '--auth-json', a.f.authJsonPath, '--owner-file', join(ownerDir, 'custom-owner.json')],
  },
  {
    provider: 'openrouter',
    argv: (_a, ownerDir) => ['--owner-file', join(ownerDir, 'custom-owner.json')],
  },
];

/** Every entry besides the planned primaries that the provider's migration may create, replace, rename, lock or remove. */
function derivedEntries(provider: ProviderCase['provider'], a: Aliased, ownerDir: string): string[] {
  const ownerMap = join(ownerDir, 'qlb-owner.json');
  const staging = provider === 'anthropic' ? `${ownerMap}.staging` : `${ownerMap}.${provider}.staging`;
  const entries = [ownerMap, staging, `${staging}.rollback`, `${join(ownerDir, 'auth.json')}.lock`];
  if (provider !== 'anthropic') entries.push(join(ownerDir, `qlb-owner-${provider}.json`));
  if (provider === 'openrouter') return entries;
  const key = provider === 'anthropic' ? 'anthropic' : 'xai';
  const native = provider === 'anthropic' ? join(a.f.agentDir, 'anthropic-pool.json') : a.f.authJsonPath;
  entries.push(
    `${native}.pre-qlb`,
    `${native}.pre-qlb.sidecar.json`,
    piAuthBackupPath(a.f.authJsonPath, key),
    legacyPiAuthBackupPath(a.f.authJsonPath, key),
    `${a.f.authJsonPath}.lock`,
  );
  return [...new Set(entries)];
}

describe('TB-C13 (P7g-3, P7b5-39): migration executes only the prepared path plan', () => {
  it('24 migrate rejects symlinked owner and pool entry leaves, with or without --confirm-real-cutover', async () => {
    const a = aliasedFixture();
    const safeTarget = join(a.root, 'safe-target.json');
    const protectedTarget = join(protectedDir(), 'owner-target.json');
    writeFileSync(safeTarget, '{}\n');
    writeFileSync(protectedTarget, '{}\n');
    let n = 0;
    for (const flag of ['--owner-file', '--pool-file']) {
      for (const target of [safeTarget, protectedTarget]) {
        for (const confirm of [false, true]) {
          const link = join(a.root, `entry-link-${n += 1}.json`);
          symlinkSync(target, link);
          const before = world(a);
          const error = await cliRefusal(a.f, [
            'migrate', 'rollback', '--provider', 'anthropic',
            '--pool-file', flag === '--pool-file' ? link : join(a.f.agentDir, 'anthropic-pool.json'),
            '--owner-file', flag === '--owner-file' ? link : join(a.f.agentDir, 'custom-owner.json'),
            '--auth-json', a.f.authJsonPath,
            ...(confirm ? ['--confirm-real-cutover'] : []),
          ]);
          assertPathRefusal(error, new RegExp(`${flag}: symlinked entry path`));
          assert.deepEqual(world(a), before, `${flag} -> ${target}, confirm=${confirm}`);
        }
      }
    }
  });

  for (const { provider, argv } of PROVIDER_CASES) {
    it(`25 migrate checks every derived ${provider} entry before mutation`, async () => {
      const a = aliasedFixture();
      const ownerDir = join(a.root, 'owner-dir');
      mkdirSync(ownerDir);
      const existing = join(protectedDir(), `existing-${provider}.json`);
      writeFileSync(existing, 'protected\n');
      const entries = derivedEntries(provider, a, ownerDir);
      assert.ok(entries.length >= (provider === 'openrouter' ? 5 : 9), entries.join('\n'));
      for (const [index, entry] of entries.entries()) {
        for (const target of [existing, join(protectedDir(), `missing-${provider}-${index}.json`)]) {
          rmSync(entry, { recursive: true, force: true });
          mkdirSync(dirname(entry), { recursive: true });
          symlinkSync(target, entry);
          const before = world(a);
          const error = await cliRefusal(a.f, ['migrate', 'rollback', '--provider', provider, ...argv(a, ownerDir)]);
          assertPathRefusal(error, /symlinked derived entry/);
          assert.ok(error.message.includes(entry), `${entry}: ${error.message}`);
          assert.deepEqual(world(a), before, `${entry} -> ${target}`);
          assert.equal(readlinkSync(entry), target);
          rmSync(entry);
        }
      }
      const lock = entries.find((entry) => entry.endsWith('.lock'))!;
      writeFileSync(lock, 'not a lock\n');
      assertPathRefusal(await cliRefusal(a.f, ['migrate', 'rollback', '--provider', provider, ...argv(a, ownerDir)]), /lock entry is not a directory/);
      assert.equal(readFileSync(lock, 'utf8'), 'not a lock\n');
    });
  }

  it('a linked Pi auth backup directory refuses commit before any write', async () => {
    const a = aliasedFixture();
    const physicalAuth = realpathSync(a.f.authJsonPath);
    const args = ['--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', a.f.ownerPath];
    assert.equal(await cli(a.f, ['migrate', 'stage', ...args]), 0);
    await createSingleGrantMigration(a.f.store, platformKeychain, 'xai', physicalAuth, a.f.ownerPath).rehearse(async () => ({ ok: true }));
    const hashDir = dirname(piAuthBackupPath(physicalAuth, 'xai'));
    const elsewhere = join(protectedDir(), 'backup-dir');
    mkdirSync(elsewhere, { recursive: true });
    for (const dir of [dirname(dirname(hashDir)), dirname(hashDir), hashDir]) {
      rmSync(dirname(dirname(hashDir)), { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      symlinkSync(elsewhere, dir);
      const before = world(a);
      const error = await cliRefusal(a.f, ['migrate', 'commit', ...args]);
      assertPathRefusal(error, /symlinked derived entry/);
      assert.ok(error.message.includes(dir), `${dir}: ${error.message}`);
      assert.deepEqual(world(a), before, dir);
      assert.deepEqual(readdirSync(elsewhere), [], `${dir}: nothing was written through the link`);
    }
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'VALIDATED');
  });

  it('stage refuses an unsafe derived entry before it takes any lock', async () => {
    const a = aliasedFixture();
    symlinkSync(join(protectedDir(), 'planted.json'), `${a.f.ownerPath}.xai.staging`);
    const before = world(a);

    const { result: error, locks } = await locksTaken(() => cliRefusal(a.f, [
      'migrate', 'stage', '--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', a.f.ownerPath,
    ]));
    assertPathRefusal(error, /symlinked derived entry/);
    assert.deepEqual(locks, []);
    assert.deepEqual(world(a), before);
  });

  it('26 (adapted) migration writes never follow a planted temp name beside its targets', async () => {
    // Migration now publishes through fsutil's random O_EXCL temps; the old
    // deterministic `.<name>.<pid>.tmp` names must stay untouched.
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const planted = ['qlb-owner.json', 'auth.json', 'qlb-owner.json.xai.staging'].map((name) => {
      const temp = join(physicalAgent, `.${name}.${process.pid}.tmp`);
      symlinkSync(join(protectedDir(), `planted-${name}`), temp);
      return temp;
    });
    const args = ['--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner];
    assert.equal(await cli(a.f, ['migrate', 'stage', ...args]), 0);
    await createSingleGrantMigration(a.f.store, platformKeychain, 'xai', join(physicalAgent, 'auth.json'), join(physicalAgent, 'qlb-owner.json'))
      .rehearse(async () => ({ ok: true }));
    assert.equal(await cli(a.f, ['migrate', 'commit', ...args]), 0);
    assert.equal(await cli(a.f, ['migrate', 'rollback', ...args]), 0);
    for (const temp of planted) assert.ok(lstatSync(temp).isSymbolicLink(), temp);
    assert.deepEqual(readdirSync(protectedDir()).filter((name) => name.startsWith('planted-')), []);
  });

  it('27 migrate refuses hardlinked writable entries', async () => {
    for (const name of ['auth.json', 'qlb-owner.json', 'qlb-owner-xai.json']) {
      const a = aliasedFixture();
      const entry = join(a.f.agentDir, name);
      const sentinel = join(protectedDir(), `hardlink-${name}`);
      rmSync(sentinel, { force: true });
      writeFileSync(sentinel, existsSync(entry) ? readFileSync(entry) : '{}\n', { mode: 0o644 });
      rmSync(entry, { force: true });
      linkSync(sentinel, entry);
      const before = world(a);
      const error = await cliRefusal(a.f, ['migrate', 'rollback', '--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', a.f.ownerPath]);
      assertPathRefusal(error, /multiply-linked file/);
      assert.deepEqual(world(a), before, name);
      assert.equal(lstatSync(sentinel).mode & 0o777, 0o644, `${name}: mode unchanged`);
      fx?.close();
      fx = undefined;
    }
  });

  it('28 migrate executes only prepared canonical paths', async () => {
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const physicalAuth = join(physicalAgent, 'auth.json');
    const args = ['--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner];
    assert.equal(await cli(a.f, ['migrate', 'stage', ...args]), 0);
    await createSingleGrantMigration(a.f.store, platformKeychain, 'xai', physicalAuth, join(physicalAgent, 'qlb-owner.json'))
      .rehearse(async () => ({ ok: true }));
    assert.equal(await cli(a.f, ['migrate', 'commit', ...args]), 0);

    const detail = JSON.parse(a.f.store.getMigration('pi-xai')?.detail_json ?? '{}') as Record<string, unknown>;
    assert.equal(detail.poolFilePath, physicalAuth);
    assert.equal(detail.ownerFilePath, join(physicalAgent, 'qlb-owner.json'));
    const backup = JSON.parse(readFileSync(piAuthBackupPath(physicalAuth, 'xai'), 'utf8')) as { authPath?: unknown };
    assert.equal(backup.authPath, physicalAuth);
    assert.equal(existsSync(piAuthBackupPath(a.auth, 'xai')), false, 'nothing is hashed under the alias spelling');

    assert.equal(await cli(a.f, ['migrate', 'rollback', ...args]), 0);
    assert.notEqual(a.f.store.getMigration('pi-xai')?.state, 'QLB_OWNED');
  });

  it('28 migrate executes only prepared canonical paths for the Anthropic pool', async () => {
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const members = ['a', 'b'].map((tag) => ({
      id: `acct-${tag}`,
      name: `Account ${tag.toUpperCase()}`,
      accountUuid: `00000000-0000-4000-8000-00000000000${tag}`,
      credentials: { type: 'oauth' as const, access: `sk-ant-oat-fake-${tag}`, refresh: `sk-ant-ort-fake-${tag}`, expires: Date.now() + 7 * 24 * 3_600_000 },
    }));
    rmSync(a.f.ownerPath);
    writeFileSync(a.f.authJsonPath, JSON.stringify({
      anthropic: { type: 'oauth', access: 'pi-native-anthropic', refresh: 'pi-native-refresh', expires: Date.now() + 3_600_000 },
    }, null, 2) + '\n', { mode: 0o600 });
    writeFileSync(join(a.f.agentDir, 'anthropic-pool.json'), JSON.stringify({ version: 1, accounts: members, activeIndex: 0 }, null, 2) + '\n', { mode: 0o600 });
    mkdirSync(join(a.f.agentDir, 'extensions', 'anthropic-pool'), { recursive: true, mode: 0o700 });
    writeFileSync(join(a.f.agentDir, 'extensions', 'anthropic-pool', 'index.js'), 'extension\n', { mode: 0o600 });
    seedActiveSlots(a.f.store, members.map((member) => ({ accountId: member.accountUuid })), members[0]!.accountUuid);

    const { result, locks } = await locksTaken(() => cli(a.f, [
      'migrate', 'stage', '--provider', 'anthropic',
      '--pool-file', join(a.alias, 'anthropic-pool.json'), '--auth-json', a.auth, '--owner-file', a.owner,
    ]));
    assert.equal(result, 0);
    assert.equal(a.f.store.getMigration(PI_POOL_STORE)?.state, 'MIRRORED');
    const detail = JSON.parse(a.f.store.getMigration(PI_POOL_STORE)?.detail_json ?? '{}') as Record<string, unknown>;
    assert.equal(detail.poolFilePath, join(physicalAgent, 'anthropic-pool.json'));
    assert.equal(detail.ownerFilePath, join(physicalAgent, 'qlb-owner.json'));
    assert.ok(locks.length > 0);
    assert.deepEqual([...new Set(locks)], [`${join(physicalAgent, 'auth.json')}.lock`], 'no lock is taken through the alias spelling');
  });

  it('32 migrate rejects unsafe journal auth keys before deriving backup names', async () => {
    for (const key of ['../evil', 'a/b', '.', '..', 'nul\0key']) {
      const a = aliasedFixture();
      a.f.store.upsertMigration('pi-xai', 'VALIDATED', JSON.stringify({
        provider: 'xai', authJsonKey: key, authBackupCycle: 'cycle-1',
        poolFilePath: realpathSync(a.f.authJsonPath), ownerFilePath: realpathSync(a.f.ownerPath),
      }));
      const before = world(a);
      for (const sub of ['rollback', 'resume']) {
        const error = await cliRefusal(a.f, ['migrate', sub, '--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', a.f.ownerPath]);
        assertPathRefusal(error, /journal authJsonKey/);
        assert.deepEqual(world(a), before, `${sub} ${JSON.stringify(key)}`);
      }
      fx?.close();
      fx = undefined;
    }
  });

  it('P7b5-39: a symlinked auth.json leaf locks <target>.lock and creates nothing beside the link', async () => {
    const a = aliasedFixture();
    const real = join(a.root, 'real');
    mkdirSync(real);
    const target = join(real, 'auth.json');
    renameSync(a.f.authJsonPath, target);
    symlinkSync(target, a.f.authJsonPath);
    const args = ['--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', a.f.ownerPath];

    const staged = await locksTaken(() => cli(a.f, ['migrate', 'stage', ...args]));
    assert.equal(staged.result, 0);
    await createSingleGrantMigration(a.f.store, platformKeychain, 'xai', target, a.f.ownerPath).rehearse(async () => ({ ok: true }));
    const committed = await locksTaken(() => cli(a.f, ['migrate', 'commit', ...args]));
    assert.equal(committed.result, 0);
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'QLB_OWNED');
    const rolledBack = await locksTaken(() => cli(a.f, ['migrate', 'rollback', ...args]));
    assert.equal(rolledBack.result, 0);

    const locks = [...staged.locks, ...committed.locks, ...rolledBack.locks];
    assert.ok(locks.length > 0);
    assert.deepEqual([...new Set(locks)], [`${target}.lock`]);
    assert.deepEqual(readdirSync(a.f.agentDir).filter((name) => name.startsWith('auth.json')), ['auth.json']);
    assert.equal(readlinkSync(a.f.authJsonPath), target, 'the link itself is never replaced');
    assert.equal((JSON.parse(a.f.store.getMigration('pi-xai')?.detail_json ?? '{}') as { poolFilePath?: unknown }).poolFilePath, target);
  });

  it('P7b5-39: a dangling auth.json leaf locks its missing target and creates nothing beside the link', async () => {
    const a = aliasedFixture();
    const real = join(a.root, 'real');
    mkdirSync(real);
    const target = join(real, 'auth.json');
    const link = join(a.f.agentDir, 'auth-link.json');
    symlinkSync(target, link);
    const { result, locks } = await locksTaken(() => cli(a.f, [
      'migrate', 'rollback', '--provider', 'anthropic',
      '--pool-file', join(a.f.agentDir, 'anthropic-pool.json'), '--auth-json', link, '--owner-file', join(real, 'custom-owner.json'),
    ]));
    assert.equal(result, 0);
    assert.deepEqual([...new Set(locks)], [`${target}.lock`]);
    assert.deepEqual(readdirSync(a.f.agentDir).filter((name) => name.startsWith('auth-link')), ['auth-link.json']);
    assert.equal(existsSync(target), false);
  });

  it('a directory swapped between admission and the first durable write refuses and writes nothing', async () => {
    const a = aliasedFixture();
    const ownerDir = join(a.root, 'owner-dir');
    const elsewhere = join(a.root, 'elsewhere');
    mkdirSync(ownerDir);
    const authLock = `${realpathSync(a.f.authJsonPath)}.lock`;
    let swapped = false;
    const before = world(a);
    const { result: error } = await locksTaken(
      () => cliRefusal(a.f, ['migrate', 'stage', '--provider', 'xai', '--auth-json', a.f.authJsonPath, '--owner-file', join(ownerDir, 'qlb-owner.json')]),
      (lock) => {
        if (swapped || lock !== authLock) return;
        swapped = true;
        renameSync(ownerDir, `${ownerDir}.old`);
        fsModule.mkdirSync(elsewhere);
        symlinkSync(elsewhere, ownerDir);
      },
    );
    assert.ok(swapped, 'the swap ran after admission, while stage held the lock');
    assertPathRefusal(error, /changed during this run.*Nothing was changed/);
    assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written through the new link');
    assert.deepEqual(readdirSync(`${ownerDir}.old`), [], 'nothing was written in the prepared directory');
    assert.equal(a.f.store.getMigration('pi-xai'), null, 'no journal row');
    const after = world(a) as { item: unknown; accounts: unknown };
    assert.equal(after.item, (before as { item: unknown }).item, 'no Keychain item');
    assert.deepEqual(after.accounts, (before as { accounts: unknown }).accounts);
  });
});

describe('TB-C14 (P7g-5): migrate status never changes a file mode', () => {
  for (const live of [false, true]) {
    it(`31 migrate status does not harden owner-file permissions${live ? ' inside the protected Pi directory' : ''}`, async () => {
      const a = aliasedFixture();
      const dir = live ? mkdtempSync(join(protectedDir(), 'c14-')) : a.f.agentDir;
      const auth = join(dir, 'auth.json');
      const owner = join(dir, 'qlb-owner.json');
      if (live) writeFileSync(auth, readFileSync(a.f.authJsonPath));
      await stageAndRehearse(createSingleGrantMigration(a.f.store, platformKeychain, 'xai', auth, owner));
      assert.equal(a.f.store.getMigration('pi-xai')?.state, 'VALIDATED');
      // A legacy v1 sidecar published by an older QLB at 0644: the document
      // status validates and commit hardens.
      const sidecar = join(dir, 'qlb-owner-xai.json');
      writeFileSync(sidecar, readFileSync(stagingOwnerPath(owner, 'xai')));
      chmodSync(sidecar, 0o644);
      const before = { mode: lstatSync(sidecar).mode, bytes: readFileSync(sidecar, 'utf8') };

      assert.equal(await cli(a.f, ['migrate', 'status', '--provider', 'xai', '--auth-json', auth, '--owner-file', owner, '--json']), 0);
      assert.deepEqual({ mode: lstatSync(sidecar).mode, bytes: readFileSync(sidecar, 'utf8') }, before);
      if (live) return;

      assert.equal(await cli(a.f, ['migrate', 'commit', '--provider', 'xai', '--auth-json', auth, '--owner-file', owner]), 0);
      assert.equal(lstatSync(sidecar).mode & 0o777, 0o600, 'commit still hardens the validated owner document');
    });
  }
});
