import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  accessExpiry,
  codexFingerprint,
  codexIdentity,
  codexSlotIdFromAccessToken,
  idTokenClaimNames,
  authTime,
  needsRefresh,
  parseCodexAuth,
  readCodexAuthStable,
  readCodexAuthStableWithStat,
  writeCodexAuthAtomic,
  codexNextRefreshAt,
} from '../src/codex-auth';
import { redactSecrets } from '../src/redact';

const fs: typeof import('node:fs') = require('node:fs');

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function validDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const idToken = jwt({
    'https://api.openai.com/auth': {
      chatgpt_user_id: 'user-1',
      chatgpt_account_id: 'claim-account',
      email: 'person@example.test',
    },
  });
  return {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: idToken,
      access_token: jwt({ exp: 2_000_000_000 }),
      refresh_token: 'test-refresh-token',
      account_id: 'stored-account',
    },
    last_refresh: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function assertOnlyAuthJson(dir: string): Promise<void> {
  assert.deepEqual(await readdir(dir), ['auth.json']);
}

function parseValid(overrides: Record<string, unknown> = {}) {
  const result = parseCodexAuth(JSON.stringify(validDocument(overrides)));
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('expected valid fake fixture');
  return result.doc;
}

describe('codex auth.json helpers', () => {
  it('parses valid documents and preserves unknown fields for round-trip', () => {
    const doc = parseValid({ unknown_top_level: { keep: ['this'] } });
    assert.deepEqual(doc.unknown_top_level, { keep: ['this'] });
    assert.equal(doc.tokens.account_id, 'stored-account');
  });

  it('returns typed errors for malformed, absent, and wiped token documents', () => {
    const malformed = parseCodexAuth('{');
    assert.deepEqual(malformed, { ok: false, error: 'unparseable' });

    const absent = parseCodexAuth(JSON.stringify({ auth_mode: 'chatgpt' }));
    assert.deepEqual(absent, { ok: false, error: 'tokens-absent' });

    const wiped = parseCodexAuth(JSON.stringify({ tokens: {} }));
    assert.deepEqual(wiped, { ok: false, error: 'tokens-empty', status: 'wiped' });
  });

  it('accepts token documents without an account ID as valid rather than wiped', async () => {
    for (const accountId of [null, undefined]) {
      const document = validDocument();
      const tokens = document.tokens as Record<string, unknown>;
      if (accountId === undefined) delete tokens.account_id;
      else tokens.account_id = accountId;
      const text = JSON.stringify(document);

      const parsed = parseCodexAuth(text);
      assert.equal(parsed.ok, true);
      if (!parsed.ok) throw new Error('expected valid fake fixture');
      assert.equal(parsed.doc.tokens.account_id, accountId);

      const stable = await readCodexAuthStable('/fake/auth.json', {
        intervalMs: 0,
        sleep: async () => {},
        readFile: async () => text,
      });
      assert.equal(stable.status, 'ok');
    }
  });

  it('drops a non-string last_refresh while preserving other unknown fields', () => {
    const doc = parseValid({ last_refresh: 12_345, unknown_top_level: true });
    assert.equal(doc.last_refresh, undefined);
    assert.equal(doc.unknown_top_level, true);
  });

  it('returns the S29 composite identity only from the namespaced claim and gives stored account ID precedence', () => {
    const doc = parseValid();
    assert.equal(codexIdentity(doc), 'user-1:stored-account');

    const noClaims = parseValid({
      tokens: {
        id_token: jwt({ sub: 'not-an-identity' }),
        access_token: jwt({ exp: 2_000_000_000 }),
        refresh_token: 'test-refresh-token',
        account_id: 'stored-account',
      },
    });
    assert.equal(codexIdentity(noClaims), null);
  });

  it('slot id from a Pi grant uses the grant accountId before the claim', () => {
    const access = jwt({
      'https://api.openai.com/auth': {
        chatgpt_user_id: 'pi-user',
        chatgpt_account_id: 'claim-account',
      },
    });
    assert.equal(codexSlotIdFromAccessToken(access, 'grant-account'), 'pi-user:grant-account');
  });

  it('slot id from a Pi grant falls back to the chatgpt_account_id claim', () => {
    const access = jwt({
      'https://api.openai.com/auth': {
        chatgpt_user_id: 'pi-user',
        chatgpt_account_id: 'claim-account',
      },
    });
    assert.equal(codexSlotIdFromAccessToken(access), 'pi-user:claim-account');
  });

  it('slot id from a Pi grant is null without chatgpt_user_id', () => {
    const access = jwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'claim-account' },
    });
    assert.equal(codexSlotIdFromAccessToken(access, 'grant-account'), null);
  });

  it('slot id from a Pi grant is null for a non-JWT access token', () => {
    assert.equal(codexSlotIdFromAccessToken('not-a-jwt', 'grant-account'), null);
  });

  it('reads access expiry and applies five-minute and eight-day refresh thresholds', () => {
    const now = 1_700_000_000_000;
    const fresh = parseValid({
      tokens: {
        id_token: jwt({}),
        access_token: jwt({ exp: Math.floor((now + 301_000) / 1_000) }),
        refresh_token: 'test-refresh-token',
        account_id: 'stored-account',
      },
      last_refresh: new Date(now - 7 * 24 * 60 * 60 * 1_000).toISOString(),
    });
    assert.equal(accessExpiry(fresh), Math.floor((now + 301_000) / 1_000) * 1_000);
    assert.equal(needsRefresh(fresh, now), false);

    const nearExpiry = parseValid({
      tokens: {
        id_token: jwt({}),
        access_token: jwt({ exp: Math.floor((now + 300_000) / 1_000) }),
        refresh_token: 'test-refresh-token',
        account_id: 'stored-account',
      },
      last_refresh: new Date(now - 7 * 24 * 60 * 60 * 1_000).toISOString(),
    });
    assert.equal(needsRefresh(nearExpiry, now), true);

    const staleRefresh = parseValid({
      last_refresh: new Date(now - 8 * 24 * 60 * 60 * 1_000).toISOString(),
    });
    assert.equal(needsRefresh(staleRefresh, now), true);
  });

  it('fails closed when refresh metadata is missing, malformed, or future dated', () => {
    const now = 1_700_000_000_000;
    const freshAccessToken = jwt({ exp: Math.floor((now + 60 * 60 * 1_000) / 1_000) });
    for (const lastRefresh of [undefined, new Date(now - 60_000).toUTCString(), new Date(now + 60_000).toISOString()]) {
      const doc = parseValid({
        tokens: {
          id_token: jwt({}),
          access_token: freshAccessToken,
          refresh_token: 'test-refresh-token',
          account_id: 'stored-account',
        },
        last_refresh: lastRefresh,
      });
      assert.equal(needsRefresh(doc, now), true);
    }
  });

  it('an impossible calendar last_refresh needs refresh', () => {
    const now = Date.parse('2026-03-05T00:00:00.000Z');
    const withLastRefresh = (lastRefresh: string) => parseValid({
      tokens: {
        id_token: jwt({}),
        access_token: jwt({ exp: Math.floor((now + 60 * 60 * 1_000) / 1_000) }),
        refresh_token: 'test-refresh-token',
        account_id: 'stored-account',
      },
      last_refresh: lastRefresh,
    });
    for (const impossible of [
      '2026-02-29T00:00:00Z',
      '2026-02-30T00:00:00.000Z',
      '2026-02-31T12:00:00+01:00',
      '2026-03-04T24:00:00Z',
    ]) {
      assert.equal(needsRefresh(withLastRefresh(impossible), now), true, impossible);
    }
    for (const possible of ['2026-02-28T00:00:00Z', '2026-03-04T23:59:59.999Z', '2026-03-03T23:00:00-01:00']) {
      assert.equal(needsRefresh(withLastRefresh(possible), now), false, possible);
    }
    const leapNow = Date.parse('2028-03-02T00:00:00.000Z');
    assert.equal(needsRefresh(parseValid({
      tokens: {
        id_token: jwt({}),
        access_token: jwt({ exp: Math.floor((leapNow + 60 * 60 * 1_000) / 1_000) }),
        refresh_token: 'test-refresh-token',
      },
      last_refresh: '2028-02-29T00:00:00Z',
    }), leapNow), false);
  });

  it('a whitespace account_id falls back to the ID-token claim', () => {
    for (const accountId of ['', '   ', '\t\n', 123, { id: 'stored-account' }]) {
      const doc = parseValid({
        tokens: {
          id_token: (validDocument().tokens as Record<string, unknown>).id_token,
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: 'test-refresh-token',
          account_id: accountId,
        },
      });
      assert.equal(codexIdentity(doc), 'user-1:claim-account', JSON.stringify(accountId));
    }
    const access = jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'pi-user', chatgpt_account_id: 'claim-account' } });
    assert.equal(codexSlotIdFromAccessToken(access, '  '), 'pi-user:claim-account');
  });

  it('an id part containing whitespace is no identity, so ids differing only by whitespace never match', () => {
    const withIds = (ids: { accountId?: unknown; userId?: string; claimAccountId?: string }) => parseValid({
      tokens: {
        id_token: jwt({
          'https://api.openai.com/auth': {
            chatgpt_user_id: ids.userId ?? 'user-1',
            chatgpt_account_id: ids.claimAccountId ?? 'claim-account',
          },
        }),
        access_token: jwt({ exp: 2_000_000_000 }),
        refresh_token: 'test-refresh-token',
        ...(ids.accountId === undefined ? {} : { account_id: ids.accountId }),
      },
    });
    for (const padded of [' stored-account', 'stored-account ', 'stored account', 'stored-account\n']) {
      assert.equal(codexIdentity(withIds({ accountId: padded })), null, JSON.stringify(padded));
    }
    assert.equal(codexIdentity(withIds({ userId: ' user-1' })), null);
    assert.equal(codexIdentity(withIds({ claimAccountId: 'claim-account ' })), null);
    assert.equal(codexIdentity(withIds({ accountId: 'stored-account' })), 'user-1:stored-account');

    const access = (userId: string, claimAccountId: string) => jwt({
      'https://api.openai.com/auth': { chatgpt_user_id: userId, chatgpt_account_id: claimAccountId },
    });
    assert.equal(codexSlotIdFromAccessToken(access('pi-user', 'claim-account'), 'grant-account '), null);
    assert.equal(codexSlotIdFromAccessToken(access('pi-user ', 'claim-account'), 'grant-account'), null);
    assert.equal(codexSlotIdFromAccessToken(access('pi-user', ' claim-account')), null);
  });

  it('a fractional exp is accepted', () => {
    const now = 1_700_000_000_000;
    const doc = parseValid({
      tokens: {
        id_token: jwt({}),
        access_token: jwt({ exp: 1_700_003_600.75 }),
        refresh_token: 'test-refresh-token',
        account_id: 'stored-account',
      },
      last_refresh: new Date(now - 60_000).toISOString(),
    });
    assert.equal(accessExpiry(doc), 1_700_003_600_750);
    assert.equal(needsRefresh(doc, now), false);
    const subMillisecond = parseValid({
      tokens: { id_token: jwt({}), access_token: jwt({ exp: 1_700_003_600.0009 }), refresh_token: 'test-refresh-token' },
    });
    assert.equal(accessExpiry(subMillisecond), 1_700_003_600_000);
  });

  it('fails closed when the access-token expiry cannot be decoded', () => {
    const now = 1_700_000_000_000;
    const recentRefresh = new Date(now - 60_000).toISOString();
    for (const accessToken of ['not-a-jwt', jwt({})]) {
      for (const lastRefresh of [undefined, recentRefresh]) {
        const doc = parseValid({
          tokens: {
            id_token: jwt({}),
            access_token: accessToken,
            refresh_token: 'test-refresh-token',
            account_id: 'stored-account',
          },
          last_refresh: lastRefresh,
        });
        assert.equal(needsRefresh(doc, now), true);
      }
    }
  });

  it('fails closed for unsafe or overflowing JWT expiry values', () => {
    const now = 1_700_000_000_000;
    const recentRefresh = new Date(now - 60_000).toISOString();
    for (const exp of [Number.MAX_SAFE_INTEGER + 1, Math.floor(Number.MAX_SAFE_INTEGER / 1_000) + 1, 1e308]) {
      const doc = parseValid({
        tokens: {
          id_token: jwt({}),
          access_token: jwt({ exp }),
          refresh_token: 'test-refresh-token',
          account_id: 'stored-account',
        },
        last_refresh: recentRefresh,
      });
      assert.equal(accessExpiry(doc), null);
      assert.equal(needsRefresh(doc, now), true);
    }
  });

  it('fingerprints only the refresh token with the sha256 prefix', () => {
    const fingerprint = codexFingerprint(parseValid());
    assert.match(fingerprint, /^sha256:[a-f0-9]{64}$/);
  });

  it('returns sorted ID-token claim names and auth_time without exposing claim values', () => {
    const doc = parseValid({
      tokens: {
        id_token: jwt({
          auth_time: 1_710_000_000,
          email: 'fixture-operator@example.test',
          token_like: 'eyJhbGciOiJub25lIn0.fixture-payload.fixture-signature',
        }),
        access_token: jwt({ exp: 2_000_000_000 }),
        refresh_token: 'test-refresh-token',
      },
    });
    assert.deepEqual(idTokenClaimNames(doc), ['auth_time', 'email', 'token_like']);
    assert.equal(authTime(doc), 1_710_000_000);
  });

  it('returns no ID-token claims or auth_time for malformed tokens and non-numeric auth_time', () => {
    for (const payload of [
      undefined,
      { auth_time: '1_710_000_000' },
      { auth_time: null },
    ]) {
      const doc = parseValid({
        tokens: {
          id_token: payload === undefined ? 'not-a-jwt' : jwt(payload),
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: 'test-refresh-token',
        },
      });
      assert.deepEqual(idTokenClaimNames(doc), payload === undefined ? [] : ['auth_time']);
      assert.equal(authTime(doc), undefined);
    }
  });

  it('prints only claim names and auth_time presence from a temporary CODEX_HOME fixture', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'qlb-codex-home-'));
    const authTimeValue = 1_710_000_000;
    const emailValue = 'fixture-operator@example.test';
    const tokenLikeValue = 'eyJhbGciOiJub25lIn0.fixture-payload.fixture-signature';
    const fixtures = [
      {
        idToken: jwt({ auth_time: authTimeValue, email: emailValue, token_like: tokenLikeValue }),
        expected: '{"claimNames":["auth_time","email","token_like"],"hasAuthTime":true}\n',
      },
      {
        idToken: jwt({ email: emailValue }),
        expected: '{"claimNames":["email"],"hasAuthTime":false}\n',
      },
      {
        idToken: 'not-a-jwt',
        expected: '{"claimNames":[],"hasAuthTime":false}\n',
      },
    ];
    try {
      for (const fixture of fixtures) {
        await writeFile(join(codexHome, 'auth.json'), JSON.stringify(validDocument({
          tokens: {
            id_token: fixture.idToken,
            access_token: jwt({ exp: 2_000_000_000 }),
            refresh_token: 'test-refresh-token',
          },
        })), 'utf8');
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'codex', 'probe-claims', '--json'], {
          encoding: 'utf8',
          env: { CODEX_HOME: codexHome, HOME: codexHome, QLB_HOME: codexHome, QLB_TEST_MODE: '1' },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, fixture.expected);
        assert.equal(result.stderr, '');
        const fullOutput = `${result.stdout}${result.stderr}`;
        assert.equal(redactSecrets(fullOutput, []), fullOutput, 'output contains a token-shaped value');
        for (const value of [String(authTimeValue), emailValue, tokenLikeValue]) {
          assert.equal(fullOutput.includes(value), false, `output exposed fixture claim value: ${value}`);
        }
      }
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it('fails loudly on missing, unreadable, and unstable auth files; uses the configured path; has help but no alias', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qlb-codex-probe-'));
    const qlbHome = join(root, 'qlb');
    const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), ...args],
      { encoding: 'utf8', env: { HOME: qlbHome, QLB_HOME: qlbHome, QLB_TEST_MODE: '1', ...env } },
    );
    try {
      const configuredPath = join(root, 'configured-auth.json');
      await writeFile(configuredPath, JSON.stringify(validDocument({
        tokens: {
          id_token: jwt({ auth_time: 1_710_000_000 }),
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: 'test-refresh-token',
        },
      })), 'utf8');
      const configured = run(['codex', 'probe-claims', '--json'], { QLB_CODEX_AUTH_JSON_PATH: configuredPath });
      assert.equal(configured.status, 0, configured.stderr);
      assert.equal(configured.stdout, '{"claimNames":["auth_time"],"hasAuthTime":true}\n');
      assert.equal(configured.stderr, '');

      const cases: Array<{ name: string; setup: (authPath: string) => Promise<void> }> = [
        { name: 'missing', setup: async () => {} },
        { name: 'unreadable', setup: async (authPath) => { await mkdir(authPath, { recursive: true }); } },
        { name: 'unstable', setup: async (authPath) => { await mkdir(join(authPath, '..'), { recursive: true }); await writeFile(authPath, '{', 'utf8'); } },
      ];
      for (const fixture of cases) {
        const codexHome = join(root, fixture.name);
        const authPath = join(codexHome, 'auth.json');
        await fixture.setup(authPath);
        const result = run(['codex', 'probe-claims', '--json'], { CODEX_HOME: codexHome });
        assert.equal(result.status, 1, `${fixture.name}: ${result.stderr}`);
        assert.equal(result.stdout, '', `${fixture.name} must not emit a false probe result`);
        assert.match(result.stderr, new RegExp(`error: auth file (?:is )?${fixture.name}`));
        assert.equal(result.stderr.includes('hasAuthTime'), false);
      }

      const help = run(['codex', 'probe-claims', '--help']);
      assert.equal(help.status, 0, help.stderr);
      assert.equal(help.stderr, '');
      assert.match(help.stdout, /qlb codex probe-claims/);

      const alias = run(['codex-probe-claims', '--json'], { QLB_CODEX_AUTH_JSON_PATH: configuredPath });
      assert.equal(alias.status, 1);
      assert.equal(alias.stdout, '');
      assert.match(alias.stderr, /codex-probe-claims is not a command/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('record-l40-verified writes codex.l40Verified when auth_time is present', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qlb-l40-receipt-'));
    const codexHome = join(root, 'codex');
    const qlbHome = join(root, 'qlb');
    const dbPath = join(qlbHome, '.qlb', 'qlb.db');
    try {
      await mkdir(codexHome, { recursive: true });
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify(validDocument({
        tokens: {
          id_token: jwt({ auth_time: 1_710_000_000 }),
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: 'test-refresh-token',
        },
      })), 'utf8');
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'codex', 'probe-claims', '--record-l40-verified'], {
        encoding: 'utf8',
        env: { CODEX_HOME: codexHome, HOME: qlbHome, QLB_HOME: qlbHome, QLB_TEST_MODE: '1' },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '{"recorded":true}\n');
      assert.equal(result.stderr, '');
      const { openStore } = require('../src/store') as typeof import('../src/store');
      const store = openStore(dbPath);
      try {
        assert.equal(store.getConfig('codex.l40Verified'), '1');
      } finally {
        store.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('record-l40-verified refuses and writes nothing without auth_time or on a missing file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qlb-l40-refusal-'));
    try {
      for (const fixture of ['no-auth-time', 'missing'] as const) {
        const codexHome = join(root, fixture, 'codex');
        const qlbHome = join(root, fixture, 'qlb');
        const dbPath = join(qlbHome, '.qlb', 'qlb.db');
        if (fixture === 'no-auth-time') {
          await mkdir(codexHome, { recursive: true });
          await writeFile(join(codexHome, 'auth.json'), JSON.stringify(validDocument({
            tokens: {
              id_token: jwt({ email: 'fixture-operator@example.test' }),
              access_token: jwt({ exp: 2_000_000_000 }),
              refresh_token: 'test-refresh-token',
            },
          })), 'utf8');
        }
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'codex', 'probe-claims', '--record-l40-verified'], {
          encoding: 'utf8',
          env: { CODEX_HOME: codexHome, HOME: qlbHome, QLB_HOME: qlbHome, QLB_TEST_MODE: '1' },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 3, result.stderr);
        assert.equal(result.stdout, JSON.stringify({ recorded: false, reason: fixture === 'no-auth-time' ? 'no-auth-time' : 'missing' }) + '\n');
        assert.equal(result.stderr, '');
        assert.equal(existsSync(dbPath), false, `${fixture} receipt attempt created a database`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('no claim value is printed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qlb-l40-output-'));
    const codexHome = join(root, 'codex');
    const qlbHome = join(root, 'qlb');
    const marker = 'distinctive-claim-marker-do-not-print';
    const authTimeValue = 1_710_000_001;
    try {
      await mkdir(codexHome, { recursive: true });
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify(validDocument({
        tokens: {
          id_token: jwt({ auth_time: authTimeValue, marker }),
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: 'test-refresh-token',
        },
      })), 'utf8');
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'codex', 'probe-claims', '--record-l40-verified'], {
        encoding: 'utf8',
        env: { CODEX_HOME: codexHome, HOME: qlbHome, QLB_HOME: qlbHome, QLB_TEST_MODE: '1' },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '{"recorded":true}\n');
      assert.equal(result.stderr, '');
      assert.equal(`${result.stdout}${result.stderr}`.includes(marker), false);
      assert.equal(`${result.stdout}${result.stderr}`.includes(String(authTimeValue)), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes through fsutil, returning its inode after fstat observes mode 0600 before rename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qlb-codex-auth-'));
    const path = join(dir, 'auth.json');
    const originalFstat = fs.fstatSync;
    const originalRename = fs.renameSync;
    const calls: string[] = [];
    let observedMode: number | undefined;
    fs.fstatSync = ((fd: number) => {
      calls.push('fstat');
      const metadata = originalFstat(fd);
      observedMode = metadata.mode & 0o777;
      return metadata;
    }) as typeof fs.fstatSync;
    fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
      calls.push('rename');
      assert.equal(observedMode, 0o600);
      return originalRename(...args);
    }) as typeof fs.renameSync;
    try {
      const doc = parseValid({ unknown_top_level: { retained: true } });
      const inode = await writeCodexAuthAtomic(path, doc);
      const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(written.unknown_top_level, { retained: true });
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal(inode, (await stat(path)).ino);
      assert.deepEqual(calls, ['fstat', 'rename']);
      assert.deepEqual(await readdir(dir), ['auth.json']);
    } finally {
      fs.fstatSync = originalFstat;
      fs.renameSync = originalRename;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes concurrently without leaving temporary files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qlb-codex-auth-'));
    const path = join(dir, 'auth.json');
    const docs = Array.from({ length: 8 }, (_, index) => parseValid({
      unknown_top_level: { writer: index },
      last_refresh: `2026-01-0${index + 1}T00:00:00.000Z`,
    }));
    try {
      await Promise.all(docs.map((doc) => writeCodexAuthAtomic(path, doc)));
      const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      assert.ok(docs.some((doc) => isDeepStrictEqual(written, doc)));
      await assertOnlyAuthJson(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a planted QLB temp fails the concurrent-write check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qlb-codex-auth-'));
    const path = join(dir, 'auth.json');
    try {
      await writeCodexAuthAtomic(path, parseValid());
      await writeFile(join(dir, `.qlb-auth.json.${process.pid}.0123456789abcdef.tmp`), '', 'utf8');
      await assert.rejects(assertOnlyAuthJson(dir), assert.AssertionError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes through a symlinked auth.json without replacing the link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qlb-codex-auth-'));
    const path = join(dir, 'auth.json');
    const target = join(dir, 'actual-auth.json');
    try {
      await writeFile(target, 'old', 'utf8');
      await symlink(target, path);
      const doc = parseValid();
      await writeCodexAuthAtomic(path, doc);
      assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), doc);
      assert.equal((await stat(path)).ino, (await stat(target)).ino);
      assert.equal((await lstat(path)).isSymbolicLink(), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns missing and unreadable reads immediately rather than reporting Codex is writing', async () => {
    let missingReads = 0;
    let missingSleeps = 0;
    const missing = await readCodexAuthStable('/fake/auth.json', {
      intervalMs: 0,
      retries: 5,
      sleep: async () => { missingSleeps += 1; },
      readFile: async () => {
        missingReads += 1;
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.deepEqual(missing, { status: 'missing' });
    assert.equal(missingReads, 1);
    assert.equal(missingSleeps, 0);

    let unreadableReads = 0;
    const unreadable = await readCodexAuthStable('/fake/auth.json', {
      intervalMs: 0,
      retries: 5,
      sleep: async () => { throw new Error('should not sleep'); },
      readFile: async () => {
        unreadableReads += 1;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    assert.deepEqual(unreadable, { status: 'unreadable', code: 'EACCES' });
    assert.equal(unreadableReads, 1);
  });

  it('reports wiped stable documents and retries truncated reads five times before unstable', async () => {
    const wiped = await readCodexAuthStable('/fake/auth.json', {
      intervalMs: 0,
      sleep: async () => {},
      readFile: async () => JSON.stringify({ tokens: {} }),
    });
    assert.deepEqual(wiped, {
      status: 'wiped',
      error: { ok: false, error: 'tokens-empty', status: 'wiped' },
    });

    let reads = 0;
    const unstable = await readCodexAuthStable('/fake/auth.json', {
      intervalMs: 0,
      retries: 5,
      sleep: async () => {},
      readFile: async () => {
        reads += 1;
        return '{';
      },
    });
    assert.deepEqual(unstable, { status: 'unstable' });
    assert.equal(reads, 10);
  });

  it('accepts matching reads after a changing pair settles', async () => {
    const first = JSON.stringify(validDocument({ last_refresh: '2026-01-01T00:00:00.000Z' }));
    const second = JSON.stringify(validDocument({ last_refresh: '2026-01-02T00:00:00.000Z' }));
    const values = [first, second, second, second];
    const stable = await readCodexAuthStable('/fake/auth.json', {
      intervalMs: 0,
      sleep: async () => {},
      readFile: async () => values.shift() ?? second,
    });
    assert.equal(stable.status, 'ok');
    if (stable.status === 'ok') assert.equal(stable.doc.last_refresh, '2026-01-02T00:00:00.000Z');
  });

  it('stable read with stat returns the inode and file hash of the bytes it parsed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qlb-codex-auth-'));
    const path = join(dir, 'auth.json');
    const text = JSON.stringify(validDocument());
    try {
      await writeFile(path, text, 'utf8');
      const result = await readCodexAuthStableWithStat(path, { delayMs: 0 });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') throw new Error('expected stable auth document');
      assert.equal(result.inode, (await stat(path)).ino);
      assert.equal(result.sha256, `sha256-file:${createHash('sha256').update(text, 'utf8').digest('hex')}`);
      assert.deepEqual(result.doc, parseValid());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('equal bytes under two different inodes are not stable', async () => {
    const text = JSON.stringify(validDocument());
    const inodes = [101, 102, 103, 104];
    const result = await readCodexAuthStableWithStat('/fake/auth.json', {
      attempts: 2,
      delayMs: 0,
      openRead: async () => ({ text, ino: inodes.shift() ?? 104 }),
    });
    assert.deepEqual(result, { status: 'unstable' });
  });

  it('a truncated read retries and then reports unstable', async () => {
    let reads = 0;
    const result = await readCodexAuthStableWithStat('/fake/auth.json', {
      attempts: 3,
      delayMs: 0,
      openRead: async () => {
        reads += 1;
        return { text: '{', ino: 101 };
      },
    });
    assert.deepEqual(result, { status: 'unstable' });
    assert.equal(reads, 6);
  });

  it('EACCES and EIO report unreadable with the code', async () => {
    for (const code of ['EACCES', 'EIO']) {
      const result = await readCodexAuthStableWithStat('/fake/auth.json', {
        delayMs: 0,
        openRead: async () => { throw Object.assign(new Error(code), { code }); },
      });
      assert.deepEqual(result, { status: 'unreadable', code });
    }
  });

  it('the file hash is not the refresh-token fingerprint', async () => {
    const text = JSON.stringify(validDocument());
    const result = await readCodexAuthStableWithStat('/fake/auth.json', {
      delayMs: 0,
      openRead: async () => ({ text, ino: 101 }),
    });
    assert.equal(result.status, 'ok');
    if (result.status !== 'ok') throw new Error('expected stable auth document');
    assert.notEqual(result.sha256, codexFingerprint(parseValid()));
    assert.match(result.sha256, /^sha256-file:[a-f0-9]{64}$/);
  });

  it('codexNextRefreshAt matches needsRefresh', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const minute = 60_000;
    const day = 24 * 60 * minute;
    const exps = [now - minute, now + 4 * minute, now + 5 * minute, now + 5 * minute + 1, now + 30 * minute, now + 3 * day];
    const lastRefreshes = [undefined, 'not a date', new Date(now + minute).toISOString(), new Date(now - 8 * day).toISOString(),
      new Date(now - 8 * day + 1_000).toISOString(), new Date(now - minute).toISOString()];
    for (const exp of exps) {
      for (const lastRefresh of lastRefreshes) {
        const doc = parseValid({
          tokens: { id_token: jwt({}), access_token: jwt({ exp: exp / 1_000 }), refresh_token: 'test-refresh-token', account_id: 'stored-account' },
          ...(lastRefresh === undefined ? {} : { last_refresh: lastRefresh }),
        });
        const next = codexNextRefreshAt(doc, now);
        assert.equal(needsRefresh(doc, now), next <= now, `${exp} ${lastRefresh}`);
        assert.ok(next >= now || needsRefresh(doc, now));
      }
    }
    const fresh = parseValid({
      tokens: { id_token: jwt({}), access_token: jwt({ exp: (now + 30 * minute) / 1_000 }), refresh_token: 'test-refresh-token', account_id: 'stored-account' },
      last_refresh: new Date(now - 30 * minute).toISOString(),
    });
    assert.equal(codexNextRefreshAt(fresh, now), now + 25 * minute);
  });
});
