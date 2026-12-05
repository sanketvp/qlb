import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { PiSignals, ProviderSignal } from '../src/commands/pi-signals';
import { openStore } from '../src/store';

const CLI = join(__dirname, '..', 'src', 'cli.js');
const SERVED = 1_764_900_000_000;
const FINGERPRINT = 'sha256:5f1d2c3b4a59687766554433221100ffeeddccbbaa99887766554433221100aa';
const TOKEN = 'xai-live-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

let root: string;
let defaultDb: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qlb-pi-signals-'));
  mkdirSync(join(root, '.qlb'), { mode: 0o700 });
  mkdirSync(join(root, 'plugins'));
  defaultDb = join(root, '.qlb', 'qlb.db');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root,
    QLB_PLUGINS_DIR: join(root, 'plugins'), QLB_CONFIG_PATH: join(root, 'config.json'),
    QLB_PI_AUTH_JSON_PATH: join(root, 'missing-auth.json'),
    ...extra,
  };
}

function qlb(args: string[], extra: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    encoding: 'utf8', env: env(extra), timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function json(args: string[], extra: NodeJS.ProcessEnv = {}): PiSignals {
  const result = qlb([...args, '--json'], extra);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as PiSignals;
}

function seed(dbPath: string, config: Record<string, string>, health: Array<[number, string]> = []): void {
  const store = openStore(dbPath);
  store.close();
  const db = new DatabaseSync(dbPath);
  try {
    const write = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries(config)) write.run(key, value);
    const log = db.prepare("INSERT INTO health_log (ts, phase, overall, failing_json, dead_slots_json) VALUES (?, 'cutover', ?, '[]', '[]')");
    for (const [ts, overall] of health) log.run(ts, overall);
  } finally {
    db.close();
  }
}

function provider(report: PiSignals, name: string): ProviderSignal {
  const row = report.providers.find((entry) => entry.provider === name);
  assert.ok(row, `no ${name} row`);
  return row;
}

function fileState(dbPath: string): { bytes: string; mode: string } {
  return {
    bytes: createHash('sha256').update(readFileSync(dbPath)).digest('hex'),
    mode: (statSync(dbPath).mode & 0o777).toString(8),
  };
}

const NON_SIDECAR = (name: string) => !/-(wal|shm)$/.test(name);

describe('qlb pi signals (SAN-324)', () => {
  describe('reads the database every QLB command resolves', () => {
    let configured: string;
    beforeEach(() => {
      configured = join(root, 'elsewhere', 'qlb.db');
      mkdirSync(join(root, 'elsewhere'));
      seed(defaultDb, { 'pi.xai.lastServedAt': '100' });
      seed(configured, { 'pi.xai.lastServedAt': String(SERVED) });
    });

    it('QLB_DB_PATH', () => {
      assert.equal(provider(json(['pi', 'signals'], { QLB_DB_PATH: configured }), 'xai').lastServedAt, SERVED);
    });

    it('--db-path', () => {
      assert.equal(provider(json(['pi', 'signals', '--db-path', configured]), 'xai').lastServedAt, SERVED);
    });

    it('dbPath in the config file', () => {
      writeFileSync(join(root, 'config.json'), JSON.stringify({ dbPath: configured }));
      const report = json(['pi', 'signals']);
      assert.equal(report.dbPath, configured);
      assert.equal(provider(report, 'xai').lastServedAt, SERVED);
    });

    it('the default when nothing is configured', () => {
      assert.equal(provider(json(['pi', 'signals']), 'xai').lastServedAt, 100);
    });
  });

  describe('never creates, migrates, chmods or changes the journal mode of the database', () => {
    it('refuses a missing database and creates nothing', () => {
      const before = readdirSync(root, { recursive: true, encoding: 'utf8' }).sort();
      for (const args of [['pi', 'signals'], ['pi', 'signals', '--json']]) {
        const result = qlb(args);
        assert.equal(result.status, 3, result.stderr);
        assert.match(result.stdout + result.stderr, /no-store/);
      }
      assert.equal(existsSync(defaultDb), false);
      assert.deepEqual(readdirSync(root, { recursive: true, encoding: 'utf8' }).sort(), before);
    });

    it('refuses an old-schema store without migrating it', () => {
      const db = new DatabaseSync(defaultDb);
      db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); PRAGMA user_version = 1');
      db.close();
      chmodSync(defaultDb, 0o644);
      const before = fileState(defaultDb);
      const result = qlb(['pi', 'signals']);
      assert.equal(result.status, 3);
      assert.match(result.stderr, /schema-migration-required/);
      assert.deepEqual(fileState(defaultDb), before);
      assert.deepEqual(readdirSync(join(root, '.qlb')).filter(NON_SIDECAR), ['qlb.db'], 'no backup is written');
    });

    for (const journal of ['delete', 'wal']) {
      it(`leaves a current ${journal}-journal store with mode 644 byte-identical`, () => {
        seed(defaultDb, { 'pi.xai.lastServedAt': String(SERVED) }, [[SERVED, 'PASS']]);
        const db = new DatabaseSync(defaultDb);
        db.exec(`PRAGMA journal_mode = ${journal}`);
        db.close();
        chmodSync(defaultDb, 0o644);
        const before = fileState(defaultDb);
        const entries = readdirSync(join(root, '.qlb'));
        assert.equal(qlb(['pi', 'signals']).status, 0);
        assert.equal(qlb(['pi', 'signals', '--json']).status, 0);
        assert.deepEqual(fileState(defaultDb), before);
        const after = readdirSync(join(root, '.qlb'));
        assert.deepEqual(after.filter(NON_SIDECAR), entries.filter(NON_SIDECAR));
        if (journal === 'delete') assert.deepEqual(after, entries, 'a rollback-journal store gains no sidecar');
        const check = new DatabaseSync(defaultDb, { readOnly: true });
        try {
          assert.equal((check.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, journal);
        } finally {
          check.close();
        }
      });
    }
  });

  describe('--since', () => {
    beforeEach(() => {
      seed(defaultDb, {
        'pi.xai.lastServedAt': String(SERVED),
        'pi.xai.lastServedFingerprint': FINGERPRINT,
        'pi.kimi-coding.lastServedAt': 'not-a-time',
      }, [[SERVED - 1, 'PASS'], [SERVED, 'WARN'], [SERVED + 1, 'FAIL'], [SERVED + 2, 'PASS']]);
    });

    it('a serve counts only strictly after --since, as the runbook\'s "> T1" did', () => {
      assert.equal(provider(json(['pi', 'signals', '--since', String(SERVED - 1)]), 'xai').servedAfterSince, true);
      assert.equal(provider(json(['pi', 'signals', '--since', String(SERVED)]), 'xai').servedAfterSince, false);
      assert.equal(provider(json(['pi', 'signals', '--since', String(SERVED + 1)]), 'xai').servedAfterSince, false);
    });

    it('accepts an ISO time with a zone', () => {
      const iso = new Date(SERVED - 1).toISOString();
      const report = json(['pi', 'signals', '--since', iso]);
      assert.equal(report.since, SERVED - 1);
      assert.equal(provider(report, 'xai').servedAfterSince, true);
    });

    it('a never-served provider is not after; a malformed value or a missing --since is unknown', () => {
      const report = json(['pi', 'signals', '--since', '0']);
      assert.equal(provider(report, 'openrouter').servedAfterSince, false);
      assert.equal(provider(report, 'openrouter').lastServedAt, null);
      assert.equal(provider(report, 'kimi-coding').servedAfterSince, null);
      assert.equal(provider(report, 'kimi-coding').lastServedAtValid, false);
      assert.equal(provider(json(['pi', 'signals']), 'xai').servedAfterSince, null);
    });

    it('counts health_log rows strictly after --since, by overall', () => {
      assert.deepEqual(json(['pi', 'signals', '--since', String(SERVED)]).healthLog, { count: 2, PASS: 1, WARN: 0, FAIL: 1, other: 0 });
      assert.deepEqual(json(['pi', 'signals']).healthLog, { count: 4, PASS: 2, WARN: 1, FAIL: 1, other: 0 });
    });

    it('--provider limits the rows to one provider', () => {
      const report = json(['pi', 'signals', '--provider', 'xai', '--since', String(SERVED - 1)]);
      assert.deepEqual(report.providers.map((row) => row.provider), ['xai']);
    });

    it('prints a text view', () => {
      const result = qlb(['pi', 'signals', '--provider', 'xai', '--since', String(SERVED - 1)]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^xai: served 2025-12-05T02:00:00\.000Z \(1764900000000\), after --since: yes, fingerprint: present$/m);
      assert.match(result.stdout, /^health_log after --since: 3 \(PASS 1, WARN 1, FAIL 1, other 0\)$/m);
    });
  });

  it('treats a stored time past the last printable date as malformed in both views', () => {
    seed(defaultDb, { 'pi.xai.lastServedAt': '8640000000000001' });
    const result = qlb(['pi', 'signals', '--provider', 'xai', '--since', '0']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^xai: served value malformed, after --since: unknown, fingerprint: absent$/m);
    const row = provider(json(['pi', 'signals', '--since', '0']), 'xai');
    assert.equal(row.lastServedAtValid, false);
    assert.equal(row.servedAfterSince, null);
  });

  it('never prints a fingerprint, a token or a raw stored value', () => {
    seed(defaultDb, {
      'pi.xai.lastServedAt': String(SERVED),
      'pi.xai.lastServedFingerprint': FINGERPRINT,
      'pi.kimi-coding.lastServedAt': TOKEN,
      'pi.kimi-coding.lastServedFingerprint': TOKEN,
      'pi.anthropic.lastServedAccountId': TOKEN,
    });
    for (const args of [['pi', 'signals'], ['pi', 'signals', '--json'], ['pi', 'signals', '--since', '0'], ['pi', 'signals', '--since', '0', '--json']]) {
      const result = qlb(args);
      assert.equal(result.status, 0, result.stderr);
      const output = result.stdout + result.stderr;
      for (const secret of [FINGERPRINT, FINGERPRINT.slice(7, 23), TOKEN, TOKEN.slice(0, 16)]) {
        assert.equal(output.includes(secret), false, `${args.join(' ')} leaked ${secret.slice(0, 6)}`);
      }
    }
    const report = json(['pi', 'signals']);
    assert.equal(provider(report, 'xai').fingerprint, 'present');
    assert.equal(provider(report, 'kimi-coding').fingerprint, 'present');
    assert.equal(provider(report, 'openrouter').fingerprint, 'absent');
  });

  it('rejects bad arguments with exit 2 and touches nothing', () => {
    for (const args of [
      ['--bogus'], ['--provider'], ['--provider', 'nope'], ['--since'], ['--since', '12abc'], ['--since', '2026-12-05T10:00:00'],
      ['--since', '-5'], ['--since', '8640000000000001'], ['--since', '2026-02-30T10:00:00Z'], ['--since', '2026-12-05T24:00:00Z'],
      ['--since', '2026-12-05T10:60:00Z'], ['--json', '--json'], ['--provider', 'xai', '--provider', 'xai'], ['extra'],
    ]) {
      const result = qlb(['pi', 'signals', ...args]);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
      assert.match(result.stderr, /usage: qlb pi signals/);
    }
    assert.equal(existsSync(defaultDb), false);
  });
});
