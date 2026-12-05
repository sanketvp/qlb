import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { parseArgs, prepareCommandArgv, runMigrate } from '../src/app';
import { executePiRollback } from '../src/commands/pi-rollback';
import { config } from '../src/config';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { createSingleGrantMigration, stagingOwnerPath } from '../src/migration';
import { resolveCommand } from '../src/registry';
import {
  createDrillFixture,
  cutOver,
  nativeGrant,
  stageAndRehearse,
  statusJson,
  writeAuthEntry,
  type DrillFixture,
  type OAuthProvider,
} from '../test-support/pi-rollback-scenarios';

type MigrateOpts = Parameters<typeof runMigrate>[0];

let fx: DrillFixture | undefined;
afterEach(() => { fx?.close(); fx = undefined; });

function fixture(): DrillFixture {
  mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });
  fx = createDrillFixture();
  return fx;
}

function splitLikeShell(command: string): string[] {
  const words = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
  return words.split('\0').slice(0, -1);
}

function parseMigrate(argv: string[]): MigrateOpts {
  return parseArgs(prepareCommandArgv(['node', 'qlb', ...argv])) as MigrateOpts;
}

async function run(opts: MigrateOpts, argv: string[]): Promise<number> {
  const saved = process.argv;
  process.argv = ['node', 'qlb', ...argv];
  try {
    return await runMigrate(opts);
  } finally {
    process.argv = saved;
  }
}

/** Runs `qlb migrate <argv>` through the CLI's parser and runner and returns its refusal. */
async function refusedCli(argv: string[]): Promise<{ opts: MigrateOpts; message: string; exitCode: unknown }> {
  const opts = parseMigrate(argv);
  const error = await run(opts, argv).then(
    (code) => assert.fail(`expected a refusal, got exit ${code}`),
    (err: unknown) => err as Error & { exitCode?: unknown },
  );
  return { opts, message: error.message, exitCode: error.exitCode };
}

function migrateArgv(f: DrillFixture, sub: string, provider: OAuthProvider | 'openai-codex'): string[] {
  return ['migrate', sub, '--provider', provider, '--pool-file', join(f.agentDir, 'anthropic-pool.json'), '--auth-json', f.authJsonPath, '--owner-file', f.ownerPath, '--db', f.dbPath];
}

const DELETION = /security\s+delete|delete-generic-password|\bdelete it\b|\brm\s/i;

/**
 * Every backticked command in a refusal must parse in the production CLI with
 * no usage error. A `qlb migrate` command must parse to the caller's own
 * provider, paths and flags, with only the subcommand changed.
 */
async function adviceCommands(message: string, opts: MigrateOpts): Promise<string[][]> {
  assert.doesNotMatch(message, DELETION, `no deletion advice: ${message}`);
  const commands = [...message.matchAll(/`([^`]+)`/g)].map((match) => splitLikeShell(match[1]!));
  for (const words of commands) {
    assert.equal(words[0], 'qlb', words.join(' '));
    if (words[1] === 'migrate') {
      const parsed = parseArgs(prepareCommandArgv(['node', ...words])) as MigrateOpts;
      assert.deepEqual(parsed, { ...opts, sub: words[2] }, `${words.join(' ')} keeps every flag of the refused command`);
      continue;
    }
    const resolved = resolveCommand(words.slice(1));
    assert.equal(resolved?.command.name, 'pi rollback', words.join(' '));
    const stderr: string[] = [];
    const exit = await executePiRollback(resolved!.args, {
      stdout: () => {}, stderr: (line: string) => stderr.push(line),
      env: process.env, home: process.env.QLB_HOME!,
      config: { dbPath: join(process.env.QLB_HOME!, 'pi-rollback-parse.db') },
      loadConfig: () => ({ dbPath: join(process.env.QLB_HOME!, 'pi-rollback-parse.db') }),
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    } as never, { rollback: (provider) => ({ provider, state: 'migrated', resumed: false, wouldWrite: [] }) });
    assert.notEqual(exit, 2, `${words.join(' ')}: ${stderr.join('\n')}`);
  }
  return commands;
}

function migrateSubs(commands: string[][]): string[] {
  return commands.filter((words) => words[1] === 'migrate').map((words) => words[2]!);
}

function item(provider: OAuthProvider): string | undefined {
  try {
    return platformKeychain.getSync(qlbKeychainService(provider, 'default'), QLB_KEYCHAIN_ACCOUNT);
  } catch {
    return undefined;
  }
}

describe('qlb migrate refusals name a next step that parses and is safe from that state', () => {
  it('destination-occupied keeps the item and says to stop, with no deletion command', async () => {
    const f = fixture();
    const foreign = JSON.stringify({ unrelated: 'pre-existing' });
    platformKeychain.setSync(qlbKeychainService('xai', 'default'), QLB_KEYCHAIN_ACCOUNT, foreign);

    const refused = await refusedCli(migrateArgv(f, 'stage', 'xai'));

    assert.match(refused.message, /^destination-occupied: /);
    assert.equal(refused.exitCode, 3);
    assert.deepEqual(await adviceCommands(refused.message, refused.opts), []);
    assert.match(refused.message, /Nothing was changed/);
    assert.match(refused.message, /\bkept\b/);
    assert.match(refused.message, /\bDo not delete\b/);
    assert.match(refused.message, /owner/);
    assert.equal(item('xai'), foreign);
  });

  for (const provider of ['xai', 'kimi-coding'] as const) {
    for (const sub of ['commit', 'resume'] as const) {
      it(`${provider}: ${sub} of a VALIDATED migration with no Pi login refuses pi-login-missing (exit 3) and names a rollback that works`, async () => {
        const f = fixture();
        await stageAndRehearse(f.migration(provider));
        const staged = item(provider);
        writeAuthEntry(f, provider, undefined);
        const journal = f.store.getMigration(`pi-${provider}`)?.detail_json;

        const refused = await refusedCli(migrateArgv(f, sub, provider));

        assert.match(refused.message, new RegExp(`^pi-login-missing: Pi's auth.json has no usable ${provider} login \\(entry missing\\)`));
        assert.equal(refused.exitCode, 3);
        assert.match(refused.message, /Nothing was changed/);
        const commands = await adviceCommands(refused.message, refused.opts);
        assert.deepEqual(migrateSubs(commands), ['rollback']);
        assert.equal(item(provider), staged, 'the staged copy is kept');
        assert.equal(f.store.getMigration(`pi-${provider}`)?.detail_json, journal, 'the journal is unchanged');

        writeAuthEntry(f, provider, nativeGrant(provider, 'relogin'));
        const rollback = parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts;
        assert.equal(await run(rollback, commands[0]!.slice(1)), 0);
        assert.equal(statusJson(f.migration(provider)).state, 'NATIVE');
      });
    }
  }

  for (const sub of ['resume', 'rollback'] as const) {
    it(`xai: ${sub} of a MIRRORED migration with no Pi login refuses pi-login-missing and names a rollback that works`, async () => {
      const f = fixture();
      f.migration('xai').stage();
      writeAuthEntry(f, 'xai', undefined);

      const refused = await refusedCli(migrateArgv(f, sub, 'xai'));

      assert.match(refused.message, /^pi-login-missing: /);
      assert.equal(refused.exitCode, 3);
      const commands = await adviceCommands(refused.message, refused.opts);
      assert.deepEqual(migrateSubs(commands), ['rollback']);

      writeAuthEntry(f, 'xai', nativeGrant('xai', 'relogin'));
      const rollback = parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts;
      assert.equal(await run(rollback, commands[0]!.slice(1)), 0);
      assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
    });
  }

  describe('openai-codex: the staged item is the only copy once Pi has no login', () => {
    const CODEX_ID = 'fixture-user:fixture-account';
    const codexItem = { service: qlbKeychainService('openai-codex', CODEX_ID), account: CODEX_ID };
    const codexGrant = (tag: string) => ({
      type: 'oauth',
      access: `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-account' },
      })).toString('base64url')}.sig`,
      refresh: `codex-${tag}-refresh`,
      expires: Date.now() + 3_600_000,
      accountId: 'fixture-account',
    });
    const codexMigration = (f: DrillFixture) => createSingleGrantMigration(f.store, platformKeychain, 'openai-codex', f.authJsonPath, f.ownerPath, 'openai-codex');
    const stagedCodexItem = (): string | undefined => {
      try { return platformKeychain.getSync(codexItem.service, codexItem.account); } catch { return undefined; }
    };
    const setAuth = (f: DrillFixture, auth: Record<string, unknown>) => writeFileSync(f.authJsonPath, JSON.stringify(auth, null, 2) + '\n');
    const withCodexLogin = (f: DrillFixture) => setAuth(f, { ...JSON.parse(readFileSync(f.authJsonPath, 'utf8')) as Record<string, unknown>, 'openai-codex': codexGrant('native') });

    async function refusedKeepingTheOnlyCopy(f: DrillFixture, sub: string): Promise<string[]> {
      const staged = stagedCodexItem();
      const journal = f.store.getMigration('pi-openai-codex')?.detail_json;
      const refused = await refusedCli(migrateArgv(f, sub, 'openai-codex'));
      assert.match(refused.message, /^pi-login-missing: Pi's auth.json has no usable openai-codex login \(entry missing\)/);
      assert.equal(refused.exitCode, 3);
      assert.match(refused.message, /Nothing was changed/);
      const commands = await adviceCommands(refused.message, refused.opts);
      assert.deepEqual(migrateSubs(commands), ['rollback']);
      assert.ok(staged, 'a staged copy exists');
      assert.equal(stagedCodexItem(), staged, `${sub}: the staged copy is kept`);
      assert.equal(f.store.getMigration('pi-openai-codex')?.detail_json, journal, `${sub}: the journal is unchanged`);
      return commands[0]!;
    }

    async function rollbackAfterNativeLogin(f: DrillFixture, rollback: string[]): Promise<void> {
      setAuth(f, { 'openai-codex': codexGrant('relogin') });
      assert.equal(await run(parseArgs(prepareCommandArgv(['node', ...rollback])) as MigrateOpts, rollback.slice(1)), 0);
      assert.equal(statusJson(codexMigration(f)).state, 'NATIVE');
    }

    it('commit refuses, the printed rollback refuses too while Pi has no login, and works after a native login', async () => {
      const f = fixture();
      withCodexLogin(f);
      await stageAndRehearse(codexMigration(f));
      setAuth(f, {});

      const rollback = await refusedKeepingTheOnlyCopy(f, 'commit');
      assert.deepEqual(await refusedKeepingTheOnlyCopy(f, 'rollback'), rollback, 'the rollback names itself again');
      await rollbackAfterNativeLogin(f, rollback);
    });

    for (const sub of ['resume', 'rollback'] as const) {
      it(`${sub} of a MIRRORED migration with no Pi login keeps the staged copy and names a rollback that works`, async () => {
        const f = fixture();
        withCodexLogin(f);
        codexMigration(f).stage();
        setAuth(f, {});

        await rollbackAfterNativeLogin(f, await refusedKeepingTheOnlyCopy(f, sub));
      });
    }
  });

  it('rollback-in-progress names a resume that finishes the rollback', async () => {
    const f = fixture();
    await stageAndRehearse(f.migration('xai'));
    const row = f.store.getMigration('pi-xai')!;
    f.store.upsertMigration('pi-xai', row.state, JSON.stringify({ ...JSON.parse(row.detail_json), intent: 'pre-commit-rollback' }));

    const refused = await refusedCli(migrateArgv(f, 'commit', 'xai'));

    assert.match(refused.message, /^rollback-in-progress: /);
    assert.equal(refused.exitCode, 3);
    const commands = await adviceCommands(refused.message, refused.opts);
    assert.deepEqual(migrateSubs(commands), ['resume']);
    const resume = parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts;
    assert.equal(await run(resume, commands[0]!.slice(1)), 0);
    assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
  });

  it('handback-cleanup-pending names a resume for this provider and these paths', async () => {
    const f = fixture();
    f.store.upsertMigration('pi-xai', 'NATIVE', JSON.stringify({
      handback: { phase: 'cleanup-pending', keychainDisposition: 'keep', piFingerprint: null, decision: null, fencedGeneration: null, rolledBackAt: 1 },
    }));

    const refused = await refusedCli(migrateArgv(f, 'stage', 'xai'));

    assert.match(refused.message, /^handback-cleanup-pending: /);
    assert.deepEqual(migrateSubs(await adviceCommands(refused.message, refused.opts)), ['resume']);
  });

  it('cannot commit: invalid staging names a rollback that clears it', async () => {
    const f = fixture();
    await stageAndRehearse(f.migration('xai'));
    writeFileSync(stagingOwnerPath(f.ownerPath, 'xai'), JSON.stringify({ owner: 'qlb' }) + '\n');

    const refused = await refusedCli(migrateArgv(f, 'commit', 'xai'));

    assert.match(refused.message, /^cannot commit: invalid staging /);
    assert.equal(refused.exitCode, 3);
    const commands = await adviceCommands(refused.message, refused.opts);
    assert.deepEqual(migrateSubs(commands), ['rollback']);
    const rollback = parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts;
    assert.equal(await run(rollback, commands[0]!.slice(1)), 0);
    assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
  });

  it('owned-by-pi-migrate names a pi rollback that parses', async () => {
    const f = fixture();
    f.store.setConfig('pi.xai.state', 'migrated');

    const refused = await refusedCli(migrateArgv(f, 'stage', 'xai'));

    assert.match(refused.message, /^owned-by-pi-migrate: /);
    const commands = await adviceCommands(refused.message, refused.opts);
    assert.deepEqual(commands.map((words) => words.slice(0, 3)), [['qlb', 'pi', 'rollback']]);
  });

  it('dual-ownership names a pi rollback and then a migrate rollback for these paths', async () => {
    const f = fixture();
    await cutOver(f, 'xai');
    f.store.setConfig('pi.xai.state', 'migrated');

    const refused = await refusedCli(migrateArgv(f, 'resume', 'xai'));

    assert.match(refused.message, /^dual-ownership: /);
    assert.equal(refused.exitCode, 3);
    const commands = await adviceCommands(refused.message, refused.opts);
    assert.deepEqual(commands.map((words) => words.slice(0, 3)), [['qlb', 'pi', 'rollback'], ['qlb', 'migrate', 'rollback']]);
  });

  it('TB-C7: native entry changed since stage names one rollback, and that rollback keeps the newer Pi login', async () => {
    const f = fixture();
    await stageAndRehearse(f.migration('xai'));
    const newer = nativeGrant('xai', 'refreshed-after-stage');
    writeAuthEntry(f, 'xai', newer);

    const refused = await refusedCli(migrateArgv(f, 'commit', 'xai'));

    assert.match(refused.message, /^native entry changed since stage; roll back with `/);
    assert.equal(refused.exitCode, undefined, 'exit 1, as the runbook says for a changed login');
    const commands = await adviceCommands(refused.message, refused.opts);
    assert.deepEqual(migrateSubs(commands), ['rollback']);
    assert.equal(await run(parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts, commands[0]!.slice(1)), 0);
    assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
    assert.deepEqual(JSON.parse(readFileSync(f.authJsonPath, 'utf8')).xai, newer);
  });

  it('TB-C7: status of a stale native writer prints one rollback with the caller\'s flags, and that rollback works', async () => {
    const f = fixture();
    await cutOver(f, 'xai');
    const relogin = nativeGrant('xai', 'relogin');
    writeAuthEntry(f, 'xai', relogin);
    const argv = migrateArgv(f, 'status', 'xai');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      assert.equal(await run(parseMigrate(argv), argv), 0);
    } finally {
      console.log = log;
    }

    const resume = lines.find((line) => line.startsWith('resume:'));
    assert.match(resume ?? '', /^resume: {4}stale native writer: auth\.json\[xai\] is not the placeholder; roll back with `qlb /);
    const commands = await adviceCommands(resume!, parseMigrate(argv));
    assert.deepEqual(migrateSubs(commands), ['rollback']);
    assert.equal(await run(parseArgs(prepareCommandArgv(['node', ...commands[0]!])) as MigrateOpts, commands[0]!.slice(1)), 0);
    assert.equal(statusJson(f.migration('xai')).state, 'NATIVE');
    assert.deepEqual(JSON.parse(readFileSync(f.authJsonPath, 'utf8')).xai, relogin);
  });

  it('migration refusals never hand-write a qlb migrate command; the CLI renders it with the caller\'s flags', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'migration.ts'), 'utf8');
    const refusalLines = source.split('\n').filter((line) => /new Error\(|stageRefusal\(|refusalWithNext\(/.test(line));
    assert.ok(refusalLines.length > 50, 'the scan sees the refusals');
    for (const line of refusalLines) {
      assert.doesNotMatch(line, /qlb migrate/, line.trim());
      assert.doesNotMatch(line, DELETION, line.trim());
    }
  });
});
