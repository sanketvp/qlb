import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GateFailure, runPiGate, type GateCredential } from '../src/pi-gate';

const NOW = 1_730_000_000_000;

function gateCredential(expiresAt: number): GateCredential {
  return { token: 'fixture-access', accountId: 'default', expiresAt, source: 'keychain' };
}

describe('single-account gate refresh', () => {
  it('gate refreshes at sixty seconds and delivers the re-read credential', async () => {
    const db = {
      exec: () => undefined,
      prepare: (sql: string) => ({
        get: () => sql.includes('FROM lifecycle') ? { id: 1, state: 'cutting-over', began_at: NOW } : undefined,
        run: () => undefined,
      }),
      close: () => undefined,
    } as never;
    let refreshed = 0;
    const output: string[] = [];
    const status = await runPiGate('xai', {
      dbPath: ':memory:',
      env: {},
      guard: () => true,
      admitted: () => ({ ok: true }),
      prerequisites: () => undefined,
      now: () => NOW,
      open: () => db,
      provider: {
        read: () => gateCredential(NOW + 60_000),
        refresh: async () => {
          refreshed += 1;
          return { ...gateCredential(NOW + 3_600_000), token: 'winner-access' };
        },
      },
      deliver: (value) => output.push(value),
    });

    assert.equal(status, 0);
    assert.equal(refreshed, 1);
    assert.deepEqual(JSON.parse(output[0]!), { token: 'winner-access', accountId: 'default', source: 'keychain', expiresAt: NOW + 3_600_000 });
  });

  it('fails closed when the sixty-second refresh fails', async () => {
    const db = { close: () => undefined } as never;
    const status = await runPiGate('xai', {
      dbPath: ':memory:', env: {}, guard: () => true, admitted: () => ({ ok: true }), prerequisites: () => undefined, now: () => NOW,
      open: () => db,
      provider: { read: () => gateCredential(NOW + 1), refresh: () => { throw new GateFailure('credential-unavailable'); } },
      deliver: () => assert.fail('must not deliver an expiring credential after refresh fails'),
    });
    assert.equal(status, 1);
  });
  it('gate refreshes a credential with unknown expiry before delivering it (D-B55)', async () => {
    const { expiresAt: _omitted, ...unknownExpiry } = gateCredential(0);
    const db = {
      exec: () => undefined,
      prepare: (sql: string) => ({
        get: () => sql.includes('FROM lifecycle') ? { id: 1, state: 'cutting-over', began_at: NOW } : undefined,
        run: () => undefined,
      }),
      close: () => undefined,
    } as never;
    let refreshed = 0;
    const output: string[] = [];
    const status = await runPiGate('kimi-coding', {
      dbPath: ':memory:', env: {}, guard: () => true, admitted: () => ({ ok: true }), prerequisites: () => undefined, now: () => NOW,
      open: () => db,
      provider: {
        read: () => unknownExpiry,
        refresh: async () => {
          refreshed += 1;
          return { ...gateCredential(NOW + 3_600_000), token: 'winner-access' };
        },
      },
      deliver: (value) => output.push(value),
    });

    assert.equal(status, 0);
    assert.equal(refreshed, 1);
    assert.equal(JSON.parse(output[0]!).token, 'winner-access');
  });
});
