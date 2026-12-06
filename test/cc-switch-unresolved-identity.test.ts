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
const OUTGOING = 'unresolved-acct-a';
const TARGET = 'unresolved-acct-b';
const OTHER = 'unresolved-acct-c';
const identity: Record<string, { email: string; org: string }> = {
  [OUTGOING]: { email: 'a@example.test', org: 'org-a' },
  [TARGET]: { email: 'b@example.test', org: 'org-b' },
  [OTHER]: { email: 'c@example.test', org: 'org-c' },
};

type ProfileReply = { status: number; body: unknown } | 'throw';

async function switchAwayFromUnattributedLogin(profile: ProfileReply) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-unresolved-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const liveLogin = credential('live-login', { expiresAt: NOW + 2 * 60 * 60_000 });
  const outgoingSlot = credential('outgoing', { expiresAt: NOW + 2 * 60 * 60_000 });
  let tokenPosts = 0;
  const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchFn = async (url: string, init: { headers: Record<string, string> }) => {
    if (new URL(url).pathname.endsWith('/oauth/token')) {
      tokenPosts += 1;
      return reply(400, { error: 'invalid_grant' });
    }
    if (init.headers.Authorization === 'Bearer access-live-login') {
      if (profile === 'throw') throw new Error('fixture network unavailable');
      return reply(profile.status, profile.body);
    }
    return reply(500, {});
  };

  const setup = await makeProductionSwitchDeps({ processLstart: async () => '' }, context, store, () => {});
  const { slots } = setup.deps;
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
    await platformKeychain.set(...liveItem, liveLogin);

    const warnings: string[] = [];
    const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => 'attempt-1' }, context, store, (message) => warnings.push(message));
    let result;
    try {
      result = await switchClaude({ ...resources.deps, afterSwitch: undefined }, { to: TARGET, trigger: 'manual' });
    } finally {
      resources.close?.();
    }
    return {
      result,
      warnings,
      liveLogin,
      outgoingSlotBefore: outgoingSlot,
      outgoingSlot: (await slots.readSlot(OUTGOING, { fresh: true })).credential,
      live: await platformKeychain.get(...liveItem),
      stashes: await ClaudeSlots.listUnclaimedStashIndex(join(home, '.qlb', 'unclaimed')),
      tokenPosts,
    };
  } finally {
    for (const accountId of [OUTGOING, TARGET, OTHER]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    setup.close?.();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb switch never adopts a live Claude login it cannot attribute to the outgoing account (SAN-274)', () => {
  const unknownIdentity: Array<[string, ProfileReply]> = [
    ['the profile names only another account id, with no email or organization', { status: 200, body: { account: { uuid: OTHER } } }],
    ['the profile lookup fails with an HTTP error', { status: 500, body: {} }],
    ['the profile lookup throws', 'throw'],
  ];
  for (const [name, profile] of unknownIdentity) {
    it(`refuses and changes nothing when ${name}`, async () => {
      const run = await switchAwayFromUnattributedLogin(profile);
      assert.deepEqual(
        [run.result.outcome, run.result.reason, run.result.exitCode],
        ['refused', 'outgoing-identity-unknown', 3],
      );
      assert.equal(run.outgoingSlot, run.outgoingSlotBefore);
      assert.equal(run.live, run.liveLogin);
      assert.deepEqual(run.stashes, []);
      assert.equal(run.tokenPosts, 0);
      const warning = run.warnings.find((line) => line.includes(OUTGOING)) ?? '';
      assert.match(warning, /Wait until the Claude profile lookup works, then switch again/);
      assert.ok(warning.endsWith(`run \`qlb claude add --replace ${OUTGOING}\`; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command`), warning);
      assert.doesNotMatch(warning, /renews its login/);
    });
  }

  it('still adopts the live login when the profile names the outgoing account', async () => {
    const run = await switchAwayFromUnattributedLogin({ status: 200, body: { account: { uuid: OUTGOING, email: identity[OUTGOING].email }, organization: { uuid: identity[OUTGOING].org } } });
    assert.deepEqual([run.result.outcome, run.result.outgoingKind], ['ok', 'own-rotated']);
    assert.equal(run.outgoingSlot, run.liveLogin);
    assert.deepEqual(run.stashes, []);
    assert.equal(run.tokenPosts, 0);
  });
});
