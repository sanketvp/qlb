import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  probeCswapEvidence,
  type CswapEvidence,
  type CswapRunResult,
  type CswapSurface,
} from '../src/cswap-evidence';
import type { TraceState } from '../src/trace-state';

const HOME = '/home/u';
const USER_UNIT_PATH = '/home/u/cfg/systemd/user /etc/systemd/user /run/user/1000/systemd/user /usr/lib/systemd/user';
const SYSTEM_UNIT_PATH = '/etc/systemd/system /run/systemd/system /usr/lib/systemd/system';
const ROOT_IGNORES_MODES = process.getuid?.() === 0 && 'root ignores file modes';

const exited = (status: number, stdout: string, stderr = ''): CswapRunResult => ({ kind: 'exited', status, stdout, stderr });

class Host {
  readonly root = mkdtempSync(join(process.env.QLB_HOME!, 'cswap-host-'));
  readonly env: Record<string, string | undefined> = { HOME, PATH: '/usr/local/bin:/usr/bin:/bin' };
  readonly commands = new Map<string, CswapRunResult>([
    ['systemctl --user show -p UnitPath --value', exited(0, `${USER_UNIT_PATH}\n`)],
    ['systemctl show -p UnitPath --value', exited(0, `${SYSTEM_UNIT_PATH}\n`)],
    ['systemctl --user show-environment', exited(0, 'HOME=/home/u\nLANG=C.UTF-8\nPATH=/usr/local/bin:/usr/bin:/bin\n')],
    ['crontab -l', exited(1, '', 'no crontab for u\n')],
    ['python3', exited(0, 'absent\n')],
  ]);
  readonly calls: string[] = [];
  ps: () => string = () => '    1 /sbin/init\n  200 /usr/bin/bash\n';

  constructor() {
    this.mkdir(HOME);
    this.write('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nu:x:1000:1000::/home/u:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/sh\n');
  }

  real(path: string): string {
    return join(this.root, path);
  }

  mkdir(path: string): void {
    mkdirSync(this.real(path), { recursive: true });
  }

  write(path: string, content: string | Buffer): void {
    this.mkdir(dirname(path));
    writeFileSync(this.real(path), content);
  }

  probe(platform: NodeJS.Platform = 'linux'): CswapEvidence {
    return probeCswapEvidence({
      platform,
      root: this.root,
      home: HOME,
      env: this.env,
      run: (file, args) => {
        const key = file === 'python3' ? file : [file, ...args].join(' ');
        this.calls.push(key);
        return this.commands.get(key) ?? { kind: 'failed', reason: `unexpected command ${key}` };
      },
      runPs: () => this.ps(),
    });
  }
}

function surfaces(evidence: CswapEvidence) {
  assert.notEqual(evidence.verdict, 'not-applicable');
  if (evidence.verdict === 'not-applicable') throw new Error('unreachable');
  return evidence.surfaces;
}

function assertSurface(evidence: CswapEvidence, surface: CswapSurface, state: TraceState, mention?: string): void {
  const found = surfaces(evidence).find((finding) => finding.surface === surface);
  assert.ok(found, `surface ${surface} missing`);
  assert.equal(found.state, state, `${surface}: ${JSON.stringify(found.evidence)}`);
  if (mention !== undefined) {
    assert.ok(found.evidence.some((line) => line.includes(mention)), `${surface} evidence ${JSON.stringify(found.evidence)} lacks ${mention}`);
  }
}

test('a clean host is absent on every surface', () => {
  const host = new Host();
  const evidence = host.probe();
  assert.equal(evidence.verdict, 'absent');
  assert.deepEqual(
    surfaces(evidence).map(({ surface, state }) => [surface, state]),
    [
      ['data-dir', 'absent'], ['executable', 'absent'], ['python-module', 'absent'], ['process', 'absent'],
      ['user-units', 'absent'], ['system-units', 'absent'], ['user-cron', 'absent'], ['system-cron', 'absent'],
    ],
  );
});

test('off Linux the probes are not applicable and touch nothing', () => {
  const evidence = probeCswapEvidence({
    platform: 'darwin',
    root: '/nonexistent-root',
    home: HOME,
    env: {},
    run: () => { throw new Error('ran a command'); },
    runPs: () => { throw new Error('read the process table'); },
  });
  assert.deepEqual(evidence, { verdict: 'not-applicable' });
});

test('the legacy backup directory is present', () => {
  const host = new Host();
  host.mkdir('/home/u/.claude-swap-backup');
  const evidence = host.probe();
  assert.equal(evidence.verdict, 'present');
  assertSurface(evidence, 'data-dir', 'present', '/home/u/.claude-swap-backup');
});

test('the default XDG data directory is present', () => {
  const host = new Host();
  host.mkdir('/home/u/.local/share/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/home/u/.local/share/claude-swap');
});

test("the shell's absolute XDG_DATA_HOME is used", () => {
  const host = new Host();
  host.env.XDG_DATA_HOME = '/srv/x';
  host.mkdir('/srv/x/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/srv/x/claude-swap');
});

test('XDG_DATA_HOME=~/data is expanded before the absoluteness test', () => {
  const host = new Host();
  host.env.XDG_DATA_HOME = '~/data';
  host.mkdir('/home/u/data/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/home/u/data/claude-swap');
});

test('XDG_DATA_HOME=~bob/data expands through passwd, and an unknown user is unknown', () => {
  const known = new Host();
  known.env.XDG_DATA_HOME = '~bob/data';
  known.mkdir('/home/bob/data/claude-swap');
  assertSurface(known.probe(), 'data-dir', 'present', '/home/bob/data/claude-swap');

  const unknown = new Host();
  unknown.env.XDG_DATA_HOME = '~nobody-here/data';
  assertSurface(unknown.probe(), 'data-dir', 'unknown', '~nobody-here');
});

test('a relative or empty XDG_DATA_HOME falls back to the default', () => {
  for (const value of ['relative/data', '']) {
    const host = new Host();
    host.env.XDG_DATA_HOME = value;
    host.mkdir(`/home/u/relative/data/claude-swap`);
    assertSurface(host.probe(), 'data-dir', 'absent');
    host.mkdir('/home/u/.local/share/claude-swap');
    assertSurface(host.probe(), 'data-dir', 'present', '/home/u/.local/share/claude-swap');
  }
});

test("the user manager's XDG_DATA_HOME is used", () => {
  const host = new Host();
  host.commands.set('systemctl --user show-environment', exited(0, 'HOME=/home/u\nXDG_DATA_HOME=/srv/g\n'));
  host.mkdir('/srv/g/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/srv/g/claude-swap');
});

test('a user unit under a custom XDG_CONFIG_HOME that runs cswap is present through its text', () => {
  const host = new Host();
  host.write('/home/u/cfg/systemd/user/swap.timer', '[Timer]\nOnCalendar=hourly\n[Install]\nWantedBy=timers.target\n');
  host.write('/home/u/cfg/systemd/user/swap.service', '[Service]\nEnvironment=XDG_DATA_HOME=/srv/d\nExecStart=/opt/x/bin/cswap --switch\n');
  const evidence = host.probe();
  assert.equal(evidence.verdict, 'present');
  assertSurface(evidence, 'user-units', 'present', '/home/u/cfg/systemd/user/swap.service');
});

test("a unit's Environment=XDG_DATA_HOME is used even when its text never names claude-swap", () => {
  const host = new Host();
  host.write('/home/u/cfg/systemd/user/sync.service', '[Service]\nEnvironment="LANG=C.UTF-8" XDG_DATA_HOME=/srv/d\nExecStart=/opt/x/bin/sync-tool\n');
  host.mkdir('/srv/d/claude-swap');
  const evidence = host.probe();
  assertSurface(evidence, 'user-units', 'absent');
  assertSurface(evidence, 'data-dir', 'present', '/srv/d/claude-swap');
});

test('a unit XDG_DATA_HOME written with %h or ~ expands to the home', () => {
  for (const value of ['%h/data2', '~/data2']) {
    const host = new Host();
    host.write('/home/u/cfg/systemd/user/sync.service', `[Service]\nEnvironment=XDG_DATA_HOME=${value}\nExecStart=/opt/x/bin/sync-tool\n`);
    host.mkdir('/home/u/data2/claude-swap');
    assertSurface(host.probe(), 'data-dir', 'present', '/home/u/data2/claude-swap');
  }
});

test("a unit's EnvironmentFile and a drop-in are read for XDG_DATA_HOME", () => {
  const host = new Host();
  host.write('/home/u/cfg/systemd/user/sync.service', '[Service]\nEnvironmentFile=-/home/u/.config/sync.env\nExecStart=/opt/x/bin/sync-tool\n');
  host.write('/home/u/.config/sync.env', '# sync settings\nXDG_DATA_HOME="/srv/f"\n');
  host.mkdir('/srv/f/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/srv/f/claude-swap');

  const dropIn = new Host();
  dropIn.write('/etc/systemd/system/backup.service', '[Service]\nExecStart=/usr/bin/true\n');
  dropIn.write('/etc/systemd/system/backup.service.d/override.conf', '[Service]\nEnvironment=XDG_DATA_HOME=/srv/e\n');
  dropIn.mkdir('/srv/e/claude-swap');
  assertSurface(dropIn.probe(), 'data-dir', 'present', '/srv/e/claude-swap');
});

test('one level of ExecStart targets is scanned, and binaries are skipped', () => {
  const host = new Host();
  host.write('/home/u/cfg/systemd/user/sync.service', '[Service]\nExecStart=/opt/x/bin/sync-tool --quiet\n');
  host.write('/opt/x/bin/sync-tool', '#!/bin/sh\nexec claude-swap --switch\n');
  assertSurface(host.probe(), 'user-units', 'present', '/opt/x/bin/sync-tool');

  const binary = new Host();
  binary.write('/home/u/cfg/systemd/user/sync.service', '[Service]\nExecStart=/opt/x/bin/sync-tool\n');
  binary.write('/opt/x/bin/sync-tool', Buffer.concat([Buffer.from('\x7fELF\0\0'), Buffer.from('cswap')]));
  assertSurface(binary.probe(), 'user-units', 'absent');

  const interpreted = new Host();
  interpreted.write('/etc/systemd/system/job.service', '[Service]\nExecStart=/usr/bin/python3 /opt/job/run.py\n');
  interpreted.write('/opt/job/run.py', 'import claude_swap\n');
  assertSurface(interpreted.probe(), 'system-units', 'present', '/opt/job/run.py');
});

test('a bare ExecStart name resolves through the systemd search path', () => {
  const host = new Host();
  host.write('/etc/systemd/system/job.service', '[Service]\nExecStart=nightly-job\n');
  host.write('/usr/local/bin/nightly-job', '#!/bin/sh\ncswap --rotate\n');
  assertSurface(host.probe(), 'system-units', 'present', '/usr/local/bin/nightly-job');
});

test('a system unit that runs claude-swap is present', () => {
  const host = new Host();
  host.write('/usr/lib/systemd/system/swap@.service', '[Service]\nUser=%i\nExecStart=/usr/local/bin/claude-swap auto\n');
  const evidence = host.probe();
  assertSurface(evidence, 'system-units', 'present', '/usr/lib/systemd/system/swap@.service');
  assertSurface(evidence, 'user-units', 'absent');
});

test('unit evidence names paths, never unit contents', () => {
  const host = new Host();
  host.write('/home/u/cfg/systemd/user/swap.service', '[Service]\nEnvironment=ANTHROPIC_API_KEY=sk-ant-fixture-not-a-secret\nExecStart=/usr/bin/cswap\n');
  const evidence = host.probe();
  assertSurface(evidence, 'user-units', 'present');
  assert.ok(!JSON.stringify(evidence).includes('sk-ant-fixture-not-a-secret'));
});

test('a manager whose UnitPath cannot be read is unknown', () => {
  const host = new Host();
  host.commands.set('systemctl --user show -p UnitPath --value', exited(1, '', 'Failed to connect to bus: No medium found\n'));
  assertSurface(host.probe(), 'user-units', 'unknown', 'UnitPath');

  const system = new Host();
  system.commands.set('systemctl show -p UnitPath --value', { kind: 'not-found' });
  const evidence = system.probe();
  assertSurface(evidence, 'system-units', 'unknown');
  assert.equal(evidence.verdict, 'unknown');
});

test('an unreadable unit directory is unknown, not absent', { skip: ROOT_IGNORES_MODES }, (t) => {
  const host = new Host();
  host.mkdir('/etc/systemd/system');
  chmodSync(host.real('/etc/systemd/system'), 0o000);
  t.after(() => chmodSync(host.real('/etc/systemd/system'), 0o755));
  const evidence = host.probe();
  assertSurface(evidence, 'system-units', 'unknown', '/etc/systemd/system');
  assert.equal(evidence.verdict, 'unknown');
});

test('an EACCES on /etc/cron.d is unknown', { skip: ROOT_IGNORES_MODES }, (t) => {
  const host = new Host();
  host.mkdir('/etc/cron.d');
  chmodSync(host.real('/etc/cron.d'), 0o000);
  t.after(() => chmodSync(host.real('/etc/cron.d'), 0o755));
  const evidence = host.probe();
  assertSurface(evidence, 'system-cron', 'unknown', '/etc/cron.d');
  assert.equal(evidence.verdict, 'unknown');
});

test('present outranks unknown', { skip: ROOT_IGNORES_MODES }, (t) => {
  const host = new Host();
  host.mkdir('/etc/cron.d');
  chmodSync(host.real('/etc/cron.d'), 0o000);
  t.after(() => chmodSync(host.real('/etc/cron.d'), 0o755));
  host.mkdir('/home/u/.claude-swap-backup');
  assert.equal(host.probe().verdict, 'present');
});

test('user crontab: a job naming a script that runs cswap is present; no crontab is absent; other failures are unknown', () => {
  const host = new Host();
  host.commands.set('crontab -l', exited(0, 'MAILTO=""\n*/5 * * * * /home/u/bin/rotate.sh >/dev/null 2>&1\n'));
  host.write('/home/u/bin/rotate.sh', '#!/bin/sh\ncswap --switch\n');
  assertSurface(host.probe(), 'user-cron', 'present', '/home/u/bin/rotate.sh');

  const named = new Host();
  named.commands.set('crontab -l', exited(0, '@reboot ~/bin/claude-swap auto\n'));
  assertSurface(named.probe(), 'user-cron', 'present', 'crontab');

  const absent = new Host();
  assertSurface(absent.probe(), 'user-cron', 'absent');

  const missing = new Host();
  missing.commands.set('crontab -l', { kind: 'not-found' });
  assertSurface(missing.probe(), 'user-cron', 'absent');

  const failed = new Host();
  failed.commands.set('crontab -l', exited(1, '', 'crontab: cannot open spool\n'));
  assertSurface(failed.probe(), 'user-cron', 'unknown');
});

test("a crontab's XDG_DATA_HOME line is used", () => {
  const host = new Host();
  host.commands.set('crontab -l', exited(0, 'XDG_DATA_HOME=/srv/c\n0 * * * * /usr/bin/true\n'));
  host.mkdir('/srv/c/claude-swap');
  assertSurface(host.probe(), 'data-dir', 'present', '/srv/c/claude-swap');
});

test('system cron: cron.d, /etc/crontab scripts and cron.daily scripts are scanned', () => {
  const host = new Host();
  host.write('/etc/cron.d/swap', '*/10 * * * * u /usr/local/bin/cswap --switch\n');
  assertSurface(host.probe(), 'system-cron', 'present', '/etc/cron.d/swap');

  const viaScript = new Host();
  viaScript.write('/etc/crontab', 'SHELL=/bin/sh\n17 * * * * root /opt/maint/run-all.sh\n');
  viaScript.write('/opt/maint/run-all.sh', '#!/bin/sh\npython3 -m claude_swap auto\n');
  assertSurface(viaScript.probe(), 'system-cron', 'present', '/opt/maint/run-all.sh');

  const daily = new Host();
  daily.write('/etc/cron.daily/rotate', '#!/bin/sh\n/usr/local/bin/claude-swap --rotate\n');
  assertSurface(daily.probe(), 'system-cron', 'present', '/etc/cron.daily/rotate');
});

test('executables on PATH, the user manager PATH and ~/.local/bin are present', () => {
  const onPath = new Host();
  onPath.env.PATH = '/opt/tools/bin:/usr/bin';
  onPath.write('/opt/tools/bin/cswap', '#!/bin/sh\n');
  assertSurface(onPath.probe(), 'executable', 'present', '/opt/tools/bin/cswap');

  const manager = new Host();
  manager.commands.set('systemctl --user show-environment', exited(0, 'PATH=/opt/mgr/bin:/usr/bin\n'));
  manager.write('/opt/mgr/bin/claude-swap', '#!/bin/sh\n');
  assertSurface(manager.probe(), 'executable', 'present', '/opt/mgr/bin/claude-swap');

  const local = new Host();
  local.write('/home/u/.local/bin/claude-swap', '#!/bin/sh\n');
  assertSurface(local.probe(), 'executable', 'present', '/home/u/.local/bin/claude-swap');

  const uvTool = new Host();
  uvTool.mkdir('/home/u/.local/share/uv/tools/claude-swap');
  assertSurface(uvTool.probe(), 'executable', 'present', '/home/u/.local/share/uv/tools/claude-swap');
});

test('find_spec finding claude_swap is present; no python3 is absent; a failed check is unknown', () => {
  const found = new Host();
  found.commands.set('python3', exited(0, 'present\n'));
  assertSurface(found.probe(), 'python-module', 'present', 'claude_swap');

  const noPython = new Host();
  noPython.commands.set('python3', { kind: 'not-found' });
  assertSurface(noPython.probe(), 'python-module', 'absent');

  const failed = new Host();
  failed.commands.set('python3', exited(1, '', 'Traceback\n'));
  assertSurface(failed.probe(), 'python-module', 'unknown');

  const garbled = new Host();
  garbled.commands.set('python3', exited(0, 'maybe\n'));
  assertSurface(garbled.probe(), 'python-module', 'unknown');
});

test('a running claude-swap is present by pid, and an unreadable process table is unknown', () => {
  const running = new Host();
  running.ps = () => '    1 /sbin/init\n 4242 /usr/bin/python3 /home/u/.local/bin/cswap auto\n';
  assertSurface(running.probe(), 'process', 'present', '4242');

  const unreadable = new Host();
  unreadable.ps = () => { throw new Error('ps failed'); };
  assertSurface(unreadable.probe(), 'process', 'unknown');

  const empty = new Host();
  empty.ps = () => '';
  assertSurface(empty.probe(), 'process', 'unknown');
});
