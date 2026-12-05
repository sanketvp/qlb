import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { after, describe, it } from 'node:test';

import { backupsCheck } from '../src/checks/fs-backups';
import { executeBackupsPrune } from '../src/commands/backups-prune';
import { defaultConfig } from '../src/config';
import { piAuthBackupPath, piAuthBackupRoot, writePiAuthBackup } from '../src/pi-auth-backup';
import { applyPiAuthPrune, planPiAuthPrune } from '../src/pi-auth-prune';
import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now() + 400 * DAY;

interface Fixture { root: string; dbPath: string; dir: string; piAuthJsonPath: string; anthropicPoolPath: string }

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function fixture(withDb = true): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-pi-auth-prune-'));
  roots.push(root);
  const config = defaultConfig(root);
  const dbPath = join(root, '.qlb', 'qlb.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  if (withDb) openStore(dbPath).close();
  return { root, dbPath, dir: piAuthBackupRoot(root), piAuthJsonPath: config.piAuthJsonPath, anthropicPoolPath: config.anthropicPoolPath };
}

function scope(fx: Fixture) {
  return { home: fx.root, dbPath: fx.dbPath, piAuthJsonPath: fx.piAuthJsonPath, anthropicPoolPath: fx.anthropicPoolPath };
}

function age(path: string, days: number): void {
  const at = new Date(NOW - days * DAY);
  utimesSync(path, at, at);
}

let gone = 0;
function goneAuthPath(fx: Fixture): string {
  gone += 1;
  return join(fx.root, 'gone', String(gone), 'auth.json');
}

interface CopyOptions { authPath?: string; key?: string; cycle?: string; refresh?: string; entry?: unknown; days?: number }

/** A copy in exactly the shape `writePiAuthBackup` writes. Returns its path relative to by-auth. */
function copy(fx: Fixture, options: CopyOptions = {}): string {
  const authPath = options.authPath ?? goneAuthPath(fx);
  const key = options.key ?? 'anthropic';
  const entry = 'entry' in options ? options.entry : { type: 'oauth', refresh: options.refresh ?? 'refresh-a', access: randomUUID(), expires: Date.now() };
  const path = piAuthBackupPath(authPath, key, fx.root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({
    version: 1, authPath, key, cycleId: options.cycle ?? randomUUID(), filePresent: entry !== undefined, entryPresent: entry !== undefined,
    ...(entry !== undefined ? { entry } : {}),
  }, null, 2)}\n`, { mode: 0o600 });
  age(path, options.days ?? 60);
  return relative(fx.dir, path);
}

function context(fx: Fixture, out: string[], err: string[]): CommandContext {
  return {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: process.env,
    config: { ...defaultConfig(fx.root), dbPath: fx.dbPath },
    loadConfig: () => { throw new Error('not used'); },
    home: fx.root,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

interface PiAuthJson {
  dir: string;
  pruned: Array<{ path: string; key: string; bytes: number }>;
  kept: Array<{ path: string; key: string; reason: string }>;
  excluded: string[];
  failed: Array<{ path: string; reason: string }>;
}

async function prune(fx: Fixture, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await executeBackupsPrune([...args, '--json'], context(fx, out, err), NOW);
  const json = JSON.parse(out.join('\n')) as { ok: boolean; code?: string; dryRun: boolean; piAuth: PiAuthJson };
  return { code, json, out, err };
}

function reasons(json: PiAuthJson): Map<string, string> {
  return new Map(json.kept.map(({ path, reason }) => [path, reason]));
}

function exists(fx: Fixture, rel: string): boolean {
  return existsSync(join(fx.dir, rel));
}

describe('qlb backups prune: Pi auth copies', () => {
  it('prunes old duplicates of one login down to the newest copy', async () => {
    const fx = fixture();
    const copies = [70, 65, 61].map((days) => copy(fx, { refresh: 'same-login', days }));

    const { code, json } = await prune(fx);

    assert.equal(code, 0);
    assert.deepEqual(json.piAuth.pruned.map(({ path }) => path).sort(), copies.slice(0, 2).sort());
    assert.equal(reasons(json.piAuth).get(copies[2]), 'only-copy');
    assert.equal(exists(fx, copies[0]), false);
    assert.equal(exists(fx, copies[1]), false);
    assert.equal(exists(fx, copies[2]), true);
  });

  it('keeps an old copy whose login no other copy holds', async () => {
    const fx = fixture();
    const first = copy(fx, { refresh: 'login-one', days: 300 });
    const second = copy(fx, { refresh: 'login-two', days: 200 });
    const otherProvider = copy(fx, { key: 'openai-codex', refresh: 'login-one', days: 250 });

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    for (const rel of [first, second, otherProvider]) {
      assert.equal(reasons(json.piAuth).get(rel), 'only-copy', rel);
      assert.equal(exists(fx, rel), true, rel);
    }
  });

  it('treats an API key as the login and an absent entry as its own record', async () => {
    const fx = fixture();
    const keys = [90, 80].map((days) => copy(fx, { key: 'openrouter', entry: { type: 'api_key', key: 'sk-same', note: String(days) }, days }));
    const absent = [90, 80].map((days) => copy(fx, { entry: undefined, days }));

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned.map(({ path }) => path).sort(), [keys[0], absent[0]].sort());
    assert.equal(reasons(json.piAuth).get(keys[1]), 'only-copy');
    assert.equal(reasons(json.piAuth).get(absent[1]), 'only-copy');
  });

  it('keeps the last stable copy of a login even when a copy migrate rewrites also holds it', async () => {
    const fx = fixture();
    const old = copy(fx, { refresh: 'shared', days: 90 });
    const recent = copy(fx, { refresh: 'shared', days: 3 });
    const configured = copy(fx, { authPath: fx.piAuthJsonPath, refresh: 'shared', days: 300 });

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    assert.equal(reasons(json.piAuth).get(old), 'only-copy');
    assert.equal(reasons(json.piAuth).get(recent), 'recent');
    assert.equal(reasons(json.piAuth).get(configured), 'rollback-path');
    assert.equal(exists(fx, old), true);
  });

  it('keeps copies under 30 days old and copies dated in the future', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const recent = copy(fx, { refresh: 'shared', days: 29 });
    const future = copy(fx, { refresh: 'shared', days: -5 });

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    assert.equal(reasons(json.piAuth).get(recent), 'recent');
    assert.equal(reasons(json.piAuth).get(future), 'recent');
  });

  it('keeps the copies that qlb migrate rollback reads for the configured auth.json and pool file', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const auth = copy(fx, { authPath: fx.piAuthJsonPath, refresh: 'shared', days: 300 });
    const pool = copy(fx, { authPath: fx.anthropicPoolPath, key: 'anthropic', refresh: 'shared', days: 300 });

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    assert.equal(reasons(json.piAuth).get(auth), 'rollback-path');
    assert.equal(reasons(json.piAuth).get(pool), 'rollback-path');
  });

  it('keeps a copy whose cycle any qlb.db value references', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const cycle = randomUUID();
    const referenced = copy(fx, { refresh: 'shared', cycle, days: 300 });
    const db = openStoreConnection(fx.dbPath);
    try {
      db.prepare('INSERT INTO migrations (store, state, updated_at, detail_json) VALUES (?, ?, ?, ?)')
        .run('other-pool', 'MIRRORED', 1, JSON.stringify({ authBackupCycle: cycle.toUpperCase() }));
    } finally { db.close(); }

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    assert.equal(reasons(json.piAuth).get(referenced), 'journal-referenced');
  });

  it('keeps a copy whose auth file still exists, or whose auth file cannot be checked', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const livePath = join(fx.root, 'custom', 'auth.json');
    mkdirSync(dirname(livePath), { recursive: true });
    writeFileSync(livePath, '{}');
    const present = copy(fx, { authPath: livePath, refresh: 'shared', days: 300 });
    const lockedDir = join(fx.root, 'locked');
    mkdirSync(lockedDir);
    const unknown = copy(fx, { authPath: join(lockedDir, 'inner', 'auth.json'), refresh: 'shared', days: 300 });
    chmodSync(lockedDir, 0o000);

    try {
      const { json } = await prune(fx);
      assert.deepEqual(json.piAuth.pruned, []);
      assert.equal(reasons(json.piAuth).get(present), 'auth-file-present');
      assert.equal(reasons(json.piAuth).get(unknown), 'auth-file-present');
    } finally {
      chmodSync(lockedDir, 0o700);
    }
  });

  it('prunes nothing and refuses when qlb.db cannot be read', async () => {
    const fx = fixture(false);
    const copies = [70, 65].map((days) => copy(fx, { refresh: 'same-login', days }));

    const { code, json } = await prune(fx);

    assert.equal(code, 3);
    assert.equal(json.ok, false);
    assert.equal(json.code, 'references-unknown');
    for (const rel of copies) assert.equal(exists(fx, rel), true, rel);
  });

  it('deletes nothing in a dry run and lists exactly what a real run deletes', async () => {
    const fx = fixture();
    const copies = [70, 65, 61].map((days) => copy(fx, { refresh: 'same-login', days }));

    const dry = await prune(fx, '--dry-run');
    for (const rel of copies) assert.equal(exists(fx, rel), true, rel);
    const real = await prune(fx);

    assert.equal(dry.code, 0);
    assert.equal(dry.json.dryRun, true);
    assert.deepEqual(dry.json.piAuth.pruned, real.json.piAuth.pruned);
    assert.equal(real.json.piAuth.pruned.length, 2);
  });

  it('never follows a symlink and never touches a file it did not write', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const viaDir = copy(fx, { refresh: 'shared', days: 90 });
    const outsideDir = join(fx.root, 'outside-dir');
    renameSync(join(fx.dir, dirname(viaDir)), outsideDir);
    symlinkSync(outsideDir, join(fx.dir, dirname(viaDir)));
    const viaFile = copy(fx, { refresh: 'shared', days: 90 });
    const target = join(fx.root, 'target.json');
    renameSync(join(fx.dir, viaFile), target);
    symlinkSync(target, join(fx.dir, viaFile));
    const strangers = [join(dirname(copy(fx, { refresh: 'x', days: 90 })), 'notes.txt'), join('not-a-hash', 'anthropic.json')];
    for (const rel of strangers) {
      mkdirSync(dirname(join(fx.dir, rel)), { recursive: true });
      writeFileSync(join(fx.dir, rel), 'x');
      age(join(fx.dir, rel), 90);
    }

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned, []);
    assert.equal(existsSync(join(outsideDir, basename(viaDir))), true);
    assert.equal(existsSync(target), true);
    assert.equal(lstatSync(join(fx.dir, viaFile)).isSymbolicLink(), true);
    for (const rel of strangers) assert.equal(exists(fx, rel), true, rel);
    assert.deepEqual([...json.piAuth.excluded].sort(), [dirname(viaDir), viaFile, strangers[0], 'not-a-hash'].sort());
  });

  it('refuses when by-auth is a symlink', async () => {
    const fx = fixture();
    const elsewhere = join(fx.root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(dirname(fx.dir), { recursive: true });
    symlinkSync(elsewhere, fx.dir);

    const { code, json } = await prune(fx);

    assert.equal(code, 3);
    assert.equal(json.code, 'pi-auth-dir-not-directory');
  });

  it('excludes copies it cannot prove QLB wrote: bad JSON, unknown cycle, moved file, unreadable', async () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const badJson = copy(fx, { refresh: 'shared', days: 90 });
    writeFileSync(join(fx.dir, badJson), '{');
    age(join(fx.dir, badJson), 90);
    const oddCycle = copy(fx, { refresh: 'shared', cycle: 'legacy', days: 90 });
    const original = copy(fx, { refresh: 'shared', days: 90 });
    const moved = join(dirname(original), 'openai-codex.json');
    writeFileSync(join(fx.dir, moved), readFileSync(join(fx.dir, original)));
    age(join(fx.dir, moved), 90);
    rmSync(join(fx.dir, original));
    const unreadable = copy(fx, { refresh: 'shared', days: 90 });
    chmodSync(join(fx.dir, unreadable), 0o000);

    try {
      const { json } = await prune(fx);
      assert.deepEqual(json.piAuth.pruned, []);
      assert.deepEqual([...json.piAuth.excluded].sort(), [badJson, oddCycle, moved, unreadable].sort());
    } finally {
      chmodSync(join(fx.dir, unreadable), 0o600);
    }
  });

  it('recognises the copies writePiAuthBackup writes', async () => {
    const fx = fixture();
    const authPath = goneAuthPath(fx);
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'oauth', refresh: 'shared', access: 'a', expires: 1 } }));
    const previous = process.env.QLB_HOME;
    process.env.QLB_HOME = fx.root;
    try { writePiAuthBackup(authPath, 'anthropic', randomUUID()); } finally { process.env.QLB_HOME = previous; }
    rmSync(dirname(authPath), { recursive: true });
    const written = relative(fx.dir, piAuthBackupPath(authPath, 'anthropic', fx.root));
    age(join(fx.dir, written), 90);
    copy(fx, { refresh: 'shared', days: 60 });

    const { json } = await prune(fx);

    assert.deepEqual(json.piAuth.pruned.map(({ path }) => path), [written]);
  });

  it('does not delete a copy that changed after it was planned', () => {
    const fx = fixture();
    copy(fx, { refresh: 'shared', days: 60 });
    const old = copy(fx, { refresh: 'shared', days: 90 });
    const plan = planPiAuthPrune(scope(fx), NOW);
    assert.equal(plan.state, 'ready');
    if (plan.state !== 'ready') return;
    writeFileSync(join(fx.dir, old), readFileSync(join(fx.dir, old), 'utf8').replace('shared', 'rotated'));

    const result = applyPiAuthPrune(plan);

    assert.deepEqual(result.pruned, []);
    assert.equal(result.failed.length, 1);
    assert.equal(exists(fx, old), true);
  });
});

describe('doctor fs:backups counts Pi auth copies prune would remove', () => {
  it('names the Pi auth files and bytes', () => {
    const fx = fixture();
    [70, 65, 61].map((days) => copy(fx, { refresh: 'same-login', days }));

    const row = backupsCheck(scope(fx), NOW);

    assert.equal(row.level, 'PASS');
    assert.match(row.message, /qlb backups prune would remove 2 files \(\d+ B\)/);
  });

  it('reports, without failing, when the Pi auth copies cannot be planned', () => {
    const fx = fixture();
    mkdirSync(dirname(fx.dir), { recursive: true });
    mkdirSync(join(fx.root, 'elsewhere'));
    symlinkSync(join(fx.root, 'elsewhere'), fx.dir);

    const row = backupsCheck(scope(fx), NOW);

    assert.equal(row.level, 'INFO');
    assert.match(row.message, /pi-auth-dir-not-directory/);
  });
});
