import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { ClaudeSlots, InMemoryClaudeSlotRepository, type ClaudeSlotFileOps } from '../src/cc-slots';
import { adoptStashedSuccessor, persistStash } from '../src/single-stash';
import { listStashes, type UnclaimedIndexEntry } from '../src/unclaimed-index';
import {
  ANTHROPIC_CONSUMED, ANTHROPIC_CURRENT, ANTHROPIC_SUCCESSOR, NOW, SINGLE_CONSUMED, SINGLE_CURRENT, SINGLE_SUCCESSOR,
  STASH_ID, StashKillKeychain, successorFiles, successorInKeychain, tempNames,
} from '../test-support/stash-kill';
import { credential } from '../test-support/claude-fixtures';

const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises');

function fail(code: string): never {
  throw Object.assign(new Error(`fixture ${code}`), { code });
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.ok(child.pid);
  return child.pid;
}

const ANTHROPIC_BODY = JSON.stringify({ credential: ANTHROPIC_SUCCESSOR, consumedFp: ANTHROPIC_CONSUMED, accountId: 'account-a' });

function deadWriterTemp(stashDir: string, text: string): string {
  mkdirSync(stashDir, { recursive: true, mode: 0o700 });
  const temporary = join(stashDir, `${STASH_ID}.json.tmp.${deadPid()}.0123456789abcdef`);
  writeFileSync(temporary, text, { mode: 0o600 });
  return temporary;
}

interface AnthropicHarness {
  stashDir: string;
  keychainPath: string;
  slots: ClaudeSlots;
  /** A later process: the writer is gone and the files behave. */
  later(files?: ClaudeSlotFileOps): ClaudeSlots;
}

async function anthropic(options: (stashDir: string) => {
  files?: ClaudeSlotFileOps;
  directorySync?: (path: string) => Promise<void>;
  keychainFails?: boolean;
  afterKeychainWrite?: () => void;
} = () => ({})): Promise<AnthropicHarness> {
  const home = mkdtempSync(join(tmpdir(), 'qlb-stash-writers-'));
  const stashDir = join(home, '.qlb', 'unclaimed');
  const keychainPath = join(home, 'keychain.json');
  const repository = new InMemoryClaudeSlotRepository();
  const chosen = options(stashDir);
  const backend = new StashKillKeychain(keychainPath, {
    failUnclaimedWrites: chosen.keychainFails ?? true, afterWrite: chosen.afterKeychainWrite,
  });
  const slots = new ClaudeSlots({ backend, repository, stashDir, now: () => NOW, files: chosen.files, directorySync: chosen.directorySync, warn: () => {} });
  await slots.createSlot({ accountId: 'account-a', credential: ANTHROPIC_CURRENT, source: 'cswap-import' });
  const later = (files?: ClaudeSlotFileOps): ClaudeSlots => new ClaudeSlots({
    backend: new StashKillKeychain(keychainPath), repository, stashDir, now: () => NOW, files,
    isPendingWriterAlive: () => false, warn: () => {},
  });
  return { stashDir, keychainPath, slots, later };
}

function fileOps(overrides: Partial<ClaudeSlotFileOps>): ClaudeSlotFileOps {
  return {
    open: fs.open, link: fs.link, lstat: fs.lstat, readFile: fs.readFile, readdir: fs.readdir, rm: fs.rm,
    ...overrides,
  };
}

function failingHandle(step: 'sync' | 'close'): ClaudeSlotFileOps['open'] {
  return async (path, flags, mode) => {
    const handle = await fs.open(path, flags, mode);
    if (flags !== 'wx') return handle;
    const original = handle[step].bind(handle);
    handle[step] = async () => {
      await original();
      fail('EIO');
    };
    return handle;
  };
}

function stash(slots: ClaudeSlots): Promise<{ location: 'keychain' | 'file'; path?: string }> {
  return slots.stashUnclaimed(STASH_ID, ANTHROPIC_SUCCESSOR, ANTHROPIC_CONSUMED, 'account-a');
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} stalled`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe('Anthropic stash writer (SAN-258)', () => {
  it('a reservation row published without its sync names the file the body went to', async () => {
    let failed = false;
    const h = await anthropic((stashDir) => ({
      directorySync: async (path) => {
        if (!failed && path === join(stashDir, 'index', 'anthropic')) {
          failed = true;
          fail('EIO');
        }
      },
    }));

    assert.equal((await stash(h.slots)).location, 'file');
    const [row] = await listStashes(h.stashDir, 'anthropic');
    assert.equal(row?.location, 'file');
    assert.equal(row?.pending, undefined);
  });

  it('a fallback body whose link fails is kept, and a later process adopts it', async () => {
    const h = await anthropic((stashDir) => ({
      files: fileOps({
        link: async (existing, target) => {
          if (target === join(stashDir, `${STASH_ID}.json`)) fail('EPERM');
          await fs.link(existing, target);
        },
      }),
    }));

    await assert.rejects(stash(h.slots), /unable to persist unclaimed credential/);
    assert.equal((await h.later().adoptStashedSuccessor('account-a'))?.credential, ANTHROPIC_SUCCESSOR);
    assert.deepEqual(tempNames(h.stashDir), []);
    assert.deepEqual(await listStashes(h.stashDir, 'anthropic'), []);
  });

  for (const step of ['sync', 'close'] as const) {
    it(`a fallback body whose ${step} fails is still published for adoption, and the stash reports the failure`, async () => {
      const h = await anthropic(() => ({ files: fileOps({ open: failingHandle(step) }) }));

      await assert.rejects(stash(h.slots), /unable to persist unclaimed credential/);
      assert.equal((await h.later().adoptStashedSuccessor('account-a'))?.credential, ANTHROPIC_SUCCESSOR);
    });
  }

  it('a stash directory that cannot be synced after the body is published still reports the stash stored, and warns', async (t) => {
    const warnings = t.mock.method(console, 'warn', () => {});
    const h = await anthropic((stashDir) => ({
      directorySync: async (path) => { if (path === stashDir) fail('EIO'); },
    }));

    assert.equal((await stash(h.slots)).location, 'file');
    assert.ok(warnings.mock.callCount() >= 1);
    assert.equal((await h.later().adoptStashedSuccessor('account-a'))?.credential, ANTHROPIC_SUCCESSOR);
  });

  it('a first stash makes unclaimed/ and its parent durable before the Keychain holds the body', async () => {
    const synced: string[] = [];
    let syncedBeforeBody: string[] = [];
    const h = await anthropic(() => ({
      keychainFails: false,
      directorySync: async (path) => { synced.push(path); },
      afterKeychainWrite: () => { syncedBeforeBody = [...synced]; },
    }));
    synced.length = 0;

    assert.equal((await stash(h.slots)).location, 'keychain');
    for (const dir of [dirname(h.stashDir), h.stashDir, join(h.stashDir, 'index'), join(h.stashDir, 'index', 'anthropic')]) {
      assert.ok(syncedBeforeBody.includes(dir), `${dir} is synced before the body (synced: ${syncedBeforeBody.join(', ')})`);
    }
  });

  it('adoption and restore do not wait on the fallback file when the Keychain body is valid (#530 r4)', async () => {
    const h = await anthropic(() => ({ keychainFails: false }));
    assert.equal((await stash(h.slots)).location, 'keychain');
    const stalled = fileOps({
      readFile: async (path, encoding) => {
        if (dirname(path) === h.stashDir && path.endsWith('.json')) return new Promise<string>(() => {});
        return fs.readFile(path, encoding);
      },
    });

    assert.equal((await within(h.later(stalled).adoptStashedSuccessor('account-a'), 2_000, 'adoption'))?.credential, ANTHROPIC_SUCCESSOR);

    const restored = credential('restored', { expiresAt: NOW + 3_000 });
    await h.slots.stashUnclaimed('second-stash', restored, credentialFingerprint(ANTHROPIC_SUCCESSOR)!, 'account-a');
    await within(h.later(stalled).restoreUnclaimed('second-stash', 'account-a'), 2_000, 'restore');
    assert.equal((await h.slots.readSlot('account-a', { fresh: true })).credential, restored);
  });

  it('a temp left by a dead writer that cannot be read fails discovery closed', async () => {
    const h = await anthropic();
    const temporary = deadWriterTemp(h.stashDir, ANTHROPIC_BODY);
    chmodSync(temporary, 0o000);
    try {
      await assert.rejects(h.later().adoptStashedSuccessor('account-a'), /unclaimed credential unavailable/);
    } finally {
      chmodSync(temporary, 0o600);
    }
  });

  it('a partial temp left by a dead writer is removed and never published', async () => {
    const h = await anthropic();
    deadWriterTemp(h.stashDir, ANTHROPIC_BODY.slice(0, -5));

    assert.equal(await h.later().adoptStashedSuccessor('account-a'), null);
    assert.deepEqual(tempNames(h.stashDir), []);
    assert.deepEqual(readdirSync(h.stashDir).filter((name) => name !== 'index'), []);
  });

  it('a reader whose dead-writer temp another reader finished first still adopts the published body', async () => {
    const h = await anthropic();
    const temporary = deadWriterTemp(h.stashDir, ANTHROPIC_BODY);
    const racing = fileOps({
      link: async (existing, target) => {
        if (existing === temporary) {
          await fs.link(existing, target);
          await fs.rm(existing);
        }
        await fs.link(existing, target);
      },
    });

    assert.equal((await h.later(racing).adoptStashedSuccessor('account-a'))?.credential, ANTHROPIC_SUCCESSOR);
  });

  it('restore finishes a temp a killed writer left before it reads the stash', async () => {
    const h = await anthropic();
    deadWriterTemp(h.stashDir, ANTHROPIC_BODY);

    await h.later().restoreUnclaimed(STASH_ID, 'account-a');
    assert.equal((await h.slots.readSlot('account-a', { fresh: true })).credential, ANTHROPIC_SUCCESSOR);
  });
});

interface SingleHarness {
  home: string;
  root: string;
  keychain: StashKillKeychain;
  keychainPath: string;
}

function single(options: { keychainFails?: boolean; afterKeychainWrite?: () => void } = {}): SingleHarness {
  const home = mkdtempSync(join(tmpdir(), 'qlb-stash-writers-'));
  const keychainPath = join(home, 'keychain.json');
  return {
    home, root: join(home, '.qlb', 'unclaimed'), keychainPath,
    keychain: new StashKillKeychain(keychainPath, { failUnclaimedWrites: options.keychainFails ?? false, afterWrite: options.afterKeychainWrite }),
  };
}

function persist(h: SingleHarness): Promise<void> {
  return persistStash('xai', SINGLE_SUCCESSOR, SINGLE_CONSUMED, h.keychain, { home: h.home, now: () => NOW });
}

async function adoptSingle(h: SingleHarness): Promise<string | null> {
  const adopted = await adoptStashedSuccessor('xai', SINGLE_CURRENT, new StashKillKeychain(h.keychainPath), { home: h.home, warn: () => {} });
  return adopted?.refresh ?? null;
}

function onBodyOpen(t: TestContext, dir: string, change: (handle: FileHandle) => void): void {
  const original = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await original(...args);
    if (dirname(String(args[0])) === dir && args[1] === 'wx') change(handle);
    return handle;
  });
}

async function failDirectorySyncs(t: TestContext, dirs: readonly string[]): Promise<void> {
  const handle = await fsPromises.open(tmpdir(), 'r');
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const sync = prototype.sync;
  t.mock.method(prototype, 'sync', async function (this: FileHandle) {
    const inode = fstatSync(this.fd).ino;
    if (dirs.some((dir) => existsSync(dir) && statSync(dir).ino === inode)) fail('EIO');
    await sync.call(this);
  });
}

describe('xAI/Kimi stash writer (SAN-258)', () => {
  it('a reservation row published without its sync still gets the successor stored and adopted', async (t) => {
    const h = single();
    const original = fsPromises.open;
    let failed = false;
    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
      if (!failed && args[0] === join(h.root, 'index', 'xai') && args[1] === 'r') {
        failed = true;
        fail('EIO');
      }
      return original(...args);
    });

    await persist(h);
    const rows = await listStashes(h.root, 'xai');
    assert.deepEqual(rows.map((row) => row.location), ['file']);
    t.mock.restoreAll();
    assert.equal(await adoptSingle(h), 'refresh-issued');
  });

  it('a successor whose index cannot be written is stored in a file that the next adoption indexes and adopts', async (t) => {
    const h = single();
    const index = join(h.root, 'index', 'xai');
    const { link, rename } = fsPromises;
    t.mock.method(fsPromises, 'link', async (existing: string, target: string) => {
      if (dirname(target) === index) fail('EACCES');
      await link(existing, target);
    });
    t.mock.method(fsPromises, 'rename', async (existing: string, target: string) => {
      if (dirname(target) === index) fail('EACCES');
      await rename(existing, target);
    });

    await persist(h);
    assert.equal(successorFiles(h.root).length, 1);
    t.mock.restoreAll();
    assert.equal(await adoptSingle(h), 'refresh-issued');
    assert.deepEqual(await listStashes(h.root, 'xai'), []);
  });

  it('a row-less body whose new row cannot be synced is still adopted', async (t) => {
    const h = single();
    const index = join(h.root, 'index', 'xai');
    const { link, rename } = fsPromises;
    t.mock.method(fsPromises, 'link', async (existing: string, target: string) => {
      if (dirname(target) === index) fail('EACCES');
      await link(existing, target);
    });
    t.mock.method(fsPromises, 'rename', async (existing: string, target: string) => {
      if (dirname(target) === index) fail('EACCES');
      await rename(existing, target);
    });
    await persist(h);
    t.mock.restoreAll();
    await failDirectorySyncs(t, [index]);
    t.mock.method(console, 'warn', () => {});

    assert.equal(await adoptSingle(h), 'refresh-issued');
  });

  it('a fallback body whose link fails is kept, and the next adoption publishes and adopts it', async (t) => {
    const h = single({ keychainFails: true });
    const { link } = fsPromises;
    t.mock.method(fsPromises, 'link', async (existing: string, target: string) => {
      if (dirname(target) === join(h.root, 'xai')) fail('EPERM');
      await link(existing, target);
    });

    await assert.rejects(persist(h), /successor-unpersisted/);
    t.mock.restoreAll();
    assert.equal(await adoptSingle(h), 'refresh-issued');
    assert.deepEqual(tempNames(h.root), []);
  });

  for (const step of ['sync', 'close'] as const) {
    it(`a fallback body whose ${step} fails is still published and adopted`, async (t) => {
      const h = single({ keychainFails: true });
      onBodyOpen(t, join(h.root, 'xai'), (handle) => {
        const original = handle[step].bind(handle);
        handle[step] = async () => {
          await original();
          fail('EIO');
        };
      });

      await assert.rejects(persist(h), /successor-unpersisted/);
      t.mock.restoreAll();
      assert.equal(await adoptSingle(h), 'refresh-issued');
    });
  }

  it('a first stash makes unclaimed/ and its parent durable before the Keychain holds the body', async (t) => {
    const synced: string[] = [];
    let syncedBeforeBody: string[] = [];
    const h = single({ afterKeychainWrite: () => { syncedBeforeBody = [...synced]; } });
    const original = fsPromises.open;
    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
      if (args[1] === 'r') synced.push(String(args[0]));
      return original(...args);
    });

    await persist(h);
    for (const dir of [dirname(h.root), h.root, join(h.root, 'index'), join(h.root, 'index', 'xai')]) {
      assert.ok(syncedBeforeBody.includes(dir), `${dir} is synced before the body (synced: ${syncedBeforeBody.join(', ')})`);
    }
  });
});

function runChild(args: string[]): Promise<{ signal: NodeJS.Signals | null; code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, '..', 'test-support', 'stash-kill-child.js'), ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

interface KillOutcome {
  step: number;
  bodyComplete: boolean;
  keychainRowWithFileOnly: string[];
  adopted: boolean;
  temps: string[];
  rows: UnclaimedIndexEntry[];
}

async function killAt(writer: 'anthropic' | 'xai', keychain: 'works' | 'fails', step: number): Promise<KillOutcome | { completed: number }> {
  const home = mkdtempSync(join(tmpdir(), 'qlb-stash-kill-'));
  const stashDir = join(home, '.qlb', 'unclaimed');
  const keychainPath = join(home, 'keychain.json');
  const countPath = join(home, 'count');
  const run = await runChild([writer, home, keychainPath, String(step), keychain, countPath]);
  if (run.signal !== 'SIGKILL') {
    assert.equal(run.code, 0, run.stderr);
    return { completed: Number(readFileSync(countPath, 'utf8')) };
  }
  const provider = writer === 'anthropic' ? 'anthropic' : 'xai';
  const bodyDir = writer === 'anthropic' ? stashDir : join(stashDir, 'xai');
  const inKeychain = successorInKeychain(keychainPath);
  const files = successorFiles(bodyDir);
  const rows = await listStashes(stashDir, provider);
  const keychainRowWithFileOnly = inKeychain ? [] : rows
    .filter((row) => row.location === 'keychain' && files.some((name) => name.startsWith(`${row.stashId}.json`)))
    .map((row) => row.stashId);
  let adopted: boolean;
  if (writer === 'anthropic') {
    const repository = new InMemoryClaudeSlotRepository();
    const slots = new ClaudeSlots({
      backend: new StashKillKeychain(keychainPath), repository, stashDir, now: () => NOW, isPendingWriterAlive: () => false, warn: () => {},
    });
    await slots.createSlot({ accountId: 'account-a', credential: ANTHROPIC_CURRENT, source: 'cswap-import' });
    adopted = (await slots.adoptStashedSuccessor('account-a'))?.credential === ANTHROPIC_SUCCESSOR;
  } else {
    const result = await adoptStashedSuccessor('xai', SINGLE_CURRENT, new StashKillKeychain(keychainPath), { home, warn: () => {} });
    adopted = result?.refresh === SINGLE_SUCCESSOR.refresh;
  }
  return {
    step, bodyComplete: inKeychain || files.length > 0, keychainRowWithFileOnly, adopted,
    temps: tempNames(stashDir), rows: await listStashes(stashDir, provider),
  };
}

describe('a stash writer killed after any storage step (SAN-258)', () => {
  for (const writer of ['anthropic', 'xai'] as const) {
    for (const keychain of ['works', 'fails'] as const) {
      it(`${writer}, Keychain ${keychain}: the successor is adoptable exactly when a complete body existed, and no row hides a file`, async () => {
        const full = await killAt(writer, keychain, 0);
        assert.ok('completed' in full);
        const failures: string[] = [];
        for (let step = 1; step <= full.completed; step += 1) {
          const outcome = await killAt(writer, keychain, step);
          if ('completed' in outcome) {
            failures.push(`step ${step}: the writer finished without being killed`);
            continue;
          }
          if (outcome.adopted !== outcome.bodyComplete) failures.push(`step ${step}: adopted=${outcome.adopted} with a complete body=${outcome.bodyComplete}`);
          if (outcome.keychainRowWithFileOnly.length > 0) failures.push(`step ${step}: a keychain row hides the file body of ${outcome.keychainRowWithFileOnly.join(', ')}`);
          if (outcome.temps.length > 0) failures.push(`step ${step}: temps left after adoption: ${outcome.temps.join(', ')}`);
          if (outcome.rows.length > 0) failures.push(`step ${step}: rows left after adoption: ${outcome.rows.map((row) => row.stashId).join(', ')}`);
        }
        assert.deepEqual(failures, [], `${full.completed} kill points`);
      });
    }
  }
});
