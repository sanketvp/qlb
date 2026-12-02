import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { anthropicModelScope, runAuto } from '../src/auto';
import { anthropicTick } from '../src/auto/anthropic';
import type { AutoswitchDecision } from '../src/autoswitch';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { defaultConfig } from '../src/config';
import { MockKeychain } from '../src/keychain';
import { beginCutover, transition } from '../src/lifecycle';
import { openStore, openStoreConnection, type Store } from '../src/store';

const NOW = 1_700_000_000_000;

interface ParityCase {
  name: string;
  seed(store: Store, dbPath: string): void;
  expected: AutoswitchDecision;
}

const proactiveSwitch: AutoswitchDecision = {
  kind: 'switch', targetId: 'next', reason: 'proactive', unhealthyTicks: 0, parkedUntilMs: undefined,
  leftHeadroom: 5, leftRecoveryAtMs: null, leftTrigger: 'proactive',
};

function execute(dbPath: string, sql: string): void {
  const db = openStoreConnection(dbPath);
  try { db.exec(sql); } finally { db.close(); }
}

function spend(dbPath: string, accountId: string, slotToken: string, spentToken: string): void {
  const lineage = (token: string): string => `sha256:${createHash('sha256').update(token).digest('hex')}`;
  execute(dbPath, `UPDATE claude_slots SET fingerprint = '${lineage(slotToken)}' WHERE account_id = '${accountId}'`);
  const repository = SqliteClaudeSlotRepository.open(dbPath);
  try { repository.beginSpend(accountId, { fp: lineage(spentToken), at: NOW }); } finally { repository.close(); }
}

function activePolledOkAnHourAgo(store: Store, dbPath: string): void {
  store.setConfig('autoswitch.unhealthyTicks', '1');
  execute(dbPath, `UPDATE snapshots SET fetched_at = ${NOW - 3_600_000} WHERE account_id = 'active'`);
  execute(dbPath, `INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status, consecutive_failures)
    VALUES ('anthropic', 'active', ${NOW / 1000 - 3600}, 'ok', 0)`);
}

const failover: AutoswitchDecision = {
  kind: 'switch', targetId: 'next', reason: 'failover', unhealthyTicks: 1, parkedUntilMs: undefined,
  leftHeadroom: null, leftRecoveryAtMs: null, leftTrigger: 'failover',
};

function commitSwitch(store: Store, committedAt: number): void {
  store.recordSwitch({
    ts: committedAt, provider: 'anthropic', fromAccount: 'next', toAccount: 'active', trigger: 'proactive', outcome: 'ok', committedAt,
  });
}

const CASES: ParityCase[] = [
  { name: 'switches over the default line', seed: () => {}, expected: proactiveSwitch },
  {
    name: 'honours the cooldown of two decisions committed in the same second',
    seed: (store) => { commitSwitch(store, NOW - 60_000); commitSwitch(store, NOW - 60_000); },
    expected: { kind: 'stay', reason: 'cooldown', unhealthyTicks: 0 },
  },
  {
    name: 'reads the newest commit, not the newest row',
    seed: (store) => { commitSwitch(store, NOW - 60_000); commitSwitch(store, NOW - 600_000); },
    expected: { kind: 'stay', reason: 'cooldown', unhealthyTicks: 0 },
  },
  {
    name: 'honours a configured threshold',
    seed: (store) => { store.setConfig('autoswitch.threshold', '97'); },
    expected: { kind: 'stay', reason: 'below-threshold', unhealthyTicks: 0 },
  },
  {
    name: 'falls back to the default for an unreadable cooldown',
    seed: (store) => { store.setConfig('autoswitch.cooldownSeconds', 'soon'); commitSwitch(store, NOW - 299_000); },
    expected: { kind: 'stay', reason: 'cooldown', unhealthyTicks: 0 },
  },
  {
    name: 'ignores a dead slot',
    seed: (_store, dbPath) => { execute(dbPath, "UPDATE claude_slots SET dead = 1 WHERE account_id = 'next'"); },
    expected: { kind: 'stay', reason: 'no-candidates', unhealthyTicks: 0 },
  },
  {
    name: 'does not switch to an account whose refresh token was sent with no known answer',
    seed: (_store, dbPath) => { spend(dbPath, 'next', 'lineage-next', 'lineage-next'); },
    expected: { kind: 'stay', reason: 'no-comparison', unhealthyTicks: 0 },
  },
  {
    name: 'switches to an account whose unanswered send was an older token',
    seed: (_store, dbPath) => { spend(dbPath, 'next', 'lineage-next', 'lineage-older'); },
    expected: proactiveSwitch,
  },
  {
    name: 'does not switch to an account whose spend record is unreadable',
    seed: (store) => { store.setConfig('claude.spend.next', '{'); },
    expected: { kind: 'stay', reason: 'no-comparison', unhealthyTicks: 0 },
  },
  {
    name: 'does not switch to an account whose spend record is NULL',
    seed: (_store, dbPath) => { execute(dbPath, "INSERT INTO config (key, value) VALUES ('claude.spend.next', NULL)"); },
    expected: { kind: 'stay', reason: 'no-comparison', unhealthyTicks: 0 },
  },
  {
    name: 'treats an hour-old ok active poll as a measurement gap',
    seed: activePolledOkAnHourAgo,
    expected: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 },
  },
  {
    name: 'fails over from a held active account whose last poll was ok an hour ago',
    seed: (store, dbPath) => { activePolledOkAnHourAgo(store, dbPath); spend(dbPath, 'active', 'lineage-active', 'lineage-active'); },
    expected: failover,
  },
  {
    name: 'fails over from an active account whose spend record is unreadable',
    seed: (store, dbPath) => { activePolledOkAnHourAgo(store, dbPath); store.setConfig('claude.spend.active', '{'); },
    expected: failover,
  },
  {
    name: 'fails over from a held active account whose last poll failed',
    seed: (store, dbPath) => {
      store.setConfig('autoswitch.unhealthyTicks', '1');
      execute(dbPath, `INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status, consecutive_failures)
        VALUES ('anthropic', 'active', ${NOW / 1000 + 1}, 'http-500', 1)`);
      spend(dbPath, 'active', 'lineage-active', 'lineage-active');
    },
    expected: failover,
  },
  {
    name: 'fails over from a held active account whose access token expired, without waiting for Claude Code to renew it',
    seed: (store, dbPath) => {
      store.setConfig('autoswitch.unhealthyTicks', '1');
      execute(dbPath, `INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status, consecutive_failures)
        VALUES ('anthropic', 'active', ${NOW / 1000}, 'token-expired', 1)`);
      spend(dbPath, 'active', 'lineage-active', 'lineage-active');
    },
    expected: failover,
  },
  {
    name: 'treats a failed active poll as a measurement gap',
    seed: (_store, dbPath) => {
      execute(dbPath, `INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status, consecutive_failures)
        VALUES ('anthropic', 'active', ${NOW / 1000 + 1}, 'http-500', 1)`);
    },
    expected: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 },
  },
  {
    name: 'does not trust a candidate reading whose stored reset is not a number',
    seed: (_store, dbPath) => { execute(dbPath, "UPDATE snapshots SET reset_at = 'soon' WHERE account_id = 'next'"); },
    expected: { kind: 'stay', reason: 'no-comparison', unhealthyTicks: 0 },
  },
];

describe('qlb auto --dry-run parity with the live decision', () => {
  for (const { name, seed, expected } of CASES) {
    it(name, async () => {
      const root = mkdtempSync(join(tmpdir(), 'qlb-auto-parity-'));
      const home = join(root, 'home');
      const config = defaultConfig(home);
      try {
        const store = openStore(config.dbPath);
        const repository = SqliteClaudeSlotRepository.open(config.dbPath);
        let live: AutoswitchDecision;
        try {
          beginCutover(store, 1);
          assert.equal(transition(store, 'cutover', 2).ok, true);
          for (const [index, accountId] of ['active', 'next'].entries()) {
            repository.createSlot({ accountId, slotNum: index + 1, configJson: '{}', fingerprint: null, prevFingerprint: null, addedAt: NOW });
            store.upsertSnapshot(accountId, '5h', {
              usedPct: accountId === 'active' ? 95 : 10, fetchedAt: NOW, source: 'provider-poll', confidence: 'authoritative',
            });
          }
          store.setActiveLogin('anthropic', 'active', 'fixture', NOW);
          seed(store, config.dbPath);
          const slots = new ClaudeSlots({ backend: new MockKeychain(), repository, stashDir: join(root, 'unclaimed') });
          live = (await anthropicTick({ store, slots, now: () => NOW, models: anthropicModelScope(store), dryRun: true })).decision;
        } finally {
          repository.close();
          store.close();
        }
        const dry = await runAuto({ once: true, dryRun: true }, {
          config, home, env: { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home }, now: () => NOW, log: () => {},
        });
        assert.deepEqual(live, expected);
        assert.deepEqual(dry.decisions, [live]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
