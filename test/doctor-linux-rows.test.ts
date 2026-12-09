import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { resolveAgentPaths } from '../src/agent-paths';
import type { LaunchctlExec } from '../src/auto-agent-control';
import { parseUnitExecStart, renderAutoSystemdUnit } from '../src/auto-agent-systemd';
import type { LinuxDoctorHost } from '../src/checks/_linux-host';
import { linuxAgentEnvCheck } from '../src/checks/linux-agent-env';
import { linuxCredentialPinCheck } from '../src/checks/linux-credential-pin';
import { linuxDepsCheck } from '../src/checks/linux-deps';
import { linuxServiceCheck } from '../src/checks/linux-service';
import { resolveConfig, type QlbConfig } from '../src/config';
import { LINUX_CRED_KEY_FILENAME } from '../src/credential-backends';
import { CredentialPinRefused } from '../src/credential-pin';
import { doctorQlb } from '../src/diagnostics';
import { initGreenfield } from '../src/greenfield';
import { lifecyclePhase, type LifecyclePhaseResult } from '../src/lifecycle-read';
import { FakeHost } from '../test-support/greenfield-fixtures';

const UID = 1000;
const UNIT = 'qlb-auto.service';
const NO_LIFECYCLE: LifecyclePhaseResult = { available: false, phase: 'unknown', reason: 'no store' };
const OTHER_MACHINE_ID = 'fedcba9876543210fedcba9876543210';

interface Site { home: string; root: string; config: QlbConfig; fake: FakeHost; env: NodeJS.ProcessEnv }

function site(): Site {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'linux-doctor-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'linux-doctor-root-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  return { home, root, env, fake: new FakeHost(root), config: resolveConfig({ argv: [], env, home, warn: () => {} }) };
}

function pinnedSite(): Site {
  const s = site();
  const outcome = initGreenfield({ attested: true, dbPath: s.config.dbPath, home: s.home, env: s.env },
    { ...s.fake.deps(), site: { platform: 'linux', stage: 'm1' } });
  assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
  return s;
}

function unitPath(s: Site): string {
  return join(s.home, '.config', 'systemd', 'user', UNIT);
}

interface Manager {
  reachable: boolean;
  show: { load: string; active: string; sub: string; pid: number; status: number };
  unitFileState: string | Error;
  linger: string | Error;
}

const healthy = (): Manager => ({
  reachable: true,
  show: { load: 'loaded', active: 'active', sub: 'running', pid: 4242, status: 0 },
  unitFileState: 'enabled',
  linger: 'yes',
});

interface Call { file: string; args: string[]; timeout: number }

function fakeExec(manager: Manager, calls: Call[] = []): LaunchctlExec {
  return (file, args, options) => {
    calls.push({ file, args, timeout: options.timeout });
    if (file === '/usr/bin/loginctl') {
      assert.deepEqual(args, ['show-user', String(UID), '-p', 'Linger', '--value']);
      if (manager.linger instanceof Error) throw manager.linger;
      return `${manager.linger}\n`;
    }
    assert.equal(file, '/usr/bin/systemctl');
    assert.equal(args[0], '--user');
    if (!manager.reachable) throw new Error('Failed to connect to bus: No medium found');
    if (args[1] === 'show' && args.includes('UnitFileState')) {
      if (manager.unitFileState instanceof Error) throw manager.unitFileState;
      return `${manager.unitFileState}\n`;
    }
    if (args[1] === 'show') {
      const u = manager.show;
      return `MainPID=${u.pid}\nExecMainStatus=${u.status}\nLoadState=${u.load}\nActiveState=${u.active}\nSubState=${u.sub}\n`;
    }
    throw new Error(`unexpected systemctl ${args.join(' ')}`);
  };
}

function host(s: Site, exec: LaunchctlExec = fakeExec(healthy()), env: NodeJS.ProcessEnv = s.env): LinuxDoctorHost {
  return { exec, uid: UID, home: s.home, env, root: s.root, execPath: '/usr/bin/node', stage: 'm1' };
}

/** The unit `install-agent` writes for this site, optionally with other paths in its `--expect-*` flags. */
function installUnit(s: Site, override: Partial<ReturnType<typeof resolveAgentPaths>> = {}, nodePath = '/usr/bin/node'): string {
  const unitEnv = { HOME: s.home };
  const paths = { ...resolveAgentPaths(s.home, unitEnv, resolveConfig({ argv: [], env: unitEnv, home: s.home, warn: () => {} })), ...override };
  const text = renderAutoSystemdUnit({ nodePath, cliPath: join(s.home, '.qlb', 'app', 'current', 'dist', 'cli.js'), home: s.home, carried: {}, paths });
  mkdirSync(dirname(unitPath(s)), { recursive: true });
  writeFileSync(unitPath(s), text);
  return text;
}

function linkUnit(s: Site, target = unitPath(s)): void {
  const wants = join(dirname(unitPath(s)), 'default.target.wants');
  mkdirSync(wants, { recursive: true });
  symlinkSync(target, join(wants, UNIT));
}

const ALL_BINARIES = ['/usr/bin/node', '/usr/bin/env', '/usr/bin/systemctl', '/usr/bin/python3', '/bin/cat', '/usr/bin/git'];

function installBinaries(s: Site, paths = ALL_BINARIES): void {
  for (const path of paths) {
    s.fake.write(path, '#!/bin/sh\n');
    chmodSync(s.fake.real(path), 0o755);
  }
}

function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !/-(shm|wal)$/.test(entry.name))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(dir.length), entry.isFile() ? readFileSync(path).toString('hex') : '<dir>'];
    })
    .sort(([a], [b]) => a.localeCompare(b)));
}

function setPin(s: Site, value: string | null): void {
  const db = new DatabaseSync(s.config.dbPath);
  try {
    if (value === null) db.prepare("DELETE FROM config WHERE key = 'credentials.backend'").run();
    else db.prepare("UPDATE config SET value = ? WHERE key = 'credentials.backend'").run(value);
  } finally {
    db.close();
  }
}

function pinValue(s: Site): Record<string, string> {
  const db = new DatabaseSync(s.config.dbPath, { readOnly: true });
  try {
    return JSON.parse((db.prepare("SELECT value FROM config WHERE key = 'credentials.backend'").get() as { value: string }).value);
  } finally {
    db.close();
  }
}

describe('linux:credential-pin', () => {
  it('PASSes a greenfield store whose pin matches the machine id and key, and writes nothing', () => {
    const s = pinnedSite();
    const before = snapshot(s.home);
    const row = linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), host(s));
    assert.equal(row.level, 'PASS', row.message);
    assert.equal(row.name, 'linux:credential-pin');
    assert.deepEqual(snapshot(s.home), before);
  });

  it('WARNs no-pin before init-greenfield and creates neither the store nor a key', () => {
    const s = site();
    const row = linuxCredentialPinCheck(s.config.dbPath, NO_LIFECYCLE, host(s));
    assert.equal(row.level, 'WARN', row.message);
    assert.equal(row.code, 'no-pin');
    assert.match(row.message, /init-greenfield/);
    assert.equal(existsSync(s.config.dbPath), false);
    assert.equal(existsSync(join(s.home, '.qlb', LINUX_CRED_KEY_FILENAME)), false);
  });

  it('FAILs credential-backend-unpinned when a greenfield row has lost its pin', () => {
    const s = pinnedSite();
    setPin(s, null);
    const row = linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'credential-backend-unpinned');
  });

  it('FAILs credential-backend-unpinned when the pin cannot be read', () => {
    const s = site();
    mkdirSync(dirname(s.config.dbPath), { recursive: true });
    writeFileSync(s.config.dbPath, 'not a sqlite database, long enough to be read as one'.repeat(4));
    const row = linuxCredentialPinCheck(s.config.dbPath, NO_LIFECYCLE, host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'credential-backend-unpinned');
  });

  it('FAILs credential-host-changed for a pin written under another machine id', () => {
    const s = pinnedSite();
    setPin(s, JSON.stringify({ ...pinValue(s), machineId: OTHER_MACHINE_ID }));
    const row = linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'credential-host-changed');
  });

  it('FAILs credential-key-foreign when the key file is not the pinned one', () => {
    const s = pinnedSite();
    writeFileSync(join(s.home, '.qlb', LINUX_CRED_KEY_FILENAME), Buffer.alloc(32, 7));
    const row = linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'credential-key-foreign');
  });

  it('FAILs credential-backend-changed for a pin that does not parse', () => {
    const s = pinnedSite();
    setPin(s, JSON.stringify({ ...pinValue(s), kind: 'linux-libsecret' }));
    const row = linuxCredentialPinCheck(s.config.dbPath, lifecyclePhase(s.config.dbPath), host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'credential-backend-changed');
  });
});

describe('linux:service', () => {
  function installedSite(): Site {
    const s = site();
    installUnit(s);
    linkUnit(s);
    return s;
  }

  it('PASSes a reachable manager with linger, the unit enabled, linked into default.target and running; every call is bounded', () => {
    const s = installedSite();
    const calls: Call[] = [];
    const row = linuxServiceCheck(host(s, fakeExec(healthy(), calls)));
    assert.equal(row.level, 'PASS', row.message);
    assert.equal(row.name, 'linux:service');
    assert.match(row.message, /4242/);
    assert.ok(calls.length > 0);
    for (const call of calls) assert.ok(call.timeout > 0 && call.timeout <= 5_000, JSON.stringify(call));
  });

  const failures: Array<{ part: string; pattern: RegExp; change: (s: Site, m: Manager) => void }> = [
    { part: 'manager unreachable', pattern: /user manager/, change: (_s, m) => { m.reachable = false; } },
    { part: 'linger off', pattern: /linger/, change: (_s, m) => { m.linger = 'no'; } },
    { part: 'linger unknown', pattern: /linger/, change: (_s, m) => { m.linger = new Error('Failed to get user: no such user'); } },
    { part: 'not enabled', pattern: /not enabled/, change: (_s, m) => { m.unitFileState = 'disabled'; } },
    { part: 'enablement unknown', pattern: /enabled/, change: (_s, m) => { m.unitFileState = new Error('timeout'); } },
    { part: 'wants link missing', pattern: /default\.target/, change: (s) => { rmSync(join(dirname(unitPath(s)), 'default.target.wants'), { recursive: true }); } },
    {
      part: 'wants link elsewhere',
      pattern: /default\.target/,
      change: (s) => {
        rmSync(join(dirname(unitPath(s)), 'default.target.wants'), { recursive: true });
        const other = join(s.home, 'other.service');
        writeFileSync(other, '[Unit]\n');
        linkUnit(s, other);
      },
    },
    { part: 'inactive', pattern: /not running/, change: (_s, m) => { m.show = { load: 'loaded', active: 'inactive', sub: 'dead', pid: 0, status: 0 }; } },
    { part: 'failed 78', pattern: /78/, change: (_s, m) => { m.show = { load: 'loaded', active: 'failed', sub: 'failed', pid: 0, status: 78 }; } },
    { part: 'restarting', pattern: /not running/, change: (_s, m) => { m.show = { load: 'loaded', active: 'activating', sub: 'auto-restart', pid: 0, status: 1 }; } },
  ];
  for (const { part, pattern, change } of failures) {
    it(`FAILs service-unhealthy naming the failing part: ${part}`, () => {
      const s = installedSite();
      const manager = healthy();
      change(s, manager);
      const row = linuxServiceCheck(host(s, fakeExec(manager)));
      assert.equal(row.level, 'FAIL', row.message);
      assert.equal(row.code, 'service-unhealthy');
      assert.match(row.message, pattern);
    });
  }

  it('WARNs agent-not-installed when there is no unit file, still naming a linger problem', () => {
    const s = site();
    const manager = healthy();
    manager.show = { load: 'not-found', active: 'inactive', sub: 'dead', pid: 0, status: 0 };
    manager.unitFileState = '';
    manager.linger = 'no';
    const row = linuxServiceCheck(host(s, fakeExec(manager)));
    assert.equal(row.level, 'WARN', row.message);
    assert.equal(row.code, 'agent-not-installed');
    assert.match(row.message, /install-agent/);
    assert.match(row.message, /linger/);
  });
});

describe('linux:agent-env', () => {
  it('is N/A with no unit installed', () => {
    const row = linuxAgentEnvCheck(site().config, host(site()));
    assert.equal(row.level, 'N/A', row.message);
    assert.equal(row.name, 'linux:agent-env');
  });

  it("PASSes when the unit's --expect-* paths equal this process's resolution", () => {
    const s = site();
    installUnit(s);
    const row = linuxAgentEnvCheck(s.config, host(s));
    assert.equal(row.level, 'PASS', row.message);
  });

  it('FAILs agent-env-mismatch naming the differing path and both values', () => {
    const s = site();
    const elsewhere = join(s.home, 'elsewhere.db');
    installUnit(s, { dbPath: elsewhere });
    const row = linuxAgentEnvCheck(s.config, host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'agent-env-mismatch');
    assert.match(row.message, /dbPath/);
    assert.ok(row.message.includes(elsewhere), row.message);
    assert.ok(row.message.includes(s.config.dbPath), row.message);
    assert.doesNotMatch(row.message, /claudeConfigDir|qlbHome|codexAuthPath|configPath/);
  });

  it("FAILs when this process's environment moves a path the unit fixed", () => {
    const s = site();
    installUnit(s);
    const row = linuxAgentEnvCheck(s.config, host(s, undefined, { ...s.env, CLAUDE_CONFIG_DIR: join(s.home, 'alt-claude') }));
    assert.equal(row.level, 'FAIL', row.message);
    assert.match(row.message, /claudeConfigDir/);
  });

  it('FAILs unit-unparseable for an ExecStart without the --expect-* set', () => {
    const s = site();
    const text = installUnit(s).replace(/ --expect-.*$/m, '');
    writeFileSync(unitPath(s), text);
    const row = linuxAgentEnvCheck(s.config, host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.equal(row.code, 'unit-unparseable');
  });
});

describe('linux:deps', () => {
  it('PASSes when every binary QLB runs on Linux is present and executable', () => {
    const s = site();
    installBinaries(s);
    const row = linuxDepsCheck(host(s));
    assert.equal(row.level, 'PASS', row.message);
    assert.equal(row.name, 'linux:deps');
  });

  it('accepts cat at /usr/bin/cat when /bin/cat is absent', () => {
    const s = site();
    installBinaries(s, [...ALL_BINARIES.filter((path) => path !== '/bin/cat'), '/usr/bin/cat']);
    assert.equal(linuxDepsCheck(host(s)).level, 'PASS');
  });

  for (const missing of ['/usr/bin/env', '/usr/bin/systemctl', '/usr/bin/python3', '/bin/cat', '/usr/bin/git', '/usr/bin/node']) {
    it(`FAILs naming ${missing} when it is absent`, () => {
      const s = site();
      installBinaries(s, ALL_BINARIES.filter((path) => path !== missing));
      const row = linuxDepsCheck(host(s));
      assert.equal(row.level, 'FAIL', row.message);
      assert.equal(row.code, 'deps-missing');
      assert.ok(row.message.includes(missing.split('/').pop()!), row.message);
    });
  }

  it('FAILs a binary that is present but not executable', () => {
    const s = site();
    installBinaries(s);
    chmodSync(s.fake.real('/usr/bin/python3'), 0o644);
    const row = linuxDepsCheck(host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.match(row.message, /python3/);
  });

  it("checks the node the installed unit names, not this process's", () => {
    const s = site();
    installBinaries(s);
    installUnit(s, {}, '/opt/node/bin/node');
    const row = linuxDepsCheck(host(s));
    assert.equal(row.level, 'FAIL', row.message);
    assert.ok(row.message.includes('/opt/node/bin/node'), row.message);
  });
});

describe('parseUnitExecStart', () => {
  it('reads back the node, cli and arguments renderAutoSystemdUnit wrote', () => {
    const s = site();
    const text = installUnit(s);
    const parsed = parseUnitExecStart(text);
    assert.equal(parsed?.nodePath, '/usr/bin/node');
    assert.equal(parsed?.cliPath, join(s.home, '.qlb', 'app', 'current', 'dist', 'cli.js'));
    assert.equal(parsed?.args[0], 'auto');
    assert.ok(parsed?.args.includes('--expect-db'));
  });

  it('returns null without exactly one env -i ExecStart', () => {
    assert.equal(parseUnitExecStart('[Service]\n'), null);
    assert.equal(parseUnitExecStart('[Service]\nExecStart=/usr/bin/node cli.js auto\n'), null);
    assert.equal(parseUnitExecStart('[Service]\nExecStart=/usr/bin/env -i A=1 /n /c auto\nExecStart=/usr/bin/env -i A=1 /n /c auto\n'), null);
  });
});

describe('doctor wiring', () => {
  const NAMES = ['linux:agent-env', 'linux:credential-pin', 'linux:deps', 'linux:service'];

  it('emits the four Linux rows on a Linux host', async () => {
    const s = site();
    installBinaries(s);
    const report = await doctorQlb(s.config, { command: () => '', hostCommand: () => '', hostPlatform: 'linux', linuxHost: host(s) });
    const rows = new Map(report.checks.map((row) => [row.name, row]));
    assert.equal(rows.get('linux:credential-pin')?.level, 'WARN');
    assert.equal(rows.get('linux:service')?.level, 'WARN');
    assert.equal(rows.get('linux:agent-env')?.level, 'N/A');
    assert.equal(rows.get('linux:deps')?.level, 'PASS');
    assert.equal(rows.get('doctor:registry')?.level, 'PASS', String(rows.get('doctor:registry')?.message));
  });

  it('on an unpinned host, a pin refusal stops the rows but the report keeps the linux:credential-pin row', async () => {
    const s = site();
    installBinaries(s);
    const refused = new CredentialPinRefused('credential-backend-unpinned', 'fixture: no pin in this store');
    // The OpenRouter read in the providers section reaches the pinned store before any row reports it.
    const command = (file: string, args: string[]): string => {
      if (args[0] === 'find-generic-password') throw refused;
      return '';
    };
    const report = await doctorQlb(s.config, { command, hostCommand: () => '', hostPlatform: 'linux', linuxHost: host(s) });
    assert.equal(report.pinRefusal, 'credential-backend-unpinned');
    assert.equal(report.overall, 'FAIL');
    assert.deepEqual(report.checks.map((row) => [row.name, row.level]), [['linux:credential-pin', 'WARN'], ['doctor:credential-rows', 'FAIL']]);
    assert.match(report.checks[0]!.message, /qlb lifecycle init-greenfield/);
    assert.match(report.checks[1]!.message, /^credential-backend-unpinned: fixture: no pin in this store; the remaining rows were not evaluated$/);

    await assert.rejects(doctorQlb(s.config, { command, hostCommand: () => '', hostPlatform: 'darwin', linuxHost: host(s) }), (error) => error === refused);
  });

  it('runs no Linux probe on macOS: each row is the registry placeholder', async () => {
    const s = site();
    const calls: Call[] = [];
    const report = await doctorQlb(s.config, {
      command: () => '', hostCommand: () => '', hostPlatform: 'darwin', linuxHost: host(s, fakeExec(healthy(), calls)),
    });
    assert.deepEqual(calls, []);
    for (const name of NAMES) {
      assert.deepEqual(report.checks.find((row) => row.name === name), { name, level: 'PASS', message: 'not applicable on this host' });
    }
  });
});
