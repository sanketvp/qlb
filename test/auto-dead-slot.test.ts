import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runAuto } from '../src/auto';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { beginCutover, transition } from '../src/lifecycle';
import { openStore } from '../src/store';
import { credential } from './support/claude-fixtures';

const ACTIVE = '11111111-1111-4111-8111-111111111111';
const INACTIVE = '22222222-2222-4222-8222-222222222222';

/** Two managed accounts; the inactive one's token is expired and the server rejects it. */
async function runOneTick(name: string, prepare: (slots: ClaudeSlots) => Promise<void> = async () => {}) {
  const home = mkdtempSync(join(tmpdir(), `qlb-auto-dead-${name}-`));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const prior = { QLB_HOME: process.env.QLB_HOME, QLB_TEST_MODE: process.env.QLB_TEST_MODE };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { QLB_HOME: home, QLB_TEST_MODE: '1' });
  const now = Date.now();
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
    await prepare(slots);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { refresh_token?: string } : {};
      if (body.refresh_token === undefined) return new Response('{}', { status: 500 });
      spent.push(body.refresh_token);
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    }) as typeof fetch;
    await runAuto({ once: true }, { env, home, config, log: (line) => log.push(line), listCswapProcesses: () => [] });
    return { log, spent, slot: slots.getSlot(INACTIVE) };
  } finally {
    globalThis.fetch = originalFetch;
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
});
