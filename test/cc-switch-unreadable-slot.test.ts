import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { claudePaths } from '../src/cc-paths';
import { ClaudeSlots } from '../src/cc-slots';
import { switchClaude } from '../src/cc-switch';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const OUTGOING = 'unreadable-slot-a';
const TARGET = 'unreadable-slot-b';
const OTHER = 'unreadable-slot-c';
const identity: Record<string, { email: string; org: string }> = {
  [OUTGOING]: { email: 'a@example.test', org: 'org-a' },
  [TARGET]: { email: 'b@example.test', org: 'org-b' },
  [OTHER]: { email: 'c@example.test', org: 'org-c' },
};

async function switchAwayWithOtherSlot(options: { otherSlotUnreadable: boolean }) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-unreadable-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const otherLogin = credential('other-login', { expiresAt: NOW + 2 * 60 * 60_000 });
  const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchFn = async (url: string, init: { headers: Record<string, string> }) => {
    if (new URL(url).pathname.endsWith('/oauth/token')) return reply(400, { error: 'invalid_grant' });
    if (init.headers.Authorization === 'Bearer access-other-login') {
      return reply(200, { account: { uuid: OTHER }, organization: { uuid: identity[OTHER].org } });
    }
    return reply(500, {});
  };

  const setup = await makeProductionSwitchDeps({ processLstart: async () => '' }, context, store, () => {});
  const { slots } = setup.deps;
  const outgoingSlot = credential('outgoing', { expiresAt: NOW + 2 * 60 * 60_000 });
  try {
    for (const accountId of [OUTGOING, TARGET, OTHER]) {
      const oauthAccount = { accountUuid: accountId, emailAddress: identity[accountId].email, organizationUuid: identity[accountId].org };
      const blob = accountId === OUTGOING ? outgoingSlot : credential(accountId, { expiresAt: NOW + 2 * 60 * 60_000 });
      await slots.createSlot({ accountId, credential: blob, email: identity[accountId].email, orgUuid: identity[accountId].org, configJson: JSON.stringify({ oauthAccount }), source: 'fixture' });
      if (accountId === OUTGOING) {
        mkdirSync(paths.configHome, { recursive: true });
        writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount }));
      }
    }
    store.setActiveLogin('anthropic', OUTGOING, 'fixture', NOW);
    await platformKeychain.set(...liveItem, otherLogin);

    const warnings: string[] = [];
    const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => 'attempt-1' }, context, store, (message) => warnings.push(message));
    if (options.otherSlotUnreadable) {
      const switchSlots: ClaudeSlots = resources.deps.slots;
      const readSlot = switchSlots.readSlot.bind(switchSlots);
      switchSlots.readSlot = async (accountId, readOptions) => {
        if (accountId === OTHER) throw new Error('keychain get failed: transient');
        return readSlot(accountId, readOptions);
      };
    }
    let result;
    try {
      result = await switchClaude({ ...resources.deps, afterSwitch: undefined }, { to: TARGET, trigger: 'manual' });
    } finally {
      resources.close?.();
    }
    const stashed = await ClaudeSlots.listUnclaimedStashIndex(join(home, '.qlb', 'unclaimed'));
    return {
      result,
      outgoingSlot: (await slots.readSlot(OUTGOING, { fresh: true })).credential,
      expectedOutgoingSlot: outgoingSlot,
      otherSlot: (await slots.readSlot(OTHER, { fresh: true })).credential,
      stashedFor: stashed.map((entry) => entry.accountId),
      otherLogin,
      warnings,
    };
  } finally {
    for (const accountId of [OUTGOING, TARGET, OTHER]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    setup.close?.();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb switch never adopts another account\'s login because a slot was unreadable (SAN-272)', () => {
  for (const otherSlotUnreadable of [false, true]) {
    it(`stashes another account's live login for that account instead of adopting it (other slot ${otherSlotUnreadable ? 'unreadable' : 'readable'}, profile without email)`, async () => {
      const run = await switchAwayWithOtherSlot({ otherSlotUnreadable });
      assert.equal(run.result.outcome, 'ok');
      assert.equal(run.outgoingSlot, run.expectedOutgoingSlot);
      assert.notEqual(run.otherSlot, run.otherLogin);
      assert.deepEqual(run.stashedFor, [OTHER]);
    });
  }
});
