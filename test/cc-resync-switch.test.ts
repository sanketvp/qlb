import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ProbeVerdictMemo, refreshActiveLogin, type RefreshActiveLoginDeps } from '../src/cc-resync';
import { InMemoryCredentialBackend } from '../src/cc-credentials';
import { claudePaths } from '../src/cc-paths';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { openStore } from '../src/store';
import { switchClaude, type ClaudeSwitchDeps } from '../src/cc-switch';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const issued = { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-resync-switch-'));
  const home = join(root, 'home');
  const env = { QLB_TEST_MODE: '1', HOME: home };
  const paths = claudePaths({ home, env });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = new InMemoryCredentialBackend();
  const store = openStore(join(root, 'state.sqlite'));
  const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(root, 'unclaimed'), now: () => NOW });
  const spent = credential('slot', { expiresAt: NOW - 1 });
  const configA = { oauthAccount: { accountUuid: 'account-a', emailAddress: 'a@example.test', organizationUuid: 'org-a' } };
  const configB = { oauthAccount: { accountUuid: 'account-b', emailAddress: 'b@example.test', organizationUuid: 'org-b' } };
  await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', configJson: JSON.stringify(configA), source: 'cswap-import' });
  await slots.createSlot({ accountId: 'account-b', credential: credential('b', { expiresAt: NOW + 2 * 60 * 60_000 }), email: 'b@example.test', orgUuid: 'org-b', configJson: JSON.stringify(configB), source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', spent);
  writeFileSync(paths.globalConfigPath, JSON.stringify(configA));

  const refreshDeps: Omit<RefreshActiveLoginDeps, 'postRefresh'> = {
    slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
    readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
    withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
  };

  let active = 'account-a';
  let attempt = 0;
  const sentBySwitch: string[] = [];
  const switchTo = (to: string) => switchClaude({
    store: {
      getActiveLogin: () => ({ provider: 'anthropic', accountId: active, since: NOW, setBy: 'manual' }),
      getConfig: () => null,
      setActiveLogin: (_provider: string, accountId: string | null) => { active = accountId ?? ''; },
      recordSwitch: () => 1, recordRelogin: () => 1, recordClaudeSwitchRefusal: () => 1,
      findCommittedSwitchByAttempt: () => null,
      commitClaudeSwitch: (row: { toAccount: string }) => { active = row.toAccount; return 1; },
    } as unknown as ClaudeSwitchDeps['store'],
    slots, live: { backend, paths, account: 'fixture-user' },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: {
      postRefresh: async (request) => {
        sentBySwitch.push(JSON.parse(request.body!).refresh_token);
        return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) };
      },
      withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
    },
    env, home, now: () => NOW, by: 'qlb-cli', attempt: `attempt-${++attempt}`,
    journalDir: join(root, 'journal'), journalOwner: { pid: process.pid, lstart: 'fixture' }, warn: () => {},
  }, { to, trigger: 'manual' });

  const refresh = (overrides: Partial<RefreshActiveLoginDeps>) => refreshActiveLogin({ ...refreshDeps, postRefresh: async () => issued, ...overrides },
    { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });
  /** Claude Code rewrites a machine-shared field of the same login. */
  const rewriteLive = () => backend.set(paths.keychainService, 'fixture-user', JSON.stringify({ ...JSON.parse(spent), mcpOAuth: { server: 'rewritten' } }));
  return { slots, refresh, rewriteLive, switchTo, sentBySwitch };
}

describe('Claude active refresh successor survives a switch away and back (SAN-253)', () => {
  for (const { name, during } of [
    { name: 'during the POST', during: 'post' },
    { name: 'while the refresh waited for Claude Code\'s config lock', during: 'config-lock' },
  ] as const) {
    it(`sends no spent refresh token after its login was rewritten ${name}`, async () => {
      const f = await fixture();
      await f.refresh(during === 'post'
        ? { postRefresh: async () => { await f.rewriteLive(); return issued; } }
        : { withConfigLock: async (fn) => { await f.rewriteLive(); return fn(); } });
      assert.equal((await f.switchTo('account-b')).outcome, 'ok');
      const back = await f.switchTo('account-a');
      assert.deepEqual(f.sentBySwitch, []);
      assert.equal(back.outcome, 'ok');
      assert.equal(f.slots.getSlot('account-a')?.dead, false);
    });
  }
});
