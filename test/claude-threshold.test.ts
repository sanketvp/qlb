import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { anthropicModelScope } from '../src/auto';
import { anthropicTick } from '../src/auto/anthropic';
import type { AutoswitchDecision } from '../src/autoswitch';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { runClaudeThresholdCommand } from '../src/commands/claude-threshold';
import { MockKeychain } from '../src/keychain';
import { beginCutover, transition } from '../src/lifecycle';
import { openStore, openStoreConnection } from '../src/store';
import type { CommandContext } from '../src/registry';

const NOW = 1_700_000_000_000;

let root: string;
let dbPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qlb-threshold-'));
  dbPath = join(root, 'qlb.db');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(options: { activeWeekly: number; cutover?: boolean; config?: Record<string, string> }): void {
  const store = openStore(dbPath);
  const repository = SqliteClaudeSlotRepository.open(dbPath);
  try {
    if (options.cutover !== false) {
      beginCutover(store, 1);
      assert.equal(transition(store, 'cutover', 2).ok, true);
    }
    for (const [index, accountId] of ['active', 'next'].entries()) {
      repository.createSlot({ accountId, slotNum: index + 1, configJson: '{}', fingerprint: null, prevFingerprint: null, addedAt: NOW });
      const weekly = accountId === 'active' ? options.activeWeekly : 10;
      store.upsertSnapshot(accountId, '5h', { usedPct: 10, fetchedAt: NOW, source: 'provider-poll', confidence: 'authoritative' });
      store.upsertSnapshot(accountId, '7d', { usedPct: weekly, fetchedAt: NOW, source: 'provider-poll', confidence: 'authoritative' });
    }
    store.setActiveLogin('anthropic', 'active', 'fixture', NOW);
    for (const [key, value] of Object.entries(options.config ?? {})) store.setConfig(key, value);
  } finally {
    repository.close();
    store.close();
  }
}

async function decide(): Promise<AutoswitchDecision> {
  const store = openStore(dbPath);
  const repository = SqliteClaudeSlotRepository.open(dbPath);
  try {
    const slots = new ClaudeSlots({ backend: new MockKeychain(), repository, stashDir: join(root, 'unclaimed') });
    return (await anthropicTick({ store, slots, now: () => NOW, models: anthropicModelScope(store), dryRun: true })).decision;
  } finally {
    repository.close();
    store.close();
  }
}

async function qlb(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    env: { QLB_TEST_MODE: '1', QLB_HOME: root },
    config: { dbPath },
    knownSecrets: () => [],
  } as unknown as CommandContext;
  const code = await runClaudeThresholdCommand(args, ctx);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function storedThresholds(): unknown {
  const db = openStoreConnection(dbPath, true);
  try {
    return {
      config: db.prepare("SELECT key, value FROM config WHERE key LIKE 'autoswitch.%' ORDER BY key").all(),
      slots: db.prepare('SELECT account_id, threshold FROM claude_slots ORDER BY account_id').all(),
    };
  } finally {
    db.close();
  }
}

/** Every file under the store's folder, with its mode and bytes. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const path = join(dir, name);
    const stat = statSync(path);
    const digest = stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'dir';
    return `${name} ${(stat.mode & 0o777).toString(8)} ${digest}`;
  });
}

function assertSwitch(decision: AutoswitchDecision): void {
  assert.equal(decision.kind, 'switch', JSON.stringify(decision));
  if (decision.kind === 'switch') {
    assert.equal(decision.targetId, 'next');
    assert.equal(decision.reason, 'proactive');
  }
}

function assertBelow(decision: AutoswitchDecision): void {
  assert.deepEqual(decision, { kind: 'stay', reason: 'below-threshold', unhealthyTicks: 0 });
}

describe('qlb claude threshold: the switch line the auto tick uses', () => {
  it('switches at 7d=81% once the default line is set to 80', async () => {
    seed({ activeWeekly: 81 });
    assertBelow(await decide());
    const set = await qlb('--default', '80');
    assert.equal(set.code, 0, set.err);
    assertSwitch(await decide());
  });

  it('holds the 80% line exactly: 79.9 stays and 80 switches', async () => {
    seed({ activeWeekly: 79.9 });
    assert.equal((await qlb('--default', '80')).code, 0);
    assertBelow(await decide());
    rmSync(root, { recursive: true, force: true });
    root = mkdtempSync(join(tmpdir(), 'qlb-threshold-'));
    dbPath = join(root, 'qlb.db');
    seed({ activeWeekly: 80 });
    assert.equal((await qlb('--default', '80')).code, 0);
    assertSwitch(await decide());
  });

  it('sets and clears a per-account line by slot number or account id', async () => {
    seed({ activeWeekly: 81 });
    assert.equal((await qlb('1', '80')).code, 0);
    assertSwitch(await decide());
    assert.equal((await qlb('active', '--clear')).code, 0);
    assertBelow(await decide());
  });

  it('shows and moves an imported weekly line that the default does not move', async () => {
    seed({ activeWeekly: 81, config: { 'autoswitch.weeklyThreshold': '90' } });
    assert.equal((await qlb('--default', '80')).code, 0);
    assertBelow(await decide());
    const shown = await qlb();
    assert.equal(shown.code, 0);
    assert.match(shown.out, /weekly\s+90\b/);
    assert.equal((await qlb('--weekly', '80')).code, 0);
    assertSwitch(await decide());
    assert.equal((await qlb('--weekly', '--clear')).code, 0);
    assertSwitch(await decide());
    assert.equal((await qlb('--default', '--clear')).code, 0);
    assertBelow(await decide());
  });

  it('shows the default, weekly and per-account effective lines', async () => {
    seed({ activeWeekly: 10 });
    assert.equal((await qlb('--default', '85')).code, 0);
    assert.equal((await qlb('2', '75.5')).code, 0);
    const shown = await qlb();
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.out, /default\s+85\b/);
    assert.match(shown.out, /weekly\s+same as 5h/);
    assert.match(shown.out, /slot 1\s+active\s+5h 85\s+weekly 85\s+default/);
    assert.match(shown.out, /slot 2\s+next\s+5h 75\.5\s+weekly 75\.5\s+override/);
  });

  it('shows the defaults without creating a missing database', async () => {
    const shown = await qlb();
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.out, /default\s+90\b/);
    assert.equal(existsSync(dbPath), false);
  });
});

describe('qlb claude threshold: refusals write nothing', () => {
  for (const value of ['49.9', '100', '99.95', '80%', '1e2', 'NaN', 'Infinity', '', ' 80', '-80', '0x50', '80.']) {
    it(`refuses ${JSON.stringify(value)} for every target`, async () => {
      seed({ activeWeekly: 81 });
      const before = storedThresholds();
      for (const target of ['--default', '--weekly', '1']) {
        const result = await qlb(target, value);
        assert.equal(result.code, 2, `${target} ${value}`);
      }
      assert.deepEqual(storedThresholds(), before);
    });
  }

  it('accepts both ends of the range', async () => {
    seed({ activeWeekly: 81 });
    assert.equal((await qlb('--default', '50')).code, 0);
    assert.equal((await qlb('--default', '99.9')).code, 0);
  });

  it('refuses malformed argument lists', async () => {
    seed({ activeWeekly: 81 });
    const before = storedThresholds();
    for (const args of [['--default'], ['1'], ['--default', '80', 'extra'], ['--nope', '80'], ['--default', '--weekly']]) {
      assert.equal((await qlb(...args)).code, 2, args.join(' '));
    }
    assert.deepEqual(storedThresholds(), before);
  });

  it('refuses a write outside the Claude cutover phases', async () => {
    seed({ activeWeekly: 81, cutover: false });
    const before = storedThresholds();
    const result = await qlb('--default', '80');
    assert.equal(result.code, 3);
    assert.match(result.err, /refused: phase=pre-cutover/);
    assert.deepEqual(storedThresholds(), before);
  });

  it('refuses a write without creating a missing database', async () => {
    for (const args of [['--default', '80'], ['--weekly', '--clear'], ['nobody', '80']]) {
      const result = await qlb(...args);
      assert.equal(result.code, 3, args.join(' '));
      assert.match(result.err, /refused: no-store/);
    }
    assert.deepEqual(readdirSync(root), []);
  });

  it('refuses an unknown or archived account', async () => {
    seed({ activeWeekly: 81 });
    const db = openStoreConnection(dbPath);
    try { db.exec("UPDATE claude_slots SET archived_at = 1 WHERE account_id = 'next'"); } finally { db.close(); }
    const before = storedThresholds();
    for (const target of ['nobody', '9', 'next', '2']) {
      const result = await qlb(target, '80');
      assert.equal(result.code, 3, target);
      assert.match(result.err, /unknown Claude account/);
    }
    assert.deepEqual(storedThresholds(), before);
  });

  describe('a refused or invalid write leaves the store byte-identical', () => {
    const refusals: Array<{ args: string[]; code: number; err: RegExp }> = [
      { args: ['--default', '80'], code: 3, err: /refused: phase=pre-cutover/ },
      { args: ['--weekly', '--clear'], code: 3, err: /refused: phase=pre-cutover/ },
      { args: ['--default', '49'], code: 2, err: /from 50 to 99\.9/ },
    ];

    it('on a v1-schema store: no migration, no backup, no chmod', async () => {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE accounts (id TEXT PRIMARY KEY); CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); PRAGMA user_version = 1');
      db.close();
      chmodSync(dbPath, 0o644);
      const before = filesUnder(root);
      for (const args of [['--default', '80'], ['--weekly', '--clear'], ['1', '80']]) {
        const result = await qlb(...args);
        assert.equal(result.code, 3, args.join(' '));
        assert.match(result.err, /refused: schema-migration-required/);
      }
      assert.equal((await qlb('--default', '49')).code, 2);
      assert.deepEqual(filesUnder(root), before);
    });

    for (const journal of ['wal', 'delete']) {
      it(`on a current-schema ${journal}-journal store with mode 644`, async () => {
        seed({ activeWeekly: 81, cutover: false });
        const db = new DatabaseSync(dbPath);
        db.exec(`PRAGMA journal_mode = ${journal}`);
        db.close();
        chmodSync(dbPath, 0o644);
        const before = filesUnder(root);
        for (const { args, code, err } of refusals) {
          const result = await qlb(...args);
          assert.equal(result.code, code, args.join(' '));
          assert.match(result.err, err);
        }
        assert.deepEqual(filesUnder(root), before);
      });

      it(`for an unknown account on a cutover ${journal}-journal store with mode 644`, async () => {
        seed({ activeWeekly: 81 });
        const db = new DatabaseSync(dbPath);
        db.exec(`PRAGMA journal_mode = ${journal}`);
        db.close();
        chmodSync(dbPath, 0o644);
        const before = filesUnder(root);
        const result = await qlb('nobody', '80');
        assert.equal(result.code, 3);
        assert.match(result.err, /refused: unknown Claude account nobody/);
        assert.deepEqual(filesUnder(root), before);
      });
    }
  });
});
