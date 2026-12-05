import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { exitCodeForError, parseArgs, prepareCommandArgv, runMigrate } from '../src/app';
import { config } from '../src/config';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { createSingleGrantMigration } from '../src/migration';
import { piAuthBackupRoot } from '../src/pi-auth-backup';
import { openStoreConnection } from '../src/store';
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
function world(a: Aliased, store = 'pi-xai'): unknown {
  const files: Record<string, string> = {};
  walk(a.root, a.root, files);
  const backups: Record<string, string> = {};
  walk(piAuthBackupRoot(), piAuthBackupRoot(), backups);
  const db = openStoreConnection(a.f.dbPath, true);
  try {
    let item: string | null = null;
    try { item = platformKeychain.getSync(qlbKeychainService('xai', 'default'), QLB_KEYCHAIN_ACCOUNT); } catch { item = null; }
    return {
      files,
      backups,
      item,
      journal: db.prepare('SELECT * FROM migrations WHERE store = ?').get(store) ?? null,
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

  it('the same physical paths continue the migration they recorded', async () => {
    const a = aliasedFixture();
    const physicalAgent = realpathSync(a.f.agentDir);
    const staged = createSingleGrantMigration(a.f.store, platformKeychain, 'xai', join(physicalAgent, 'auth.json'), join(physicalAgent, 'qlb-owner.json'));
    await stageAndRehearse(staged);

    assert.equal(await cli(a.f, ['migrate', 'commit', '--provider', 'xai', '--auth-json', a.auth, '--owner-file', a.owner]), 0);
    assert.equal(a.f.store.getMigration('pi-xai')?.state, 'QLB_OWNED');
  });
});
