import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { kimiAdapter } from '../src/adapters/kimi';
import { createOpenRouterAdapter } from '../src/adapters/openrouter';
import { xaiAdapter } from '../src/adapters/xai';
import { CODEX_BACKEND_URL, sendCodexRequestDefault } from '../src/codex-gate';
import { config } from '../src/config';
import { fetchWithinOrigin } from '../src/credentialed-fetch';
import { defaultRehearseFn } from '../src/migration';
import { openStore, setStoreForTests } from '../src/store';
import { KIMI_USAGE_URL, probeKimiCodingUsage } from '../src/usage/kimi-coding';
import { CODEX_USAGE_WHAM_URL, probeCodexUsage } from '../src/usage/openai-codex';

const realFetch = globalThis.fetch;
const realCodexHome = process.env.CODEX_HOME;

afterEach(() => {
  globalThis.fetch = realFetch;
  setStoreForTests(null);
  if (realCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = realCodexHome;
});

interface Seen { line: string; authorization: string | undefined }

interface Loopback { origin: string; seen: Seen[]; close(): Promise<void> }

interface Answer { body: unknown; headers?: Record<string, string> }

async function loopback(answer: Answer, redirect?: { status: number; location: string }): Promise<Loopback> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ line: `${request.method} ${request.url}`, authorization: request.headers.authorization });
    request.resume();
    if (redirect !== undefined && request.url !== '/landed') {
      response.writeHead(redirect.status, { Location: redirect.location }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json', ...answer.headers }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function routed(providerOrigin: string, server: Pick<Loopback, 'origin'>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    return realFetch(url.startsWith(providerOrigin) ? `${server.origin}${url.slice(providerOrigin.length)}` : url, init);
  }) as typeof fetch;
}

function tempStore(): void {
  setStoreForTests(openStore(join(mkdtempSync(join(tmpdir(), 'qlb-credential-redirect-')), 'qlb.db')));
}

function writeFixture(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const codexAuth = {
  tokens: { id_token: 'fixture-id', access_token: 'fixture-access', refresh_token: 'fixture-refresh', account_id: 'acct-fixture' },
};

function staged(provider: string) {
  return {
    id: provider === 'openai-codex' ? 'codex-default' : `${provider}-default`,
    provider,
    label: provider,
    fingerprint: 'fixture',
    grant: { access: 'fixture-access', refresh: 'fixture-refresh', expires: 0, generation: 1 },
  };
}

const RATE_LIMIT_HEADERS = {
  'x-ratelimit-limit-tokens': '100', 'x-ratelimit-remaining-tokens': '90',
  'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '9',
};

interface Caller {
  name: string;
  url: string;
  method: 'GET' | 'POST';
  answer: Answer;
  succeeded(fetchFn: typeof fetch): Promise<boolean>;
}

const CALLERS: Caller[] = [
  {
    name: 'kimi adapter', url: 'https://api.kimi.com/coding/v1/usages', method: 'GET',
    answer: { body: { usage: { limit: '100', used: '1', remaining: '99' } } },
    async succeeded(fetchFn) {
      tempStore();
      writeFixture(config.kimiCredentialsFile, 'sk-kimi-FIXTURE');
      globalThis.fetch = fetchFn;
      const [snapshot] = await kimiAdapter.fetchSnapshots();
      return snapshot?.error === undefined;
    },
  },
  {
    name: 'xai adapter', url: 'https://api.x.ai/v1/chat/completions', method: 'POST',
    answer: { body: {}, headers: RATE_LIMIT_HEADERS },
    async succeeded(fetchFn) {
      tempStore();
      writeFixture(config.piAuthJsonPath, JSON.stringify({ xai: { access: 'fixture-access', expires: Date.now() + 3_600_000 } }));
      globalThis.fetch = fetchFn;
      const [snapshot] = await xaiAdapter.fetchSnapshots();
      return snapshot?.error === undefined;
    },
  },
  {
    name: 'openrouter adapter', url: 'https://openrouter.ai/api/v1/credits', method: 'GET',
    answer: { body: { data: { total_credits: 10, total_usage: 1 } } },
    async succeeded(fetchFn) {
      const adapter = createOpenRouterAdapter({
        readKey: async () => 'fixture-key',
        fetchFn,
        fetchAndCacheFn: (_accountId, fetcher) => fetcher(),
        upsertAccount: () => {},
      });
      const [snapshot] = await adapter.fetchSnapshots();
      return snapshot?.error === undefined;
    },
  },
  {
    name: 'kimi-coding usage probe', url: KIMI_USAGE_URL, method: 'GET',
    answer: { body: { usage: {} } },
    async succeeded(fetchFn) {
      return (await probeKimiCodingUsage({ access: 'fixture-access', fetchFn })).status === 200;
    },
  },
  {
    name: 'codex usage probe', url: CODEX_USAGE_WHAM_URL, method: 'GET',
    answer: { body: { primary: { used_percent: 12, window_minutes: 300 } } },
    async succeeded(fetchFn) {
      return (await probeCodexUsage({ auth: codexAuth, fetchFn, readRollout: async () => [] })).source === 'wham';
    },
  },
  ...([
    ['xai', 'https://api.x.ai/v1/chat/completions', 'POST', {}],
    ['kimi-coding', 'https://api.kimi.com/coding/v1/usages', 'GET', {}],
    ['openai-codex', 'https://chatgpt.com/backend-api/codex/responses', 'POST', {}],
    ['openrouter', 'https://openrouter.ai/api/v1/credits', 'GET', {}],
  ] as const).map(([provider, url, method, body]): Caller => ({
    name: `migrate rehearse ${provider}`, url, method, answer: { body },
    async succeeded(fetchFn) {
      globalThis.fetch = fetchFn;
      return (await defaultRehearseFn(staged(provider))).ok;
    },
  })),
  {
    name: 'codex gate G1', url: CODEX_BACKEND_URL, method: 'POST',
    answer: { body: {} },
    async succeeded(fetchFn) {
      const home = mkdtempSync(join(tmpdir(), 'qlb-credential-redirect-codex-'));
      writeFixture(join(home, 'auth.json'), JSON.stringify(codexAuth));
      process.env.CODEX_HOME = home;
      globalThis.fetch = fetchFn;
      const { status } = await sendCodexRequestDefault({ model: 'fixture' }, 'G1-1');
      return status >= 200 && status < 300;
    },
  },
];

async function neverEnding(status: number, location: (origin: string) => string): Promise<{ origin: string; seen: Seen[]; stop(): Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ line: `${request.method} ${request.url}`, authorization: request.headers.authorization });
    request.resume();
    response.writeHead(status, { Location: location(origin) }).write('moved');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    seen,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const UNBOUNDED_CALLERS: Array<{ name: string; url: string; status: number; location(origin: string): string; run(fetchFn: typeof fetch): Promise<unknown> }> = [
  {
    name: 'kimi-coding usage probe on a cross-origin 302', url: KIMI_USAGE_URL, status: 302,
    location: () => 'http://127.0.0.2:9/landed',
    run: (fetchFn) => probeKimiCodingUsage({ access: 'fixture-access', fetchFn }),
  },
  {
    name: 'codex gate G1 on a same-origin 307', url: CODEX_BACKEND_URL, status: 307,
    location: (origin) => `${origin}/landed`,
    run: (fetchFn) => {
      const home = mkdtempSync(join(tmpdir(), 'qlb-credential-redirect-codex-'));
      writeFixture(join(home, 'auth.json'), JSON.stringify(codexAuth));
      process.env.CODEX_HOME = home;
      globalThis.fetch = fetchFn;
      return sendCodexRequestDefault({ model: 'fixture' }, 'G1-1');
    },
  },
];

describe('a same-origin redirect whose body never ends', () => {
  it('follows it for the kimi-coding usage probe without reading the body', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      if (request.url !== '/landed') {
        response.writeHead(302, { Location: '/landed' }).write('moved');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ usage: {} }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<'stalled'>((resolve) => { timer = setTimeout(() => resolve('stalled'), 5_000); });
      const result = await Promise.race([probeKimiCodingUsage({ access: 'fixture-access', fetchFn: routed(new URL(KIMI_USAGE_URL).origin, { origin }) }), stalled]);
      clearTimeout(timer);
      assert.equal(result === 'stalled' ? result : result.status, 200);
      assert.deepEqual(seen, [`GET ${new URL(KIMI_USAGE_URL).pathname}`, 'GET /landed']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('a returned 3xx whose body never ends', { concurrency: true }, () => {
  for (const caller of UNBOUNDED_CALLERS) {
    it(`${caller.name} settles within its deadline`, async () => {
      const server = await neverEnding(caller.status, caller.location);
      let timer: NodeJS.Timeout | undefined;
      try {
        const stalled = new Promise<'stalled'>((resolve) => { timer = setTimeout(() => resolve('stalled'), 15_000); });
        const settled = caller.run(routed(new URL(caller.url).origin, server)).then(() => 'settled' as const, () => 'settled' as const);
        assert.equal(await Promise.race([settled, stalled]), 'settled');
        assert.equal(server.seen.length, 1);
      } finally {
        clearTimeout(timer);
        await server.stop();
      }
    });
  }
});

describe('fetchWithinOrigin', () => {
  it('with redirects: refuse returns a same-origin 302 after one call; by default it follows it', async () => {
    const run = async (redirects?: 'refuse') => {
      const seen: string[] = [];
      const fetchFn = async (url: string) => {
        seen.push(url);
        return url.endsWith('/landed') ? new Response('{}', { status: 200 }) : new Response(null, { status: 302, headers: { Location: '/landed' } });
      };
      const response = await fetchWithinOrigin(fetchFn, {
        url: 'https://provider.invalid/start', method: 'GET', headers: { Authorization: 'Bearer fixture' }, signal: AbortSignal.timeout(5_000),
        ...(redirects === undefined ? {} : { redirects }),
      });
      return { status: response.status, seen };
    };
    assert.deepEqual(await run('refuse'), { status: 302, seen: ['https://provider.invalid/start'] });
    assert.deepEqual(await run(), { status: 200, seen: ['https://provider.invalid/start', 'https://provider.invalid/landed'] });
  });

  it('returns a same-origin 302 whose Location carries userinfo instead of throwing', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(302, { Location: `http://user:secret@${request.headers.host}/landed` }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const response = await fetchWithinOrigin(realFetch, { url: `${origin}/start`, method: 'GET', headers: { Authorization: 'Bearer fixture' }, signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 302);
      assert.deepEqual(seen, ['GET /start']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('credentialed requests never follow a redirect to another origin', () => {
  for (const caller of CALLERS) {
    const { origin, pathname } = new URL(caller.url);
    const first = `${caller.method} ${pathname}`;

    it(`${caller.name} reads a 200 with one credentialed request`, async () => {
      const server = await loopback(caller.answer);
      try {
        assert.equal(await caller.succeeded(routed(origin, server)), true);
        assert.deepEqual(server.seen.map((s) => s.line), [first]);
        assert.match(server.seen[0]?.authorization ?? '', /^Bearer \S+/);
      } finally {
        await server.close();
      }
    });

    it(`${caller.name} sends nothing to another origin and reports the 3xx as a failed reading`, async () => {
      const elsewhere = await loopback(caller.answer);
      const server = await loopback(caller.answer, { status: caller.method === 'GET' ? 302 : 307, location: `${elsewhere.origin}/landed` });
      try {
        assert.equal(await caller.succeeded(routed(origin, server)), false);
        assert.deepEqual(server.seen.map((s) => s.line), [first]);
        assert.deepEqual(elsewhere.seen, []);
      } finally {
        await server.close();
        await elsewhere.close();
      }
    });

    if (caller.method === 'GET') {
      it(`${caller.name} follows a same-origin 302`, async () => {
        const server = await loopback(caller.answer, { status: 302, location: '/landed' });
        try {
          assert.equal(await caller.succeeded(routed(origin, server)), true);
          assert.deepEqual(server.seen.map((s) => s.line), [first, 'GET /landed']);
        } finally {
          await server.close();
        }
      });
    } else {
      it(`${caller.name} sends its POST once and reports a same-origin 307 as a failed reading`, async () => {
        const server = await loopback(caller.answer, { status: 307, location: '/landed' });
        try {
          assert.equal(await caller.succeeded(routed(origin, server)), false);
          assert.deepEqual(server.seen.map((s) => s.line), [first]);
        } finally {
          await server.close();
        }
      });
    }
  }
});
