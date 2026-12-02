import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';

import { runExecutingCommand } from '../src/app';
import { strayTempDirectories } from '../src/checks/fs-stray-temps';
import { productionDependencies } from '../src/commands/retire-cswap';
import { defaultConfig } from '../src/config';
import { doctorQlb, type DoctorCheck } from '../src/diagnostics';
import { MockKeychain, platformKeychain, qlbKeychainService } from '../src/keychain';
import { phase, PHASE_RULES, transition } from '../src/lifecycle';
import { Migration, PI_POOL_STORE, preQlbPath, sidecarPath, stagingOwnerPath } from '../src/migration';
import { piAuthBackupPath } from '../src/pi-auth-backup';
import { runPiGate, type PiGateDeps } from '../src/pi-gate';
import { defaultPiMigratePaths, migratePiSingleProvider, rollbackPiSingleProvider } from '../src/pi-migrate';
import { classifyPiPlaceholder, isPiPlaceholder } from '../src/pi-placeholder';
import { piRepairPaths, repairPiPlaceholder } from '../src/pi-repair';
import { resolveCommand, type CommandContext } from '../src/registry';
import { openStoreConnection } from '../src/store';
import { ANTHROPIC_POOL_HISTORY, installHistoricalPoolArtifact, type HistoricalPoolArtifact } from '../test-support/fixtures/anthropic-pool-history';
import {
  createDrillFixture, cutOver, gate, nativeGrant, ownerClaims, PLACEHOLDER, readJson, stageAndRehearse, writeAuthEntry, type DrillFixture,
} from '../test-support/pi-rollback-scenarios';

const PROVIDERS = ['anthropic', 'openai-codex', 'xai', 'kimi-coding'] as const;
type Provider = (typeof PROVIDERS)[number];

const LOGIN = { type: 'oauth', access: 'replacing-access', refresh: 'replacing-refresh', expires: 4_102_444_800_000 };
const UNFINISHED = (provider: string) => `a migration or rollback of ${provider} is unfinished; finish it first (docs/CLI.md, qlb pi repair)`;

let home: string;
let previousHome: string | undefined;
let fx: DrillFixture;

beforeEach(() => {
  previousHome = process.env.QLB_HOME;
  home = mkdtempSync(join(tmpdir(), 'qlb-pi-repair-home-'));
  process.env.QLB_HOME = home;
  fx = createDrillFixture();
});
afterEach(() => {
  fx.close();
  process.env.QLB_HOME = previousHome;
});

const journalDir = () => join(home, '.qlb', 'journal');
const keptDir = () => join(home, '.qlb', 'backups', 'pi-replaced');
const keptFiles = () => existsSync(keptDir()) ? readdirSync(keptDir()) : [];
const heldByQlb = (lock: string) => existsSync(lock) && readdirSync(lock).some((name) => /^qlb-lock-owner\.\d+\./.test(name));
function replaceLockWithAnotherRun(lock: string): void {
  rmSync(lock, { recursive: true, force: true });
  mkdirSync(lock);
  writeFileSync(join(lock, 'qlb-lock-owner.json'), '{"pid":1,"nonce":"another-run"}');
}

function context(out: string[], err: string[]): CommandContext {
  return {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: process.env,
    config: { ...defaultConfig(home), dbPath: fx.dbPath, piAuthJsonPath: fx.authJsonPath },
    loadConfig: () => { throw new Error('not used'); },
    home,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

async function qlb(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const match = resolveCommand(argv);
  assert.ok(match, `qlb ${argv.join(' ')}: no such command`);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runExecutingCommand(match, context(out, err));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function snapshot(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (root: string, dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(root, path);
      if (entry.isDirectory()) { files[`${name}/`] = 'dir'; walk(root, path); }
      else files[name] = entry.isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, 'utf8');
    }
  };
  walk(fx.agentDir, fx.agentDir);
  walk(home, home);
  return files;
}

async function assertChangesNothing(run: () => Promise<{ code: number; out: string; err: string }>): Promise<{ code: number; out: string; err: string }> {
  const before = snapshot();
  const result = await run();
  assert.deepEqual(snapshot(), before);
  return result;
}

function genericRow(provider: Provider): string {
  return provider === 'anthropic' ? PI_POOL_STORE : `pi-${provider}`;
}

function own(provider: Provider, entry: unknown = PLACEHOLDER): void {
  writeFileSync(fx.ownerPath, JSON.stringify({ providers: { [provider]: { mode: 'qlb', since: 1 } } }));
  fx.store.upsertMigration(genericRow(provider), 'QLB_OWNED', '{}');
  setEntry(provider, entry);
}

function setEntry(provider: string, entry: unknown): void {
  writeFileSync(fx.authJsonPath, JSON.stringify({ ...readJson(fx.authJsonPath), [provider]: entry }));
}

async function gateCode(provider: string): Promise<string> {
  const stderr: string[] = [];
  const deps = {
    dbPath: fx.dbPath, env: { QLB_PI_TOKEN_CALL: '1' }, deliver: () => undefined, stderr: (line: string) => stderr.push(line),
    guard: () => true, admitted: () => ({ ok: true }), piAgentDir: fx.agentDir, qlbHome: home, cswapProcesses: () => [],
    provider: { read: () => ({ token: 'fixture-token', accountId: 'fixture', source: 'fixture' }) },
  };
  const code = await runPiGate(provider, deps);
  return code === 0 ? 'served' : stderr.join('|');
}

async function placeholderRows(): Promise<DoctorCheck[]> {
  const report = await doctorQlb({ ...defaultConfig(home), dbPath: fx.dbPath, piAuthJsonPath: fx.authJsonPath }, {
    command: () => '', hostCommand: () => '', keychain: new MockKeychain(), piProcessList: () => '',
    cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [],
  });
  assert.equal(report.checks.find((row) => row.name === 'doctor:registry')?.level, 'PASS');
  return report.checks.filter((row) => row.name === 'pi:placeholder' || row.name.startsWith('pi:placeholder:'));
}

async function placeholderRow(provider: Provider): Promise<DoctorCheck & { code?: string; detail?: { fix?: string } }> {
  const rows = await placeholderRows();
  assert.deepEqual(rows.map((row) => row.name), [`pi:placeholder:${provider}`]);
  return rows[0] as DoctorCheck & { code?: string; detail?: { fix?: string } };
}

function symlinkAuthJson(): string {
  const target = join(mkdtempSync(join(tmpdir(), 'qlb-pi-repair-target-')), 'real.json');
  writeFileSync(target, readFileSync(fx.authJsonPath));
  rmSync(fx.authJsonPath);
  symlinkSync(target, fx.authJsonPath);
  return target;
}

function onAuthTempOpened(t: TestContext, act: () => void): void {
  const { openSync } = fs;
  t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
    const fd = openSync(...args);
    if (basename(String(args[0])).startsWith('.qlb-auth.json')) act();
    return fd;
  }) as typeof openSync);
}

function failToResolve(t: TestContext, matches: (path: string) => boolean, times = Infinity): void {
  const { native } = fs.realpathSync;
  t.mock.method(fs.realpathSync, 'native', ((path: string) => {
    if (matches(path) && times-- > 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    return native(path);
  }) as typeof native);
}

const FAULTS: Array<{ code: string; apply: (provider: Provider) => void }> = [
  { code: 'auth-json-missing', apply: () => rmSync(fx.authJsonPath) },
  { code: 'placeholder-missing', apply: (provider) => { const auth = readJson(fx.authJsonPath); delete auth[provider]; writeFileSync(fx.authJsonPath, JSON.stringify(auth)); } },
  { code: 'placeholder-replaced', apply: (provider) => setEntry(provider, LOGIN) },
];

const UNSETTLED: Array<[string, (provider: Provider) => void]> = [
  ['a pi migrate journal', (p) => { mkdirSync(journalDir(), { recursive: true }); writeFileSync(join(journalDir(), `pi-migrate-${p}.json`), '{}'); }],
  ['a rollback intent', (p) => fx.store.upsertMigration(genericRow(p), 'QLB_OWNED', '{"intent":"rollback"}')],
  ['a rollback decision', (p) => fx.store.upsertMigration(genericRow(p), 'QLB_OWNED', '{"rollbackDecision":{"kind":"keychain"}}')],
  ['a pending hand-back', (p) => fx.store.upsertMigration(genericRow(p), 'QLB_OWNED', '{"handback":{"stage":"S1"}}')],
  ['an unreadable journal row', (p) => fx.store.upsertMigration(genericRow(p), 'QLB_OWNED', '{')],
  ['a journal row that is not an object', (p) => fx.store.upsertMigration(genericRow(p), 'QLB_OWNED', '[]')],
  ['an uncommitted migration', (p) => fx.store.upsertMigration(genericRow(p), 'VALIDATED', '{}')],
  ['a finished rollback', (p) => fx.store.upsertMigration(genericRow(p), 'NATIVE', '{}')],
  ['a provider skipped by pi migrate', (p) => { fx.store.upsertMigration(genericRow(p), 'NATIVE', '{}'); fx.store.setConfig(`pi.${p}.state`, 'not-applicable'); }],
];

describe('qlb pi repair', () => {
  for (const provider of PROVIDERS) {
    for (const fault of FAULTS) {
      it(`${provider}: restores the placeholder after ${fault.code}, and the gate serves again`, async () => {
        own(provider);
        fault.apply(provider);
        assert.equal(await gateCode(provider), fault.code);
        const siblings = existsSync(fx.authJsonPath) ? readJson(fx.authJsonPath) : {};
        delete siblings[provider];

        const repaired = await qlb('pi', 'repair', provider);

        assert.equal(repaired.code, 0, repaired.err);
        assert.equal(await gateCode(provider), 'served');
        const { [provider]: entry, ...others } = readJson(fx.authJsonPath);
        assert.equal((entry as { access?: unknown }).access, 'qlb-managed');
        assert.deepEqual(others, siblings);
        assert.equal(statSync(fx.authJsonPath).mode & 0o777, 0o600);
        assert.equal(existsSync(`${fx.authJsonPath}.lock`), false);
        assert.equal(keptFiles().length, fault.code === 'placeholder-replaced' ? 1 : 0);

        const again = await assertChangesNothing(() => qlb('pi', 'repair', provider));
        assert.equal(again.code, 0);
        assert.match(again.out, /already/);
      });
    }
  }

  it('keeps the entry it replaces, private and complete, and prints its path but no credential', async () => {
    for (const entry of [LOGIN, { type: 'api_key', key: 'replacing-key' }, null]) {
      own('xai', entry);
      rmSync(keptDir(), { recursive: true, force: true });

      const repaired = await qlb('pi', 'repair', 'xai');

      assert.equal(repaired.code, 0, repaired.err);
      const [name] = keptFiles();
      const path = join(keptDir(), name!);
      assert.ok(repaired.out.includes(path), repaired.out);
      assert.doesNotMatch(repaired.out + repaired.err, /replacing-/);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(keptDir()).mode & 0o777, 0o700);
      assert.deepEqual(readJson(path).xai, entry);
    }
  });

  it('keeps the bytes of the auth.json it replaces, not a rewritten copy', async () => {
    own('xai');
    const original = Buffer.concat([
      Buffer.from('{ "xai": {"type":"api_key","key":"first-of-two"},\n\t"xai": {"key":"\\u0041", "type":"api_key", "at":1764547200000.0},"note":"'),
      Buffer.from([0xff]), Buffer.from('"}\n\n'),
    ]);
    writeFileSync(fx.authJsonPath, original);
    const repaired = await qlb('pi', 'repair', 'xai');
    assert.equal(repaired.code, 0, repaired.err);
    assert.deepEqual(readFileSync(join(keptDir(), keptFiles()[0]!)), original);

    const otherByte = Buffer.from(original);
    otherByte[otherByte.indexOf(0xff)] = 0xfe;
    writeFileSync(fx.authJsonPath, otherByte);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal(keptFiles().length, 2);
  });

  const unkept: Array<[string, (copy: string) => void]> = [
    ['a link to auth.json takes its place', (copy) => { rmSync(copy); symlinkSync(fx.authJsonPath, copy); }],
    ['its bytes change', (copy) => writeFileSync(copy, Buffer.alloc(statSync(copy).size))],
    ['it is removed', (copy) => rmSync(copy)],
  ];
  for (const [name, act] of unkept) {
    it(`stops with auth.json unchanged when the copy is made and then ${name}`, async (t) => {
      own('xai', LOGIN);
      const before = readFileSync(fx.authJsonPath, 'utf8');
      const { renameSync: rename } = fs;
      t.mock.method(fs, 'renameSync', (from: string, to: string) => {
        rename(from, to);
        if (to.startsWith(keptDir())) act(to);
      });
      const failed = await qlb('pi', 'repair', 'xai');
      assert.equal(failed.code, 1, failed.out);
      assert.equal(lstatSync(fx.authJsonPath).isFile(), true);
      assert.equal(readFileSync(fx.authJsonPath, 'utf8'), before);
    });
  }

  it('syncs the kept file and every directory above it before it touches auth.json', async (t) => {
    own('xai', LOGIN);
    const opened = new Map<number, string>();
    const calls: string[] = [];
    const { openSync, fsyncSync, renameSync } = fs;
    t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    }) as typeof openSync);
    t.mock.method(fs, 'fsyncSync', (fd: number) => { calls.push(`sync ${opened.get(fd)}`); fsyncSync(fd); });
    t.mock.method(fs, 'renameSync', (from: string, to: string) => { calls.push(`rename ${from} ${to}`); renameSync(from, to); });

    for (const parents of ['new', 'left by a run that crashed before it synced them']) {
      calls.length = 0;
      const repaired = await qlb('pi', 'repair', 'xai');
      assert.equal(repaired.code, 0, repaired.err);
      const kept = join(keptDir(), keptFiles()[0]!);
      const keptAt = calls.findIndex((call) => call.startsWith('rename ') && call.endsWith(` ${kept}`));
      const publishedAt = calls.findIndex((call) => call.startsWith('rename ') && call.endsWith(` ${realpathSync(fx.agentDir)}/auth.json`));
      assert.ok(keptAt >= 0 && publishedAt >= 0, calls.join('\n'));
      assert.ok(calls.slice(0, keptAt).includes(`sync ${calls[keptAt]!.split(' ')[1]}`), calls.join('\n'));
      const synced = calls.slice(keptAt + 1, publishedAt);
      for (const dir of [keptDir(), join(home, '.qlb', 'backups'), join(home, '.qlb'), home]) {
        assert.ok(synced.includes(`sync ${dir}`), `${parents}: ${dir} is not synced before auth.json is replaced:\n${calls.join('\n')}`);
      }
      rmSync(kept);
      setEntry('xai', LOGIN);
    }
  });

  describe('a sync error stops the repair with auth.json unchanged', () => {
    const CODES = ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EPERM', 'EIO'];
    const isTempOf = (name: string) => (path: string) => basename(path).startsWith(`.qlb-${name}`);
    const steps: Array<[string, (path: string) => boolean, entry?: unknown]> = [
      ['the kept file', isTempOf('xai.'), LOGIN],
      ['the kept-file directory', (path) => path === keptDir(), LOGIN],
      ['the backups directory', (path) => path === join(home, '.qlb', 'backups'), LOGIN],
      ['the .qlb directory', (path) => path === join(home, '.qlb'), LOGIN],
      ['the home directory', (path) => path === home, LOGIN],
      ['the new auth.json, after a kept copy', isTempOf('auth.json'), LOGIN],
      ['the new auth.json, with no kept copy', isTempOf('auth.json')],
    ];
    for (const [name, matches, entry] of steps) {
      for (const at of ['fsyncSync', 'openSync'] as const) {
        it(`${at} of ${name}`, async (t) => {
          own('xai', LOGIN);
          if (entry === undefined) writeAuthEntry(fx, 'xai', undefined);
          const before = readFileSync(fx.authJsonPath, 'utf8');
          const opened = new Map<number, string>();
          const { openSync, fsyncSync } = fs;
          let code = '';
          let fired = 0;
          const fail = (where: string, path: string) => {
            if (where !== at || !matches(path)) return;
            fired += 1;
            throw Object.assign(new Error('sync failed'), { code });
          };
          t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
            fail('openSync', String(args[0]));
            const fd = openSync(...args);
            opened.set(fd, String(args[0]));
            return fd;
          }) as typeof openSync);
          t.mock.method(fs, 'fsyncSync', (fd: number) => { fail('fsyncSync', opened.get(fd) ?? ''); fsyncSync(fd); });
          for (code of CODES) {
            fired = 0;
            const result = await qlb('pi', 'repair', 'xai');
            assert.deepEqual([fired > 0, result.code], [true, 1], `${code}: ${result.out}`);
            assert.equal(readFileSync(fx.authJsonPath, 'utf8'), before, code);
          }
        });
      }
    }
  });

  it('a directory sync error after auth.json is replaced fails the repair and keeps the placeholder', async (t) => {
    own('xai', LOGIN);
    writeAuthEntry(fx, 'xai', undefined);
    const agentDir = realpathSync.native(fx.agentDir);
    const opened = new Map<number, string>();
    const { openSync, fsyncSync } = fs;
    t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    }) as typeof openSync);
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (opened.get(fd) === agentDir) throw Object.assign(new Error('sync failed'), { code: 'EIO' });
      fsyncSync(fd);
    });
    const result = await qlb('pi', 'repair', 'xai');
    assert.equal(result.code, 1, result.out);
    assert.equal(isPiPlaceholder(readJson<Record<string, unknown>>(fx.authJsonPath).xai), true);
  });

  it('a link already at the kept path is replaced, not written through', async () => {
    own('xai', LOGIN);
    const original = readFileSync(fx.authJsonPath);
    const kept = join(keptDir(), `xai.${createHash('sha256').update(original).digest('hex').slice(0, 16)}.json`);
    mkdirSync(keptDir(), { recursive: true });
    symlinkSync(fx.authJsonPath, kept);
    const repaired = await qlb('pi', 'repair', 'xai');
    assert.equal(repaired.code, 0, repaired.err);
    assert.equal(lstatSync(kept).isFile(), true);
    assert.deepEqual(readFileSync(kept), original);
  });

  it('--json reports the repair and the refusal', async () => {
    own('xai', LOGIN);
    const repaired = await qlb('pi', 'repair', 'xai', '--json');
    assert.deepEqual(JSON.parse(repaired.out), {
      ok: true, provider: 'xai', state: 'repaired', fault: 'placeholder-replaced', keptAt: join(keptDir(), keptFiles()[0]!),
    });
    assert.deepEqual(JSON.parse((await qlb('pi', 'repair', 'xai', '--json')).out), { ok: true, provider: 'xai', state: 'present' });
    const refused = await qlb('pi', 'repair', 'kimi-coding', '--json');
    assert.equal(refused.code, 3);
    assert.deepEqual((({ ok, provider, code }) => ({ ok, provider, code }))(JSON.parse(refused.out)), { ok: false, provider: 'kimi-coding', code: 'owner-entry-missing' });
    setEntry('xai', LOGIN);
    mkdirSync(`${fx.authJsonPath}.lock`);
    const locked = await qlb('pi', 'repair', 'xai', '--json');
    assert.equal(locked.code, 3);
    assert.deepEqual((({ ok, provider, code }) => ({ ok, provider, code }))(JSON.parse(locked.out)), { ok: false, provider: 'xai', code: 'pi-auth-locked' });
  });

  it('a number that is written differently but keeps its value does not stop the repair', async () => {
    own('xai');
    const longEscaped = `"${'\\\\'.repeat(4_000_000)}"`;
    writeFileSync(fx.authJsonPath, `{"other":{"type":"api_key","key":${longEscaped}}}`);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal((await placeholderRow('xai')).level, 'PASS');

    const numbers = '[1.0,-0,0.0,1e3,1E+2,0.5e-3,1764547200000.0,9007199254740992,1e21,123456789012345680000,5e-324]';
    writeFileSync(fx.authJsonPath, `{"other":{"type":"api_key","key":"1e999","k":"\\\\\\" 1e999","n":${numbers}}}`);
    const repaired = await qlb('pi', 'repair', 'xai');
    assert.equal(repaired.code, 0, repaired.err);
    assert.deepEqual(readJson<Record<string, { n: number[] }>>(fx.authJsonPath).other!.n.map(String), JSON.parse(numbers).map(String));
  });

  it('a rerun after a crash between keeping and writing converges on one kept file', async () => {
    own('xai', LOGIN);
    const crashed = readFileSync(fx.authJsonPath);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    writeFileSync(fx.authJsonPath, crashed);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal(keptFiles().length, 1);

    setEntry('xai', { ...LOGIN, refresh: 'another-login' });
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal(keptFiles().length, 2);
  });

  it('repairs the auth key the migration staged', async () => {
    own('xai');
    fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{"authJsonKey":"grok"}');
    setEntry('grok', LOGIN);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal(await gateCode('xai'), 'served');
    assert.match(keptFiles()[0]!, /^grok\./);
  });

  it('usage errors exit 2', async () => {
    for (const argv of [[], ['openrouter'], ['xai', 'kimi-coding'], ['xai', '--force']]) {
      assert.equal((await qlb('pi', 'repair', ...argv)).code, 2, argv.join(' '));
    }
  });

  describe('refuses and changes nothing', () => {
    async function refusal(provider: Provider): Promise<string> {
      const refused = await assertChangesNothing(() => qlb('pi', 'repair', provider));
      assert.equal(refused.code, 3, refused.out);
      assert.equal(refused.out, '');
      return refused.err;
    }

    it('when QLB does not own the provider', async () => {
      own('xai', LOGIN);
      writeFileSync(fx.ownerPath, JSON.stringify({ providers: { anthropic: { mode: 'qlb', since: 1 } } }));
      assert.match(await refusal('xai'), /refused: owner-entry-missing/);
      rmSync(fx.ownerPath);
      assert.match(await refusal('xai'), /refused: owner-entry-missing/);
    });

    it('when Pi has no agent directory', async () => {
      rmSync(fx.agentDir, { recursive: true });
      const refused = await qlb('pi', 'repair', 'xai');
      assert.deepEqual([refused.code, existsSync(fx.agentDir)], [3, false]);
      assert.match(refused.err, /refused: owner-entry-missing/);
    });

    it('when an owner file, or the directory that holds it, exists but cannot be read', async () => {
      for (const unreadable of ['qlb-owner-xai.json', 'qlb-owner.json']) {
        own('xai', LOGIN);
        rmSync(join(fx.agentDir, unreadable), { force: true });
        symlinkSync(unreadable, join(fx.agentDir, unreadable));
        assert.equal(await gateCode('xai'), 'owner-file-malformed', unreadable);
        assert.deepEqual((await placeholderRows()).find((row) => row.name === 'pi:placeholder:xai')?.level, 'WARN');
        assert.match(await refusal('xai'), /refused: owner-file-malformed/);
        rmSync(join(fx.agentDir, unreadable));
      }
      rmSync(fx.agentDir, { recursive: true });
      symlinkSync('agent', fx.agentDir);
      assert.equal(await gateCode('xai'), 'owner-file-malformed');
      const refused = await qlb('pi', 'repair', 'xai');
      assert.deepEqual([refused.code, readlinkSync(fx.agentDir)], [3, 'agent']);
      assert.match(refused.err, /refused: owner-file-malformed/);
      rmSync(fx.agentDir);
      writeFileSync(fx.agentDir, '');
      assert.equal(await gateCode('xai'), 'owner-file-malformed');
      const onFile = await qlb('pi', 'repair', 'xai');
      assert.equal(onFile.code, 3, onFile.err);
      assert.match(onFile.err, /refused: owner-file-malformed/);
    });

    it('when either owner file is malformed', async () => {
      own('xai', LOGIN);
      writeFileSync(join(fx.agentDir, 'qlb-owner-xai.json'), '{');
      assert.match(await refusal('xai'), /refused: owner-file-malformed/);
    });

    it('for a v1 claim, alone or beside a v2 claim', async () => {
      own('xai', LOGIN);
      writeFileSync(join(fx.agentDir, 'qlb-owner-xai.json'), JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'xai' }] }));
      assert.match(await refusal('xai'), /refused: owner-file-legacy-v1.*shadow-login-missing.*pi --no-extensions.*\/login/);
      rmSync(fx.ownerPath);
      assert.match(await refusal('xai'), /refused: owner-file-legacy-v1/);
    });

    it('when auth.json is malformed', async () => {
      own('xai');
      for (const text of ['{', '[]', '']) {
        writeFileSync(fx.authJsonPath, text);
        assert.match(await refusal('xai'), /refused: auth-json-malformed/);
      }
    });

    it('when auth.json is malformed and gone a moment later', async (t) => {
      own('xai');
      writeFileSync(fx.authJsonPath, '{');
      const read = fs.readFileSync as (...args: unknown[]) => unknown;
      t.mock.method(fs, 'readFileSync', ((path: unknown, ...rest: unknown[]) => {
        const bytes = read(path, ...rest);
        if (String(path).endsWith('/auth.json')) rmSync(String(path));
        return bytes;
      }) as typeof fs.readFileSync);
      const refused = await qlb('pi', 'repair', 'xai');
      assert.deepEqual([refused.code, existsSync(fx.authJsonPath)], [3, false], refused.err);
      assert.match(refused.err, /refused: auth-json-malformed/);
    });

    it('when the auth key the migration staged cannot be read', async () => {
      own('xai', LOGIN);
      fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{"authJsonKey":"grok"}');
      setEntry('grok', LOGIN);
      const before = snapshot();
      const db = openStoreConnection(fx.dbPath, true);
      const flaky = new Proxy(db, {
        get: (real, name) => name !== 'prepare' ? Reflect.get(real, name).bind(real) : (sql: string) => {
          if (sql.startsWith('SELECT detail_json')) throw new Error('database is locked');
          return real.prepare(sql);
        },
      }) as DatabaseSync;
      try {
        assert.throws(() => repairPiPlaceholder(flaky, 'xai', piRepairPaths(fx.authJsonPath, home)), /database is locked/);
      } finally {
        db.close();
      }
      assert.deepEqual(snapshot(), before);
    });

    it('when auth.json exists but cannot be read', async () => {
      own('xai');
      rmSync(fx.authJsonPath);
      mkdirSync(fx.authJsonPath);
      assert.match(await refusal('xai'), /refused: auth-json-malformed/);
    });

    it('when auth.json is a link that cannot be resolved', async () => {
      const unresolvable = [
        'auth.json', '../agent/auth.json', 'owner.json/auth.json', 'absent/../real.json', 'absent/real.json', 'absent.json', 'x'.repeat(300),
      ];
      for (const target of unresolvable) {
        own('xai');
        writeFileSync(join(fx.agentDir, 'owner.json'), '{}');
        writeFileSync(join(fx.agentDir, 'real.json'), JSON.stringify({ xai: LOGIN, other: { type: 'api_key', key: 'sibling' } }));
        rmSync(fx.authJsonPath);
        symlinkSync(target, fx.authJsonPath);
        assert.equal(await gateCode('xai'), 'auth-json-malformed', target);
        const row = await placeholderRow('xai');
        assert.equal(row.code, 'auth-json-malformed', target);
        const message = await refusal('xai');
        assert.ok(message.includes(`refused: auth-json-malformed: ${row.detail?.fix}`), `${target}: ${message}`);
        rmSync(fx.authJsonPath);
        writeFileSync(fx.authJsonPath, '{}');
      }
    });

    const unresolvable: Array<[string, (path: string) => boolean, typeof FAULTS]> = [
      ['the link at auth.json', (path) => basename(path) === 'auth.json', FAULTS.filter(({ code }) => code !== 'auth-json-missing')],
      ['the agent directory', (path) => path === fx.agentDir, FAULTS],
    ];
    for (const [name, matches, faults] of unresolvable) {
      for (const { code, apply } of faults) {
        it(`when ${name} can be read but not resolved: ${code}`, async (t) => {
          own('xai');
          apply('xai');
          const target = code === 'auth-json-missing' ? undefined : symlinkAuthJson();
          if (target !== undefined) mkdirSync(`${target}.lock`);
          const before = target && readFileSync(target, 'utf8');
          failToResolve(t, matches);

          const row = await placeholderRow('xai');
          assert.deepEqual([await gateCode('xai'), row.code], ['auth-json-malformed', 'auth-json-malformed']);
          const message = await refusal('xai');

          assert.ok(message.includes(`refused: auth-json-malformed: ${row.detail?.fix}`), message);
          assert.equal(target && readFileSync(target, 'utf8'), before);
        });
      }

      it(`when ${name} cannot be resolved and the placeholder is there`, async (t) => {
        own('xai');
        symlinkAuthJson();
        failToResolve(t, matches);
        assert.deepEqual([await gateCode('xai'), (await placeholderRow('xai')).level], ['served', 'PASS']);
        const result = await assertChangesNothing(() => qlb('pi', 'repair', 'xai'));
        assert.deepEqual([result.code, result.out, result.err], [0, 'xai: placeholder already in auth.json; nothing changed', '']);
      });
    }

    it('when the agent directory can be resolved only after it was first looked for', async (t) => {
      own('xai', LOGIN);
      failToResolve(t, (path) => path === fx.agentDir, 1);
      assert.match(await refusal('xai'), /refused: auth-json-changed/);
    });

    it('when rewriting auth.json would change a number in it', async () => {
      for (const number of ['1e999', '-1e999', '9007199254740993', '-9007199254740993', '1e-400', '0.10000000000000000001', '1764547200000.00000001']) {
        for (const text of [`{"xai":{"type":"oauth","expires":${number}}}`, `{"other":{"a":[{"n":${number}}]}}`]) {
          own('xai');
          writeFileSync(fx.authJsonPath, text);
          const row = await placeholderRow('xai');
          assert.deepEqual([await gateCode('xai'), row.code], ['auth-json-number-inexact', 'auth-json-number-inexact'], text);
          const message = await refusal('xai');
          assert.ok(message.includes(`refused: auth-json-number-inexact: ${row.detail?.fix}`), `${text}: ${message}`);
        }
      }
    });

    it('when the journal directory cannot be read', async () => {
      own('xai', LOGIN);
      mkdirSync(join(home, '.qlb'), { recursive: true });
      rmSync(journalDir(), { recursive: true, force: true });
      writeFileSync(journalDir(), '');
      assert.match(await refusal('xai'), /refused: migration-unfinished/);
    });

    for (const [name, apply] of UNSETTLED) {
      it(`with ${name}`, async () => {
        for (const provider of PROVIDERS) {
          own(provider, LOGIN);
          apply(provider);
          const message = await refusal(provider);
          assert.ok(message.includes(`refused: migration-unfinished: ${UNFINISHED(provider)}`), message);
          rmSync(join(journalDir(), `pi-migrate-${provider}.json`), { force: true });
        }
      });
    }

    it('with no migration record at all', async () => {
      writeFileSync(fx.ownerPath, JSON.stringify({ providers: { 'openai-codex': { mode: 'qlb', since: 1 } } }));
      setEntry('openai-codex', LOGIN);
      assert.match(await refusal('openai-codex'), /refused: migration-unfinished/);
    });

    it('in a phase that does not admit the gate', async () => {
      own('xai', LOGIN);
      assert.equal(transition(fx.store, 'undoing').ok, true);
      assert.match(await refusal('xai'), /refused: undo-in-progress/);
      assert.equal(transition(fx.store, 'aborted').ok, true);
      assert.match(await refusal('xai'), /refused: phase=aborted/);
    });
  });

  it('repairs after a finished pi migrate, a commit intent and a retired migration', async () => {
    const settled: Array<[string, () => void]> = [
      ['pi migrate', () => { fx.store.upsertMigration('pi-xai', 'NATIVE', '{}'); fx.store.setConfig('pi.xai.state', 'migrated'); }],
      ['commit intent', () => fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{"intent":"commit"}')],
      ['retired', () => fx.store.upsertMigration('pi-xai', 'RETIRED', '{}')],
    ];
    for (const [name, apply] of settled) {
      own('xai', LOGIN);
      fx.store.setConfig('pi.xai.state', '');
      apply();
      const repaired = await qlb('pi', 'repair', 'xai');
      assert.equal(repaired.code, 0, `${name}: ${repaired.err}`);
    }
  });

  describe('the Pi auth lock', () => {
    const PI_LOCK_LIVE_MS = 30_000;
    const REPAIR_WAIT_MS = 5_000;
    const HELD_TO_PI_LIMIT_MS = PI_LOCK_LIVE_MS - REPAIR_WAIT_MS + 1_000;

    async function refusedWhileHeld(lock: string, ageMs = 0): Promise<void> {
      mkdirSync(lock);
      const at = new Date(Date.now() - ageMs);
      utimesSync(lock, at, at);
      const refused = await assertChangesNothing(() => qlb('pi', 'repair', 'xai'));
      assert.equal(refused.code, 3);
      assert.match(refused.err, /refused: pi-auth-locked/);
      rmSync(lock, { recursive: true });
    }

    it('a live Pi lock refuses the repair, even at an age QLB used to treat as stale', async () => {
      own('xai', LOGIN);
      await refusedWhileHeld(`${fx.authJsonPath}.lock`, HELD_TO_PI_LIMIT_MS);
    });

    it('decides on what it reads under the lock', () => {
      own('xai', LOGIN);
      const native = readFileSync(fx.authJsonPath, 'utf8');
      const now = () => { rmSync(fx.ownerPath, { force: true }); return Date.now(); };
      const db = openStoreConnection(fx.dbPath, true);
      try {
        assert.deepEqual(repairPiPlaceholder(db, 'xai', piRepairPaths(fx.authJsonPath, home), { now }), { state: 'refused', code: 'owner-entry-missing' });
      } finally {
        db.close();
      }
      assert.equal(readFileSync(fx.authJsonPath, 'utf8'), native);
    });

    it('a lock no Pi can still hold is taken over', async () => {
      own('xai', LOGIN);
      mkdirSync(`${fx.authJsonPath}.lock`);
      const at = new Date(Date.now() - 60_000);
      utimesSync(`${fx.authJsonPath}.lock`, at, at);
      assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    });

    function exitsWhenLockIsLostAtEachReading(arrange: () => string): unknown[] {
      const exits = new Set<unknown>();
      for (let lostAt = 1; ; lostAt += 1) {
        rmSync(keptDir(), { recursive: true, force: true });
        rmSync(fx.authJsonPath);
        writeFileSync(fx.authJsonPath, '{}');
        own('xai', LOGIN);
        const lock = arrange();
        const before = readFileSync(fx.authJsonPath, 'utf8');
        let held = 0;
        const now = () => {
          if (heldByQlb(lock) && (held += 1) === lostAt) replaceLockWithAnotherRun(lock);
          return Date.now();
        };
        const db = openStoreConnection(fx.dbPath, true);
        try {
          repairPiPlaceholder(db, 'xai', piRepairPaths(fx.authJsonPath, home), { now });
          return [...exits].sort();
        } catch (error) {
          const { code, exitCode } = error as { code?: unknown; exitCode?: unknown };
          assert.deepEqual([code, exitCode], ['pi-auth-lock-lost', keptFiles().length > 0 ? 1 : 3], `reading ${lostAt}`);
          assert.equal(readFileSync(fx.authJsonPath, 'utf8'), before);
          exits.add(exitCode);
        } finally {
          db.close();
          rmSync(lock, { recursive: true, force: true });
        }
      }
    }

    it('a lost lock exits 3 when nothing was written and 1 when the replaced entry was kept, with auth.json unchanged', () => {
      assert.deepEqual(exitsWhenLockIsLostAtEachReading(() => `${fx.authJsonPath}.lock`), [1, 3]);
      assert.deepEqual(exitsWhenLockIsLostAtEachReading(() => {
        writeAuthEntry(fx, 'xai', undefined);
        return `${fx.authJsonPath}.lock`;
      }), [3]);
    });

    it('losing the lock on either path of a symlinked auth.json stops the repair', () => {
      assert.deepEqual(exitsWhenLockIsLostAtEachReading(() => {
        symlinkAuthJson();
        return `${fx.authJsonPath}.lock`;
      }), [1, 3]);
      assert.deepEqual(exitsWhenLockIsLostAtEachReading(() => `${symlinkAuthJson()}.lock`), [1, 3]);
    });

    it('a symlinked auth.json is locked at the link and at its target, then written through', async () => {
      own('xai', LOGIN);
      const target = symlinkAuthJson();
      await refusedWhileHeld(`${fx.authJsonPath}.lock`);
      await refusedWhileHeld(`${target}.lock`, HELD_TO_PI_LIMIT_MS);

      assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);

      assert.equal(readlinkSync(fx.authJsonPath), target);
      assert.equal(readJson<Record<string, { access: string }>>(target).xai!.access, 'qlb-managed');
      assert.deepEqual([existsSync(`${fx.authJsonPath}.lock`), existsSync(`${target}.lock`)], [false, false]);
    });
  });

  describe('writes only the file Pi\'s lock covers, and only over the bytes it read', () => {
    const inAgent = (name: string) => join(fx.agentDir, name);
    const file = (name: string, tag: string) => writeFileSync(inAgent(name), JSON.stringify({ xai: LOGIN, other: { type: 'api_key', key: `${tag}-key` } }));
    const repoint = (name: string, target: string) => { rmSync(inAgent(name), { force: true }); symlinkSync(target, inAgent(name)); };
    const heldByPi = (name: string) => { file(name, 'held'); mkdirSync(inAgent(`${name}.lock`)); };

    type Interference = () => void;
    const moves: Array<[name: string, arrange: () => Interference]> = [
      ['a link is repointed at a file Pi holds', () => {
        file('a.json', 'a');
        heldByPi('b.json');
        repoint('auth.json', 'a.json');
        return () => repoint('auth.json', 'b.json');
      }],
      ['the directory a link goes through is repointed', () => {
        mkdirSync(inAgent('one'));
        mkdirSync(inAgent('two'));
        file('one/real.json', 'one');
        heldByPi('two/real.json');
        repoint('dir', 'one');
        repoint('auth.json', 'dir/real.json');
        return () => repoint('dir', 'two');
      }],
      ['the file becomes a link', () => {
        heldByPi('b.json');
        return () => repoint('auth.json', 'b.json');
      }],
      ['a link becomes a file', () => {
        file('a.json', 'a');
        repoint('auth.json', 'a.json');
        return () => { rmSync(fx.authJsonPath); file('auth.json', 'new'); };
      }],
    ];
    const writes: Array<[name: string, Interference]> = [
      ['writes it in place', () => file('auth.json', 'replacing')],
      ['replaces it', () => { file('new.json', 'replacing'); renameSync(inAgent('new.json'), fx.authJsonPath); }],
      ['truncates it', () => writeFileSync(fx.authJsonPath, '')],
      ['removes it', () => rmSync(fx.authJsonPath, { force: true })],
    ];

    function authFiles(): Record<string, string> {
      return Object.fromEntries(Object.entries(snapshot()).filter(([name]) => !name.includes('.lock') && !name.includes('pi-replaced')));
    }

    function assertUnlocked(): void {
      const left = Object.keys(snapshot()).filter((name) => name.includes('qlb-lock-owner.') || name.endsWith('.tmp'));
      assert.deepEqual(left, []);
    }

    function repair(timing = {}, authPath = fx.authJsonPath): ReturnType<typeof repairPiPlaceholder> {
      const db = openStoreConnection(fx.dbPath, true);
      try {
        return repairPiPlaceholder(db, 'xai', piRepairPaths(authPath, home), timing);
      } finally {
        db.close();
      }
    }

    function onFirstClockRead(move: () => void): { now: () => number; after: () => Record<string, string> } {
      let after: Record<string, string> | undefined;
      return {
        now: () => {
          if (after === undefined) { move(); after = authFiles(); }
          return Date.now();
        },
        after: () => { assert.ok(after); return after; },
      };
    }

    it('refuses an auth.json that reaches its file through a second link, before it writes', async () => {
      own('xai', LOGIN);
      file('a.json', 'a');
      repoint('middle.json', 'a.json');
      repoint('auth.json', 'middle.json');
      const before = authFiles();
      assert.throws(() => repair(), { code: 'auth-json-symlink-chain', exitCode: 3 });
      assert.deepEqual(authFiles(), before);
      assert.deepEqual(keptFiles(), []);
      assertUnlocked();
      const refused = await assertChangesNothing(() => qlb('pi', 'repair', 'xai'));
      assert.equal(refused.code, 3);
      assert.match(refused.err, /refused: auth-json-symlink-chain: point Pi's auth\.json directly at the real file/);
    });

    for (const [name, arrange] of moves) {
      it(`while it takes the lock: ${name}`, () => {
        own('xai', LOGIN);
        const clock = onFirstClockRead(arrange());
        assert.deepEqual(repair({ now: clock.now }), { state: 'refused', code: 'auth-json-changed' });
        assert.deepEqual(authFiles(), clock.after());
        assert.deepEqual(keptFiles(), []);
        assertUnlocked();
      });
    }

    it('while it takes the lock: the agent directory is a link that is repointed', () => {
      own('xai', LOGIN);
      const other = mkdtempSync(join(tmpdir(), 'qlb-pi-repair-other-'));
      for (const name of ['auth.json', 'qlb-owner.json']) writeFileSync(join(other, name), readFileSync(inAgent(name)));
      const linked = join(mkdtempSync(join(tmpdir(), 'qlb-pi-repair-linked-')), 'agent');
      symlinkSync(fx.agentDir, linked);
      const before = readFileSync(join(other, 'auth.json'), 'utf8');
      const clock = onFirstClockRead(() => { rmSync(linked); symlinkSync(other, linked); });
      assert.deepEqual(repair({ now: clock.now }, join(linked, 'auth.json')), { state: 'refused', code: 'auth-json-changed' });
      assert.equal(readFileSync(join(other, 'auth.json'), 'utf8'), before);
      assert.deepEqual([readdirSync(other).sort(), authFiles(), keptFiles()], [['auth.json', 'qlb-owner.json'], clock.after(), []]);
      assertUnlocked();
    });

    it('repairs through an agent directory that is a link', () => {
      own('xai', LOGIN);
      const linked = join(mkdtempSync(join(tmpdir(), 'qlb-pi-repair-linked-')), 'agent');
      symlinkSync(fx.agentDir, linked);
      assert.equal(repair({}, join(linked, 'auth.json')).state, 'repaired');
      assert.equal(readJson<Record<string, { access: string }>>(fx.authJsonPath).xai!.access, 'qlb-managed');
      assertUnlocked();
    });

    const states: Array<[string, () => void, kept: boolean]> = [
      ['a replaced entry', () => undefined, true],
      ['a missing entry', () => {
        const auth = readJson(fx.authJsonPath);
        delete auth.xai;
        writeFileSync(fx.authJsonPath, JSON.stringify(auth));
      }, false],
    ];
    const others: Array<[name: string, arrange: () => Interference]> = [
      ...moves,
      ...writes.map(([name, write]): [string, () => Interference] => [`a writer that ignores the lock ${name}`, () => write]),
    ];
    for (const [state, prepare, kept] of states) {
      for (const [name, arrange] of others) {
        it(`just before it publishes over ${state}: ${name}`, async (t) => {
          own('xai', LOGIN);
          const act = arrange();
          prepare();
          const original = readFileSync(fx.authJsonPath);
          const { openSync } = fs;
          let after: Record<string, string> | undefined;
          t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
            const fd = openSync(...args);
            if (after === undefined && /^\.qlb-(auth|a|real)\.json\..*\.tmp$/.test(basename(String(args[0])))) {
              act();
              after = Object.fromEntries(Object.entries(authFiles()).filter(([path]) => !path.endsWith('.tmp')));
            }
            return fd;
          }) as typeof openSync);

          const result = await qlb('pi', 'repair', 'xai');

          assert.equal(result.code, kept ? 1 : 3, result.out + result.err);
          assert.match(result.err, /refused: auth-json-changed/);
          assert.doesNotMatch(result.out + result.err, /replacing-/);
          assert.deepEqual(authFiles(), after);
          assert.deepEqual(keptFiles().map((path) => readFileSync(join(keptDir(), path))), kept ? [original] : []);
          assertUnlocked();
        });
      }
    }

    it('a path that leads elsewhere only until the temporary file is made is not written through', async (t) => {
      own('xai', LOGIN);
      heldByPi('b.json');
      const { openSync } = fs;
      t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
        const opened = String(args[0]);
        if (opened === home) { renameSync(fx.authJsonPath, inAgent('aside.json')); repoint('auth.json', 'b.json'); }
        const fd = openSync(...args);
        if (/^\.qlb-(auth|b)\.json/.test(basename(opened))) { rmSync(fx.authJsonPath); renameSync(inAgent('aside.json'), fx.authJsonPath); }
        return fd;
      }) as typeof openSync);
      const held = readFileSync(inAgent('b.json'));
      const result = await qlb('pi', 'repair', 'xai');
      assert.deepEqual([result.code, readFileSync(inAgent('b.json'))], [0, held], result.err);
      assert.equal(readJson<Record<string, { access: string }>>(fx.authJsonPath).xai!.access, 'qlb-managed');
      assertUnlocked();
    });

    function onlyWhileReading(t: TestContext, matches: (path: string) => boolean, there: () => void, back: () => void): void {
      const read = fs.readFileSync as (...args: unknown[]) => unknown;
      t.mock.method(fs, 'readFileSync', ((path: unknown, ...rest: unknown[]) => {
        if (!matches(String(path))) return read(path, ...rest);
        there();
        try { return read(path, ...rest); } finally { back(); }
      }) as typeof fs.readFileSync);
    }

    it('a link that leads elsewhere only while auth.json is read: keeps and replaces what its locked target held', async (t) => {
      own('xai');
      file('a.json', 'a');
      writeFileSync(inAgent('b.json'), JSON.stringify({ xai: PLACEHOLDER }));
      repoint('auth.json', 'a.json');
      const original = readFileSync(inAgent('a.json'));
      onlyWhileReading(t, (path) => /\/(a|auth)\.json$/.test(path), () => repoint('auth.json', 'b.json'), () => repoint('auth.json', 'a.json'));
      const result = await qlb('pi', 'repair', 'xai');
      assert.deepEqual([result.code, keptFiles().length], [0, 1], result.out + result.err);
      assert.deepEqual(readFileSync(join(keptDir(), keptFiles()[0]!)), original);
      assert.equal(readJson<Record<string, { access: string }>>(inAgent('a.json')).xai!.access, 'qlb-managed');
    });

    it('an agent directory that leads elsewhere only while the owner file is read: the locked directory decides', (t) => {
      own('xai', LOGIN);
      const other = mkdtempSync(join(tmpdir(), 'qlb-pi-repair-other-'));
      renameSync(fx.ownerPath, join(other, 'qlb-owner.json'));
      const linked = join(mkdtempSync(join(tmpdir(), 'qlb-pi-repair-linked-')), 'agent');
      const leadTo = (dir: string) => { rmSync(linked, { force: true }); symlinkSync(dir, linked); };
      leadTo(fx.agentDir);
      onlyWhileReading(t, (path) => basename(path) === 'qlb-owner.json', () => leadTo(other), () => leadTo(fx.agentDir));
      const before = authFiles();
      assert.deepEqual(repair({}, join(linked, 'auth.json')), { state: 'refused', code: 'owner-entry-missing' });
      assert.deepEqual([authFiles(), keptFiles()], [before, []]);
    });

    it('just before it publishes a missing auth.json: a writer that ignores the lock creates it', async (t) => {
      own('xai', LOGIN);
      rmSync(fx.authJsonPath);
      onAuthTempOpened(t, () => file('auth.json', 'replacing'));
      const result = await qlb('pi', 'repair', 'xai', '--json');
      assert.equal(result.code, 3);
      assert.deepEqual((({ ok, code }) => ({ ok, code }))(JSON.parse(result.out)), { ok: false, code: 'auth-json-changed' });
      assert.match(readFileSync(fx.authJsonPath, 'utf8'), /replacing-key/);
    });

    it('--json names the copy it kept when it refuses after keeping one', async (t) => {
      own('xai', LOGIN);
      onAuthTempOpened(t, () => file('auth.json', 'replacing'));
      const result = await qlb('pi', 'repair', 'xai', '--json');
      assert.equal(result.code, 1);
      const { ok, provider, code, keptAt } = JSON.parse(result.out);
      assert.deepEqual({ ok, provider, code, keptAt }, { ok: false, provider: 'xai', code: 'auth-json-changed', keptAt: join(keptDir(), keptFiles()[0]!) });
    });
  });

  describe('never writes into the directory that holds the kept copies', () => {
    const CODE = 'auth-json-in-backup-dir';
    const elsewhere = (): string => mkdtempSync(join(tmpdir(), 'qlb-pi-repair-elsewhere-'));
    const keptName = (): string => `xai.${createHash('sha256').update(readFileSync(fx.authJsonPath)).digest('hex').slice(0, 16)}.json`;
    const makeKeptDir = (): string => { mkdirSync(keptDir(), { recursive: true, mode: 0o700 }); return keptDir(); };
    const moveAuthJsonTo = (file: string, link = file): string => {
      renameSync(fx.authJsonPath, file);
      symlinkSync(link, fx.authJsonPath);
      return file;
    };

    const places: Array<[name: string, place: () => void]> = [
      ['at the name of the copy repair would make', () => { moveAuthJsonTo(join(makeKeptDir(), keptName())); }],
      ['at another name', () => { moveAuthJsonTo(join(makeKeptDir(), 'real.json')); }],
      ['in a subdirectory', () => {
        mkdirSync(join(makeKeptDir(), 'sub'));
        moveAuthJsonTo(join(keptDir(), 'sub', 'real.json'));
      }],
      ['through a second link', () => {
        symlinkSync(join(makeKeptDir(), keptName()), join(fx.agentDir, 'middle.json'));
        moveAuthJsonTo(join(keptDir(), keptName()), 'middle.json');
      }],
      ['where the backup directory is a link to the directory of the file', () => {
        const real = elsewhere();
        mkdirSync(join(home, '.qlb', 'backups'), { recursive: true });
        symlinkSync(real, keptDir());
        moveAuthJsonTo(join(real, keptName()));
      }],
      ['where the agent directory is the backup directory', () => {
        rmSync(keptDir(), { recursive: true, force: true });
        mkdirSync(join(home, '.qlb', 'backups'), { recursive: true });
        renameSync(fx.agentDir, keptDir());
        symlinkSync(keptDir(), fx.agentDir);
      }],
    ];
    const dataVolume = `/System/Volumes/Data${realpathSync.native(tmpdir())}`;
    if (existsSync(dataVolume)) {
      places.push(['through the other name macOS has for the same directory', () => {
        const file = join(makeKeptDir(), keptName());
        moveAuthJsonTo(file, join(dataVolume, relative(tmpdir(), file)));
      }]);
    }

    async function assertRefusedByAll(): Promise<void> {
      const refused = await assertChangesNothing(() => qlb('pi', 'repair', 'xai', '--json'));
      const { ok, code, keptAt } = JSON.parse(refused.out) as { ok: boolean; code: string; keptAt?: string };
      assert.deepEqual([refused.code, ok, code, keptAt], [3, false, CODE, undefined]);
      const row = await placeholderRow('xai');
      assert.deepEqual([row.level, row.code], ['FAIL', CODE]);
      assert.match(row.detail?.fix ?? '', /outside .*pi-replaced.*then run qlb pi repair xai/);
      assert.equal(await gateCode('xai'), CODE);
    }

    for (const [name, place] of places) {
      it(`auth.json is ${name}`, async () => {
        own('xai', LOGIN);
        place();
        await assertRefusedByAll();
      });
    }

    it('when the entry, or the whole file, is missing', async () => {
      own('xai');
      writeAuthEntry(fx, 'xai', undefined);
      places.find(([name]) => name.startsWith('where the agent'))![1]();
      await assertRefusedByAll();
      rmSync(fx.authJsonPath);
      await assertRefusedByAll();
    });

    it('takes no lock there, whatever it refuses with', async () => {
      own('xai', LOGIN);
      moveAuthJsonTo(join(makeKeptDir(), keptName()));
      const refusesWith = async (code: string) => {
        chmodSync(keptDir(), 0o500);
        try {
          const refused = await assertChangesNothing(() => qlb('pi', 'repair', 'xai'));
          assert.equal(refused.code, 3, refused.err);
          assert.ok(refused.err.includes(`refused: ${code}:`), refused.err);
        } finally {
          chmodSync(keptDir(), 0o700);
        }
      };
      await refusesWith(CODE);
      fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{"intent":"rollback"}');
      await refusesWith('migration-unfinished');
      fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{}');
      own('xai');
      const present = await assertChangesNothing(() => qlb('pi', 'repair', 'xai'));
      assert.deepEqual([present.code, await gateCode('xai')], [0, 'served']);
    });

    it('while it takes the lock: the backup directory becomes a link to the directory of the file', () => {
      own('xai', LOGIN);
      const real = elsewhere();
      const file = moveAuthJsonTo(join(real, keptName()));
      const before = readFileSync(file);
      mkdirSync(join(home, '.qlb', 'backups'), { recursive: true });
      const now = () => { if (!existsSync(keptDir())) symlinkSync(real, keptDir()); return Date.now(); };
      const db = openStoreConnection(fx.dbPath, true);
      try {
        assert.deepEqual(repairPiPlaceholder(db, 'xai', piRepairPaths(fx.authJsonPath, home), { now }), { state: 'refused', code: CODE });
      } finally {
        db.close();
      }
      assert.deepEqual([readdirSync(real), readFileSync(file)], [[basename(file)], before]);
    });

    it('just before it keeps the copy: the backup directory becomes a link to the directory of the file', async (t) => {
      own('xai', LOGIN);
      const real = elsewhere();
      const file = moveAuthJsonTo(join(real, keptName()));
      const before = readFileSync(file);
      const { mkdirSync: mkdir } = fs;
      t.mock.method(fs, 'mkdirSync', ((...args: Parameters<typeof mkdir>) => {
        if (args[0] === keptDir()) { mkdir(join(home, '.qlb', 'backups'), { recursive: true }); symlinkSync(real, keptDir()); }
        return mkdir(...args);
      }) as typeof mkdir);
      const refused = await qlb('pi', 'repair', 'xai');
      assert.equal(refused.code, 1, refused.out);
      assert.match(refused.err, /refused: auth-json-changed/);
      assert.deepEqual([readdirSync(real), readFileSync(file)], [[basename(file)], before]);
    });

    it('when the backup directory cannot be told apart from where auth.json leads', async () => {
      own('xai', LOGIN);
      mkdirSync(join(home, '.qlb', 'backups'), { recursive: true });
      symlinkSync('pi-replaced', keptDir());
      await assertRefusedByAll();
    });
  });

  it('keeps the copy in its own directory whatever the auth key is', async () => {
    own('xai');
    fx.store.upsertMigration('pi-xai', 'QLB_OWNED', '{"authJsonKey":"../../grok"}');
    setEntry('../../grok', LOGIN);
    const original = readFileSync(fx.authJsonPath);
    const repaired = await qlb('pi', 'repair', 'xai');
    assert.equal(repaired.code, 0, repaired.err);
    assert.deepEqual(keptFiles().map((name) => readFileSync(join(keptDir(), name))), [original]);
    assert.equal(readJson<Record<string, { access: string }>>(fx.authJsonPath)['../../grok']!.access, 'qlb-managed');
  });

  it('names the copy it kept when it fails after keeping one', async (t) => {
    own('xai', LOGIN);
    const before = readFileSync(fx.authJsonPath, 'utf8');
    onAuthTempOpened(t, () => replaceLockWithAnotherRun(`${fx.authJsonPath}.lock`));
    const failed = await qlb('pi', 'repair', 'xai');
    assert.equal(failed.code, 1);
    assert.match(failed.err, /pi-auth-lock-lost/);
    assert.ok(failed.err.includes(join(keptDir(), keptFiles()[0]!)), failed.err);
    assert.equal(readFileSync(fx.authJsonPath, 'utf8'), before);
  });

  it('names a temporary file it could not remove, and does not say nothing was written', async (t) => {
    own('xai');
    writeAuthEntry(fx, 'xai', undefined);
    onAuthTempOpened(t, () => writeFileSync(fx.authJsonPath, '{"other":1}'));
    const { unlinkSync } = fs;
    t.mock.method(fs, 'unlinkSync', (path: string) => {
      if (path.endsWith('.tmp')) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      unlinkSync(path);
    });
    const failed = await qlb('pi', 'repair', 'xai');
    const [left] = readdirSync(fx.agentDir).filter((name) => name.endsWith('.tmp'));
    assert.equal(failed.code, 1, failed.err);
    assert.ok(left !== undefined && failed.err.includes(left), failed.err);
  });

  it('keeps the replaced login through qlb retire cswap, and doctor sweeps its directory for stray temps', async () => {
    own('xai', LOGIN);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.ok(strayTempDirectories(home).includes(keptDir()));
    const baselines = defaultPiMigratePaths(home, fx.authJsonPath).baselineDir;
    mkdirSync(baselines, { recursive: true });

    await productionDependencies(fx.store, context([], []), undefined, () => []).effects.deletePiBaselines();

    assert.equal(existsSync(baselines), false);
    assert.equal(keptFiles().length, 1);
  });
});

describe('the placeholder verdict', () => {
  it('covers every owner, settled and fault combination', () => {
    const faults = [null, 'auth-json-missing', 'auth-json-malformed', 'auth-json-in-backup-dir', 'auth-json-number-inexact', 'placeholder-missing', 'placeholder-replaced'] as const;
    let rows = 0;
    for (const owner of ['malformed', 'none', 'v1', 'v2'] as const) {
      for (const settled of [true, false]) {
        for (const fault of faults) {
          rows += 1;
          const verdict = classifyPiPlaceholder({ owner, settled, fault });
          const actual = verdict.kind === 'present' ? 'present' : `${verdict.kind} ${verdict.code}`;
          const expected = owner === 'malformed' ? 'refused owner-file-malformed'
            : owner === 'none' ? 'refused owner-entry-missing'
              : owner === 'v1' ? 'refused owner-file-legacy-v1'
                : fault === null ? 'present'
                  : fault === 'auth-json-malformed' ? 'refused auth-json-malformed'
                    : !settled ? 'refused migration-unfinished'
                      : fault === 'auth-json-in-backup-dir' || fault === 'auth-json-number-inexact' ? `refused ${fault}`
                        : `repairable ${fault}`;
          assert.equal(actual, expected, `${owner} ${settled} ${fault}`);
        }
      }
    }
    assert.equal(rows, 56);
  });

  it('is admitted in exactly the phases that admit the gate', () => {
    for (const [state, rules] of Object.entries(PHASE_RULES)) assert.equal(rules.has('pi-repair'), rules.has('gate'), state);
  });
});

describe('a rollback after qlb pi repair restores what it would have without the overwrite', () => {
  const piPaths = () => defaultPiMigratePaths(home, fx.authJsonPath);
  const migrateDeps = () => ({ store: fx.store, keychain: platformKeychain });

  it('xai after qlb migrate', async () => {
    const native = readJson(fx.authJsonPath).xai;
    await cutOver(fx, 'xai');
    writeAuthEntry(fx, 'xai', LOGIN);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal((await gate(fx, 'xai')).code, 0);
    fx.migration('xai').rollback();
    assert.deepEqual(readJson(fx.authJsonPath).xai, native);
    assert.deepEqual(ownerClaims(fx), ['anthropic']);
  });

  it('xai after qlb pi migrate', async () => {
    const native = readJson(fx.authJsonPath).xai;
    migratePiSingleProvider('xai', piPaths(), migrateDeps());
    writeAuthEntry(fx, 'xai', LOGIN);
    assert.equal((await qlb('pi', 'repair', 'xai')).code, 0);
    assert.equal((await gate(fx, 'xai')).code, 0);
    rollbackPiSingleProvider('xai', piPaths(), migrateDeps());
    assert.deepEqual(readJson(fx.authJsonPath).xai, native);
    assert.deepEqual(ownerClaims(fx), ['anthropic']);
  });

  it('the Anthropic pool', async () => {
    const pool = installPool(ANTHROPIC_POOL_HISTORY.rollbackWithSibling);
    setEntry('anthropic', LOGIN);
    assert.equal((await qlb('pi', 'repair', 'anthropic')).code, 0);
    pool.rollback();
    const repaired = readJson(fx.authJsonPath);
    installPool(ANTHROPIC_POOL_HISTORY.rollbackWithSibling).rollback();
    assert.deepEqual(repaired, readJson(fx.authJsonPath));
    assert.equal((repaired.anthropic as { access: string }).access, 'native-access');
  });
});

function installPool(artifact: HistoricalPoolArtifact): Migration {
  const poolPath = join(fx.agentDir, 'anthropic-pool.json');
  installHistoricalPoolArtifact(artifact, {
    owner: fx.ownerPath, pool: poolPath, prePool: preQlbPath(poolPath), sidecar: sidecarPath(poolPath),
    staging: stagingOwnerPath(fx.ownerPath), auth: fx.authJsonPath, backup: piAuthBackupPath(fx.authJsonPath, 'anthropic'),
  }, (state, detail) => fx.store.upsertMigration(PI_POOL_STORE, state, detail));
  const keychain = new MockKeychain();
  for (const [id, label] of [['acct-a', 'Account A'], ['acct-b', 'Account B']] as const) {
    keychain.setSync(qlbKeychainService('anthropic', id), label, JSON.stringify({
      type: 'oauth', access: `sk-ant-oat-fake-${id.at(-1)}`, refresh: `sk-ant-ort-fake-${id.at(-1)}`, expires: 4_102_444_800_000,
    }));
  }
  return new Migration(fx.store, keychain, poolPath, fx.ownerPath, undefined, { authJsonPath: fx.authJsonPath });
}

describe('the documented procedure for migration-unfinished', () => {
  const piPaths = () => defaultPiMigratePaths(home, fx.authJsonPath);
  const migrateDeps = () => ({ store: fx.store, keychain: platformKeychain });
  const crashAt = (point: string) => ({
    afterWrite: (at: string) => { if (at === point) throw new Error('crash'); },
    afterStep: (at: string) => { if (at === point) throw new Error('crash'); },
  });

  function follow(provider: 'xai' | 'kimi-coding'): string {
    try {
      fx.migration(provider).resume();
      return 'resumed';
    } catch (error) {
      writeAuthEntry(fx, provider, undefined);
      if (/owned-by-pi-migrate|owner-file-orphan/.test((error as Error).message)) {
        rollbackPiSingleProvider(provider, piPaths(), migrateDeps());
        return 'pi rollback';
      }
      fx.migration(provider).rollback();
      return 'migrate rollback';
    }
  }

  async function assertUnfinished(provider: 'xai' | 'kimi-coding'): Promise<void> {
    const refused = await qlb('pi', 'repair', provider);
    assert.equal(refused.code, 3);
    assert.ok(refused.err.includes(UNFINISHED(provider)), refused.err);
  }

  it('a commit that crashed before the placeholder, then a login over the entry', async () => {
    const native = readJson(fx.authJsonPath).xai as { refresh: string };
    await stageAndRehearse(fx.migration('xai'));
    assert.throws(() => fx.migration('xai', crashAt('owner-entry')).commit(), /crash/);
    writeAuthEntry(fx, 'xai', LOGIN);
    await assertUnfinished('xai');
    assert.equal(follow('xai'), 'migrate rollback');
    assert.equal((readJson(fx.authJsonPath).xai as { refresh: string }).refresh, native.refresh);
    assert.deepEqual(ownerClaims(fx), ['anthropic']);
  });

  it('a rollback that crashed half way', async () => {
    const native = readJson(fx.authJsonPath)['kimi-coding'] as { refresh: string };
    await cutOver(fx, 'kimi-coding');
    assert.throws(() => fx.migration('kimi-coding', crashAt('S2')).rollback(), /crash/);
    writeAuthEntry(fx, 'kimi-coding', undefined);
    await assertUnfinished('kimi-coding');
    assert.equal(follow('kimi-coding'), 'resumed');
    assert.equal((readJson(fx.authJsonPath)['kimi-coding'] as { refresh: string }).refresh, native.refresh);
    assert.deepEqual(ownerClaims(fx), ['anthropic']);
  });

  it('a pi migrate that crashed before it committed, then a login over the entry', async () => {
    const native = readJson(fx.authJsonPath).xai as { refresh: string };
    assert.throws(() => migratePiSingleProvider('xai', piPaths(), { ...migrateDeps(), ...crashAt('before-committed') }), /crash/);
    writeAuthEntry(fx, 'xai', LOGIN);
    await assertUnfinished('xai');
    assert.equal(follow('xai'), 'pi rollback');
    assert.equal((readJson(fx.authJsonPath).xai as { refresh: string }).refresh, native.refresh);
    assert.deepEqual(ownerClaims(fx), ['anthropic']);
  });
});

describe('gate, doctor and repair name one cause', () => {
  it('the gate command reads the migration journal doctor and repair read', async (t) => {
    const core = require('../src/pi-gate') as { runPiGate: typeof runPiGate };
    const run = core.runPiGate;
    t.mock.method(core, 'runPiGate', (provider: string, deps: PiGateDeps) => run(provider, {
      ...deps, guard: () => true, cswapProcesses: () => [], provider: { read: () => ({ token: 'fixture-token', accountId: 'fixture', source: 'fixture' }) },
    }));
    own('xai', LOGIN);
    assert.equal((await qlb('gate', 'xai')).err, 'placeholder-replaced');
    UNSETTLED[0]![1]('xai');
    assert.equal((await qlb('gate', 'xai')).err, 'migration-unfinished');
    assert.equal((await placeholderRow('xai')).code, 'migration-unfinished');
  });

  const INEXACT: Array<[string, (provider: Provider) => string]> = [
    ['in another entry', (p) => `{"${p}":${JSON.stringify(LOGIN)},"other":{"n":9007199254740993}}`],
    ['in the replaced entry', (p) => `{"${p}":{"type":"oauth","expires":1e999}}`],
    ['with the entry missing', () => '{"other":{"n":1e999}}'],
  ];
  const write = (text: string) => writeFileSync(fx.authJsonPath, text);
  const causes: Array<[cause: string, name: string, (provider: Provider) => void]> = [
    ...FAULTS.map(({ code, apply }): [string, string, (p: Provider) => void] => [code, 'settled', apply]),
    ['auth-json-malformed', 'settled', () => write('{')],
    ...INEXACT.map(([name, text]): [string, string, (p: Provider) => void] => ['auth-json-number-inexact', name, (p) => write(text(p))]),
    ...UNSETTLED.flatMap(([name, unsettle]): Array<[string, string, (p: Provider) => void]> => [
      ...FAULTS.map(({ code, apply }): [string, string, (p: Provider) => void] => ['migration-unfinished', `${name}, ${code}`, (p) => { apply(p); unsettle(p); }]),
      ['auth-json-malformed', name, (p) => { write('{'); unsettle(p); }],
      ['migration-unfinished', `${name}, number inexact`, (p) => { write(INEXACT[0]![1](p)); unsettle(p); }],
    ]),
  ];

  for (const provider of PROVIDERS) {
    it(provider, async () => {
      for (const [cause, name, apply] of causes) {
        rmSync(fx.authJsonPath, { force: true });
        rmSync(journalDir(), { recursive: true, force: true });
        fx.store.setConfig(`pi.${provider}.state`, '');
        write('{}');
        own(provider, LOGIN);
        apply(provider);
        const row = await placeholderRow(provider);
        const gated = await gateCode(provider);
        const repaired = await qlb('pi', 'repair', provider, '--json');
        const { ok, code, fault } = JSON.parse(repaired.out) as { ok: boolean; code?: string; fault?: string };
        assert.deepEqual([gated, row.code, ok ? fault : code], [cause, cause, cause], `${cause}: ${name}`);
        assert.equal(row.detail?.fix === `qlb pi repair ${provider}`, ok, `${cause}: ${name}`);
      }
    });
  }
});

describe('the pi:placeholder doctor row', () => {
  for (const provider of PROVIDERS) {
    it(`${provider}: PASS with the placeholder, FAIL naming the fault and the repair`, async () => {
      own(provider);
      assert.equal((await placeholderRow(provider)).level, 'PASS');
      for (const fault of FAULTS) {
        own(provider);
        fault.apply(provider);
        const row = await placeholderRow(provider);
        assert.deepEqual([row.level, row.code, row.detail?.fix], ['FAIL', fault.code, `qlb pi repair ${provider}`]);
        assert.ok(row.message.includes(fault.code) && row.message.includes(`qlb pi repair ${provider}`), row.message);
        assert.doesNotMatch(JSON.stringify(row), /replacing-/);
        if (fault.code === 'auth-json-missing') writeFileSync(fx.authJsonPath, '{}');
      }
    });
  }

  it('an unfinished migration points at the procedure and names no ownership command', async () => {
    for (const [name, apply] of UNSETTLED) {
      own('xai', LOGIN);
      fx.store.setConfig('pi.xai.state', '');
      apply('xai');
      const row = await placeholderRow('xai');
      assert.deepEqual([row.level, row.code, row.detail?.fix], ['FAIL', 'migration-unfinished', UNFINISHED('xai')], name);
      rmSync(join(journalDir(), 'pi-migrate-xai.json'), { force: true });
    }
  });

  it('a malformed auth.json asks for a valid file first', async () => {
    own('xai');
    writeFileSync(fx.authJsonPath, '{');
    const row = await placeholderRow('xai');
    assert.deepEqual([row.level, row.code], ['FAIL', 'auth-json-malformed']);
    assert.match(row.detail?.fix ?? '', /restore a valid .*auth\.json.*qlb pi repair xai/);
    assert.ok(row.message.includes(row.detail!.fix!), row.message);
  });

  it('a v1 claim and OpenRouter have no placeholder, so no row of their own', async () => {
    writeFileSync(fx.ownerPath, JSON.stringify({ providers: { openrouter: { mode: 'qlb', since: 1 } }, owner: 'qlb', accounts: [{ provider: 'xai' }] }));
    const rows = await placeholderRows();
    assert.deepEqual(rows.map((row) => [row.name, row.level]), [['pi:placeholder', 'N/A']]);
  });

  it('a malformed owner file cannot be evaluated, and says so', async () => {
    own('xai');
    writeFileSync(join(fx.agentDir, 'qlb-owner-kimi-coding.json'), '{');
    const rows = await placeholderRows();
    assert.deepEqual(rows.map((row) => [row.name, row.level]), [['pi:placeholder:xai', 'PASS'], ['pi:placeholder:kimi-coding', 'WARN']]);
  });

  it('is N/A when nothing is owned and in a phase that does not admit the gate', async () => {
    rmSync(fx.ownerPath);
    assert.deepEqual((await placeholderRows()).map((row) => [row.name, row.level]), [['pi:placeholder', 'N/A']]);
    own('xai', LOGIN);
    assert.equal(transition(fx.store, 'undoing').ok, true);
    assert.equal(phase(fx.store).state, 'undoing');
    assert.deepEqual((await placeholderRows()).map((row) => [row.name, row.level]), [['pi:placeholder', 'N/A']]);
  });

  it('says it cannot evaluate when the lifecycle phase is unavailable', async () => {
    own('xai', LOGIN);
    const report = await doctorQlb({ ...defaultConfig(home), dbPath: join(home, 'missing.db'), piAuthJsonPath: fx.authJsonPath }, {
      command: () => '', hostCommand: () => '', keychain: new MockKeychain(), piProcessList: () => '',
      cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [],
    });
    assert.deepEqual(report.checks.filter((row) => row.name.startsWith('pi:placeholder')).map((row) => [row.name, row.level]), [['pi:placeholder', 'WARN']]);
  });

  it('reads only', async () => {
    own('xai', LOGIN);
    const before = snapshot();
    await placeholderRows();
    assert.deepEqual(snapshot(), before);
  });
});
