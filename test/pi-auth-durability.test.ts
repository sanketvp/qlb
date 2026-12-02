import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { atomicWriteText } from '../src/fsutil';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { defaultPiMigratePaths, migratePiSingleProvider, rollbackPiSingleProvider, withPiAuthLock, type PiMigrateDeps, type PiMigratePaths, type PiMigrateProvider } from '../src/pi-migrate';
import { isPiPlaceholder, piPlaceholder } from '../src/pi-placeholder';
import { openStore, type Store } from '../src/store';

type Entry = 'migrate xai' | 'migrate openai-codex' | 'rollback xai' | 'rollback openai-codex' | 'rollback anthropic';
const ENTRIES: readonly Entry[] = ['migrate xai', 'migrate openai-codex', 'rollback xai', 'rollback openai-codex', 'rollback anthropic'];
const ALL: ReadonlySet<PiMigrateProvider> = new Set(['xai', 'kimi-coding', 'openrouter', 'openai-codex', 'anthropic']);

function oauth(seed: string): Record<string, unknown> {
  return { type: 'oauth', access: `access-${seed}`, refresh: `refresh-${seed}`, expires: Date.now() + 60_000 };
}

interface Harness {
  paths: PiMigratePaths;
  store: Store;
  keychain: MockKeychain;
  link: string;
  target: string;
  close(): void;
}

function harness(auth: Record<string, unknown>): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-pi-durable-'));
  const targetDir = mkdtempSync(join(tmpdir(), 'qlb-pi-durable-target-'));
  const paths = defaultPiMigratePaths(dir);
  mkdirSync(dirname(paths.authJsonPath), { recursive: true, mode: 0o700 });
  const file = join(targetDir, 'auth.json');
  writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });
  symlinkSync(file, paths.authJsonPath);
  const store = openStore(join(dir, 'qlb.db'));
  return {
    paths, store, keychain: new MockKeychain(), link: paths.authJsonPath, target: realpathSync.native(file),
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    },
  };
}

function provider(entry: Entry): PiMigrateProvider {
  return entry.split(' ')[1] as PiMigrateProvider;
}

function deps(h: Harness, extra: Partial<PiMigrateDeps> = {}): PiMigrateDeps {
  return { keychain: h.keychain, store: h.store, enabledProviders: ALL, authLockTiming: { retries: 0, retryMs: 1 }, ...extra };
}

function run(entry: Entry, h: Harness, extra: Partial<PiMigrateDeps> = {}): void {
  const [action] = entry.split(' ');
  if (action === 'migrate') migratePiSingleProvider(provider(entry), h.paths, deps(h, extra));
  else rollbackPiSingleProvider(provider(entry), h.paths, deps(h, extra));
}

function seedAnthropicMigrated(h: Harness): void {
  writeFileSync(h.target, JSON.stringify({ anthropic: piPlaceholder() }), { mode: 0o600 });
  mkdirSync(h.paths.baselineDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(h.paths.baselineDir, 'anthropic.json'), JSON.stringify(oauth('anthropic')), { mode: 0o600 });
  writeFileSync(h.paths.ownerPath, JSON.stringify({ providers: { anthropic: { mode: 'qlb', since: 1 } } }), { mode: 0o600 });
  h.store.setConfig('pi.anthropic.state', 'migrated');
  h.store.setConfig('pi.anthropic.migratedAt', '1');
}

function ready(entry: Entry): Harness {
  const key = provider(entry);
  const h = harness(key === 'anthropic' ? {} : { [key]: oauth(key) });
  if (key === 'anthropic') seedAnthropicMigrated(h);
  else if (entry.startsWith('rollback')) migratePiSingleProvider(key, h.paths, deps(h));
  return h;
}

function holdPiLock(path: string): void {
  mkdirSync(`${path}.lock`);
}

function entryOf(h: Harness, key: string): unknown {
  return (JSON.parse(readFileSync(h.target, 'utf8')) as Record<string, unknown>)[key];
}

function journalPhase(h: Harness, key: string): string | null {
  const path = join(h.paths.journalPath, `pi-migrate-${key}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { phase: string }).phase : null;
}

interface FsLog {
  calls: string[];
  failSyncOf(dir: string | null): void;
}

function logFs(t: TestContext): FsLog {
  const calls: string[] = [];
  const opened = new Map<number, string>();
  let failing: string | null = null;
  const { openSync, fsyncSync, renameSync } = fs;
  t.mock.method(fs, 'openSync', ((...args: Parameters<typeof openSync>) => {
    const fd = openSync(...args);
    opened.set(fd, String(args[0]));
    return fd;
  }) as typeof openSync);
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const path = opened.get(fd) ?? '';
    if (path === failing) throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
    calls.push(`sync ${path}`);
    fsyncSync(fd);
  });
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    calls.push(`rename ${to}`);
    renameSync(from, to);
  });
  return { calls, failSyncOf: (dir) => { failing = dir; } };
}

function indexOf(calls: string[], call: string): number {
  const at = calls.indexOf(call);
  assert.ok(at >= 0, `${call} is missing:\n${calls.join('\n')}`);
  return at;
}

function loggedStore(store: Store, calls: string[]): Store {
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === 'setConfig') return (name: string, setting: string) => { calls.push(`config ${name}`); return target.setConfig(name, setting); };
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe('a symlinked Pi auth.json is locked at the link and at its target', () => {
  for (const entry of ENTRIES) {
    it(`${entry} waits for Pi 1.5.1+, which locks the target`, () => {
      const h = ready(entry);
      try {
        const before = readFileSync(h.target, 'utf8');
        holdPiLock(h.target);
        assert.throws(() => run(entry, h), (error: unknown) => (error as { code?: unknown }).code === 'pi-auth-locked');
        assert.equal(readFileSync(h.target, 'utf8'), before);
      } finally {
        h.close();
      }
    });

    it(`${entry} waits for Pi before 1.5.1, which locks the link`, () => {
      const h = ready(entry);
      try {
        const before = readFileSync(h.target, 'utf8');
        holdPiLock(h.link);
        assert.throws(() => run(entry, h), (error: unknown) => (error as { code?: unknown }).code === 'pi-auth-locked');
        assert.equal(readFileSync(h.target, 'utf8'), before);
      } finally {
        h.close();
      }
    });

    it(`${entry} writes through the link and releases both locks`, () => {
      const h = ready(entry);
      try {
        const link = readlinkSync(h.link);
        run(entry, h);
        const key = provider(entry);
        assert.equal(readlinkSync(h.link), link);
        assert.equal(isPiPlaceholder(entryOf(h, key)), entry.startsWith('migrate'));
        assert.deepEqual([existsSync(`${h.link}.lock`), existsSync(`${h.target}.lock`)], [false, false]);
      } finally {
        h.close();
      }
    });

    it(`${entry} writes the file Pi reads when the link is replaced while it waits for the link lock`, () => {
      const h = ready(entry);
      try {
        const original = readFileSync(h.target, 'utf8');
        holdPiLock(h.link);
        let replaced = false;
        const now = () => {
          if (!replaced) {
            replaced = true;
            atomicWriteText(h.link, original, { mode: 0o600, followSymlinks: false });
            rmSync(`${h.link}.lock`, { recursive: true });
          }
          return Date.now();
        };
        run(entry, h, { authLockTiming: { retries: 5, retryMs: 1, now } });
        const read = JSON.parse(readFileSync(h.link, 'utf8')) as Record<string, unknown>;
        assert.equal(isPiPlaceholder(read[provider(entry)]), entry.startsWith('migrate'));
        assert.equal(readFileSync(h.target, 'utf8'), original);
      } finally {
        h.close();
      }
    });
  }

  it('losing the target lock before the placeholder is written stops the migration', () => {
    const h = ready('migrate xai');
    try {
      const before = readFileSync(h.target, 'utf8');
      const afterWrite = (point: string) => { if (point === 'credential-saved') rmSync(`${h.target}.lock`, { recursive: true, force: true }); };
      assert.throws(() => run('migrate xai', h, { afterWrite }), (error: unknown) => (error as { code?: unknown }).code === 'pi-auth-lock-lost');
      assert.equal(readFileSync(h.target, 'utf8'), before);
    } finally {
      h.close();
    }
  });
});

describe('a Pi auth.json reached through more than one link is refused before any write', () => {
  function chain(h: Harness): string {
    const intermediate = join(mkdtempSync(join(tmpdir(), 'qlb-pi-durable-hop-')), 'intermediate.json');
    symlinkSync(h.target, intermediate);
    rmSync(h.link);
    symlinkSync(intermediate, h.link);
    return intermediate;
  }

  function state(h: Harness, key: string): unknown {
    let managed: string | null = null;
    try { managed = h.keychain.getSync(qlbKeychainService(key, 'default'), QLB_KEYCHAIN_ACCOUNT); } catch {}
    return {
      target: readFileSync(h.target, 'utf8'),
      owner: existsSync(h.paths.ownerPath) ? readFileSync(h.paths.ownerPath, 'utf8') : null,
      journals: existsSync(h.paths.journalPath) ? readdirSync(h.paths.journalPath) : [],
      config: [h.store.getConfig(`pi.${key}.state`), h.store.getConfig(`pi.${key}.migratedAt`)],
      managed,
    };
  }

  const viaSeam = { withAuthLock: <T>(path: string, fn: (refresh: () => void) => T): T => withPiAuthLock(path, fn) };
  for (const [entry, extra, how] of [...ENTRIES.map((entry) => [entry, {}, ''] as const), ['migrate xai', viaSeam, ' through the lock seam'] as const]) {
    it(`${entry}${how} refuses, names the remedy and changes nothing`, () => {
      const h = ready(entry);
      try {
        const intermediate = chain(h);
        const before = state(h, provider(entry));
        const reached: string[] = [];
        const afterWrite = (point: string) => {
          reached.push(point);
          if (point !== 'owner-entry') return;
          withPiAuthLock(intermediate, () => {
            const replacement = `${intermediate}.next`;
            writeFileSync(replacement, JSON.stringify({ [provider(entry)]: piPlaceholder() }), { mode: 0o600 });
            renameSync(replacement, intermediate);
          });
        };
        assert.throws(() => run(entry, h, { ...extra, afterWrite }), (error: unknown) => {
          const { code, exitCode, message } = error as { code?: unknown; exitCode?: unknown; message: string };
          return code === 'auth-json-symlink-chain' && exitCode === 3 && /point .*auth\.json directly at the real file/.test(message);
        });
        assert.deepEqual(reached, []);
        assert.deepEqual(state(h, provider(entry)), before);
        assert.equal(readlinkSync(h.link), intermediate);
        assert.equal(readlinkSync(intermediate), h.target);
        assert.deepEqual([h.link, intermediate, h.target].filter((path) => existsSync(`${path}.lock`)), []);
      } finally {
        h.close();
      }
    });
  }
});

describe('an OpenRouter migration takes only the lock of the auth.json path', () => {
  const openrouter: Partial<PiMigrateDeps> = { readNativeOpenRouterKey: () => 'fixture-openrouter-key' };

  it('migrate and rollback run while the link target is locked', () => {
    const h = harness({});
    try {
      holdPiLock(h.target);
      assert.equal(migratePiSingleProvider('openrouter', h.paths, deps(h, openrouter)).state, 'migrated');
      assert.equal(h.store.getConfig('pi.openrouter.state'), 'migrated');
      rollbackPiSingleProvider('openrouter', h.paths, deps(h, openrouter));
      assert.equal(h.store.getConfig('pi.openrouter.state'), '');
    } finally {
      h.close();
    }
  });

  it('migrate still waits for the auth.json lock', () => {
    const h = harness({});
    try {
      holdPiLock(h.link);
      assert.throws(() => migratePiSingleProvider('openrouter', h.paths, deps(h, openrouter)), (error: unknown) => (error as { code?: unknown }).code === 'pi-auth-locked');
    } finally {
      h.close();
    }
  });
});

describe('a Pi auth.json write is durable before the step that relies on it', () => {
  it('migrate xai syncs the placeholder\'s directory before it publishes ownership', (t) => {
    const h = ready('migrate xai');
    try {
      const log = logFs(t);
      run('migrate xai', h);
      const written = indexOf(log.calls, `rename ${h.target}`);
      const synced = log.calls.indexOf(`sync ${dirname(h.target)}`, written);
      assert.ok(synced > written && synced < indexOf(log.calls, `rename ${h.paths.ownerPath}`), log.calls.join('\n'));
    } finally {
      h.close();
    }
  });

  it('migrate xai stops below publishing when that sync fails, and a re-run completes', (t) => {
    const h = ready('migrate xai');
    try {
      const log = logFs(t);
      log.failSyncOf(dirname(h.target));
      assert.throws(() => run('migrate xai', h), { code: 'EIO' });
      assert.equal(journalPhase(h, 'xai'), 'credential-saved');
      assert.equal(existsSync(h.paths.ownerPath), false);
      assert.notEqual(h.store.getConfig('pi.xai.state'), 'migrated');

      log.failSyncOf(null);
      log.calls.length = 0;
      run('migrate xai', h);
      assert.equal(h.store.getConfig('pi.xai.state'), 'migrated');
      assert.ok(indexOf(log.calls, `sync ${dirname(h.target)}`) < indexOf(log.calls, `rename ${h.paths.ownerPath}`), log.calls.join('\n'));
    } finally {
      h.close();
    }
  });

  it('migrate openai-codex re-syncs a placeholder an earlier run published before it publishes ownership', (t) => {
    const h = ready('migrate openai-codex');
    try {
      const log = logFs(t);
      log.failSyncOf(dirname(h.target));
      assert.throws(() => run('migrate openai-codex', h), { code: 'EIO' });
      assert.equal(journalPhase(h, 'openai-codex'), 'publishing');
      assert.equal(isPiPlaceholder(entryOf(h, 'openai-codex')), true);

      log.failSyncOf(null);
      log.calls.length = 0;
      run('migrate openai-codex', h);
      assert.equal(h.store.getConfig('pi.openai-codex.state'), 'migrated');
      assert.ok(indexOf(log.calls, `sync ${dirname(h.target)}`) < indexOf(log.calls, `rename ${h.paths.ownerPath}`), log.calls.join('\n'));
    } finally {
      h.close();
    }
  });

  it('rollback xai keeps the managed item until the restored entry is synced, also on a re-run', (t) => {
    const h = ready('rollback xai');
    const managed = qlbKeychainService('xai', 'default');
    try {
      const log = logFs(t);
      const { deleteSync } = h.keychain;
      t.mock.method(h.keychain, 'deleteSync', (service: string, account: string) => {
        log.calls.push(`delete ${service}`);
        deleteSync.call(h.keychain, service, account);
      });
      log.failSyncOf(dirname(h.target));
      assert.throws(() => run('rollback xai', h), { code: 'EIO' });
      assert.equal(isPiPlaceholder(entryOf(h, 'xai')), false);
      assert.doesNotThrow(() => h.keychain.getSync(managed, QLB_KEYCHAIN_ACCOUNT));

      log.failSyncOf(null);
      log.calls.length = 0;
      run('rollback xai', h);
      assert.ok(indexOf(log.calls, `sync ${dirname(h.target)}`) < indexOf(log.calls, `delete ${managed}`), log.calls.join('\n'));
      assert.equal(h.store.getConfig('pi.xai.state'), '');
    } finally {
      h.close();
    }
  });

  for (const entry of ['rollback openai-codex', 'rollback anthropic'] as const) {
    it(`${entry} syncs the restored entry before it clears state, also on a re-run`, (t) => {
      const h = ready(entry);
      const key = provider(entry);
      try {
        const log = logFs(t);
        const store = loggedStore(h.store, log.calls);
        log.failSyncOf(dirname(h.target));
        assert.throws(() => run(entry, h, { store }), { code: 'EIO' });
        assert.equal(isPiPlaceholder(entryOf(h, key)), false);
        assert.equal(h.store.getConfig(`pi.${key}.state`), 'migrated');

        log.failSyncOf(null);
        log.calls.length = 0;
        run(entry, h, { store });
        assert.ok(indexOf(log.calls, `sync ${dirname(h.target)}`) < indexOf(log.calls, `config pi.${key}.migratedAt`), log.calls.join('\n'));
        assert.equal(h.store.getConfig(`pi.${key}.state`), '');
      } finally {
        h.close();
      }
    });
  }
});

describe('QLB deletes or records only once Pi, reading auth.json through its links, sees what QLB wrote', () => {
  type Race = (h: Harness, t: TestContext) => Partial<PiMigrateDeps>;

  function beforeAuthWrite(entry: Entry): string {
    if (entry.startsWith('rollback')) return 'owner-entry';
    return entry === 'migrate xai' ? 'credential-saved' : 'publishing';
  }

  function copyOf(h: Harness, name: string): string {
    const path = join(mkdtempSync(join(tmpdir(), 'qlb-pi-durable-race-')), name);
    writeFileSync(path, readFileSync(h.target, 'utf8'), { mode: 0o600 });
    return path;
  }

  function relink(link: string, to: string): void {
    rmSync(link);
    symlinkSync(to, link);
  }

  const middleReplacedBetweenReads: Race = (h, t) => {
    const middle = join(mkdtempSync(join(tmpdir(), 'qlb-pi-durable-hop-')), 'middle.json');
    symlinkSync(h.target, middle);
    relink(h.link, middle);
    const { native } = fs.realpathSync;
    let raced = false;
    t.mock.method(fs.realpathSync, 'native', ((path: string, ...rest: unknown[]) => {
      const resolved = (native as (...args: unknown[]) => string)(path, ...rest);
      if (!raced && path === h.link) {
        raced = true;
        atomicWriteText(middle, readFileSync(h.target, 'utf8'), { mode: 0o600, followSymlinks: false });
      }
      return resolved;
    }) as typeof native);
    return {};
  };

  const afterCheckBecomesTwo = (entry: Entry): Race => (h) => {
    let raced = false;
    return {
      afterWrite: (point: string) => {
        if (raced || point !== beforeAuthWrite(entry)) return;
        raced = true;
        const middle = join(mkdtempSync(join(tmpdir(), 'qlb-pi-durable-hop-')), 'middle.json');
        symlinkSync(copyOf(h, 'other.json'), middle);
        relink(h.link, middle);
      },
    };
  };

  const directoryHopRepointedUnderBothLocks = (entry: Entry): Race => (h) => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-durable-dir-'));
    const current = join(root, 'current');
    symlinkSync(dirname(h.target), current);
    relink(h.link, join(current, 'auth.json'));
    const other = dirname(copyOf(h, 'auth.json'));
    let raced = false;
    return {
      afterWrite: (point: string) => {
        if (raced || point !== beforeAuthWrite(entry)) return;
        raced = true;
        relink(current, other);
      },
    };
  };

  function snapshot(h: Harness, key: string): { config: unknown[]; managed: string | null } {
    let managed: string | null = null;
    try { managed = h.keychain.getSync(qlbKeychainService(key, 'default'), QLB_KEYCHAIN_ACCOUNT); } catch {}
    return { config: [h.store.getConfig(`pi.${key}.state`), h.store.getConfig(`pi.${key}.migratedAt`)], managed };
  }

  const races: ReadonlyArray<readonly [string, (entry: Entry) => Race]> = [
    ['the middle link is replaced between the chain check\'s two reads', () => middleReplacedBetweenReads],
    ['a one-link auth.json becomes two links after the check', afterCheckBecomesTwo],
    ['a directory link on the way is repointed under both locks', directoryHopRepointedUnderBothLocks],
  ];

  for (const [how, race] of races) {
    for (const entry of ENTRIES) {
      it(`${entry} refuses when ${how}, and keeps the managed item and migration state`, (t) => {
        const h = ready(entry);
        const key = provider(entry);
        try {
          const before = snapshot(h, key);
          const extra = race(entry)(h, t);
          assert.throws(() => run(entry, h, extra), (error: unknown) => {
            const { code, exitCode, message } = error as { code?: unknown; exitCode?: unknown; message: string };
            return code === 'auth-json-changed' && exitCode === 3 && new RegExp(`qlb pi rollback ${key}`).test(message);
          });
          const after = snapshot(h, key);
          if (entry.startsWith('rollback')) assert.deepEqual(after, before);
          else {
            assert.deepEqual(after.config, before.config);
            assert.notEqual(h.store.getConfig(`pi.${key}.state`), 'migrated');
            assert.equal(isPiPlaceholder(JSON.parse(readFileSync(join(h.paths.baselineDir, `${key}.json`), 'utf8'))), false);
          }
          relink(h.link, realpathSync.native(h.link));
          rollbackPiSingleProvider(key, h.paths, deps(h));
          const piReads = (JSON.parse(readFileSync(h.link, 'utf8')) as Record<string, unknown>)[key];
          assert.ok(piReads !== undefined && !isPiPlaceholder(piReads));
          assert.equal(h.store.getConfig(`pi.${key}.state`), '');
        } finally {
          h.close();
        }
      });
    }
  }
});
