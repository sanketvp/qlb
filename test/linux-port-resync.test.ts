import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { MockKeychain, qlbKeychainService } from '../src/keychain';
import type { LinuxPortSite } from '../src/linux-stage';
import { bindDetectAndResync, createNativeCredentialReader } from '../src/native-resync';
import { setPolicy } from '../src/policy';
import { LoopbackProxy } from '../src/proxy';
import { openStore, type Store } from '../src/store';
import { withProcessSite } from '../test-support/process-site';
import { OPEN_PORT_SITE } from '../test-support/proxy-identity';

const ACCOUNT = 'acct-1';
const SERVICE = qlbKeychainService('openai-codex', ACCOUNT);
const REFUSED: Array<[LinuxPortSite, string]> = [
  [{ platform: 'linux', stage: 'dark' }, 'linux-port-dark'],
  [{ platform: 'linux', stage: 'm1' }, 'linux-m2-pending'],
];
const OPEN: LinuxPortSite[] = [{ platform: 'linux', stage: 'm2' }, { platform: 'darwin', stage: 'dark' }, { platform: 'darwin', stage: 'm1' }];

/** A home where QLB owns Pi's Codex login `acct-1` and Pi's `auth.json` holds a grant QLB has no copy of. */
function ownedCodexHome(root: string): { store: Store; authPath: string } {
  const authPath = join(root, '.pi', 'agent', 'auth.json');
  mkdirSync(join(root, '.pi', 'agent'), { recursive: true });
  writeFileSync(authPath, `${JSON.stringify({
    'openai-codex': { type: 'oauth', access: 'native-access', refresh: 'native-refresh', expires: 4_102_444_800_000, accountId: ACCOUNT },
  })}\n`);
  mkdirSync(join(root, '.qlb'), { recursive: true });
  const store = openStore(join(root, '.qlb', 'qlb.db'));
  store.upsertAccount(ACCOUNT, 'openai-codex', ACCOUNT);
  store.upsertMigration('pi-openai-codex', 'QLB_OWNED', JSON.stringify({ accounts: [{ id: ACCOUNT }] }));
  return { store, authPath };
}

function inRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'qlb-linux-resync-'));
  return Promise.resolve(run(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

function resyncAt(store: Store, keychain: MockKeychain, authPath: string, linuxSite?: LinuxPortSite) {
  const readNativeCredential = createNativeCredentialReader({ poolFilePath: join(authPath, '..', 'unused'), authJsonPath: authPath });
  return bindDetectAndResync({ store, keychain, readNativeCredential, ...(linuxSite === undefined ? {} : { linuxSite }) });
}

describe('native resync of a Pi-owned provider at the Linux port stages', () => {
  it('below m2 on Linux refuses before it reads or writes a credential', async () => {
    for (const [site, refusal] of REFUSED) {
      await inRoot(async (root) => {
        const { store, authPath } = ownedCodexHome(root);
        const keychain = new MockKeychain();
        try {
          assert.deepEqual(await resyncAt(store, keychain, authPath, site)(ACCOUNT, 'openai-codex'), { resynced: false, reason: refusal });
          for (const provider of ['xai', 'kimi-coding', 'openrouter']) {
            assert.deepEqual(await resyncAt(store, keychain, authPath, site)(ACCOUNT, provider), { resynced: false, reason: refusal }, provider);
          }
          assert.throws(() => keychain.getSync(SERVICE, ACCOUNT), /item not found/);
        } finally { store.close(); }
      });
    }
  });

  it('a caller that names no site gets this process\'s site, so it cannot skip the stage check (SAN-405)', async () => {
    for (const [site, refusal] of REFUSED) {
      await inRoot(async (root) => {
        const { store, authPath } = ownedCodexHome(root);
        const keychain = new MockKeychain();
        try {
          const result = await withProcessSite(site, () => resyncAt(store, keychain, authPath)(ACCOUNT, 'openai-codex'));
          assert.deepEqual(result, { resynced: false, reason: refusal });
          assert.throws(() => keychain.getSync(SERVICE, ACCOUNT), /item not found/);
        } finally { store.close(); }
      });
    }
  });

  it('at m2 and on macOS writes the drifted grant as before', async () => {
    for (const site of OPEN) {
      await inRoot(async (root) => {
        const { store, authPath } = ownedCodexHome(root);
        const keychain = new MockKeychain();
        try {
          const result = await resyncAt(store, keychain, authPath, site)(ACCOUNT, 'openai-codex');
          assert.equal(result.resynced, true, `${JSON.stringify(site)}: ${result.reason}`);
          assert.match(keychain.getSync(SERVICE, ACCOUNT), /native-access/);
        } finally { store.close(); }
      });
    }
  });

  it('keeps Anthropic open below m2', async () => {
    await inRoot(async (root) => {
      const { store, authPath } = ownedCodexHome(root);
      try {
        const result = await resyncAt(store, new MockKeychain(), authPath, { platform: 'linux', stage: 'm1' })(ACCOUNT, 'anthropic');
        assert.doesNotMatch(result.reason, /linux-/);
      } finally { store.close(); }
    });
  });
});

describe('the production resync bindings', () => {
  it('every one in src/ passes the entry\'s Linux port site', () => {
    const src = join(__dirname, '..', '..', 'src');
    const calls = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && entry.name !== 'native-resync.ts')
      .flatMap((entry) => {
        const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
        return [...text.matchAll(/bindDetectAndResync\(\{([\s\S]*?)\n {4}\}\)/g)].map((match) => ({ file: entry.name, args: match[1] }));
      });
    assert.deepEqual(calls.map(({ file }) => file), ['app.ts', 'app.ts']);
    for (const { file, args } of calls) assert.match(args, /\n {6}linuxSite: linuxPortSite\(\),$/, file);
  });
});

describe('the proxy at Linux stage m1', () => {
  it('an upstream 401 on a Codex account writes no credential', async () => {
    await inRoot(async (root) => {
      const { store, authPath } = ownedCodexHome(root);
      for (const bucket of ['primary', 'secondary']) {
        store.upsertSnapshot(ACCOUNT, bucket, { usedPct: 10, source: 'provider-poll', confidence: 'authoritative', fetchedAt: Date.now() });
      }
      setPolicy(store, { harness: 'codex', virtualModel: 'gpt-5.4--qlb-high', realModel: 'gpt-5.4', effort: 'high' });
      const upstream = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"revoked"}'); });
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const keychain = new MockKeychain();
      const proxy = new LoopbackProxy({
        site: OPEN_PORT_SITE, store, infoPath: join(root, 'proxy.json'), idleTimeoutMs: 60_000,
        getCredentialForAccount: async () => 'owned-access',
        resyncFromNative: resyncAt(store, keychain, authPath, { platform: 'linux', stage: 'm1' }),
        upstreams: { anthropicBase: url, codexBase: url },
      });
      await proxy.start();
      try {
        const status = await new Promise<number>((resolve, reject) => {
          const body = Buffer.from(JSON.stringify({ model: 'gpt-5.4--qlb-high', input: 'hi' }));
          const req = http.request({
            hostname: '127.0.0.1', port: proxy.proxyInfo.port, path: '/backend-api/codex/responses', method: 'POST',
            headers: { authorization: `Bearer ${proxy.proxyInfo.token}`, 'content-type': 'application/json', 'content-length': body.length },
          }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
          req.on('error', reject);
          req.end(body);
        });
        assert.equal(status, 401);
        assert.throws(() => keychain.getSync(SERVICE, ACCOUNT), /item not found/);
        assert.deepEqual(store.listDecisions().filter((d) => d.mode === 'native_resync').map((d) => d.reason), ['linux-m2-pending']);
      } finally {
        await proxy.stop();
        upstream.close();
        store.close();
      }
    });
  });
});

describe('qlb native-resync through the built CLI', () => {
  const REPO = join(__dirname, '..', '..');
  const preload = (name: string): string => join(__dirname, '..', 'test-support', `${name}.js`);
  const tree = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => relative(root, join(entry.parentPath, entry.name))).sort();
  const run = (root: string, preloads: string[], provider = 'openai-codex') => spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', ...preloads.flatMap((name) => ['--require', preload(name)]),
    join(REPO, 'dist', 'cli.js'), 'native-resync', '--provider', provider, '--account', ACCOUNT,
  ], { encoding: 'utf8', cwd: root, timeout: 60_000, env: { PATH: process.env.PATH, QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root } });

  it('on Linux at dark and m1 refuses openai-codex before it opens the store', async () => {
    for (const [preloads, refusal] of [[['linux-platform'], 'linux-port-dark'], [['linux-platform', 'linux-port-m1'], 'linux-m2-pending']] as const) {
      await inRoot((root) => {
        ownedCodexHome(root).store.close();
        const before = tree(root);
        const result = run(root, [...preloads]);
        assert.deepEqual([result.status, result.stdout, result.stderr], [3, '', `qlb native-resync: refused: ${refusal}\n`]);
        assert.deepEqual(tree(root), before);
      });
    }
  });

  it('at m2 and on macOS resyncs it as before', async () => {
    for (const preloads of [['linux-platform', 'linux-port-open'], ['darwin-platform'], ['darwin-platform', 'linux-port-open']]) {
      await inRoot((root) => {
        ownedCodexHome(root).store.close();
        const result = run(root, preloads);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^resynced: /, preloads.join(','));
      });
    }
  });
});
