import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { anthropicTick } from '../src/auto/anthropic';
import { claudePaths } from '../src/cc-paths';
import type { ClaudeSlots } from '../src/cc-slots';
import { switchClaude } from '../src/cc-switch';
import { claudeKeychainAheadCheck } from '../src/checks/claude-keychain-ahead';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore, type Store } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const ACTIVE = 'keychain-ahead-a';
const TARGET = 'keychain-ahead-b';
const TARGET_ITEM = [qlbKeychainService('anthropic', TARGET), QLB_KEYCHAIN_ACCOUNT] as const;
const STORED = credential(TARGET, { expiresAt: NOW + 7 * 60_000 });
const AHEAD = credential(TARGET, { accessToken: 'access-crash-successor', refreshToken: 'refresh-crash-successor', expiresAt: NOW + 7 * 60_000 });

interface Pair {
  dbPath: string;
  store: Store;
  slots: ClaudeSlots;
  posts: () => number;
  switchToTarget: () => Promise<{ outcome: string; reason: string | undefined }>;
  autoTarget: () => Promise<string | null>;
}

/** A at 100% and active, B at 0%: auto targets B unless something excludes it. Anthropic rejects every refresh token. */
async function withPair<T>(run: (pair: Pair) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'qlb-keychain-ahead-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const posted: string[] = [];
  const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchFn = async (url: string, init: { body?: string }) => {
    if (!new URL(url).pathname.endsWith('/oauth/token')) return reply(500, {});
    posted.push((JSON.parse(init.body ?? '{}') as { refresh_token?: string }).refresh_token ?? '');
    return reply(400, { error: 'invalid_grant' });
  };
  let attempt = 0;
  const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => `attempt-${++attempt}` }, context, store, () => {});
  const { slots } = resources.deps;
  const login = credential(ACTIVE, { expiresAt: NOW + 2 * 60 * 60_000 });
  try {
    for (const [accountId, blob] of [[ACTIVE, login], [TARGET, STORED]] as const) {
      const oauthAccount = { accountUuid: accountId, emailAddress: `${accountId}@example.test`, organizationUuid: `org-${accountId}` };
      await slots.createSlot({ accountId, credential: blob, email: oauthAccount.emailAddress, orgUuid: oauthAccount.organizationUuid, configJson: JSON.stringify({ oauthAccount }), source: 'fixture' });
      if (accountId === ACTIVE) {
        mkdirSync(paths.configHome, { recursive: true });
        writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount }));
      }
      store.upsertSnapshot(accountId, '5h', { usedPct: accountId === ACTIVE ? 100 : 0, fetchedAt: NOW, source: 'provider-poll', confidence: 'authoritative' });
    }
    store.setActiveLogin('anthropic', ACTIVE, 'fixture', NOW);
    await platformKeychain.set(...liveItem, login);
    return await run({
      dbPath, store, slots,
      posts: () => posted.length,
      switchToTarget: async () => {
        const result = await switchClaude({ ...resources.deps, afterSwitch: undefined }, { to: TARGET, trigger: 'manual' });
        return { outcome: result.outcome, reason: result.reason };
      },
      autoTarget: async () => {
        const { decision } = await anthropicTick({ store, slots, now: () => NOW, dryRun: true });
        return decision.kind === 'switch' ? decision.targetId : null;
      },
    });
  } finally {
    for (const accountId of [ACTIVE, TARGET]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    resources.close?.();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** The crash residue: the slot's Keychain write landed, its row commit did not. */
async function crashLeavesItemAhead(item = AHEAD): Promise<void> {
  await platformKeychain.set(...TARGET_ITEM, item);
}

function holdSpend(store: Store, blob: string): void {
  store.setConfig(`claude.spend.${TARGET}`, JSON.stringify({ fp: credentialFingerprint(blob), at: NOW }));
}

describe('a Claude slot whose Keychain item a crash left ahead of its row', () => {
  it('is named by doctor with the re-login step and skipped by auto once Anthropic rejects its token', async () => {
    await withPair(async ({ dbPath, slots, posts, switchToTarget, autoTarget }) => {
      assert.equal(claudeKeychainAheadCheck(dbPath, platformKeychain).level, 'PASS');
      await crashLeavesItemAhead();
      assert.equal(await autoTarget(), TARGET, 'an ahead item with nothing held is still a candidate');

      assert.deepEqual(await switchToTarget(), { outcome: 'refused', reason: 'freshen-dead' });
      assert.equal(posts(), 1);
      assert.equal(slots.getSlot(TARGET)?.dead, false, 'the dead mark binds to the row head, so it cannot land');
      assert.deepEqual(await switchToTarget(), { outcome: 'refused', reason: 'freshen-dead' });
      assert.equal(posts(), 1, 'the rejected token is never sent again');

      const row = claudeKeychainAheadCheck(dbPath, platformKeychain);
      assert.equal(row.level, 'FAIL');
      assert.deepEqual(row.detail, [{ accountId: TARGET, spend: 'rejected' }]);
      assert.match(row.message, new RegExp(`${TARGET} \\(Anthropic rejected its refresh token\\)`));
      assert.match(row.message, /qlb claude add --replace <id>/);
      assert.doesNotMatch(JSON.stringify(row), /crash-successor|refresh-keychain-ahead|access-keychain-ahead/);
      assert.notEqual(await autoTarget(), TARGET);
    });
  });

  it('is skipped by auto while its refresh token is held with no known answer', async () => {
    await withPair(async ({ dbPath, store, autoTarget }) => {
      await crashLeavesItemAhead();
      holdSpend(store, AHEAD);
      assert.equal(claudeKeychainAheadCheck(dbPath, platformKeychain).level, 'WARN');
      assert.notEqual(await autoTarget(), TARGET);
    });
  });

  it('leaves auto picking a slot whose current item is not held, or whose item is behind its row', async () => {
    await withPair(async ({ dbPath, store, slots, autoTarget }) => {
      holdSpend(store, AHEAD);
      assert.equal(await autoTarget(), TARGET, 'a hold on a lineage the slot does not hold changes nothing');

      await slots.writeSlot(TARGET, AHEAD, { cause: 'post', evidence: 'post' });
      await crashLeavesItemAhead(STORED);
      holdSpend(store, STORED);
      assert.equal(claudeKeychainAheadCheck(dbPath, platformKeychain).level, 'PASS', 'an item behind its row is not ahead');
      assert.equal(await autoTarget(), TARGET, 'an item behind its row keeps the existing behaviour');
    });
  });
});
