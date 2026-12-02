import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { buildRefreshRequest, type HttpRequestDescription } from '../src/anthropic-oauth';
import { productionRequest } from '../src/auto';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { sendRefresh } from '../src/gate/anthropic';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';
import { redirectingTokenServer } from '../test-support/redirecting-token-server';

function refreshRequest(url: string): HttpRequestDescription {
  const built = buildRefreshRequest(credential('slot', { expiresAt: 1 }));
  assert.equal(built.kind, 'request');
  return { ...built.request, url };
}

async function switchTransport(): Promise<{ send: (request: HttpRequestDescription) => Promise<{ status: number }>; close(): void }> {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-redirect-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  const dbPath = join(home, 'qlb.db');
  const store = openStore(dbPath);
  const resources = await makeProductionSwitchDeps({ processLstart: async () => '' },
    { env, home, config: { ...defaultConfig(home), dbPath } } as never, store, () => {}, 'qlb-cli');
  return {
    send: resources.deps.consume.postRefresh,
    close: () => { resources.close?.(); store.close(); rmSync(home, { recursive: true, force: true }); },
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
