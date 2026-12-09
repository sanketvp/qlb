import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { LinuxPortSite, LinuxPortStage } from '../src/linux-stage';
import { linuxParent, tokenCallAllowed } from '../src/token-guard';

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1]);
const PID = 4242;
const LINUX_ONLY = { skip: process.platform !== 'linux' && 'reads the real /proc' };
const READY = "process.stdout.write('ready\\n');\nsetInterval(() => {}, 1000);\n";

function at(stage: LinuxPortStage): LinuxPortSite {
  return { platform: 'linux', stage };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeExecutable(name: string, contents: Buffer | string): string {
  const path = join(tempDir('qlb-token-linux-bin-'), name);
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
  return realpathSync(path);
}

/** A Pi package whose `dist` holds the script a genuine untitled Pi parent runs. */
function piPackage(): { tempDir: string; root: string; script: string } {
  const dir = tempDir('qlb-token-linux-pi-');
  const root = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent');
  mkdirSync(join(root, 'dist', 'bundle'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
  const script = join(root, 'dist', 'bundle', 'host.js');
  writeFileSync(script, READY);
  return { tempDir: dir, root: realpathSync(root), script: realpathSync(script) };
}

/** A procfs root whose `self/status` proves it numbers pids as this process does, holding one `/proc/<PID>` record. */
function procRoot(record: { comm: string; cmdline: string | Buffer; exe: string }): string {
  const root = tempDir('qlb-token-linux-procfs-');
  mkdirSync(join(root, 'self'));
  writeFileSync(join(root, 'self', 'status'), `Name:\tnode\nNSpid:\t${process.pid}\n`);
  const dir = join(root, String(PID));
  mkdirSync(dir);
  writeFileSync(join(dir, 'comm'), record.comm);
  writeFileSync(join(dir, 'cmdline'), record.cmdline);
  symlinkSync(record.exe, join(dir, 'exe'));
  return root;
}

function cmdline(...fields: string[]): string {
  return fields.map((field) => `${field}\0`).join('');
}

/** The general guard's verdict on the parent `read` returns, with Pi located at `root`. */
function guardAllows(read: () => ReturnType<typeof linuxParent>, root: string): boolean {
  return tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { parent: read, piPackageRoot: () => root, isTty: () => false });
}

function allowsAt(root: string, stage: LinuxPortStage, pi: string): boolean {
  return guardAllows(() => linuxParent(PID, { site: at(stage), procRoot: root }), pi);
}

function systemTool(name: string): string {
  const path = ['/usr/bin', '/bin'].map((dir) => join(dir, name)).find((candidate) => existsSync(candidate));
  assert.ok(path, `no ${name} in /usr/bin or /bin`);
  return realpathSync(path);
}

describe('linuxParent: the general token guard reads /proc as the Pi RPC guard does', () => {
  it('accepts a genuine untitled Pi node parent and a pi-titled one, only from port stage m2', () => {
    const pi = piPackage();
    const node = writeExecutable('node', ELF);
    const untitled = procRoot({ comm: 'node\n', cmdline: cmdline(node, pi.script, '--mode', 'text'), exe: node });
    const titled = procRoot({ comm: 'pi\n', cmdline: `pi${'\0'.repeat(40)}`, exe: node });
    for (const [label, root] of [['untitled', untitled], ['titled pi', titled]] as const) {
      assert.equal(allowsAt(root, 'm2', pi.root), true, `${label} at m2`);
      assert.equal(allowsAt(root, 'm1', pi.root), false, `${label} at m1`);
      assert.equal(allowsAt(root, 'dark', pi.root), false, `${label} at dark`);
    }
  });

  it('refuses a parent whose exe is not a Node binary, whatever argv and comm claim', () => {
    const pi = piPackage();
    const exes: Array<[string, string]> = [
      ['tail run through a symlink named node', writeExecutable('tail', ELF)],
      ['a shell script named node', writeExecutable('node', '#!/bin/sh\n')],
      ['a deleted node binary', `${writeExecutable('node', ELF)} (deleted)`],
    ];
    for (const [label, exe] of exes) {
      const untitled = procRoot({ comm: 'node\n', cmdline: cmdline('node', '-f', pi.script), exe });
      const titled = procRoot({ comm: 'pi\n', cmdline: 'pi\0', exe });
      assert.equal(allowsAt(untitled, 'm2', pi.root), false, `untitled, ${label}`);
      assert.equal(allowsAt(titled, 'm2', pi.root), false, `titled, ${label}`);
    }
  });

  it('refuses argv fields that a space-joined command would split or unquote into a Pi dist script', () => {
    const pi = piPackage();
    const node = writeExecutable('node', ELF);
    const decoy = join(pi.tempDir, 'decoy.js');
    const spoofs: Array<[string, string[]]> = [
      ['a space', [node, `--diagnostic-dir=x ${pi.script}`, decoy]],
      ['a tab', [node, `--diagnostic-dir=x\t${pi.script}`, decoy]],
      ['double quotes', [node, '--diagnostic-dir="', decoy, '"', pi.script]],
      ['single quotes', [node, "--diagnostic-dir='", decoy, "'", pi.script]],
      ['an empty field', [node, '', pi.script]],
    ];
    for (const [label, fields] of spoofs) {
      const root = procRoot({ comm: 'node\n', cmdline: cmdline(...fields), exe: node });
      assert.equal(allowsAt(root, 'm2', pi.root), false, label);
      assert.equal(linuxParent(PID, { site: at('m2'), procRoot: root }), null, label);
    }
  });

  it('refuses a procfs that does not number pids as this process does', () => {
    const pi = piPackage();
    const node = writeExecutable('node', ELF);
    const root = procRoot({ comm: 'node\n', cmdline: cmdline(node, pi.script), exe: node });
    writeFileSync(join(root, 'self', 'status'), `Name:\tnode\nNSpid:\t${process.pid + 7}\t${process.pid}\n`);
    assert.equal(allowsAt(root, 'm2', pi.root), false);
  });

  it('gives up on a stalled cmdline read at the 2 s deadline instead of hanging the gate', () => {
    const node = writeExecutable('node', ELF);
    const root = procRoot({ comm: 'node\n', cmdline: '', exe: node });
    rmSync(join(root, String(PID), 'cmdline'));
    execFileSync(systemTool('mkfifo'), [join(root, String(PID), 'cmdline')]);
    // A read with no deadline blocks this thread for good, so the read runs in a child the test can kill.
    const home = tempDir('qlb-token-linux-home-');
    const probe = join(home, 'probe.js');
    writeFileSync(probe, [
      "const { writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      'const [guard, root, pid] = process.argv.slice(2);',
      "writeFileSync(join(root, 'self', 'status'), 'NSpid:\\t' + process.pid + '\\n');",
      'const began = performance.now();',
      "const parent = require(guard).linuxParent(Number(pid), { site: { platform: 'linux', stage: 'm2' }, procRoot: root });",
      'process.stdout.write(JSON.stringify({ parent, ms: performance.now() - began }));',
      '',
    ].join('\n'));
    const run = spawnSync(process.execPath, [probe, join(__dirname, '..', 'src', 'token-guard.js'), root, String(PID)], {
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', HOME: home, QLB_TEST_MODE: '1', QLB_HOME: home },
    });
    assert.equal(run.signal, null, 'the read did not give up within 20 s');
    assert.equal(run.status, 0, run.stderr);
    const { parent, ms } = JSON.parse(run.stdout) as { parent: unknown; ms: number };
    assert.equal(parent, null);
    assert.ok(ms >= 1_990 && ms < 6_000, `gave up after ${Math.round(ms)} ms`);
  });
});

interface ChildStart {
  file: string;
  args: string[];
  argv0?: string;
  ready: 'output' | 'spawn';
}

async function withChild(start: ChildStart, use: (pid: number) => void): Promise<void> {
  const child = spawn(start.file, start.args, {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin' },
    ...(start.argv0 === undefined ? {} : { argv0: start.argv0 }),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${start.file} was not ready within 20 s`)), 20_000).unref();
      const done = (): void => { clearTimeout(timer); resolve(); };
      if (start.ready === 'spawn') child.once('spawn', done);
      else child.stdout.once('data', done);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`${start.file} exited ${code} before it was ready`)));
    });
    use(child.pid!);
  } finally {
    child.kill('SIGKILL');
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref();
  }
}

describe('linuxParent on the real /proc', LINUX_ONLY, () => {
  it('accepts a genuine untitled Pi node child only from port stage m2', async () => {
    const pi = piPackage();
    try {
      await withChild({ file: process.execPath, args: [pi.script, '--mode', 'text'], ready: 'output' }, (pid) => {
        const allows = (stage: LinuxPortStage): boolean => guardAllows(() => linuxParent(pid, { site: at(stage) }), pi.root);
        assert.equal(allows('m2'), true, 'm2');
        assert.equal(allows('m1'), false, 'm1');
        assert.equal(allows('dark'), false, 'dark');
      });
    } finally {
      rmSync(pi.tempDir, { recursive: true, force: true });
    }
  });

  it('refuses tail run through a symlink named node, and Node running a decoy the joined argv hides', async () => {
    const pi = piPackage();
    const bin = tempDir('qlb-token-linux-spoof-');
    const decoy = join(bin, 'decoy.js');
    writeFileSync(decoy, READY);
    symlinkSync(systemTool('tail'), join(bin, 'node'));
    const spoofs: Array<[string, ChildStart]> = [
      ['tail run as node on a Pi dist script', { file: join(bin, 'node'), args: ['-f', pi.script], argv0: 'node', ready: 'spawn' }],
      ['Node running a decoy inside quotes', {
        file: process.execPath, args: ['--diagnostic-dir="', decoy, '"', pi.script], ready: 'output',
      }],
      ['Node running a decoy after an option holding a space', {
        file: process.execPath, args: [`--diagnostic-dir=x ${pi.script}`, decoy], ready: 'output',
      }],
    ];
    try {
      for (const [label, start] of spoofs) {
        await withChild(start, (pid) => {
          assert.equal(guardAllows(() => linuxParent(pid, { site: at('m2') }), pi.root), false, label);
        });
      }
    } finally {
      rmSync(pi.tempDir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('refuses, through the production parent check, a shell started as node on a Pi dist script', () => {
    const pi = piPackage();
    const home = tempDir('qlb-token-linux-shell-');
    symlinkSync(systemTool('sh'), join(home, 'node'));
    // The shell runs the Pi dist script as a shell script and stays the gate check's parent: the trailing exit keeps
    // it from exec-ing the last command.
    const shellHost = join(pi.root, 'dist', 'shell-host.js');
    writeFileSync(shellHost, '"$GATE_NODE" --require "$STAGE" -e "$CHECK"\nstatus=$?\nexit $status\n');
    // The control: real Node on a Pi dist script, running the same check as its child.
    writeFileSync(pi.script, [
      "const { spawnSync } = require('node:child_process');",
      'const env = process.env;',
      "const run = spawnSync(env.GATE_NODE, ['--require', env.STAGE, '-e', env.CHECK], { stdio: ['ignore', 'pipe', 'inherit'] });",
      'process.stdout.write(run.stdout);',
      'process.exit(run.status === null ? 1 : run.status);',
      '',
    ].join('\n'));
    const guard = join(__dirname, '..', 'src', 'token-guard.js');
    const verdict = (parent: string, script: string, stage: string): string => {
      const run = spawnSync(parent, [script], {
        encoding: 'utf8',
        argv0: 'node',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        env: {
          PATH: '/usr/bin:/bin', HOME: home, QLB_TEST_MODE: '1', QLB_HOME: home,
          QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: pi.root,
          GATE_NODE: process.execPath,
          STAGE: join(__dirname, '..', 'test-support', `${stage}.js`),
          CHECK: `process.stdout.write(require(${JSON.stringify(guard)}).tokenCallAllowed() ? 'allowed' : 'refused')`,
        },
      });
      assert.equal(run.status, 0, `${run.signal ?? ''} ${run.stderr}`);
      return run.stdout;
    };
    try {
      assert.equal(verdict(process.execPath, pi.script, 'linux-port-open'), 'allowed', 'real Node at m2');
      assert.equal(verdict(process.execPath, pi.script, 'linux-port-m1'), 'refused', 'real Node at m1');
      assert.equal(verdict(join(home, 'node'), realpathSync(shellHost), 'linux-port-open'), 'refused', 'a shell named node');
    } finally {
      rmSync(pi.tempDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
