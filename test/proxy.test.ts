import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { setPolicy } from '../src/policy';
import { LoopbackProxy, PROXY_BIND_HOST } from '../src/proxy';
import { openStore } from '../src/store';
import { OPEN_PORT_SITE } from '../test-support/proxy-identity';

/**
 * Automated tests talk only to a local mock `http.createServer`.
 * They never contact Anthropic, OpenAI, ChatGPT, or Codex backends.
 */

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-proxy-'));
  temps.push(dir);
  return dir;
}

async function listenMock(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, port: addr.port, url: `http://127.0.0.1:${addr.port}` };
}

async function startProxy(opts: {
  store: ReturnType<typeof openStore>;
  mockUrl: string;
  idleTimeoutMs?: number;
  onIdle?: () => void;
}): Promise<LoopbackProxy> {
  const dir = tmp();
  const proxy = new LoopbackProxy({
    site: OPEN_PORT_SITE,
    store: opts.store,
    infoPath: join(dir, 'proxy.json'),
    idleTimeoutMs: opts.idleTimeoutMs ?? 60_000,
    getCredentialForAccount: async () => 'upstream-secret',
    upstreams: { anthropicBase: opts.mockUrl, codexBase: opts.mockUrl },
    onIdle: opts.onIdle,
  });
  await proxy.start();
  return proxy;
}

function seedAnthropic(store: ReturnType<typeof openStore>): void {
  store.upsertAccount('acct-a', 'anthropic', 'acct-a');
  for (const bucket of ['5h', '7d']) {
    store.upsertSnapshot('acct-a', bucket, {
      usedPct: 10,
      source: 'provider-poll',
      confidence: 'authoritative',
      fetchedAt: Date.now(),
    });
  }
  setPolicy(store, {
    harness: 'claude-code',
    virtualModel: 'claude-sonnet-5--qlb-high',
    realModel: 'claude-sonnet-5',
    effort: 'high',
  });
}

function seedCodex(store: ReturnType<typeof openStore>, accountId = 'codex-acct'): void {
  store.upsertAccount(accountId, 'openai-codex', accountId);
  for (const bucket of ['primary', 'secondary']) {
    store.upsertSnapshot(accountId, bucket, {
      usedPct: 10,
      source: 'provider-poll',
      confidence: 'authoritative',
      fetchedAt: Date.now(),
    });
  }
  setPolicy(store, {
    harness: 'codex',
    virtualModel: 'gpt-5.4--qlb-high',
    realModel: 'gpt-5.4',
    effort: 'high',
  });
}

async function post(
  port: number,
  path: string,
  body: unknown,
  token: string | null,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: unknown; headers: http.IncomingHttpHeaders }> {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {
      host: `127.0.0.1:${port}`,
      'content-type': 'application/json',
      'content-length': payload.length,
      ...extraHeaders,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = text;
          try {
            json = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('qlb-proxy — loopback helper §4.9.2 / §4.9.3', () => {
  it('binds only to 127.0.0.1 and writes proxy.json mode 0600', async () => {
    const store = openStore(':memory:');
    const mock = await listenMock((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const addr = proxy.address();
      assert.equal(addr.address, PROXY_BIND_HOST);
      const st = statSync(proxy.infoPath);
      assert.equal(st.mode & 0o777, 0o600);
      const info = JSON.parse(readFileSync(proxy.infoPath, 'utf8')) as {
        port: number;
        token: string;
        pid: number;
      };
      assert.equal(info.port, addr.port);
      assert.equal(typeof info.token, 'string');
      assert.ok(info.token.length >= 32);
      assert.equal(info.pid, process.pid);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('starts on a filesystem that refuses chmod, with proxy.json no wider than 0600, and warns', async (t) => {
    const store = openStore(':memory:');
    const mock = await listenMock((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    const fs = require('node:fs') as typeof import('node:fs');
    t.mock.method(fs, 'fchmodSync', () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); });
    const warnings = t.mock.method(console, 'warn', () => {});
    const umask = process.umask(0o022);
    let proxy: LoopbackProxy | undefined;
    try {
      proxy = await startProxy({ store, mockUrl: mock.url });
      assert.equal(statSync(proxy.infoPath).mode & 0o777, 0o600);
      assert.equal(warnings.mock.callCount(), 1);
    } finally {
      process.umask(umask);
      await proxy?.stop();
      mock.server.close();
      store.close();
    }
  });

  it('a proxy.json that cannot be published leaves no listener behind', async (t) => {
    const store = openStore(':memory:');
    const fs = require('node:fs') as typeof import('node:fs');
    const { renameSync } = fs;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (String(to).endsWith('proxy.json')) throw Object.assign(new Error('fixture publish failure'), { code: 'EIO' });
      return renameSync(from, to);
    });
    let port = 0;
    const proxy = new LoopbackProxy({
      site: OPEN_PORT_SITE,
      store,
      infoPath: join(tmp(), 'proxy.json'),
      getCredentialForAccount: async () => 'upstream-secret',
      pauseAfterListen: async () => { port = proxy.address().port; },
    });
    try {
      await assert.rejects(proxy.start(), /fixture publish failure/);
      assert.ok(port > 0);
      const reached = await new Promise<string>((resolve) => {
        const request = http.get({ host: PROXY_BIND_HOST, port, path: '/' }, (res) => { res.resume(); resolve('listening'); });
        request.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
      });
      assert.equal(reached, 'ECONNREFUSED');
    } finally {
      await proxy.stop();
      store.close();
    }
  });

  it('binds a fixed loopback port when `port` is given', async () => {
    const store = openStore(':memory:');
    // Reserve then release a free port so the test is deterministic.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, PROXY_BIND_HOST, () => resolve()));
    const wanted = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const proxy = new LoopbackProxy({
      site: OPEN_PORT_SITE,
      store,
      infoPath: join(tmp(), 'proxy.json'),
      port: wanted,
      getCredentialForAccount: async () => 'upstream-secret',
    });
    try {
      const info = await proxy.start();
      assert.equal(info.port, wanted);
      assert.equal(proxy.address().address, PROXY_BIND_HOST);
    } finally {
      await proxy.stop();
      store.close();
    }
  });

  it('requests without the bearer token get 401 BEFORE the mock upstream is called', async () => {
    const store = openStore(':memory:');
    seedAnthropic(store);
    let hits = 0;
    const mock = await listenMock((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const r = await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [] },
        null,
      );
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { error: 'qlb_unauthorized' });
      assert.equal(hits, 0);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('wrong token is 401 and never reaches the mock upstream', async () => {
    const store = openStore(':memory:');
    seedAnthropic(store);
    let hits = 0;
    const mock = await listenMock((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const r = await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [] },
        'definitely-not-the-token',
      );
      assert.equal(r.status, 401);
      assert.equal(hits, 0);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('correct token is proxied through; upstream sees injected credential, not the proxy token', async () => {
    const store = openStore(':memory:');
    seedAnthropic(store);
    let hits = 0;
    let seenAuth: string | undefined;
    let seenBody: unknown;
    const mock = await listenMock((req, res) => {
      hits += 1;
      seenAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'message', id: 'msg_mock' }));
      });
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const r = await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [] },
        proxy.proxyInfo.token,
      );
      assert.equal(r.status, 200);
      assert.equal(hits, 1);
      assert.equal(seenAuth, 'Bearer upstream-secret');
      assert.ok(seenBody && typeof seenBody === 'object');
      assert.equal((seenBody as { model: string }).model, 'claude-sonnet-5');
      assert.deepEqual(r.json, { type: 'message', id: 'msg_mock' });
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  for (const [name, override] of [
    ['cached/imported', { source: 'poll' as const }],
    ['advisory', { confidence: 'advisory' as const }],
    ['unknown', { confidence: 'unknown' as const }],
    ['stale/expired', { fetchedAt: Date.now() - 300_001 }],
    ['synthetic', { source: 'error' as const }],
    ['cached-after-failure', { failedPoll: true }],
  ] as const) {
    it(`rejects ${name} evidence without contacting the upstream`, async () => {
      const store = openStore(':memory:');
      store.upsertAccount('acct-a', 'anthropic', 'acct-a');
      const fetchedAt = 'fetchedAt' in override ? override.fetchedAt : Date.now() - 10_000;
      for (const bucket of ['5h', '7d']) {
        store.upsertSnapshot('acct-a', bucket, {
          usedPct: 10,
          source: 'source' in override ? override.source : 'provider-poll',
          confidence: 'confidence' in override ? override.confidence : 'authoritative',
          fetchedAt,
        });
      }
      if ('failedPoll' in override) {
        store.recordUsagePollResult('anthropic', 'acct-a', {
          attemptedAt: Math.floor(Date.now() / 1000), status: 'http-500',
        });
      }
      setPolicy(store, {
        harness: 'claude-code',
        virtualModel: 'claude-sonnet-5--qlb-high',
        realModel: 'claude-sonnet-5',
        effort: 'high',
      });
      let hits = 0;
      let creds = 0;
      const mock = await listenMock((_req, res) => {
        hits += 1;
        res.writeHead(200);
        res.end('{}');
      });
      const proxy = new LoopbackProxy({
        site: OPEN_PORT_SITE,
        store,
        infoPath: join(tmp(), 'proxy.json'),
        idleTimeoutMs: 60_000,
        getCredentialForAccount: async () => { creds += 1; return 'secret'; },
        upstreams: { anthropicBase: mock.url, codexBase: mock.url },
      });
      await proxy.start();
      try {
        const response = await post(
          proxy.proxyInfo.port,
          '/v1/messages',
          { model: 'claude-sonnet-5--qlb-high', messages: [] },
          proxy.proxyInfo.token,
        );
        assert.equal(response.status, 503);
        assert.equal((response.json as { error?: string }).error, 'UNAVAILABLE');
        assert.equal(hits, 0);
        assert.equal(creds, 0);
      } finally {
        await proxy.stop();
        mock.server.close();
        store.close();
      }
    });
  }

  it('claude-code harness: generic client gets Claude Code OAuth identity injected upstream', async () => {
    const store = openStore(':memory:');
    seedAnthropic(store);
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenBody: { system?: unknown } = {};
    const mock = await listenMock((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      // Generic client: third-party-style headers, plain string system, own betas.
      const r = await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [], system: 'You are Hermes.' },
        proxy.proxyInfo.token,
        { 'anthropic-beta': 'interleaved-thinking-2025-05-14', 'user-agent': 'python-sdk/1.0' },
      );
      assert.equal(r.status, 200);
      const betas = String(seenHeaders['anthropic-beta']).split(',');
      assert.ok(betas.includes('interleaved-thinking-2025-05-14'), 'client betas preserved');
      assert.ok(betas.includes('oauth-2025-04-20'));
      assert.ok(betas.includes('claude-code-20250219'));
      assert.match(String(seenHeaders['user-agent']), /^claude-code\/\d+\.\d+\.\d+ \(external, cli\)$/);
      assert.equal(seenHeaders['x-app'], 'cli');
      const sys = seenBody.system as Array<{ type: string; text: string }>;
      assert.ok(Array.isArray(sys));
      assert.equal(sys[0].text, "You are Claude Code, Anthropic's official CLI for Claude.");
      assert.equal(sys[1].text, 'You are Hermes.');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('claude-code harness: a client already sending the identity is forwarded unchanged', async () => {
    const store = openStore(':memory:');
    seedAnthropic(store);
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenBody: { system?: unknown } = {};
    const mock = await listenMock((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200);
        res.end('{}');
      });
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const system = [
        { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: 'text', text: 'rest' },
      ];
      await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [], system },
        proxy.proxyInfo.token,
        {
          'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219',
          'user-agent': 'claude-code/2.1.99 (external, cli)',
          'x-app': 'cli',
        },
      );
      assert.equal(seenHeaders['anthropic-beta'], 'oauth-2025-04-20,claude-code-20250219');
      assert.equal(seenHeaders['user-agent'], 'claude-code/2.1.99 (external, cli)');
      assert.deepEqual(seenBody.system, system);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('unmapped virtual model returns 400 with zero calls to the mock upstream', async () => {
    const store = openStore(':memory:');
    store.upsertAccount('acct-a', 'anthropic', 'acct-a');
    let hits = 0;
    const mock = await listenMock((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const r = await post(
        proxy.proxyInfo.port,
        '/v1/messages',
        { model: 'claude-sonnet-5--qlb-high', messages: [] },
        proxy.proxyInfo.token,
      );
      assert.equal(r.status, 400);
      const body = r.json as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, 'error');
      assert.equal(body.error.type, 'invalid_request_error');
      assert.match(body.error.message, /no policy for model/);
      assert.equal(hits, 0);

      const r2 = await post(
        proxy.proxyInfo.port,
        '/backend-api/codex/responses',
        { model: 'unmapped-codex' },
        proxy.proxyInfo.token,
      );
      assert.equal(r2.status, 400);
      const cbody = r2.json as { detail: string };
      assert.match(cbody.detail, /no policy for model 'unmapped-codex'/);
      assert.equal(hits, 0);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it("slot-id request replaces a client-sent chatgpt-account-id with the slot's value", async () => {
    const store = openStore(':memory:');
    const accountId = 'slot-user:slot-account';
    seedCodex(store, accountId);
    (store as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare(`INSERT INTO codex_slots (
      account_id, chatgpt_user_id, chatgpt_account_id, added_at
    ) VALUES (?, ?, ?, ?)`)
      .run(accountId, 'slot-user', 'stored-account', Date.now());
    let seenHeader: string | string[] | undefined;
    const mock = await listenMock((req, res) => {
      seenHeader = req.headers['chatgpt-account-id'];
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token,
        { 'chatgpt-account-id': 'client-sent-account' });
      assert.equal(response.status, 200);
      assert.equal(seenHeader, 'stored-account');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('bare legacy request replaces a client-sent chatgpt-account-id with the id itself', async () => {
    const store = openStore(':memory:');
    seedCodex(store, 'bare-legacy-account');
    let seenHeader: string | string[] | undefined;
    const mock = await listenMock((req, res) => {
      seenHeader = req.headers['chatgpt-account-id'];
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token,
        { 'ChatGPT-Account-Id': 'client-sent-account' });
      assert.equal(response.status, 200);
      assert.equal(seenHeader, 'bare-legacy-account');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('codex-default request drops a client-sent chatgpt-account-id', async () => {
    const store = openStore(':memory:');
    seedCodex(store, 'codex-default');
    const seenHeaders: Array<string | string[] | undefined> = [];
    const mock = await listenMock((req, res) => {
      seenHeaders.push(req.headers['chatgpt-account-id']);
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      for (const name of ['chatgpt-account-id', 'ChatGPT-Account-Id']) {
        const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
          { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token,
          { [name]: 'attacker' });
        assert.equal(response.status, 200);
      }
      assert.deepEqual(seenHeaders, [undefined, undefined]);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it("codex request to a slot-id account sends the slot's chatgpt_account_id", async () => {
    const store = openStore(':memory:');
    const accountId = 'slot-user:slot-account';
    seedCodex(store, accountId);
    (store as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare(`INSERT INTO codex_slots (
      account_id, chatgpt_user_id, chatgpt_account_id, added_at
    ) VALUES (?, ?, ?, ?)`)
      .run(accountId, 'slot-user', 'stored-account', Date.now());
    let seenHeader: string | string[] | undefined;
    const mock = await listenMock((req, res) => {
      seenHeader = req.headers['chatgpt-account-id'];
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token);
      assert.equal(response.status, 200);
      assert.equal(seenHeader, 'stored-account');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('codex request to a bare legacy account sends the id itself', async () => {
    const store = openStore(':memory:');
    seedCodex(store, 'bare-legacy-account');
    let seenHeader: string | string[] | undefined;
    const mock = await listenMock((req, res) => {
      seenHeader = req.headers['chatgpt-account-id'];
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token);
      assert.equal(response.status, 200);
      assert.equal(seenHeader, 'bare-legacy-account');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('codex request to codex-default sends no chatgpt-account-id', async () => {
    const store = openStore(':memory:');
    seedCodex(store, 'codex-default');
    let seenHeader: string | string[] | undefined;
    const mock = await listenMock((req, res) => {
      seenHeader = req.headers['chatgpt-account-id'];
      res.writeHead(200);
      res.end('{}');
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const response = await post(proxy.proxyInfo.port, '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' }, proxy.proxyInfo.token);
      assert.equal(response.status, 200);
      assert.equal(seenHeader, undefined);
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('response headers from the mock upstream are written to the snapshot cache', async () => {
    const store = openStore(':memory:');
    seedCodex(store);
    const mock = await listenMock((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-codex-primary-used-percent': '41.5',
        'x-codex-secondary-used-percent': '12',
        'x-codex-primary-reset-after-seconds': '3600',
      });
      res.end(JSON.stringify({ id: 'resp_mock' }));
    });
    const proxy = await startProxy({ store, mockUrl: mock.url });
    try {
      const r = await post(
        proxy.proxyInfo.port,
        '/backend-api/codex/responses',
        { model: 'gpt-5.4--qlb-high', input: 'hi' },
        proxy.proxyInfo.token,
      );
      assert.equal(r.status, 200);
      const primary = store.getSnapshot('codex-acct', 'primary');
      const secondary = store.getSnapshot('codex-acct', 'secondary');
      assert.ok(primary);
      assert.equal(primary.usedPct, 41.5);
      assert.equal(primary.source, 'provider-headers');
      assert.equal(primary.confidence, 'authoritative');
      assert.ok(secondary);
      assert.equal(secondary.usedPct, 12);
      assert.equal(secondary.source, 'provider-headers');
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });

  it('idle-exit closes the server after a short inactivity timeout', async () => {
    const store = openStore(':memory:');
    const mock = await listenMock((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    let idled = false;
    const proxy = await startProxy({
      store,
      mockUrl: mock.url,
      idleTimeoutMs: 150,
      onIdle: () => {
        idled = true;
      },
    });
    try {
      assert.ok(proxy.address());
      await delay(400);
      assert.equal(idled, true);
      assert.throws(() => proxy.address());
    } finally {
      await proxy.stop();
      mock.server.close();
      store.close();
    }
  });
});
