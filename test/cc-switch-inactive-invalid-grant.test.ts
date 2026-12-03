import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { anthropicTick } from '../src/auto/anthropic';
import { claudePaths } from '../src/cc-paths';
import { switchClaude } from '../src/cc-switch';
import { claudeRefreshHoldCheck } from '../src/checks/claude-refresh-hold';
import { claudeSlotsCheck } from '../src/checks/claude-slots';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore, openStoreConnection } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const ACTIVE = 'invalid-grant-a';
const TARGET = 'invalid-grant-b';

async function switchTwiceToRejectedTarget(options: { strikeFails: boolean }) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-invalid-grant-'));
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
    for (const [accountId, blob] of [[ACTIVE, login], [TARGET, credential(TARGET, { expiresAt: NOW + 7 * 60_000 })]] as const) {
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
    if (options.strikeFails) {
      const db = openStoreConnection(dbPath);
      try {
        db.exec(`CREATE TRIGGER fixture_refuse_strike BEFORE UPDATE OF dead ON claude_slots WHEN NEW.dead = 1
          BEGIN SELECT RAISE(ABORT, 'fixture store refuses'); END`);
      } finally { db.close(); }
    }
    const autoTarget = async () => {
      const { decision } = await anthropicTick({ store, slots, now: () => NOW, dryRun: true });
      return decision.kind === 'switch' ? decision.targetId : null;
    };
    const switchToTarget = async () => {
      const result = await switchClaude({ ...resources.deps, afterSwitch: undefined }, { to: TARGET, trigger: 'manual' });
      return { outcome: result.outcome, reason: result.reason, posts: posted.length };
    };
    const autoTargetBefore = await autoTarget();
    const first = await switchToTarget();
    const dead = slots.getSlot(TARGET)?.dead;
    const second = await switchToTarget();
    return {
      autoTargetBefore, first, dead, second, autoTargetAfter: await autoTarget(),
      slotsCheck: claudeSlotsCheck(dbPath, 'cutover'), holdCheck: claudeRefreshHoldCheck(dbPath, 'cutover'),
    };
  } finally {
    for (const accountId of [ACTIVE, TARGET]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    resources.close?.();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb switch to an inactive account whose refresh token Anthropic rejects', () => {
  it('marks the account dead, never sends its token again, and doctor and auto see it', async () => {
    const run = await switchTwiceToRejectedTarget({ strikeFails: false });
    assert.equal(run.autoTargetBefore, TARGET);
    assert.deepEqual(run.first, { outcome: 'refused', reason: 'freshen-dead', posts: 1 });
    assert.equal(run.dead, true);
    assert.deepEqual(run.second, { outcome: 'refused', reason: 'target-dead', posts: 1 });
    assert.equal(run.slotsCheck.level, 'FAIL');
    assert.deepEqual(run.slotsCheck.detail, [{ accountId: TARGET, reason: 'invalid_grant' }]);
    assert.notEqual(run.autoTargetAfter, TARGET);
  });

  it('keeps the token unsent when the dead mark cannot be stored', async () => {
    const run = await switchTwiceToRejectedTarget({ strikeFails: true });
    assert.deepEqual(run.first, { outcome: 'refused', reason: 'freshen-dead', posts: 1 });
    assert.equal(run.dead, false);
    assert.deepEqual(run.second, { outcome: 'refused', reason: 'freshen-dead', posts: 1 });
    assert.equal(run.holdCheck.level, 'WARN');
    assert.match(run.holdCheck.message, new RegExp(`held: ${TARGET};`));
    assert.notEqual(run.autoTargetAfter, TARGET);
  });
});
