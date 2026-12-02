import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createCodexAdapter } from '../src/adapters/codex';
import { readCodexAuthFromDisk, sendCodexRequestDefault } from '../src/codex-gate';
import { runCodexAddCommand } from '../src/commands/codex-add';
import { defaultConfig, resolveCodexAuthPath, type QlbConfig } from '../src/config';
import { doctorQlb, initializeQlb, inspectProviders } from '../src/diagnostics';
import { MockKeychain } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { defaultNativePathForHarness } from '../src/retire';
import { openStore } from '../src/store';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

const AUTH = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-account' } }),
    access_token: jwt({ exp: 2_000_000_000 }),
    refresh_token: 'fixture-refresh',
    account_id: 'fixture-account',
  },
});

async function withCodexHome<T>(fn: (codexHome: string, root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-home-'));
  const codexHome = join(root, 'codex-home');
  const previous = process.env.CODEX_HOME;
  try {
    mkdirSync(codexHome, { mode: 0o700 });
    writeFileSync(join(codexHome, 'auth.json'), AUTH, { mode: 0o600 });
    process.env.CODEX_HOME = codexHome;
    return await fn(codexHome, root);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

describe('Codex auth.json path resolution', () => {
  it('CODEX_HOME wins over the configured path; an empty CODEX_HOME does not', () => {
    const configured = { codexAuthJsonPath: '/configured/auth.json' };
    assert.equal(resolveCodexAuthPath({ CODEX_HOME: '/codex-home' }, configured), '/codex-home/auth.json');
    assert.equal(resolveCodexAuthPath({}, configured), '/configured/auth.json');
    assert.equal(resolveCodexAuthPath({ CODEX_HOME: '' }, configured), '/configured/auth.json');
  });

  it('the usage adapter reads auth.json under CODEX_HOME', async () => {
    await withCodexHome(async (codexHome) => {
      const read: string[] = [];
      const adapter = createCodexAdapter({ readAuth: async (path) => { read.push(path); return AUTH; } });
      await adapter.fetchSnapshots();
      assert.deepEqual(read, [join(codexHome, 'auth.json')]);
    });
  });

  it('the Codex gate reads auth.json under CODEX_HOME', async () => {
    await withCodexHome(async () => {
      assert.equal((await readCodexAuthFromDisk())?.accountId, 'fixture-account');
    });
  });

  it('the Codex gate sender reads auth.json under CODEX_HOME', async () => {
    await withCodexHome(async (codexHome) => {
      rmSync(join(codexHome, 'auth.json'));
      await assert.rejects(sendCodexRequestDefault({}, 'fixture'), { message: `no valid Codex credentials in ${join(codexHome, 'auth.json')} (read-only)` });
    });
  });

  it('doctor looks for stray temps beside auth.json under CODEX_HOME', async () => {
    await withCodexHome(async (codexHome, root) => {
      const stray = join(codexHome, '.qlb-auth.json.999999999.aaaaaaaaaaaaaaaa.tmp');
      writeFileSync(stray, '{}');
      const old = new Date(Date.now() - 120_000);
      utimesSync(stray, old, old);
      const config = { ...defaultConfig(root), dbPath: join(root, 'qlb.db'), codexAuthJsonPath: join(root, 'configured', 'auth.json') };
      const report = await doctorQlb(config, {
        command: () => '', hostCommand: () => '', keychain: new MockKeychain(), piProcessList: () => '', cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [],
      });
      assert.match(report.checks.find((row) => row.name === 'fs:stray-temps')?.message ?? '', /\.qlb-auth\.json\.999999999\.aaaaaaaaaaaaaaaa\.tmp/);
    });
  });

  it('retire targets auth.json under CODEX_HOME', async () => {
    await withCodexHome((codexHome) => {
      assert.equal(defaultNativePathForHarness('codex-cli'), join(codexHome, 'auth.json'));
    });
  });

  it('the codex add guard watches auth.json under CODEX_HOME', async () => {
    await withCodexHome(async (codexHome, root) => {
      const dbPath = join(root, 'qlb.db');
      const seed = openStore(dbPath);
      beginCutover(seed, 1);
      seed.close();
      const watched: string[] = [];
      const ctx: CommandContext = {
        stdout: () => undefined, stderr: () => undefined,
        env: { QLB_TEST_MODE: '1', HOME: root, QLB_HOME: join(root, 'qlb'), CODEX_HOME: codexHome },
        config: { dbPath, codexAuthJsonPath: join(root, 'configured-auth.json') } as CommandContext['config'],
        loadConfig: () => { throw new Error('not used'); }, home: root,
        registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
      };
      assert.equal(await runCodexAddCommand([], ctx, {
        openStore,
        add: async (input) => { watched.push(input.nativeAuthPath); return { added: true, slotId: 'fixture-user:fixture-account' } as never; },
        productionDeps: () => ({}) as never,
      }), 0);
      assert.deepEqual(watched, [join(codexHome, 'auth.json')]);
    });
  });

  it('doctor reports the Codex credential under CODEX_HOME', async () => {
    await withCodexHome((codexHome, root) => {
      const config = { dbPath: join(root, 'qlb.db'), codexAuthJsonPath: join(root, 'configured-auth.json') } as QlbConfig;
      const codex = inspectProviders(config, () => '').find((provider) => provider.provider === 'openai-codex');
      assert.equal(codex?.level, 'PASS');
      assert.equal(codex?.source, join(codexHome, 'auth.json'));
    });
  });

  it('doctor names CODEX_HOME, not the overridden setting, when the login under CODEX_HOME is missing', async () => {
    await withCodexHome((codexHome, root) => {
      rmSync(join(codexHome, 'auth.json'));
      const configured = join(root, 'configured-auth.json');
      writeFileSync(configured, AUTH);
      const config = { dbPath: join(root, 'qlb.db'), codexAuthJsonPath: configured } as QlbConfig;
      const codex = inspectProviders(config, () => '').find((provider) => provider.provider === 'openai-codex');
      assert.equal(codex?.level, 'WARN');
      assert.equal(codex?.envVar, 'CODEX_HOME');
    });
  });

  it('qlb init does not save a configured Codex path that CODEX_HOME overrode', async () => {
    await withCodexHome((_codexHome, root) => {
      const config = { ...defaultConfig(root), codexAuthJsonPath: join(root, 'never-existed', 'auth.json'), configPath: join(root, 'qlb', 'config.json') };
      initializeQlb(config, () => '');
      assert.equal(existsSync(config.configPath), true);
      assert.equal('codexAuthJsonPath' in JSON.parse(readFileSync(config.configPath, 'utf8')), false);
    });
  });
});
