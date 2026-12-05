import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  stagingOwnerPath,
  type Migration,
  type MigrationConfig,
} from '../src/migration';
import { piAuthBackupPath } from '../src/pi-auth-backup';
import { withPiAuthLock } from '../src/pi-migrate';
import { isPiPlaceholder } from '../src/pi-placeholder';
import { sharedSingleGrantCoords } from '../src/single-grant-ownership';
import type { Store } from '../src/store';
import { createDrillFixture, nativeGrant, readJson, writeAuthEntry, type DrillFixture } from '../test-support/pi-rollback-scenarios';

// P7a-rb (TB-C1..TB-C3): a Pi auth lock lost in the middle of a single-grant or
// static-key migration stops the command before its next durable write. The
// trace below observes every store, Keychain and file write, takes the lock
// over just before each write made under a lock, and checks that no write
// lands after it and that rerunning the advised command finishes the job.

const fs = require('node:fs') as typeof import('node:fs');
const OWN_RECORD = `qlb-lock-owner.${process.pid}.`;
const LOCK_SUFFIX = '.lock';

type Command = 'stage' | 'commit' | 'rollback' | 'resume';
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

/** Another run takes `lock` over. */
function takeOver(lock: string, variant: Variant): void {
  if (variant === 'identity-loss') {
    // The holder's owner record is replaced by another live holder's.
    for (const name of readdirSync(lock)) if (name.startsWith(OWN_RECORD)) rmSync(join(lock, name));
    writeFileSync(join(lock, 'qlb-lock-owner.1.another-run'), '');
    return;
  }
  // A real stale takeover through QLB's own lock code: the lock is aged and
  // its recorded PID is dead, so the other run claims it, works, and releases.
  const kill = process.kill.bind(process);
  const dead = mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (pid === process.pid && signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
  try {
    let ran = false;
    withPiAuthLock(lock.slice(0, -LOCK_SUFFIX.length), () => { ran = true; }, { now: () => Date.now() + 60_000, retries: 0 });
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

  constructor(private readonly takeover?: Takeover) {}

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

  /** Pi's lock helper touches the lock once on acquisition and again on every refresh. */
  touched(lock: string): void {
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

  /** The last event before each write made under a lock, plus each acquisition. Lock paths are absolute. */
  armPoints(): ArmPoint[] {
    const points = new Map<number, ArmPoint>();
    this.all.forEach((event, index) => {
      if (event.kind === 'acquired') points.set(index + 1, { at: index + 1, locks: event.locks, before: `first step after ${event.what}` });
      if (event.kind !== 'write' || event.locks.length === 0) return;
      let previous = index - 1;
      while (previous >= 0 && this.all[previous]!.kind === 'refresh') previous -= 1;
      if (previous >= 0 && !points.has(previous + 1)) points.set(previous + 1, { at: previous + 1, locks: event.locks, before: event.what });
    });
    return [...points.values()].sort((left, right) => left.at - right.at);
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
  provider: 'xai' | 'openrouter';
  command: Command;
  /** 'own-dir' puts the owner map beside its own auth.json.lock, apart from Pi's auth.json. */
  ownerDir?: 'own-dir';
  prepare(run: Run): Promise<void>;
}

interface Run {
  f: DrillFixture;
  root: string;
  kc: TracedKeychain;
  ownerPath: string;
  provider: 'xai' | 'openrouter';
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
      trace.touched(lock);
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

function accountId(run: Run): string {
  return ADAPTER_ACCOUNT_IDS[run.provider];
}

/** Everything a migration command can write. */
function world(run: Run): unknown {
  const files: Record<string, string> = {};
  walk(run.root, run.root, files);
  const backup = piAuthBackupPath(run.f.authJsonPath, 'xai');
  return {
    files,
    backup: existsSync(backup) ? readFileSync(backup, 'utf8') : null,
    keychain: run.kc.contents(),
    journal: run.f.store.getMigration(`pi-${run.provider}`),
    account: run.f.store.getAccount(accountId(run)),
    generation: run.f.store.getGrantGeneration(accountId(run)),
  };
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

/** The end state with timestamps and random cycle ids projected away. */
function project(run: Run): unknown {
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
    account: run.f.store.getAccount(accountId(run))?.status ?? null,
  };
}

async function prepare(flow: Flow): Promise<Run> {
  const f = createDrillFixture('qlb-lock-recheck-');
  const root = dirname(f.dbPath);
  const ownerDir = flow.ownerDir ? join(root, 'owner-dir') : f.agentDir;
  mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const ownerPath = join(ownerDir, 'qlb-owner.json');
  const kc = new TracedKeychain();
  const run: Run = {
    f,
    root,
    kc,
    ownerPath,
    provider: flow.provider,
    migration: (seams = {}) => (flow.provider === 'openrouter'
      ? createStaticKeyMigration(f.store, kc, 'openrouter', ownerPath, () => 'openrouter-native-key')
      : createSingleGrantMigration(f.store, kc, 'xai', f.authJsonPath, ownerPath, 'xai', seams)),
    close: () => {
      f.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  try {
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

/** The run that took a lock over has finished. */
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

/** A pre-commit stage recorded by the old code, whose staged copy sits at the per-account item. */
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
  { name: 'TB-C2 single-grant commit, owner map in its own directory', provider: 'xai', command: 'commit', ownerDir: 'own-dir', prepare: rehearsed },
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
  { name: 'TB-C3 single-grant post-commit rollback (S1-S7)', provider: 'xai', command: 'rollback', prepare: cutOver },
  {
    name: 'TB-C3 post-commit rollback, owner map in its own directory, legacy sidecar (S4a, S4b)',
    provider: 'xai',
    command: 'rollback',
    ownerDir: 'own-dir',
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
];

interface Reference { writes: string[]; points: ArmPoint[]; end: unknown }

async function reference(flow: Flow): Promise<Reference> {
  const run = await prepare(flow);
  try {
    const trace = new Trace();
    const restore = instrument(trace, run);
    try {
      runCommand(run.migration(), flow.command);
    } finally {
      restore();
    }
    const writes = trace.all.filter((event) => event.kind === 'write')
      .map((event) => `${event.what}${event.locks.length > 0 ? ` [${event.locks.map((lock) => relative(run.root, lock)).join(', ')}]` : ''}`);
    const points = trace.armPoints().map((point) => ({ ...point, locks: point.locks.map((lock) => relative(run.root, lock)) }));
    return { writes, points, end: project(run) };
  } finally {
    run.close();
  }
}

async function loseLock(flow: Flow, ref: Reference, point: ArmPoint, lockIndex: number, variant: Variant): Promise<void> {
  const run = await prepare(flow);
  try {
    const lock = join(run.root, point.locks[lockIndex]!);
    const trace = new Trace({ at: point.at, lock, variant, snapshot: () => world(run) });
    const where = `${flow.name}: ${variant} of ${relative(run.root, lock)} before ${point.before}`;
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

describe('P7a-rb: a lost Pi lock stops a single-grant or static-key migration before its next write', () => {
  for (const flow of FLOWS) {
    it(flow.name, async (t) => {
      const ref = await reference(flow);
      t.diagnostic(`writes: ${ref.writes.join(' -> ')}`);
      assert.ok(ref.points.length > 0, 'the flow writes under a Pi lock');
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
});
