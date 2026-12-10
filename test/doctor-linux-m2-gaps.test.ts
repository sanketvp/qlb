import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { LaunchctlExec } from '../src/auto-agent-control';
import type { LinuxDoctorHost } from '../src/checks/_linux-host';
import type { HealthCheck } from '../src/checks/claude-slots';
import { codexCredentialStoreCheck } from '../src/checks/codex-credential-store';
import { piStaleSessionsCheck } from '../src/checks/pi-stale-sessions';
import { resolveConfig, type QlbConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { procNow } from '../src/process-sighting';
import { openStore } from '../src/store';
import { BOOT, OTHER_BOOT, PID_NS, TIME_NS, fakeProcRoot, procIdentity, provenReader, statLine, type FakeProcess } from '../test-support/fake-proc';

interface Site { home: string; root: string; config: QlbConfig; env: NodeJS.ProcessEnv }

function site(): Site {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'linux-m2-gaps-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'linux-m2-gaps-root-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  return { home, root, env, config: resolveConfig({ argv: [], env, home, warn: () => {} }) };
}

const noExec: LaunchctlExec = () => {
  throw new Error('Failed to connect to bus: No medium found');
};

function host(s: Site, env: NodeJS.ProcessEnv = s.env): LinuxDoctorHost {
  return { exec: noExec, uid: 1000, home: s.home, env, root: s.root, execPath: '/usr/bin/node', stage: 'm2' };
}

function write(path: string, text: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const codexHome = (s: Site): string => join(s.home, '.codex');
const etcCodex = (s: Site, name: string): string => join(s.root, 'etc', 'codex', name);
const KEYRING = 'cli_auth_credentials_store = "keyring"\n';
const FILE = 'cli_auth_credentials_store = "file"\n';

describe('codex:credential-store reads every file Codex 0.174.0 takes the store from', () => {
  it('FAILs codex-keyring for a --profile overlay that sets keyring, naming the overlay, though config.toml says file', () => {
    const s = site();
    write(join(codexHome(s), 'config.toml'), FILE);
    const overlay = write(join(codexHome(s), 'work.config.toml'), `model = "gpt-5"\n${KEYRING}`);
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'codex-keyring');
    assert.ok(row.message.includes(overlay), row.message);
    assert.ok(!row.message.includes(join(codexHome(s), 'config.toml,')), row.message);
    assert.match(row.message, /cli_auth_credentials_store = "file"/);
  });

  it('reads the overlays under CODEX_HOME', () => {
    const s = site();
    const alt = join(s.home, 'alt-codex');
    write(join(codexHome(s), 'work.config.toml'), FILE);
    const overlay = write(join(alt, 'fast.config.toml'), KEYRING);
    const row = codexCredentialStoreCheck(s.config, host(s, { ...s.env, CODEX_HOME: alt }));
    assert.equal(row.level, 'FAIL', row.message);
    assert.ok(row.message.includes(overlay), row.message);
  });

  for (const name of ['requirements.toml', 'managed_config.toml', 'config.toml']) {
    it(`FAILs codex-keyring when /etc/codex/${name} sets keyring, naming that file`, () => {
      const s = site();
      const path = write(etcCodex(s, name), `${KEYRING}[rules]\nx = 1\n`);
      const row = codexCredentialStoreCheck(s.config, host(s));
      assert.equal(row.level, 'FAIL', row.message);
      assert.equal(row.code, 'codex-keyring');
      assert.ok(row.message.includes(path), row.message);
    });
  }

  it('names every file that sets keyring, and keyring outranks an unreadable file', () => {
    const s = site();
    mkdirSync(join(codexHome(s), 'broken.config.toml'), { recursive: true });
    const requirements = write(etcCodex(s, 'requirements.toml'), KEYRING);
    const overlay = write(join(codexHome(s), 'work.config.toml'), KEYRING);
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.ok(row.message.includes(requirements) && row.message.includes(overlay), row.message);
  });

  const warns: Array<{ case: string; name: string; text: string; code: string }> = [
    { case: 'an overlay with a bare value', name: 'work.config.toml', text: 'cli_auth_credentials_store = keyring\n', code: 'config-unparseable' },
    { case: 'an overlay that sets auto', name: 'work.config.toml', text: 'cli_auth_credentials_store = "auto"\n', code: 'codex-store-auto' },
    { case: 'an overlay with an unknown value', name: 'work.config.toml', text: 'cli_auth_credentials_store = "vault"\n', code: 'codex-store-unknown' },
    { case: 'an overlay with the key in a table', name: 'work.config.toml', text: '[x]\ncli_auth_credentials_store = "file"\n', code: 'config-unparseable' },
  ];
  for (const { case: name, name: file, text, code } of warns) {
    it(`WARNs ${code} for ${name}, naming the overlay, though every other file says file`, () => {
      const s = site();
      write(join(codexHome(s), 'config.toml'), FILE);
      write(etcCodex(s, 'requirements.toml'), FILE);
      const overlay = write(join(codexHome(s), file), text);
      const row = codexCredentialStoreCheck(s.config, host(s));
      assert.equal(row.level, 'WARN', row.message);
      assert.equal(row.code, code);
      assert.ok(row.message.includes(overlay), row.message);
    });
  }

  it('WARNs config-unreadable naming an overlay that cannot be read', () => {
    const s = site();
    const overlay = join(codexHome(s), 'work.config.toml');
    mkdirSync(overlay, { recursive: true });
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'WARN', row.message);
    assert.equal(row.code, 'config-unreadable');
    assert.ok(row.message.includes(overlay), row.message);
  });

  it('WARNs config-unparseable naming /etc/codex/requirements.toml when it sets the key in a form the reader does not consume', () => {
    const s = site();
    const path = write(etcCodex(s, 'requirements.toml'), `${FILE}${KEYRING}`);
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'WARN', row.message);
    assert.equal(row.code, 'config-unparseable');
    assert.ok(row.message.includes(path), row.message);
  });

  it('PASSes when every file is unset or file, and reads no file Codex 0.174.0 does not', () => {
    const s = site();
    write(join(codexHome(s), 'config.toml'), FILE);
    write(join(codexHome(s), 'work.config.toml'), 'model = "gpt-5"\n');
    write(join(codexHome(s), 'fast.config.toml'), FILE);
    write(etcCodex(s, 'requirements.toml'), FILE);
    write(join(codexHome(s), 'requirements.toml'), KEYRING);
    write(join(codexHome(s), 'old.config.toml.bak'), KEYRING);
    write(join(codexHome(s), '.config.toml'), KEYRING);
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'PASS', row.message);
    assert.match(row.message, /auth\.json/);
  });

  it('PASSes naming the project and cloud config it cannot read, and never reads them', () => {
    const s = site();
    write(join(codexHome(s), 'config.toml'), FILE);
    write(join(codexHome(s), 'cloud-config-bundle-cache.json'), '{"signed_payload":{},"signature":""}\n');
    write(join(s.home, 'config.toml'), KEYRING);
    write(join(s.home, 'project', '.codex', 'config.toml'), KEYRING);
    const row = codexCredentialStoreCheck(s.config, host(s));
    assert.equal(row.level, 'PASS', row.message);
    assert.match(row.message, /not read: a project's config\.toml and \.codex\/config\.toml, and the cloud-managed config/);
    assert.doesNotMatch(row.message, /every file Codex reads/);
  });
});

const PI_ARGV = ['node', '/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'];

function pi(ticks: bigint, cmdline: string[] = PI_ARGV): FakeProcess {
  return { state: 'S', ticks, cmdline };
}

interface Deploy { deployedAt?: string; deployedBoot?: string; migratedAt?: string; migrationSeen?: string; pending?: string }

function deployDb(record: Deploy): string {
  const dbPath = join(mkdtempSync(join(process.env.QLB_HOME!, 'linux-m2-gaps-db-')), 'qlb.db');
  const store = openStore(dbPath);
  if (record.deployedAt !== undefined) store.setConfig('pi.deployedAt', record.deployedAt);
  if (record.deployedBoot !== undefined) store.setConfig('pi.deployedBoot', record.deployedBoot);
  if (record.migratedAt !== undefined) store.setConfig('pi.anthropic.migratedAt', record.migratedAt);
  if (record.migrationSeen !== undefined) store.setConfig('pi.deployedBootMigratedAt', record.migrationSeen);
  if (record.pending !== undefined) store.setConfig('pi.deployPending', record.pending);
  store.close();
  return dbPath;
}

const DEPLOYED_AT = String(Math.floor(Date.parse('Sat Oct 25 12:00:00 2025 UTC') / 1_000));
const MIGRATED_AT = String(Date.parse('Sat Oct 25 12:30:00 2025 UTC'));

describe('pi:stale-sessions on Linux compares boot ticks, never wall clocks', () => {
  const psCalls: string[] = [];
  /** What ps would show after the wall clock stepped: the fresh Pi (301) as earlier than the deploy, the stale one (302) as later. */
  const steppedPs = (): string => {
    psCalls.push('ps');
    return ['  301 Sat Oct 25 11:00:00 2025 pi', '  302 Sat Oct 25 13:00:00 2025 pi'].join('\n');
  };

  it('lists the Pi that started before the deploy by boot ticks, whatever the wall clock says, and never runs ps', () => {
    psCalls.length = 0;
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(2_000n), 302: pi(500n), 303: { state: 'S', ticks: 10n, cmdline: ['/usr/sbin/sshd', '-D'] } }));
    const row = piStaleSessionsCheck({ dbPath, list: steppedPs, procRoot });
    assert.equal(row.level, 'WARN', row.message);
    assert.match(row.message, /1 stale Pi session must be restarted/);
    assert.deepEqual(row.detail, [{ pid: 302, startedAt: procIdentity(500n) }]);
    assert.deepEqual(psCalls, []);
  });

  it('PASSes when every Pi started after the deploy by boot ticks, though ps shows one before it', () => {
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(2_000n), 304: pi(1_001n, ['/home/u/.local/bin/pi', '--mode', 'rpc']) }));
    const row = piStaleSessionsCheck({ dbPath, list: steppedPs, procRoot });
    assert.equal(row.level, 'PASS', row.message);
  });

  it('compares against the deploy when the deploy recorded after the Anthropic migration, whatever their wall times', () => {
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), migratedAt: MIGRATED_AT, migrationSeen: MIGRATED_AT });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(2_000n), 302: pi(500n) }));
    const row = piStaleSessionsCheck({ dbPath, procRoot });
    assert.equal(row.level, 'WARN', row.message);
    assert.deepEqual(row.detail, [{ pid: 302, startedAt: procIdentity(500n) }]);
    assert.equal(piStaleSessionsCheck({ dbPath, procRoot: fakeProcRoot(provenReader({ 301: pi(2_000n) })) }).level, 'PASS');
  });

  it('counts a Pi that started in the deploy tick as stale', () => {
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(1_000n) }));
    const row = piStaleSessionsCheck({ dbPath, procRoot });
    assert.equal(row.level, 'WARN', row.message);
    assert.deepEqual(row.detail, [{ pid: 301, startedAt: procIdentity(1_000n) }]);
  });

  it('skips a process that ended between the listing and its cmdline read', () => {
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(2_000n), 305: { state: 'S', ticks: 5n } }));
    assert.equal(piStaleSessionsCheck({ dbPath, procRoot }).level, 'PASS');
  });

  const unknowns: Array<{ case: string; record: Deploy; proc?: ReturnType<typeof provenReader>; why: RegExp }> = [
    { case: 'no deployment record at all', record: {}, why: /deployment or Anthropic migration time is absent/ },
    { case: 'a deploy recorded by a build that kept no boot ticks', record: { deployedAt: DEPLOYED_AT }, why: /no boot-relative/ },
    { case: 'a deploy that could not read its boot ticks', record: { deployedAt: DEPLOYED_AT, deployedBoot: '' }, why: /no boot-relative/ },
    { case: 'an unparseable boot record', record: { deployedAt: DEPLOYED_AT, deployedBoot: 'proc:garbage' }, why: /no boot-relative/ },
    { case: 'a deploy recorded on another boot', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n, { bootId: OTHER_BOOT }) }, why: /another boot/ },
    { case: 'a deploy recorded in another time namespace', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n, { timeNs: '4026532000' }) }, why: /another boot/ },
    { case: 'an Anthropic migration, which records wall time only', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), migratedAt: MIGRATED_AT }, why: /Anthropic migration/ },
    { case: 'an Anthropic migration the deploy did not see', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), migratedAt: MIGRATED_AT, migrationSeen: '' }, why: /Anthropic migration/ },
    { case: 'an Anthropic migration after the one the deploy saw', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), migratedAt: MIGRATED_AT, migrationSeen: String(Number(MIGRATED_AT) - 1) }, why: /Anthropic migration/ },
    { case: 'a deploy that saw the migration but did not record', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), migratedAt: MIGRATED_AT, migrationSeen: MIGRATED_AT, pending: 'abc' }, why: /did not record/ },
    { case: 'a deploy that saw the migration but kept no boot ticks', record: { deployedAt: DEPLOYED_AT, deployedBoot: '', migratedAt: MIGRATED_AT, migrationSeen: MIGRATED_AT }, why: /no boot-relative/ },
    { case: 'a deploy that did not record', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n), pending: 'abc' }, why: /did not record/ },
    { case: 'a /proc that does not number pids as signal 0 does', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) }, proc: { ...provenReader({ 301: pi(2_000n) }), nspid: `${process.pid} 7` }, why: /unable to list Pi processes/ },
    { case: 'a /proc with no boot id', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) }, proc: { ...provenReader({ 301: pi(2_000n) }), bootId: undefined }, why: /unable to list Pi processes/ },
    { case: 'an unparseable stat', record: { deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) }, proc: provenReader({ 301: pi(2_000n), 306: 'garbage\n' }), why: /unable to list Pi processes/ },
  ];
  for (const { case: name, record, proc, why } of unknowns) {
    it(`WARNs unknown, never PASS, for ${name}`, () => {
      const dbPath = deployDb(record);
      const procRoot = fakeProcRoot(proc ?? provenReader({ 301: pi(2_000n) }));
      const row = piStaleSessionsCheck({ dbPath, list: steppedPs, procRoot });
      assert.equal(row.level, 'WARN', row.message);
      assert.match(row.message, /^unknown: /);
      assert.match(row.message, why);
      assert.equal(row.detail, undefined);
    });
  }

  it('WARNs unknown when a cmdline cannot be read', () => {
    const dbPath = deployDb({ deployedAt: DEPLOYED_AT, deployedBoot: procIdentity(1_000n) });
    const procRoot = fakeProcRoot(provenReader({ 301: pi(2_000n) }));
    mkdirSync(join(procRoot, '307'));
    writeFileSync(join(procRoot, '307', 'stat'), statLine(307, { state: 'S', ticks: 3_000n }));
    mkdirSync(join(procRoot, '307', 'cmdline'));
    const row = piStaleSessionsCheck({ dbPath, procRoot });
    assert.equal(row.level, 'WARN', row.message);
    assert.match(row.message, /^unknown: unable to list Pi processes/);
  });
});

describe('procNow', () => {
  it('reads the deploy moment as a fresh child start in the reader scope', () => {
    const root = fakeProcRoot(provenReader());
    assert.equal(procNow(root, () => statLine(9, { state: 'R', ticks: 4_242n })), procIdentity(4_242n));
  });

  const nulls: Array<{ case: string; root: () => string; child: () => string }> = [
    { case: 'the child fails', root: () => fakeProcRoot(provenReader()), child: () => { throw new Error('spawn failed'); } },
    { case: 'the child prints garbage', root: () => fakeProcRoot(provenReader()), child: () => 'garbage' },
    { case: '/proc shows no boot id', root: () => fakeProcRoot({ ...provenReader(), bootId: undefined }), child: () => statLine(9, { state: 'R', ticks: 1n }) },
    { case: '/proc shows no time namespace', root: () => fakeProcRoot({ ...provenReader(), timeNs: undefined }), child: () => statLine(9, { state: 'R', ticks: 1n }) },
  ];
  for (const { case: name, root, child } of nulls) {
    it(`is null when ${name}`, () => {
      assert.equal(procNow(root(), child), null);
    });
  }
});

describe('doctor wiring (Linux m2 stale sessions)', () => {
  it('at m2 the doctor reads Pi starts from the host /proc and never runs ps', async () => {
    const s = site();
    const listed: string[] = [];
    symlinkSync(fakeProcRoot(provenReader({ 301: pi(2_000n), 302: pi(500n) })), join(s.root, 'proc'));
    const store = openStore(s.config.dbPath);
    store.setConfig('pi.deployedAt', DEPLOYED_AT);
    store.setConfig('pi.deployedBoot', procIdentity(1_000n));
    store.close();
    const report = await doctorQlb(s.config, {
      command: () => '', hostCommand: () => '', hostPlatform: 'linux', linuxHost: host(s),
      piProcessList: () => { listed.push('ps'); return ''; },
    });
    const stale = (report.checks as HealthCheck[]).find((row) => row.name === 'pi:stale-sessions');
    assert.equal(stale?.level, 'WARN', String(stale?.message));
    assert.deepEqual(stale?.detail, [{ pid: 302, startedAt: procIdentity(500n) }]);
    assert.deepEqual(listed, []);
  });

  it('on macOS the doctor still reads ps against the wall-clock record and ignores a boot record', async () => {
    const s = site();
    const listed: string[] = [];
    const store = openStore(s.config.dbPath);
    store.setConfig('pi.deployedAt', DEPLOYED_AT);
    store.setConfig('pi.deployedBoot', procIdentity(1_000n, { bootId: BOOT, pidNs: PID_NS, timeNs: TIME_NS }));
    store.close();
    const report = await doctorQlb(s.config, {
      command: () => '', hostCommand: () => '', hostPlatform: 'darwin',
      piProcessList: () => { listed.push('ps'); return '  301 Sat Oct 25 13:00:00 2025 pi'; },
    });
    const stale = (report.checks as HealthCheck[]).find((row) => row.name === 'pi:stale-sessions');
    assert.equal(stale?.level, 'PASS', String(stale?.message));
    assert.deepEqual(listed, ['ps']);
  });
});
