import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { claudePaths } from '../src/cc-paths';
import { switchClaude, type SwitchClaudeInput } from '../src/cc-switch';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain, qlbKeychainService, QLB_KEYCHAIN_ACCOUNT } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const OUTGOING = 'outgoing-lineage-a';
const TARGET = 'outgoing-lineage-b';
const identity = { [OUTGOING]: { email: 'a@example.test', org: 'org-a' }, [TARGET]: { email: 'b@example.test', org: 'org-b' } };
const AWAY_AND_BACK: SwitchClaudeInput[] = [{ to: TARGET, trigger: 'manual' }, { to: OUTGOING, trigger: 'manual' }];

interface Scenario {
  slotHistory: string[];
  crashedRefresh?: { successor: string; spendRecorded: boolean };
  live: string;
  accepted: string[];
  profile: 'own' | 'unavailable';
  switches?: SwitchClaudeInput[];
}

function refreshTokenOf(blob: string): string {
  return (JSON.parse(blob) as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken;
}

function oauthOf(blob: string): { accessToken: string } {
  return (JSON.parse(blob) as { claudeAiOauth: { accessToken: string } }).claudeAiOauth;
}

async function runSwitches(scenario: Scenario) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-outgoing-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const posted: string[] = [];
  let issued = 0;
  let attempt = 0;
  const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchFn = async (url: string, init: { body?: string; headers: Record<string, string> }) => {
    if (new URL(url).pathname.endsWith('/oauth/token')) {
      const token = (JSON.parse(init.body ?? '{}') as { refresh_token: string }).refresh_token;
      posted.push(token);
      if (!scenario.accepted.includes(token)) return reply(400, { error: 'invalid_grant' });
      issued += 1;
      scenario.accepted.push(`issued-${issued}`);
      return reply(200, { access_token: `issued-access-${issued}`, refresh_token: `issued-${issued}`, expires_in: 3600 });
    }
    if (scenario.profile === 'own' && init.headers.Authorization === `Bearer ${oauthOf(scenario.live).accessToken}`) {
      return reply(200, { account: { uuid: OUTGOING, email: identity[OUTGOING].email }, organization: { uuid: identity[OUTGOING].org } });
    }
    return reply(500, {});
  };

  const setup = await makeProductionSwitchDeps({ processLstart: async () => '' }, context, store, () => {});
  const { slots } = setup.deps;
  try {
    const [first, ...refreshed] = scenario.slotHistory;
    for (const [accountId, blob] of [[OUTGOING, first], [TARGET, credential('target', { expiresAt: NOW + 2 * 60 * 60_000 })]] as const) {
      const oauthAccount = { accountUuid: accountId, emailAddress: identity[accountId].email, organizationUuid: identity[accountId].org };
      await slots.createSlot({ accountId, credential: blob, email: identity[accountId].email, orgUuid: identity[accountId].org, configJson: JSON.stringify({ oauthAccount }), source: 'fixture' });
      if (accountId === OUTGOING) {
        mkdirSync(paths.configHome, { recursive: true });
        writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount }));
      }
    }
    for (const blob of refreshed) await slots.writeSlot(OUTGOING, blob, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    if (scenario.crashedRefresh) {
      const spent = scenario.slotHistory.at(-1)!;
      if (scenario.crashedRefresh.spendRecorded) await slots.beginSpend(OUTGOING, credentialFingerprint(spent)!, NOW);
      await platformKeychain.set(qlbKeychainService('anthropic', `${OUTGOING}:prev`), QLB_KEYCHAIN_ACCOUNT, spent);
      await platformKeychain.set(qlbKeychainService('anthropic', OUTGOING), QLB_KEYCHAIN_ACCOUNT, scenario.crashedRefresh.successor);
    }
    store.setActiveLogin('anthropic', OUTGOING, 'fixture', NOW);
    await platformKeychain.set(...liveItem, scenario.live);

    const results = [];
    let slotAfterFirst: string | null = null;
    for (const input of scenario.switches ?? AWAY_AND_BACK) {
      const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => `attempt-${++attempt}` }, context, store, () => {});
      try {
        results.push(await switchClaude({ ...resources.deps, afterSwitch: undefined }, input));
      } finally {
        resources.close?.();
      }
      slotAfterFirst ??= (await slots.readSlot(OUTGOING, { fresh: true })).credential;
    }
    return { results, last: results.at(-1)!, slotAfterFirst, posted, live: (await platformKeychain.get(...liveItem))!, dead: slots.getSlot(OUTGOING)?.dead };
  } finally {
    for (const accountId of [OUTGOING, TARGET]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    setup.close?.();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb switch adopts the outgoing live login by lineage, not by expiry (SAN-264)', () => {
  const predecessor = credential('predecessor', { expiresAt: NOW + 30_000 });
  const successor = credential('successor', { expiresAt: NOW + 10_000 });

  for (const profile of ['own', 'unavailable'] as const) {
    it(`keeps the slot's successor over a spent live predecessor that expires later (profile ${profile})`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor, successor], live: predecessor, accepted: [refreshTokenOf(successor)], profile });
      assert.equal(run.results[0].outcome, 'ok');
      assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
      assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
      assert.equal(run.slotAfterFirst, successor);
    });
  }

  it('keeps the successor when Claude Code rewrote only the metadata of the spent predecessor', async () => {
    const rewritten = JSON.stringify({ ...JSON.parse(predecessor), mcpOAuth: { server: 'rewritten' } });
    const run = await runSwitches({ slotHistory: [predecessor, successor], live: rewritten, accepted: [refreshTokenOf(successor)], profile: 'own' });
    assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
    assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
    assert.equal(run.slotAfterFirst, successor);
  });

  for (const spendRecorded of [true, false]) {
    it(`keeps a successor a crashed refresh left only in the Keychain slot (spend ${spendRecorded ? 'recorded' : 'not recorded'})`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor], crashedRefresh: { successor, spendRecorded }, live: predecessor, accepted: [refreshTokenOf(successor)], profile: 'own' });
      assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
      assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
      assert.equal(run.slotAfterFirst, successor);
    });
  }

  it('republishes the slot\'s successor, not the spent live predecessor', async () => {
    const run = await runSwitches({
      slotHistory: [predecessor, successor], live: predecessor, accepted: [], profile: 'own',
      switches: [{ to: OUTGOING, trigger: 'manual', republish: true }],
    });
    assert.equal(run.last.outcome, 'ok');
    assert.deepEqual(oauthOf(run.live), oauthOf(successor));
    assert.equal(run.slotAfterFirst, successor);
  });

  for (const profile of ['own', 'unavailable'] as const) {
    it(`adopts a rotated live successor that expires sooner than the slot (profile ${profile})`, async () => {
      const old = credential('old', { expiresAt: NOW + 30_000 });
      const rotated = credential('rotated', { expiresAt: NOW + 10_000 });
      const run = await runSwitches({ slotHistory: [old], live: rotated, accepted: [refreshTokenOf(rotated)], profile });
      assert.equal(run.slotAfterFirst, rotated);
      assert.deepEqual(run.posted, [refreshTokenOf(rotated)]);
      assert.equal(run.last.outcome, 'ok');
    });
  }

  const slotCopy = credential('same', { accessToken: 'access-slot', expiresAt: NOW + 2 * 60 * 60_000 });
  for (const [name, liveExpiry] of [['no expiry', undefined], ['an earlier expiry', NOW + 60 * 60_000], ['the same expiry', NOW + 2 * 60 * 60_000]] as const) {
    it(`keeps the slot over a live copy of the same refresh token with ${name}`, async () => {
      const live = credential('same', { accessToken: 'access-live', expiresAt: liveExpiry });
      const run = await runSwitches({ slotHistory: [slotCopy], live, accepted: [], profile: 'own' });
      assert.equal(run.slotAfterFirst, slotCopy);
      assert.equal(run.last.outcome, 'ok');
      assert.deepEqual(oauthOf(run.live), oauthOf(slotCopy));
    });
  }

  for (const [name, slotHistory] of [['expires later', [slotCopy]], ['has the only expiry', [credential('same', { accessToken: 'access-slot' })]]] as const) {
    it(`adopts a live copy of the same refresh token that ${name}`, async () => {
      const live = credential('same', { accessToken: 'access-live', expiresAt: NOW + 3 * 60 * 60_000 });
      const run = await runSwitches({ slotHistory: [...slotHistory], live, accepted: [], profile: 'own' });
      assert.equal(run.slotAfterFirst, live);
      assert.deepEqual(oauthOf(run.live), oauthOf(live));
    });
  }
});
