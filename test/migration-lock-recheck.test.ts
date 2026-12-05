import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { describe, it, mock } from 'node:test';

import { exitCodeForError, parseArgs, prepareCommandArgv, runMigrate } from '../src/app';
import { config } from '../src/config';
import { qlbHomeDir } from '../src/home';
import { MockKeychain, qlbKeychainService } from '../src/keychain';
import {
  ADAPTER_ACCOUNT_IDS,
  ADAPTER_ACCOUNT_LABELS,
  createSingleGrantMigration,
  createStaticKeyMigration,
  Migration,
  PI_POOL_STORE,
  preQlbPath,
  sidecarPath,
  stagingOwnerPath,
  type MigrationConfig,
} from '../src/migration';
import { piAuthBackupPath } from '../src/pi-auth-backup';
import { PI_AUTH_LOCK_STALE_MS, PiOwnerLegacyError, withPiAuthLock } from '../src/pi-migrate';
import { isPiPlaceholder } from '../src/pi-placeholder';
import { sharedSingleGrantCoords } from '../src/single-grant-ownership';
import { openStore, openStoreConnection, type Store } from '../src/store';
import { seedActiveSlots } from '../test-support/adoption-slots';
import { uuidPoolTransport } from '../test-support/anthropic-pool-rehearse';
import { createDrillFixture, nativeGrant, readJson, writeAuthEntry, type DrillFixture } from '../test-support/pi-rollback-scenarios';

const fs = require('node:fs') as typeof import('node:fs');
const OWN_RECORD = `qlb-lock-owner.${process.pid}.`;
const LOCK_SUFFIX = '.lock';

type Command = 'stage' | 'commit' | 'rollback' | 'resume';
type Provider = 'xai' | 'openrouter' | 'anthropic';
type Variant = 'identity-loss' | 'stale-takeover';
type EventKind = 'read' | 'write' | 'refresh' | 'acquired';

interface TraceEvent { what: string; kind: EventKind; locks: string[]; afterTakeover: boolean; rolledBack: boolean }
interface ArmPoint { at: number; locks: string[]; before: string }
interface Takeover { at: number; lock: string; variant: Variant; snapshot: () => unknown }

function lockOf(path: unknown): string | undefined {
  const text = String(path);
  if (text.endsWith(LOCK_SUFFIX)) return text;
  return dirname(text).endsWith(LOCK_SUFFIX) ? dirname(text) : undefined;
}

function isOwnRecord(path: unknown): boolean {
  return String(path).slice(dirname(String(path)).length + 1).startsWith(OWN_RECORD);
}

function takeOver(lock: string, variant: Variant): void {
  if (variant === 'identity-loss') {
    for (const name of readdirSync(lock)) if (name.startsWith(OWN_RECORD)) rmSync(join(lock, name));
    writeFileSync(join(lock, 'qlb-lock-owner.1.another-run'), '');
    return;
  }
  const kill = process.kill.bind(process);
  const dead = mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (pid === process.pid && signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
  try {
    let ran = false;
    withPiAuthLock(lock.slice(0, -LOCK_SUFFIX.length), () => { ran = true; }, { now: () => Date.now() + 2 * PI_AUTH_LOCK_STALE_MS, retries: 0 });
    assert.ok(ran, 'the other run took the stale lock');
  } finally {
    dead.mock.restore();
  }
}

class Trace {
  readonly all: TraceEvent[] = [];
  private readonly held = new Map<string, boolean>();
  private pending = false;
  private quiet = false;
  takenOver = false;
  snapshotAtTakeover: unknown;

  constructor(private readonly root: string, private readonly takeover?: Takeover) {}

  event<T>(what: string, kind: 'read' | 'write' | 'refresh', op: () => T): T {
    if (this.quiet) return op();
    this.fire();
    this.record(what, kind);
    return op();
  }

  transaction<T>(op: () => T): T {
    if (this.quiet) return op();
    const start = this.all.length;
    try {
      return op();
    } catch (error) {
      for (const event of this.all.slice(start)) if (event.kind === 'write') event.rolledBack = true;
      throw error;
    }
  }

  acquiring(lock: string): void {
    if (!this.quiet) this.held.set(lock, false);
  }

  acquiredOnFirstTouch(lock: string): void {
    if (this.quiet || this.held.get(lock) !== false) return;
    this.held.set(lock, true);
    this.record(`acquired ${lock.slice(lock.lastIndexOf('/') + 1)}`, 'acquired');
  }

  released(lock: string): void {
    if (this.quiet) return;
    this.held.delete(lock);
    if (this.takeover?.lock === lock) this.pending = false;
  }

  durableWrites(afterTakeover: boolean): string[] {
    return this.all.filter((event) => event.kind === 'write' && !event.rolledBack && event.afterTakeover === afterTakeover)
      .map((event) => event.what);
  }

  armPoints(): ArmPoint[] {
    const points = new Map<number, ArmPoint>();
    this.all.forEach((event, index) => {
      if (event.kind === 'acquired') points.set(index + 1, { at: index + 1, locks: this.relative(event.locks), before: `first step after ${event.what}` });
      if (event.kind !== 'write' || event.locks.length === 0) return;
      let previous = index - 1;
      while (previous >= 0 && this.all[previous]!.kind === 'refresh') previous -= 1;
      if (previous >= 0 && !points.has(previous + 1)) points.set(previous + 1, { at: previous + 1, locks: this.relative(event.locks), before: event.what });
    });
    return [...points.values()].sort((left, right) => left.at - right.at);
  }

  private relative(locks: string[]): string[] {
    return locks.map((lock) => relative(this.root, lock));
  }

  private record(what: string, kind: EventKind): void {
    const locks = [...this.held].filter(([, acquired]) => acquired).map(([lock]) => lock);
    this.all.push({ what, kind, locks, afterTakeover: this.takenOver, rolledBack: false });
    if (this.takeover?.at === this.all.length) this.pending = true;
  }

  private fire(): void {
    if (!this.pending || !this.takeover) return;
    this.pending = false;
    this.quiet = true;
    try {
      this.snapshotAtTakeover = this.takeover.snapshot();
      takeOver(this.takeover.lock, this.takeover.variant);
      this.takenOver = true;
    } finally {
      this.quiet = false;
    }
  }
}

class TracedKeychain extends MockKeychain {
  trace: Trace | undefined;

  override getSync(service: string, account: string): string {
    return this.traced(`keychain get ${service}`, 'read', () => super.getSync(service, account));
  }

  override setSync(service: string, account: string, jsonValue: string): void {
    this.traced(`keychain set ${service}`, 'write', () => super.setSync(service, account, jsonValue));
  }

  override deleteSync(service: string, account: string): void {
    this.traced(`keychain delete ${service}`, 'write', () => super.deleteSync(service, account));
  }

  contents(): Array<[string, string]> {
    return [...(this as unknown as { items: Map<string, string> }).items].sort(([left], [right]) => left.localeCompare(right));
  }

  private traced<T>(what: string, kind: 'read' | 'write', op: () => T): T {
    return this.trace ? this.trace.event(what, kind, op) : op();
  }
}

const STORE_WRITES = ['upsertMigration', 'upsertAccount', 'setAccountStatus', 'casGrantGeneration'];
const STORE_READS = ['getMigration', 'getGrantGeneration', 'getLease', 'getAccount', 'getConfig'];

function traceStore(store: Store, trace: Trace): () => void {
  const methods = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names: string[] = [];
  const wrap = (name: string, around: (op: () => unknown) => unknown): void => {
    const original = methods[name]!.bind(store);
    methods[name] = (...args: unknown[]) => around(() => original(...args));
    names.push(name);
  };
  for (const name of STORE_WRITES) wrap(name, (op) => trace.event(`db ${name}`, 'write', op));
  for (const name of STORE_READS) wrap(name, (op) => trace.event(`db ${name}`, 'read', op));
  wrap('runImmediate', (op) => trace.transaction(op));
  return () => { for (const name of names) delete methods[name]; };
}

interface Flow {
  name: string;
  provider: Provider;
  command: Command;
  ownerMapLock?: 'separate';
  /** A custom --owner-file beside the owner map, where a v1 document can sit next to the v2 entry. */
  customOwnerFile?: true;
  prepare(run: Run): Promise<void>;
}

interface Run {
  f: DrillFixture;
  root: string;
  kc: TracedKeychain;
  ownerPath: string;
  provider: Provider;
  migration(seams?: Pick<MigrationConfig, 'afterStep' | 'afterWrite'>): Migration;
  close(): void;
}

function instrument(trace: Trace, run: Run): () => void {
  const label = (path: unknown) => String(path).startsWith(qlbHomeDir())
    ? `$QLB_HOME/${relative(qlbHomeDir(), String(path))}`
    : relative(run.root, String(path));
  const original = {
    renameSync: fs.renameSync,
    rmSync: fs.rmSync,
    unlinkSync: fs.unlinkSync,
    writeFileSync: fs.writeFileSync,
    utimesSync: fs.utimesSync,
  };
  run.kc.trace = trace;
  const restoreStore = traceStore(run.f.store, trace);
  const mocks = [
    mock.method(fs, 'renameSync', ((from: string, to: string) => (lockOf(to)
      ? original.renameSync(from, to)
      : trace.event(`rename ${label(to)}`, 'write', () => original.renameSync(from, to)))) as never),
    mock.method(fs, 'rmSync', ((path: string, options?: object) => (lockOf(path)
      ? original.rmSync(path, options)
      : trace.event(`rm ${label(path)}`, 'write', () => original.rmSync(path, options)))) as never),
    mock.method(fs, 'unlinkSync', ((path: string) => {
      const lock = lockOf(path);
      if (!lock) return trace.event(`unlink ${label(path)}`, 'write', () => original.unlinkSync(path));
      try {
        original.unlinkSync(path);
      } finally {
        if (isOwnRecord(path)) trace.released(lock);
      }
    }) as never),
    mock.method(fs, 'writeFileSync', ((path: string, data: string, options?: object) => {
      const lock = lockOf(path);
      if (!lock) return trace.event(`write ${label(path)}`, 'write', () => original.writeFileSync(path, data, options));
      original.writeFileSync(path, data, options);
      if (isOwnRecord(path)) trace.acquiring(lock);
    }) as never),
    mock.method(fs, 'utimesSync', ((path: string, atime: Date, mtime: Date) => {
      const lock = lockOf(path);
      if (!lock) return original.utimesSync(path, atime, mtime);
      trace.event(`refresh ${label(lock)}`, 'refresh', () => original.utimesSync(path, atime, mtime));
      trace.acquiredOnFirstTouch(lock);
    }) as never),
  ];
  return () => {
    for (const mocked of mocks) mocked.mock.restore();
    restoreStore();
    run.kc.trace = undefined;
  };
}

function walk(dir: string, root: string, out: Record<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.endsWith(LOCK_SUFFIX) || entry.name.startsWith('qlb.db')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, root, out);
    else out[relative(root, path)] = readFileSync(path, 'utf8');
  }
}

function ownerMapPath(run: Run): string {
  return join(dirname(run.ownerPath), 'qlb-owner.json');
}

function storeName(run: Run): string {
  return run.provider === 'anthropic' ? PI_POOL_STORE : `pi-${run.provider}`;
}

function authKey(run: Run): string {
  return run.provider === 'anthropic' ? 'anthropic' : 'xai';
}

function poolPath(run: Run): string {
  return join(run.f.agentDir, 'anthropic-pool.json');
}

function poolExtension(run: Run): string {
  return join(run.f.agentDir, 'extensions', 'anthropic-pool');
}

/** The database is read as committed, outside any open transaction. */
function world(run: Run): unknown {
  const files: Record<string, string> = {};
  walk(run.root, run.root, files);
  const backup = piAuthBackupPath(run.f.authJsonPath, authKey(run));
  const db = openStoreConnection(run.f.dbPath, true);
  try {
    return {
      files,
      backup: existsSync(backup) ? readFileSync(backup, 'utf8') : null,
      keychain: run.kc.contents(),
      journal: db.prepare('SELECT * FROM migrations WHERE store = ?').get(storeName(run)) ?? null,
      accounts: db.prepare('SELECT * FROM accounts ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

function piEntry(entry: unknown): string {
  if (entry === undefined) return 'absent';
  if (isPiPlaceholder(entry)) return 'placeholder';
  return String((entry as { access?: unknown }).access);
}

function storedAccess(value: string): string {
  try {
    return String((JSON.parse(value) as { access?: unknown }).access);
  } catch {
    return 'unparsed';
  }
}

function project(run: Run): unknown {
  if (run.provider === 'anthropic') return projectPool(run);
  const row = run.f.store.getMigration(`pi-${run.provider}`);
  const detail = (row ? JSON.parse(row.detail_json) : {}) as Record<string, Record<string, unknown> | string | undefined>;
  const field = (key: string, name: string): unknown => (detail[key] as Record<string, unknown> | undefined)?.[name] ?? null;
  const staging = stagingOwnerPath(ownerMapPath(run), run.provider);
  const map = existsSync(ownerMapPath(run)) ? readJson<{ providers?: Record<string, { mode?: string }> }>(ownerMapPath(run)).providers ?? {} : null;
  const auth = readJson<Record<string, unknown>>(run.f.authJsonPath);
  return {
    state: row?.state ?? null,
    intent: detail.intent ?? null,
    handback: field('handback', 'phase'),
    decision: field('rollbackDecision', 'kind'),
    keychainDisposition: field('lastRollback', 'keychainDisposition'),
    cleaned: typeof field('lastRollback', 'cleanedAt') === 'number',
    rolledBackFrom: detail.rolledBackFrom ?? null,
    claims: map && Object.fromEntries(Object.entries(map).map(([provider, entry]) => [provider, entry.mode])),
    sidecar: existsSync(join(dirname(run.ownerPath), `qlb-owner-${run.provider}.json`)),
    staging: existsSync(staging),
    rollbackStaging: existsSync(`${staging}.rollback`),
    pi: run.provider === 'xai' ? piEntry(auth.xai) : null,
    anthropic: auth.anthropic,
    backup: existsSync(piAuthBackupPath(run.f.authJsonPath, 'xai')),
    keychain: run.kc.contents().map(([key, value]) => `${key.replace(/kept:[^\0]*/, 'kept:*')} = ${storedAccess(value)}`),
    account: run.f.store.getAccount(ADAPTER_ACCOUNT_IDS[run.provider as 'xai' | 'openrouter'])?.status ?? null,
  };
}

function projectPool(run: Run): unknown {
  const row = run.f.store.getMigration(PI_POOL_STORE);
  const detail = (row ? JSON.parse(row.detail_json) : {}) as Record<string, unknown>;
  const map = existsSync(ownerMapPath(run)) ? readJson<{ providers?: Record<string, { mode?: string }> }>(ownerMapPath(run)).providers ?? {} : null;
  const auth = existsSync(run.f.authJsonPath) ? readJson<Record<string, unknown>>(run.f.authJsonPath) : null;
  return {
    state: row?.state ?? null,
    intent: detail.intent ?? null,
    extension: detail.anthropicPoolExtension ?? null,
    rolledBackFrom: detail.rolledBackFrom ?? null,
    claims: map && Object.fromEntries(Object.entries(map).map(([provider, entry]) => [provider, entry.mode])),
    v1Owner: run.ownerPath !== ownerMapPath(run) && existsSync(run.ownerPath),
    staging: existsSync(stagingOwnerPath(ownerMapPath(run))),
    pool: existsSync(poolPath(run)),
    retired: existsSync(preQlbPath(poolPath(run))),
    sidecar: existsSync(sidecarPath(poolPath(run))),
    extensionLive: existsSync(poolExtension(run)),
    pi: auth && Object.fromEntries(Object.entries(auth).map(([key, entry]) => [key, piEntry(entry)])),
    backup: existsSync(piAuthBackupPath(run.f.authJsonPath, 'anthropic')),
    keychain: run.kc.contents().map(([key, value]) => `${key} = ${storedAccess(value)}`),
    accounts: run.f.store.listAccounts('anthropic').map((account) => `${account.id} ${account.status}`),
  };
}

const POOL_MEMBERS = ['a', 'b'].map((tag) => ({
  id: `acct-${tag}`,
  name: `Account ${tag.toUpperCase()}`,
  accountUuid: `00000000-0000-4000-8000-00000000000${tag}`,
  credentials: { type: 'oauth' as const, access: `sk-ant-oat-fake-${tag}`, refresh: `sk-ant-ort-fake-${tag}`, expires: Date.now() + 7 * 24 * 3_600_000 },
}));

/** A Pi agent dir with a native Anthropic login, a two-member pool and the live pool extension; no QLB claim. */
function preparePool(run: Run): void {
  rmSync(run.f.ownerPath);
  writeFileSync(run.f.authJsonPath, JSON.stringify({
    anthropic: { type: 'oauth', access: 'pi-native-anthropic', refresh: 'pi-native-refresh', expires: Date.now() + 3_600_000 },
    xai: nativeGrant('xai'),
  }, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(poolPath(run), JSON.stringify({ version: 1, accounts: POOL_MEMBERS, activeIndex: 0 }, null, 2) + '\n', { mode: 0o600 });
  mkdirSync(poolExtension(run), { recursive: true, mode: 0o700 });
  writeFileSync(join(poolExtension(run), 'index.js'), 'extension\n', { mode: 0o600 });
  seedActiveSlots(run.f.store, POOL_MEMBERS.map((member) => ({ accountId: member.accountUuid })), POOL_MEMBERS[0]!.accountUuid);
}

async function prepare(flow: Flow): Promise<Run> {
  const f = createDrillFixture('qlb-lock-recheck-');
  const root = dirname(f.dbPath);
  const ownerDir = flow.ownerMapLock ? join(root, 'owner-dir') : f.agentDir;
  mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const ownerPath = join(ownerDir, flow.customOwnerFile ? 'custom-owner.json' : 'qlb-owner.json');
  const kc = new TracedKeychain();
  const run: Run = {
    f,
    root,
    kc,
    ownerPath,
    provider: flow.provider,
    migration: (seams = {}) => (flow.provider === 'anthropic'
      ? new Migration(f.store, kc, join(f.agentDir, 'anthropic-pool.json'), ownerPath, undefined, {
        authJsonPath: f.authJsonPath,
        initialActiveAlias: 'member-0001',
        anthropicPoolTransport: uuidPoolTransport(POOL_MEMBERS.map((member) => ({ access: member.credentials.access, uuid: member.accountUuid }))),
        ...seams,
      })
      : flow.provider === 'openrouter'
        ? createStaticKeyMigration(f.store, kc, 'openrouter', ownerPath, () => 'openrouter-native-key')
        : createSingleGrantMigration(f.store, kc, 'xai', f.authJsonPath, ownerPath, 'xai', seams)),
    close: () => {
      f.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  try {
    if (flow.provider === 'anthropic') preparePool(run);
    await flow.prepare(run);
  } catch (error) {
    run.close();
    throw error;
  }
  return run;
}

function runCommand(migration: Migration, command: Command): void {
  if (command === 'stage') migration.stage();
  else if (command === 'commit') migration.commit();
  else if (command === 'rollback') migration.rollback();
  else migration.resume();
}

function releaseLocks(run: Run): void {
  rmSync(`${run.f.authJsonPath}${LOCK_SUFFIX}`, { recursive: true, force: true });
  rmSync(join(dirname(run.ownerPath), `auth.json${LOCK_SUFFIX}`), { recursive: true, force: true });
}

async function rehearsed(run: Run): Promise<void> {
  const migration = run.migration();
  migration.stage();
  await migration.rehearse(async () => ({ ok: true }));
}

async function cutOver(run: Run): Promise<void> {
  await rehearsed(run);
  run.migration().commit();
}

function crashAt(run: Run, point: string, command: (migration: Migration) => unknown, seam: 'afterStep' | 'afterWrite'): void {
  const crash = (reached: string) => { if (reached === point) throw new Error(`fixture crash after ${point}`); };
  assert.throws(() => command(run.migration({ [seam]: crash })), /fixture crash/);
}

async function rollbackCrashedAtS1(run: Run): Promise<void> {
  await cutOver(run);
  crashAt(run, 'S1', (migration) => migration.rollback(), 'afterStep');
}

async function legacyStaged(run: Run): Promise<void> {
  run.migration().stage();
  const row = run.f.store.getMigration('pi-xai')!;
  const detail = JSON.parse(row.detail_json) as { accounts: Array<Record<string, unknown>> };
  delete detail.accounts[0]!.keychain;
  run.f.store.upsertMigration('pi-xai', 'VALIDATED', JSON.stringify(detail));
  const staging = stagingOwnerPath(ownerMapPath(run), 'xai');
  const owner = readJson<{ accounts: Array<Record<string, unknown>> }>(staging);
  delete owner.accounts[0]!.keychain;
  writeFileSync(staging, JSON.stringify(owner, null, 2) + '\n');
  const shared = sharedSingleGrantCoords('xai');
  const staged = run.kc.getSync(shared.service, shared.account);
  run.kc.deleteSync(shared.service, shared.account);
  run.kc.setSync(qlbKeychainService('xai', ADAPTER_ACCOUNT_IDS.xai), ADAPTER_ACCOUNT_LABELS.xai, staged);
}

function writeV1PoolOwner(run: Run, providers: string[] = ['anthropic']): void {
  writeFileSync(run.ownerPath, JSON.stringify({ owner: 'qlb', accounts: providers.map((provider) => ({ provider })) }) + '\n', { mode: 0o600 });
}

/** A pre-P7b8 cutover (v1 owner document, retired pool, no Pi auth state) whose rollback crashed after journaling its intent. */
async function legacyRollbackCrashedAtS1(run: Run): Promise<void> {
  writeV1PoolOwner(run);
  renameSync(poolPath(run), preQlbPath(poolPath(run)));
  run.f.store.upsertMigration(PI_POOL_STORE, 'QLB_OWNED', '{}');
  crashAt(run, 'S1', (migration) => migration.rollback(), 'afterStep');
}

/** A v2 cutover that also carries a custom v1 document, whose rollback crashed after journaling its intent. */
async function dualClaimRollbackCrashedAtS1(run: Run): Promise<void> {
  await cutOver(run);
  writeV1PoolOwner(run);
  crashAt(run, 'S1', (migration) => migration.rollback(), 'afterStep');
}

const FLOWS: Flow[] = [
  { name: 'TB-C1 stage, first copy', provider: 'xai', command: 'stage', prepare: async () => {} },
  {
    name: 'TB-C1 re-stage after Pi rotated its login',
    provider: 'xai',
    command: 'stage',
    prepare: async (run) => {
      await rehearsed(run);
      writeAuthEntry(run.f, 'xai', nativeGrant('xai', 'rotated'));
    },
  },
  { name: 'TB-C1 legacy re-stage off the per-account item', provider: 'xai', command: 'stage', prepare: legacyStaged },
  {
    name: 'TB-C1 stage sets a kept copy aside',
    provider: 'xai',
    command: 'stage',
    prepare: async (run) => {
      await cutOver(run);
      writeAuthEntry(run.f, 'xai', nativeGrant('xai', 'relogin'));
      run.migration().rollback();
    },
  },
  { name: 'TB-C2 single-grant commit', provider: 'xai', command: 'commit', prepare: rehearsed },
  { name: 'TB-C2 single-grant commit, owner map in its own directory', provider: 'xai', command: 'commit', ownerMapLock: 'separate', prepare: rehearsed },
  { name: 'TB-C2 static-key commit', provider: 'openrouter', command: 'commit', prepare: rehearsed },
  { name: 'TB-C2 single-grant resume commits a rehearsed stage', provider: 'xai', command: 'resume', prepare: rehearsed },
  { name: 'TB-C2 static-key resume commits a rehearsed stage', provider: 'openrouter', command: 'resume', prepare: rehearsed },
  {
    name: 'TB-C2 resume finishes a commit that crashed after the owner entry',
    provider: 'xai',
    command: 'resume',
    prepare: async (run) => {
      await rehearsed(run);
      crashAt(run, 'owner-entry', (migration) => migration.commit(), 'afterWrite');
    },
  },
  {
    name: 'TB-C2 commit finishes a claim whose auth backup is missing',
    provider: 'xai',
    command: 'commit',
    prepare: async (run) => {
      await rehearsed(run);
      crashAt(run, 'owner-entry', (migration) => migration.commit(), 'afterWrite');
      rmSync(piAuthBackupPath(run.f.authJsonPath, 'xai'));
    },
  },
  { name: 'TB-C3 single-grant post-commit rollback (S1-S7)', provider: 'xai', command: 'rollback', prepare: cutOver },
  { name: 'TB-C3 rollback continues after a crash at S1', provider: 'xai', command: 'rollback', prepare: rollbackCrashedAtS1 },
  { name: 'TB-C3 resume continues a rollback that crashed at S1', provider: 'xai', command: 'resume', prepare: rollbackCrashedAtS1 },
  {
    name: 'TB-C3 post-commit rollback, owner map in its own directory, legacy sidecar (S4a, S4b)',
    provider: 'xai',
    command: 'rollback',
    ownerMapLock: 'separate',
    prepare: async (run) => {
      await cutOver(run);
      writeFileSync(join(dirname(run.ownerPath), 'qlb-owner-xai.json'), JSON.stringify({ owner: 'qlb', accounts: [{ provider: 'xai' }] }) + '\n');
    },
  },
  { name: 'TB-C3 single-grant pre-commit rollback', provider: 'xai', command: 'rollback', prepare: rehearsed },
  { name: 'TB-C3 static-key post-commit rollback (OpenRouter delete and un-own)', provider: 'openrouter', command: 'rollback', prepare: cutOver },
  {
    name: 'TB-C3 resume cleans up after a crash at S5',
    provider: 'xai',
    command: 'resume',
    prepare: async (run) => {
      await cutOver(run);
      crashAt(run, 'S5', (migration) => migration.rollback(), 'afterStep');
    },
  },
  { name: 'TB-C4 pool stage', provider: 'anthropic', command: 'stage', prepare: async () => {} },
  { name: 'TB-C4 pool v2 commit', provider: 'anthropic', command: 'commit', prepare: rehearsed },
  { name: 'TB-C4 pool v2 commit, owner map in its own directory', provider: 'anthropic', command: 'commit', ownerMapLock: 'separate', prepare: rehearsed },
  { name: 'TB-C4 pool resume commits a rehearsed stage', provider: 'anthropic', command: 'resume', prepare: rehearsed },
  {
    name: 'TB-C4 pool resume finishes a commit that crashed after the owner entry',
    provider: 'anthropic',
    command: 'resume',
    prepare: async (run) => {
      await rehearsed(run);
      crashAt(run, 'owner-entry', (migration) => migration.commit(), 'afterWrite');
    },
  },
  {
    name: 'TB-C4 pool commit finishes a commit that crashed after the placeholder',
    provider: 'anthropic',
    command: 'commit',
    prepare: async (run) => {
      await rehearsed(run);
      crashAt(run, 'placeholder', (migration) => migration.commit(), 'afterWrite');
    },
  },
  {
    name: 'TB-C4 pool resume publishes over a dual claim (v1 owner file and v2 entry)',
    provider: 'anthropic',
    command: 'resume',
    customOwnerFile: true,
    prepare: async (run) => {
      await rehearsed(run);
      crashAt(run, 'owner-entry', (migration) => migration.commit(), 'afterWrite');
      writeV1PoolOwner(run);
    },
  },
  { name: 'TB-C4 pool post-commit rollback', provider: 'anthropic', command: 'rollback', prepare: cutOver },
  {
    name: 'TB-C4 pool post-commit rollback of a dual claim (v1 owner file and v2 entry)',
    provider: 'anthropic',
    command: 'rollback',
    customOwnerFile: true,
    prepare: async (run) => {
      await cutOver(run);
      writeV1PoolOwner(run);
    },
  },
  {
    name: 'TB-C4 pool post-commit rollback whose backup recorded no auth.json',
    provider: 'anthropic',
    command: 'rollback',
    prepare: async (run) => {
      rmSync(run.f.authJsonPath);
      await cutOver(run);
    },
  },
  { name: 'TB-C4 pool post-commit rollback, owner map in its own directory', provider: 'anthropic', command: 'rollback', ownerMapLock: 'separate', prepare: cutOver },
  {
    name: 'TB-C4 pool rollback continues after a crash at S1',
    provider: 'anthropic',
    command: 'rollback',
    prepare: async (run) => {
      await cutOver(run);
      crashAt(run, 'S1', (migration) => migration.rollback(), 'afterStep');
    },
  },
  {
    name: 'TB-C4 pool resume continues a rollback that crashed at S1',
    provider: 'anthropic',
    command: 'resume',
    prepare: async (run) => {
      await cutOver(run);
      crashAt(run, 'S1', (migration) => migration.rollback(), 'afterStep');
    },
  },
  { name: 'TB-C6 legacy v1 pool rollback continues after a crash at S1', provider: 'anthropic', command: 'rollback', prepare: legacyRollbackCrashedAtS1 },
  { name: 'TB-C6 legacy v1 pool resume continues a rollback that crashed at S1', provider: 'anthropic', command: 'resume', prepare: legacyRollbackCrashedAtS1 },
  { name: 'TB-C6 pool rollback of a dual claim continues after a crash at S1', provider: 'anthropic', command: 'rollback', customOwnerFile: true, prepare: dualClaimRollbackCrashedAtS1 },
  { name: 'TB-C6 pool resume of a dual claim continues a rollback that crashed at S1', provider: 'anthropic', command: 'resume', customOwnerFile: true, prepare: dualClaimRollbackCrashedAtS1 },
  { name: 'TB-C6 pool pre-commit rollback', provider: 'anthropic', command: 'rollback', prepare: rehearsed },
];

interface Reference { writes: string[]; unlocked: string[]; points: ArmPoint[]; end: unknown }

async function reference(flow: Flow): Promise<Reference> {
  const run = await prepare(flow);
  try {
    const trace = new Trace(run.root);
    const restore = instrument(trace, run);
    try {
      runCommand(run.migration(), flow.command);
    } finally {
      restore();
    }
    const writes = trace.all.filter((event) => event.kind === 'write')
      .map((event) => `${event.what}${event.locks.length > 0 ? ` [${event.locks.map((lock) => relative(run.root, lock)).join(', ')}]` : ''}`);
    const unlocked = trace.all.filter((event) => event.kind === 'write' && event.locks.length === 0).map((event) => event.what);
    return { writes, unlocked, points: trace.armPoints(), end: project(run) };
  } finally {
    run.close();
  }
}

async function loseLock(flow: Flow, ref: Reference, point: ArmPoint, lockIndex: number, variant: Variant): Promise<void> {
  const run = await prepare(flow);
  try {
    const lock = join(run.root, point.locks[lockIndex]!);
    const trace = new Trace(run.root, { at: point.at, lock, variant, snapshot: () => world(run) });
    const where = `${flow.name}: ${variant} of ${point.locks[lockIndex]} before ${point.before}`;
    const restore = instrument(trace, run);
    let error: unknown;
    try {
      runCommand(run.migration(), flow.command);
    } catch (caught) {
      error = caught;
    } finally {
      restore();
    }
    if (!trace.takenOver) {
      assert.equal(error, undefined, `${where}: the lock was released before the takeover, so the run finishes`);
      assert.deepEqual(project(run), ref.end, where);
      return;
    }
    assert.deepEqual(trace.durableWrites(true), [], `${where}: no write after the takeover`);
    assert.deepEqual(world(run), trace.snapshotAtTakeover, `${where}: nothing changed after the takeover`);
    assert.equal((error as { code?: unknown } | undefined)?.code, 'pi-auth-lock-lost', `${where}: ${String(error)}`);
    const wrote = trace.durableWrites(false).length > 0;
    assert.equal(exitCodeForError(error), wrote ? 1 : 3, `${where}: exit code`);
    assert.equal((error as { next?: unknown }).next, flow.command, `${where}: rerun ${flow.command}`);
    releaseLocks(run);
    runCommand(run.migration(), flow.command);
    assert.deepEqual(project(run), ref.end, `${where}: rerunning ${flow.command} finishes the migration`);
  } finally {
    run.close();
  }
}

describe('P7a-rb: a lost Pi lock stops a migration before its next write', () => {
  for (const flow of FLOWS) {
    it(flow.name, async (t) => {
      const ref = await reference(flow);
      t.diagnostic(`writes: ${ref.writes.join(' -> ')}`);
      assert.ok(ref.points.length > 0, 'the flow writes under a Pi lock');
      if (flow.provider === 'anthropic') assert.deepEqual(ref.unlocked, [], 'TB-C6: every pool write lands while Pi\'s auth lock is held');
      let cases = 0;
      for (const point of ref.points) {
        for (let lockIndex = 0; lockIndex < point.locks.length; lockIndex += 1) {
          for (const variant of ['identity-loss', 'stale-takeover'] as const) {
            await loseLock(flow, ref, point, lockIndex, variant);
            cases += 1;
          }
        }
      }
      t.diagnostic(`${cases} takeover cases`);
    });
  }
});

describe('TB-C6: a resumed pool rollback holds Pi\'s auth lock and refuses a foreign claim before any write', () => {
  const RESUMED = [
    { shape: 'legacy v1 document only', customOwnerFile: undefined, prepare: legacyRollbackCrashedAtS1 },
    { shape: 'v2 entry and custom v1 document', customOwnerFile: true as const, prepare: dualClaimRollbackCrashedAtS1 },
  ];

  for (const command of ['rollback', 'resume'] as const) {
    it(`${command}: the legacy v1 document is re-read and unlinked within one hold of Pi's auth lock`, async () => {
      const run = await prepare({ name: 'spy', provider: 'anthropic', command, prepare: legacyRollbackCrashedAtS1 });
      try {
        const lock = `${run.f.authJsonPath}${LOCK_SUFFIX}`;
        const holder = (): string | null => {
          if (!existsSync(lock)) return null;
          return readdirSync(lock).find((name) => name.startsWith(OWN_RECORD)) ?? null;
        };
        const events: Array<{ op: 'read' | 'unlink'; holder: string | null }> = [];
        const read = fs.readFileSync;
        const rm = fs.rmSync;
        const spies = [
          mock.method(fs, 'readFileSync', ((path: string, options?: unknown) => {
            if (String(path) === run.ownerPath) events.push({ op: 'read', holder: holder() });
            return read(path, options as never);
          }) as never),
          mock.method(fs, 'rmSync', ((path: string, options?: object) => {
            if (String(path) === run.ownerPath) events.push({ op: 'unlink', holder: holder() });
            return rm(path, options);
          }) as never),
        ];
        try {
          runCommand(run.migration(), command);
        } finally {
          for (const spy of spies) spy.mock.restore();
        }
        const unlink = events.findIndex((event) => event.op === 'unlink');
        assert.ok(unlink > 0, `the v1 document is read, then unlinked: ${JSON.stringify(events)}`);
        assert.ok(events[unlink]!.holder, 'the unlink happens while this run holds Pi\'s auth lock');
        assert.equal(events[unlink - 1]!.op, 'read');
        assert.equal(events[unlink - 1]!.holder, events[unlink]!.holder, 'the re-read and the unlink share one lock hold');
        assert.equal(existsSync(run.ownerPath), false);
        assert.equal(run.f.store.getMigration(PI_POOL_STORE)?.state, 'VALIDATED');
      } finally {
        run.close();
      }
    });

    for (const { shape, customOwnerFile, prepare: crashed } of RESUMED) {
      it(`${command}: a foreign claim added after a crash at S1 (${shape}) refuses with exit 3 and changes nothing`, async () => {
        const run = await prepare({ name: 'foreign', provider: 'anthropic', command, customOwnerFile, prepare: crashed });
        try {
          writeV1PoolOwner(run, ['anthropic', 'xai']);
          const before = world(run);
          assert.throws(() => runCommand(run.migration(), command), (error: unknown) => error instanceof PiOwnerLegacyError
            && exitCodeForError(error) === 3 && /also claims xai/.test(error.message));
          assert.deepEqual(world(run), before, 'auth.json, owner documents, pool file, both extension dirs and the journal are byte-identical');
          assert.equal(existsSync(`${run.f.authJsonPath}${LOCK_SUFFIX}`), false, 'the lock is released');
        } finally {
          run.close();
        }
      });
    }
  }
});

describe('P7a-rb: the CLI names the command that finishes after a lost lock', () => {
  function splitLikeShell(command: string): string[] {
    const words = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
    return words.split('\0').slice(0, -1);
  }

  it('stage that loses the lock before its first write changes nothing and advises stage again', async () => {
    mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });
    const f = createDrillFixture('qlb-lock-recheck-cli-');
    try {
      const lock = `${f.authJsonPath}${LOCK_SUFFIX}`;
      const utimes = fs.utimesSync;
      let touches = 0;
      const touched = mock.method(fs, 'utimesSync', ((path: string, atime: Date, mtime: Date) => {
        if (String(path) === lock && (touches += 1) === 2) takeOver(lock, 'identity-loss');
        return utimes(path, atime, mtime);
      }) as never);
      const db = relative(process.cwd(), f.dbPath);
      const argv = ['migrate', 'stage', '--provider', 'xai', '--auth-json', f.authJsonPath, '--owner-file', f.ownerPath, '--db', db];
      const opts = parseArgs(prepareCommandArgv(['node', 'qlb', ...argv]));
      const processArgv = process.argv;
      process.argv = ['node', 'qlb', ...argv];
      const error = await runMigrate(opts as Parameters<typeof runMigrate>[0]).then(
        () => assert.fail('expected pi-auth-lock-lost'),
        (caught: unknown) => caught as Error,
      ).finally(() => {
        process.argv = processArgv;
        touched.mock.restore();
      });

      assert.match(error.message, /^pi-auth-lock-lost: .*nothing was changed/);
      assert.equal(exitCodeForError(error), 3);
      assert.equal(f.store.getMigration('pi-xai'), null, 'no journal row');
      const command = /`([^`]+)`$/.exec(error.message)?.[1];
      assert.ok(command, error.message);
      const words = splitLikeShell(command);
      assert.deepEqual(words.slice(0, 3), ['qlb', 'migrate', 'stage']);

      rmSync(lock, { recursive: true, force: true });
      assert.equal(await runMigrate(parseArgs(prepareCommandArgv(['node', ...words])) as Parameters<typeof runMigrate>[0]), 0);
      assert.equal(f.store.getMigration('pi-xai')?.state, 'MIRRORED');
    } finally {
      f.close();
      rmSync(dirname(f.dbPath), { recursive: true, force: true });
    }
  });

  for (const explicit of [false, true]) {
    it(`pool stage advises a rerun that names --provider only when the user did (${explicit ? 'named' : 'default'}), so legacy conversion stays as chosen`, async () => {
      mkdirSync(dirname(config.piAuthJsonPath), { recursive: true, mode: 0o700 });
      const f = createDrillFixture('qlb-lock-recheck-pool-cli-');
      try {
        preparePool({ f } as Run);
        const lock = `${f.authJsonPath}${LOCK_SUFFIX}`;
        const utimes = fs.utimesSync;
        let touches = 0;
        const touched = mock.method(fs, 'utimesSync', ((path: string, atime: Date, mtime: Date) => {
          if (String(path) === lock && (touches += 1) === 2) takeOver(lock, 'identity-loss');
          return utimes(path, atime, mtime);
        }) as never);
        const db = relative(process.cwd(), f.dbPath);
        const argv = ['migrate', 'stage', ...(explicit ? ['--provider', 'anthropic'] : []), '--pool-file', join(f.agentDir, 'anthropic-pool.json'), '--auth-json', f.authJsonPath, '--owner-file', f.ownerPath, '--db', db];
        const processArgv = process.argv;
        process.argv = ['node', 'qlb', ...argv];
        const error = await runMigrate(parseArgs(prepareCommandArgv(['node', 'qlb', ...argv])) as Parameters<typeof runMigrate>[0]).then(
          () => assert.fail('expected pi-auth-lock-lost'),
          (caught: unknown) => caught as Error,
        ).finally(() => {
          process.argv = processArgv;
          touched.mock.restore();
        });

        assert.match(error.message, /^pi-auth-lock-lost: .*nothing was changed/);
        assert.equal(exitCodeForError(error), 3);
        const command = /`([^`]+)`$/.exec(error.message)?.[1];
        assert.ok(command, error.message);
        const words = splitLikeShell(command);
        assert.deepEqual(words.slice(0, 3), ['qlb', 'migrate', 'stage']);
        assert.equal(words.includes('--provider'), explicit, command);

        rmSync(lock, { recursive: true, force: true });
        assert.equal(await runMigrate(parseArgs(prepareCommandArgv(['node', ...words])) as Parameters<typeof runMigrate>[0]), 0);
        assert.equal(f.store.getMigration(PI_POOL_STORE)?.state, 'MIRRORED');
      } finally {
        f.close();
        rmSync(dirname(f.dbPath), { recursive: true, force: true });
      }
    });
  }
});

describe('P7a-rb: other lock failures keep their own shape', () => {
  function failLockTouch(lock: string, touch: number, code: string): { mock: { restore(): void } } {
    const utimes = fs.utimesSync;
    let touches = 0;
    return mock.method(fs, 'utimesSync', ((path: string, atime: Date, mtime: Date) => {
      if (String(path) === lock && (touches += 1) === touch) throw Object.assign(new Error(`${code}: utimes ${path}`), { code });
      return utimes(path, atime, mtime);
    }) as never);
  }

  it('a refresh that fails for another reason is not reported as a takeover', () => {
    const f = createDrillFixture('qlb-lock-recheck-eperm-');
    const touch = failLockTouch(`${f.authJsonPath}${LOCK_SUFFIX}`, 2, 'EPERM');
    try {
      const migration = createSingleGrantMigration(f.store, new MockKeychain(), 'xai', f.authJsonPath, f.ownerPath, 'xai');
      assert.throws(() => migration.stage(), (error: { code?: unknown; next?: unknown }) => error.code === 'EPERM' && error.next === undefined);
    } finally {
      touch.mock.restore();
      f.close();
      rmSync(dirname(f.dbPath), { recursive: true, force: true });
    }
  });

  it('a pool stage whose lock is gone at its first refresh refuses with exit 3 and names stage (TB-C4)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-lock-recheck-pool-'));
    const authPath = join(dir, 'auth.json');
    const poolPath = join(dir, 'anthropic-pool.json');
    writeFileSync(poolPath, '{"version":1,"accounts":[]}\n', { mode: 0o600 });
    const store = openStore(join(dir, 'qlb.db'));
    const touch = failLockTouch(`${authPath}${LOCK_SUFFIX}`, 1, 'ENOENT');
    try {
      const migration = new Migration(store, new MockKeychain(), poolPath, join(dir, 'qlb-owner.json'), undefined, { authJsonPath: authPath });
      assert.throws(() => migration.stage(), (error: Error & { next?: unknown }) =>
        error.message.startsWith('pi-auth-lock-lost: another run took a Pi auth lock over before stage wrote anything')
        && exitCodeForError(error) === 3 && error.next === 'stage');
      assert.equal(store.getMigration(PI_POOL_STORE), null, 'no journal row');
    } finally {
      touch.mock.restore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
