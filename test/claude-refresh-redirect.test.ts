import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ANTHROPIC_OAUTH_PROFILE_URL,
  buildProfileRequest,
  buildRefreshRequest,
  buildUsageRequest,
  parseProfileResponse,
  parseUsageResponse,
  type HttpRequestDescription,
} from '../src/anthropic-oauth';
import { productionRequest } from '../src/auto';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { productionProfileRequest } from '../src/commands/undo-cswap';
import { defaultConfig } from '../src/config';
import { sendRefresh } from '../src/gate/anthropic';
import { anthropicGet } from '../src/migration';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';
import { redirectingTokenServer } from '../test-support/redirecting-token-server';

function refreshRequest(url: string): HttpRequestDescription {
  const built = buildRefreshRequest(credential('slot', { expiresAt: 1 }));
  assert.equal(built.kind, 'request');
  return { ...built.request, url };
}

type SwitchFetch = NonNullable<Parameters<typeof makeProductionSwitchDeps>[0]['fetchFn']>;

async function switchDeps(fetchFn?: SwitchFetch) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-redirect-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  const dbPath = join(home, 'qlb.db');
  const store = openStore(dbPath);
  const resources = await makeProductionSwitchDeps({ processLstart: async () => '', ...(fetchFn === undefined ? {} : { fetchFn }) },
    { env, home, config: { ...defaultConfig(home), dbPath } } as never, store, () => {}, 'qlb-cli');
  return {
    deps: resources.deps,
    close: () => { resources.close?.(); store.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

async function switchTransport(): Promise<{ send: (request: HttpRequestDescription) => Promise<{ status: number }>; close(): void }> {
  const { deps, close } = await switchDeps();
  return { send: deps.consume.postRefresh, close };
}

const PROFILE = { account: { uuid: 'account-uuid' }, organization: { uuid: 'org-uuid' } };
const USAGE = { five_hour: { utilization: 12 }, seven_day: { utilization: 34 } };

async function redirectingGetServer(status: number, body: unknown, location = '/target') {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    request.resume();
    if (request.url === '/redirect') {
      response.writeHead(status, { Location: location }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Claude refresh transports never follow a redirect (SAN-253)', () => {
  for (const status of [307, 308] as const) {
    for (const [name, transport] of [
      ['the auto poll', async () => ({ send: productionRequest, close: () => {} })],
      ['qlb gate', async () => ({ send: sendRefresh, close: () => {} })],
      ['qlb switch', switchTransport],
    ] as const) {
      it(`${name} sends a refresh POST answered with ${status} once`, async () => {
        const server = await redirectingTokenServer(status);
        const { send, close } = await transport();
        try {
          const response = await send(refreshRequest(server.url));
          assert.deepEqual(server.requests, ['POST /v1/oauth/token']);
          assert.equal(response.status, status);
        } finally {
          close();
          await server.close();
        }
      });
    }
  }
});

describe('Claude usage and profile GETs follow a redirect (SAN-268)', () => {
  for (const [kind, status, build, body, parse] of [
    ['usage', 302, buildUsageRequest, USAGE, parseUsageResponse],
    ['profile', 307, buildProfileRequest, PROFILE, parseProfileResponse],
  ] as const) {
    it(`the auto poll follows a ${status} on the ${kind} GET and parses the target`, async () => {
      const server = await redirectingGetServer(status, body);
      try {
        const response = await productionRequest({ ...build('access-token'), url: `${server.origin}/redirect` });
        assert.deepEqual(server.requests, ['GET /redirect', 'GET /target']);
        assert.equal(response.status, 200);
        assert.deepEqual(parse(JSON.parse(response.body)), parse(body));
      } finally {
        await server.close();
      }
    });
  }

  for (const [path, requests] of [
    ['/redirect', ['GET /redirect', 'GET /target']],
    ['/target', ['GET /target']],
  ] as const) {
    it(`qlb switch resolves the profile from ${path}`, async () => {
      const server = await redirectingGetServer(307, PROFILE);
      const asked: string[] = [];
      const { deps, close } = await switchDeps((input, init) => {
        asked.push(input);
        return fetch(`${server.origin}${input === ANTHROPIC_OAUTH_PROFILE_URL ? path : new URL(input).pathname}`, init);
      });
      try {
        const account = await deps.resolveProfile('access-token');
        assert.equal(asked[0], ANTHROPIC_OAUTH_PROFILE_URL);
        assert.deepEqual(server.requests, requests);
        assert.deepEqual(account, parseProfileResponse(PROFILE));
      } finally {
        close();
        await server.close();
      }
    });
  }

  it('the auto poll reads a 200 usage GET with one request', async () => {
    const server = await redirectingGetServer(302, USAGE);
    try {
      const response = await productionRequest({ ...buildUsageRequest('access-token'), url: `${server.origin}/target` });
      assert.deepEqual(server.requests, ['GET /target']);
      assert.equal(response.status, 200);
      assert.deepEqual(parseUsageResponse(JSON.parse(response.body)), parseUsageResponse(USAGE));
    } finally {
      await server.close();
    }
  });

  it('the auto poll does not follow a usage GET redirect to another origin', async () => {
    const elsewhere = await redirectingGetServer(302, USAGE);
    const server = await redirectingGetServer(307, USAGE, `${elsewhere.origin}/target`);
    try {
      const response = await productionRequest({ ...buildUsageRequest('access-token'), url: `${server.origin}/redirect` });
      assert.equal(response.status, 307);
      assert.deepEqual(server.requests, ['GET /redirect']);
      assert.deepEqual(elsewhere.requests, []);
    } finally {
      await server.close();
      await elsewhere.close();
    }
  });

  it('qlb switch does not follow a profile GET redirect to another origin', async () => {
    const elsewhere = await redirectingGetServer(302, PROFILE);
    const server = await redirectingGetServer(307, PROFILE, `${elsewhere.origin}/target`);
    const { deps, close } = await switchDeps((_input, init) => fetch(`${server.origin}/redirect`, init));
    try {
      assert.equal(await deps.resolveProfile('access-token'), null);
      assert.deepEqual(server.requests, ['GET /redirect']);
      assert.deepEqual(elsewhere.requests, []);
    } finally {
      close();
      await server.close();
      await elsewhere.close();
    }
  });

  it('the auto poll stops a usage GET redirect loop after 20 hops', async () => {
    const server = await redirectingGetServer(302, USAGE, '/redirect');
    try {
      const response = await productionRequest({ ...buildUsageRequest('access-token'), url: `${server.origin}/redirect` });
      assert.equal(response.status, 302);
      assert.equal(server.requests.length, 21);
    } finally {
      await server.close();
    }
  });
});

describe('the remaining Claude profile and usage GETs stay within the origin', () => {
  for (const [name, send, build, body] of [
    ['qlb undo cswap profile GET', productionProfileRequest, buildProfileRequest, PROFILE],
    ['migrate rehearse profile GET', anthropicGet, buildProfileRequest, PROFILE],
    ['migrate rehearse usage GET', anthropicGet, buildUsageRequest, USAGE],
  ] as const) {
    it(`${name} follows a same-origin 302`, async () => {
      const server = await redirectingGetServer(302, body);
      try {
        const response = await send({ ...build('access-token'), url: `${server.origin}/redirect` });
        assert.equal(response.status, 200);
        assert.deepEqual(server.requests, ['GET /redirect', 'GET /target']);
      } finally {
        await server.close();
      }
    });

    it(`${name} does not follow a 302 to another origin`, async () => {
      const elsewhere = await redirectingGetServer(302, body);
      const server = await redirectingGetServer(302, body, `${elsewhere.origin}/target`);
      try {
        const response = await send({ ...build('access-token'), url: `${server.origin}/redirect` });
        assert.equal(response.status, 302);
        assert.deepEqual(server.requests, ['GET /redirect']);
        assert.deepEqual(elsewhere.requests, []);
      } finally {
        await server.close();
        await elsewhere.close();
      }
    });
  }
});
