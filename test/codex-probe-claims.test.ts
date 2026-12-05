import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

async function probeHome(idTokenPayload: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), 'qlb-probe-claims-'));
  const codexHome = join(root, 'codex');
  const qlbHome = join(root, 'qlb');
  await mkdir(codexHome, { recursive: true });
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({
    tokens: {
      id_token: jwt(idTokenPayload),
      access_token: jwt({ exp: 2_000_000_000 }),
      refresh_token: 'test-refresh-token',
    },
  }), 'utf8');
  const run = (flag: string) => spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(__dirname, '..', 'src', 'cli.js'), 'codex', 'probe-claims', flag],
    { encoding: 'utf8', env: { CODEX_HOME: codexHome, HOME: qlbHome, QLB_HOME: qlbHome, QLB_TEST_MODE: '1' } },
  );
  return { root, run, dbPath: join(qlbHome, '.qlb', 'qlb.db') };
}

describe('qlb codex probe-claims auth_time', () => {
  it('probe --json reports a non-numeric auth_time as present', async () => {
    for (const authTime of ['1710000000', null, { at: 1 }]) {
      const home = await probeHome({ auth_time: authTime });
      try {
        const result = home.run('--json');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '{"claimNames":["auth_time"],"hasAuthTime":true}\n', JSON.stringify(authTime));
      } finally {
        await rm(home.root, { recursive: true, force: true });
      }
    }
  });

  it('record-l40-verified still refuses a non-numeric auth_time', async () => {
    const home = await probeHome({ auth_time: '1710000000' });
    try {
      const result = home.run('--record-l40-verified');
      assert.equal(result.status, 3, result.stderr);
      assert.equal(result.stdout, '{"recorded":false,"reason":"no-auth-time"}\n');
      assert.equal(existsSync(home.dbPath), false);
    } finally {
      await rm(home.root, { recursive: true, force: true });
    }
  });
});
