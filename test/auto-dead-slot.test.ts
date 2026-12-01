import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runAuto } from '../src/auto';
import { claudePaths } from '../src/cc-paths';
import { credentialLineage } from '../src/cc-resync';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { beginCutover, transition } from '../src/lifecycle';
import { recordTransition } from '../src/lineage-log';
import { openStore } from '../src/store';
import { credential } from './support/claude-fixtures';

assert.equal(platformKeychain.kind, 'test-memory', 'these tests write Claude Code\'s login item, so run them with QLB_TEST_MODE=1');

const ACTIVE = '11111111-1111-4111-8111-111111111111';
const INACTIVE = '22222222-2222-4222-8222-222222222222';

/** Two managed accounts. The inactive one holds an expired `rt1`, and the server accepts only `rt2`. */
async function runOneTick(
  name: string,
  prepare: (slots: ClaudeSlots, token: (tag: string) => string, store: ReturnType<typeof openStore>, logIn: (tag: string) => Promise<void>) => Promise<void> = async () => {},
) {
  const home = mkdtempSync(join(tmpdir(), `qlb-auto-dead-${name}-`));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const prior = { QLB_HOME: process.env.QLB_HOME, QLB_TEST_MODE: process.env.QLB_TEST_MODE };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { QLB_HOME: home, QLB_TEST_MODE: '1' });
  const now = Date.now();
  const liveItem = [claudePaths({ home, env }).keychainService, macosKeychainAccountName(env)] as const;
  const config = defaultConfig(home);
  const store = openStore(config.dbPath);
  const repository = SqliteClaudeSlotRepository.open(config.dbPath);
  const slots = new ClaudeSlots({ backend: platformKeychain, repository, stashDir: join(home, '.qlb', 'unclaimed') });
  const log: string[] = [];
  const spent: string[] = [];
  try {
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    await slots.createSlot({ accountId: ACTIVE, credential: credential(`${name}-active`, { expiresAt: now + 3_600_000 }), email: 'active@example.test', slotNum: 1, source: 'fixture' });
    await slots.createSlot({ accountId: INACTIVE, credential: credential(`${name}-rt1`, { expiresAt: now - 1 }), email: 'inactive@example.test', slotNum: 2, source: 'fixture' });
    store.setActiveLogin('anthropic', ACTIVE, 'fixture', now);
    store.writeUsagePollPlans('anthropic', { [ACTIVE]: { nextDueAt: Math.floor(now / 1000) + 3_600, pollIntervalS: 300 } });
    await prepare(slots, (tag) => credential(`${name}-${tag}`, { expiresAt: now - 1 }), store,
      (tag) => platformKeychain.set(...liveItem, credential(`${name}-${tag}`, { expiresAt: now + 3_600_000 })));
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { refresh_token?: string } : {};
      if (body.refresh_token === undefined) return new Response('{}', { status: 500 });
      spent.push(body.refresh_token);
      return body.refresh_token === `refresh-${name}-rt2`
        ? new Response(JSON.stringify({ access_token: 'access-next', refresh_token: `refresh-${name}-rt3`, expires_in: 3600 }), { status: 200 })
        : new Response('{"error":"invalid_grant"}', { status: 400 });
    }) as typeof fetch;
    await runAuto({ once: true }, { env, home, config, log: (line) => log.push(line), listCswapProcesses: () => [] });
    return { log, spent, slot: slots.getSlot(INACTIVE) };
  } finally {
    globalThis.fetch = originalFetch;
    // The test Keychain outlives this home.
    for (const accountId of [ACTIVE, INACTIVE]) await slots.deleteSlot(accountId);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    repository.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb auto and dead Claude slots (SAN-232, SAN-233)', () => {
  it('logs a strike once, with the account id, the reason and no email', async () => {
    const tick = await runOneTick('log');
    assert.equal(tick.slot?.dead, true);
    assert.deepEqual(tick.log.filter((line) => line.includes('slot-dead')), [`auto: slot-dead(${INACTIVE},invalid_grant)`]);
    assert.equal(tick.log.some((line) => line.includes('@')), false);
  });

  it('recovers the slot from its tagged stash and reports no death', async () => {
    const tick = await runOneTick('recover', (slots, token) => slots.stashUnclaimed('foreign-stash', token('rt2'), undefined, INACTIVE).then(() => undefined));
    assert.deepEqual(tick.spent, ['refresh-recover-rt1', 'refresh-recover-rt2']);
    assert.equal(tick.slot?.dead, false);
    assert.deepEqual(tick.log.filter((line) => line.includes('slot-dead')), []);
  });

  it('recovers from a token that was logged as issued but never reached the slot', async () => {
    const tick = await runOneTick('unwritten', async (slots, token, store) => {
      recordTransition(store, {
        provider: 'anthropic', accountId: INACTIVE, fromFp: credentialLineage(token('rt1'))!, toFp: credentialLineage(token('rt2'))!,
        cause: 'post', by: 'qlb-auto', evidence: 'post',
      });
      await slots.stashUnclaimed('foreign-stash', token('rt2'), undefined, INACTIVE);
    });
    assert.deepEqual(tick.spent, ['refresh-unwritten-rt1', 'refresh-unwritten-rt2']);
    assert.equal(tick.slot?.dead, false);
  });

  it('never goes back to a token its slot already moved on from', async () => {
    const tick = await runOneTick('spent', async (slots, token) => {
      await slots.writeSlot(INACTIVE, token('rt2'), { cause: 'fixture' });
      await slots.writeSlot(INACTIVE, token('rt1'), { cause: 'post', evidence: 'post' });
      await slots.stashUnclaimed('synced-stash', token('rt2'), undefined, INACTIVE);
    });
    assert.deepEqual(tick.spent, ['refresh-spent-rt1']);
    assert.equal(tick.slot?.dead, true);
  });

  it('leaves a restored token alone while Claude Code holds a login nobody can identify', async () => {
    const tick = await runOneTick('restored', async (slots, token, _store, logIn) => {
      await slots.stashUnclaimed('foreign-stash', token('rt2'), undefined, INACTIVE);
      await slots.strikeDead(INACTIVE, { reason: 'invalid_grant', struckFp: credentialLineage(token('rt1'))!, ts: Date.now() });
      await slots.restoreUnclaimed('foreign-stash', INACTIVE);
      await logIn('rotated-from-rt2');
    });
    assert.deepEqual(tick.spent, []);
    assert.equal(tick.slot?.dead, false);
  });

  it('logs a death found by the usage check after a switch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-switch-dead-'));
    const testVars = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
    const dbPath = join(home, 'qlb.db');
    const paths = claudePaths({ home, env: testVars });
    const live = credential('switched-to', { expiresAt: Date.now() + 3_600_000 });
    const store = openStore(dbPath);
    const resources = await makeProductionSwitchDeps({
      processLstart: async () => '',
      fetchFn: async (url) => /token/.test(new URL(url).pathname)
        ? { status: 400, text: async () => '{"error":"invalid_grant"}' }
        : { status: 401, text: async () => '{"error":"unauthorized"}' },
    }, { env: testVars, home, config: { ...defaultConfig(home), dbPath } } as never, store, () => {}, 'qlb-auto');
    const { slots, afterSwitch } = resources.deps;
    try {
      store.setActiveLogin('anthropic', ACTIVE, 'fixture', 1);
      await slots.createSlot({ accountId: ACTIVE, credential: live, email: 'active@example.test', orgUuid: 'org', slotNum: 1, source: 'fixture' });
      mkdirSync(paths.configHome, { recursive: true });
      writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: ACTIVE, emailAddress: 'active@example.test', organizationUuid: 'org' } }));
      await platformKeychain.set(paths.keychainService, macosKeychainAccountName(testVars), live);
      await assert.rejects(async () => afterSwitch?.(ACTIVE));
      assert.equal(slots.getSlot(ACTIVE)?.dead, true);
      assert.equal(readFileSync(join(home, 'auto.log'), 'utf8'), `auto: slot-dead(${ACTIVE},invalid_grant)\n`);
    } finally {
      await slots.deleteSlot(ACTIVE);
      await platformKeychain.delete(paths.keychainService, macosKeychainAccountName(testVars));
      resources.close?.();
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
