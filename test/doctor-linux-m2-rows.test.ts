import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { LaunchctlExec } from '../src/auto-agent-control';
import type { LinuxDoctorHost } from '../src/checks/_linux-host';
import { codexCredentialStoreCheck } from '../src/checks/codex-credential-store';
import { piRpcGuardCheck } from '../src/checks/pi-rpc-guard';
import { resolveConfig, type QlbConfig } from '../src/config';
import type { HealthCheck } from '../src/checks/claude-slots';
import { doctorQlb } from '../src/diagnostics';
import { linuxPortGate, type LinuxPortStage } from '../src/linux-stage';

interface Site { home: string; root: string; config: QlbConfig; env: NodeJS.ProcessEnv }

function site(): Site {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'linux-m2-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'linux-m2-root-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  return { home, root, env, config: resolveConfig({ argv: [], env, home, warn: () => {} }) };
}

const noExec: LaunchctlExec = () => {
  throw new Error('Failed to connect to bus: No medium found');
};

function host(s: Site, stage: LinuxPortStage, env: NodeJS.ProcessEnv = s.env): LinuxDoctorHost {
  return { exec: noExec, uid: 1000, home: s.home, env, root: s.root, execPath: '/usr/bin/node', stage };
}

function writeCodexConfig(dir: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'config.toml');
  writeFileSync(path, text);
  return path;
}

const codexDir = (s: Site): string => join(s.home, '.codex');

/** `root/proc/self/status` with the given `NSpid:` fields, or no status file for null. */
function writeProcSelf(s: Site, nspid: string | null): void {
  const self = join(s.root, 'proc', 'self');
  mkdirSync(self, { recursive: true });
  if (nspid !== null) writeFileSync(join(self, 'status'), `Name:\tnode\nPid:\t${process.pid}\nNSpid:\t${nspid}\n`);
}

function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(dir.length), entry.isFile() ? readFileSync(path).toString('hex') : '<dir>'];
  }).sort(([a], [b]) => a.localeCompare(b)));
}

describe('codex:credential-store', () => {
  for (const [stage, code] of [['dark', 'linux-port-dark'], ['m1', 'linux-m2-pending']] as const) {
    it(`is N/A ${code} at stage ${stage}, even with a keyring config`, () => {
      const s = site();
      writeCodexConfig(codexDir(s), 'cli_auth_credentials_store = "keyring"\n');
      const row = codexCredentialStoreCheck(s.config, host(s, stage));
      assert.equal(row.name, 'codex:credential-store');
      assert.equal(row.level, 'N/A', row.message);
      assert.equal(row.code, code);
      assert.match(row.message, /m2/);
    });
  }

  const passes: Array<{ case: string; text: string | null }> = [
    { case: 'no config.toml (Codex defaults to file)', text: null },
    { case: 'a config without the key', text: 'model = "gpt-5"\n[profiles.fast]\nmodel = "gpt-5-mini"\n' },
    { case: 'the key set to "file"', text: 'cli_auth_credentials_store = "file"\n' },
    { case: "the key set to 'file' with a comment", text: "# QLB reads auth.json\ncli_auth_credentials_store = 'file'   # keep it\n" },
  ];
  for (const { case: name, text } of passes) {
    it(`PASSes at m2 with ${name}, and writes nothing`, () => {
      const s = site();
      if (text !== null) writeCodexConfig(codexDir(s), text);
      const before = snapshot(s.home);
      const row = codexCredentialStoreCheck(s.config, host(s, 'm2'));
      assert.equal(row.level, 'PASS', row.message);
      assert.match(row.message, /auth\.json/);
      assert.deepEqual(snapshot(s.home), before);
    });
  }

  it('FAILs codex-keyring at m2 when Codex keeps its login in the OS keyring, naming the file and the fix', () => {
    const s = site();
    const path = writeCodexConfig(codexDir(s), 'model = "gpt-5"\ncli_auth_credentials_store = "keyring"\n');
    const row = codexCredentialStoreCheck(s.config, host(s, 'm2'));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'codex-keyring');
    assert.ok(row.message.includes(path), row.message);
    assert.match(row.message, /cli_auth_credentials_store = "file"/);
  });

  it('reads the config.toml under CODEX_HOME, not ~/.codex', () => {
    const s = site();
    writeCodexConfig(codexDir(s), 'cli_auth_credentials_store = "file"\n');
    const alt = join(s.home, 'alt-codex');
    writeCodexConfig(alt, 'cli_auth_credentials_store = "keyring"\n');
    const row = codexCredentialStoreCheck(s.config, host(s, 'm2', { ...s.env, CODEX_HOME: alt }));
    assert.equal(row.level, 'FAIL', row.message);
    assert.ok(row.message.includes(alt), row.message);
  });

  const warns: Array<{ case: string; text: string; code: string }> = [
    { case: 'auto (keyring when one is reachable)', text: 'cli_auth_credentials_store = "auto"\n', code: 'codex-store-auto' },
    { case: 'an unknown value', text: 'cli_auth_credentials_store = "ephemeral"\n', code: 'codex-store-unknown' },
    { case: 'a value that is not a string', text: 'cli_auth_credentials_store = file\n', code: 'config-unparseable' },
    { case: 'the key repeated', text: 'cli_auth_credentials_store = "file"\ncli_auth_credentials_store = "keyring"\n', code: 'config-unparseable' },
    { case: 'the key inside a table', text: '[profiles.work]\ncli_auth_credentials_store = "keyring"\n', code: 'config-unparseable' },
    { case: 'a quoted key', text: '"cli_auth_credentials_store" = "keyring"\n', code: 'config-unparseable' },
  ];
  for (const { case: name, text, code } of warns) {
    it(`WARNs ${code} at m2 for ${name}`, () => {
      const s = site();
      writeCodexConfig(codexDir(s), text);
      const row = codexCredentialStoreCheck(s.config, host(s, 'm2'));
      assert.equal(row.level, 'WARN', row.message);
      assert.equal(row.code, code);
    });
  }

  it('WARNs config-unreadable at m2 when config.toml cannot be read', () => {
    const s = site();
    mkdirSync(join(codexDir(s), 'config.toml'), { recursive: true });
    const row = codexCredentialStoreCheck(s.config, host(s, 'm2'));
    assert.equal(row.level, 'WARN', row.message);
    assert.equal(row.code, 'config-unreadable');
  });
});

describe('pi:rpc-guard', () => {
  for (const [stage, code] of [['dark', 'linux-port-dark'], ['m1', 'linux-m2-pending']] as const) {
    it(`is N/A ${code} at stage ${stage}, since the gate reads no Pi parent before m2`, () => {
      const s = site();
      writeProcSelf(s, String(process.pid));
      const row = piRpcGuardCheck(host(s, stage));
      assert.equal(row.name, 'pi:rpc-guard');
      assert.equal(row.level, 'N/A', row.message);
      assert.equal(row.code, code);
    });
  }

  it('PASSes at m2 when procfs numbers pids as the gate does', () => {
    const s = site();
    writeProcSelf(s, String(process.pid));
    const row = piRpcGuardCheck(host(s, 'm2'));
    assert.equal(row.level, 'PASS', row.message);
  });

  const unproven: Array<{ case: string; nspid: string | null }> = [
    { case: 'a nested pid namespace (two NSpid fields)', nspid: `${process.pid} 7` },
    { case: 'another pid', nspid: String(process.pid + 1) },
    { case: 'no status file', nspid: null },
  ];
  for (const { case: name, nspid } of unproven) {
    it(`WARNs procfs-unproven at m2 for ${name}`, () => {
      const s = site();
      writeProcSelf(s, nspid);
      const row = piRpcGuardCheck(host(s, 'm2'));
      assert.equal(row.level, 'WARN', row.message);
      assert.equal(row.code, 'procfs-unproven');
      assert.match(row.message, /refuses every Pi credential request/);
    });
  }
});

/** What the Pi rows say is closed below m2; the test below checks each form against the stage gate. */
const PI_CLOSED_TEXT = 'qlb gate in every form, qlb pi migrate, qlb pi rollback, qlb pi repair and qlb pi pool-inventory --record';
/** The legacy Codex gate the Pi rows name as open: it is `qlb codex gate`, never a typed `qlb gate --codex`. */
const LEGACY_OPEN_TEXT = 'the legacy Codex gate, qlb codex gate, runs at every stage';

describe('the commands the Pi rows name as closed before m2 (SAN-405)', () => {
  it('are refused by the stage gate below m2, and the Pi forms left open are not', () => {
    const closed = [['gate', 'anthropic'], ['gate', '--codex'], ['pi', 'migrate', 'xai'], ['pi', 'rollback', 'xai'], ['pi', 'repair', 'xai'], ['pi', 'pool-inventory', '--record']];
    const open = [['pi', 'deploy'], ['pi', 'pool-inventory'], ['pi', 'pool-inventory', '--json'], ['pi', 'signals'], ['codex', 'pi-status'], ['codex', 'gate']];
    for (const stage of ['dark', 'm1'] as const) {
      for (const args of closed) assert.notEqual(linuxPortGate(args, { platform: 'linux', stage }), null, `${stage}: ${args.join(' ')}`);
      for (const args of open) assert.equal(linuxPortGate(args, { platform: 'linux', stage }), null, `${stage}: ${args.join(' ')}`);
    }
    for (const args of [...closed, ...open]) assert.equal(linuxPortGate(args, { platform: 'linux', stage: 'm2' }), null, args.join(' '));
  });
});

describe('doctor wiring (M2 rows)', () => {
  const isPiRow = (row: HealthCheck): boolean => (row.name === 'pi' || row.name.startsWith('pi:')) && row.name !== 'pi:rpc-guard';

  async function linuxReport(s: Site, stage: LinuxPortStage, listed: string[]): Promise<HealthCheck[]> {
    const report = await doctorQlb(s.config, {
      command: () => '', hostCommand: () => '', hostPlatform: 'linux', linuxHost: host(s, stage),
      piProcessList: () => { listed.push('ps'); return ''; },
    });
    return report.checks as HealthCheck[];
  }

  for (const [stage, code] of [['dark', 'linux-port-dark'], ['m1', 'linux-m2-pending']] as const) {
    it(`at ${stage}, every Pi row is N/A ${code} and no Pi process is listed`, async () => {
      const s = site();
      const listed: string[] = [];
      const rows = await linuxReport(s, stage, listed);
      const pi = rows.filter(isPiRow);
      assert.ok(pi.length >= 10, JSON.stringify(pi.map((row) => row.name)));
      for (const row of pi) {
        assert.equal(row.level, 'N/A', `${row.name}: ${row.message}`);
        assert.equal(row.code, code, row.name);
        // Only the Pi credential commands are closed below m2; pi deploy, pi pool-inventory and the rest still run.
        assert.equal(row.message, `not evaluated before stage m2, when ${PI_CLOSED_TEXT} open on Linux; ${LEGACY_OPEN_TEXT}`, row.name);
      }
      assert.deepEqual(listed, []);
      assert.equal(rows.find((row) => row.name === 'codex:credential-store')?.code, code);
      assert.equal(rows.find((row) => row.name === 'pi:rpc-guard')?.code, code);
      assert.equal(rows.find((row) => row.name === 'doctor:registry')?.level, 'PASS', String(rows.find((row) => row.name === 'doctor:registry')?.message));
    });
  }

  it('at m2, the Pi rows are evaluated as on macOS and the M2 rows run', async () => {
    const s = site();
    writeProcSelf(s, String(process.pid));
    const rows = await linuxReport(s, 'm2', []);
    const stale = rows.find((row) => row.name === 'pi:stale-sessions');
    assert.equal(stale?.level, 'WARN', String(stale?.message));
    assert.match(stale!.message, /deployment or Anthropic migration time is absent/);
    assert.ok(rows.filter(isPiRow).every((row) => row.code !== 'linux-m2-pending'));
    assert.equal(rows.find((row) => row.name === 'codex:credential-store')?.level, 'PASS');
    assert.equal(rows.find((row) => row.name === 'pi:rpc-guard')?.level, 'PASS');
  });

  it('runs neither M2 row on macOS: each is the registry placeholder, and the Pi rows are not stage-gated', async () => {
    const s = site();
    writeCodexConfig(codexDir(s), 'cli_auth_credentials_store = "keyring"\n');
    const report = await doctorQlb(s.config, {
      command: () => '', hostCommand: () => '', hostPlatform: 'darwin', linuxHost: host(s, 'm1'), piProcessList: () => '',
    });
    for (const name of ['codex:credential-store', 'pi:rpc-guard']) {
      assert.deepEqual(report.checks.find((row) => row.name === name), { name, level: 'PASS', message: 'not applicable on this host' });
    }
    assert.ok((report.checks as HealthCheck[]).every((row) => row.code !== 'linux-m2-pending' && row.code !== 'linux-port-dark'));
    assert.match(String(report.checks.find((row) => row.name === 'pi:stale-sessions')?.message), /deployment or Anthropic migration time is absent/);
  });
});
