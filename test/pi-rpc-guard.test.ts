import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import type { LinuxPortSite, LinuxPortStage } from '../src/linux-stage';
import { resolvePiPackageRoot } from '../src/pi-integration';
import {
  isPiRpcParent,
  nodeExecutableFromLsof,
  piRpcCallAllowed,
  readPiRpcParent,
  readProcParent,
} from '../src/pi-rpc-guard';
import type { PiRpcParent } from '../src/pi-rpc-guard';
import { psParent, tokenCallAllowed } from '../src/token-guard';

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1]);
const MACH_O_64 = Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 1]);
const PI_SIGNALS = { PI_CODING_AGENT: 'true', AI_AGENT: 'pi' };
const CODE_INJECTING_FORMS = [
  '-r /tmp/preload.js', '-r/tmp/preload.js', '--require /tmp/preload.js', '--require=/tmp/preload.js',
  '-e process.exit(0)', '-eprocess.exit(0)', '--eval process.exit(0)', '--eval=process.exit(0)',
  '-p process.version', '-pprocess.version', '--print process.version', '--print=process.version',
  '--import /tmp/preload.mjs', '--import=/tmp/preload.mjs',
  '--loader /tmp/loader.mjs', '--loader=/tmp/loader.mjs',
  '--experimental-loader /tmp/loader.mjs', '--experimental-loader=/tmp/loader.mjs',
  '--env-file /tmp/env', '--env-file=/tmp/env', '--env-file-if-exists /tmp/env', '--env-file-if-exists=/tmp/env',
  '--experimental-config-file /tmp/cfg.json', '--experimental-config-file=/tmp/cfg.json', '--experimental-default-config-file',
  '-i', '--interactive', '-',
];
const ENTRY_HIDING_OPTIONS = ['--diagnostic-dir', '--report-dir', '--redirect-warnings', '--watch-path'];
const INSTALLED_PI_ROOT = process.env.QLB_TEST_PI_ROOT ?? resolvePiPackageRoot() ?? '/nonexistent-pi';

interface PiFixture {
  tempDir: string;
  root: string;
  distEntry: string;
  bundleEntry: string;
}

function writeExecutable(name: string, contents: Buffer | string, mode = 0o755): string {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-bin-'));
  const path = join(dir, name);
  writeFileSync(path, contents);
  chmodSync(path, mode);
  return realpathSync(path);
}

function writePiPackage(entries: Array<'dist' | 'bundle'> = ['dist', 'bundle'], name = '@earendil-works/pi-coding-agent'): PiFixture {
  const tempDir = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-guard-'));
  const root = join(tempDir, 'node_modules', '@earendil-works', 'pi-coding-agent');
  mkdirSync(join(root, 'dist', 'bundle'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name }));
  const distEntry = join(root, 'dist', 'rpc-entry.js');
  const bundleEntry = join(root, 'dist', 'bundle', 'rpc-entry.js');
  if (entries.includes('dist')) writeFileSync(distEntry, SILENT_ENTRY);
  if (entries.includes('bundle')) writeFileSync(bundleEntry, SILENT_ENTRY);
  return {
    tempDir,
    root: realpathSync(root),
    distEntry: entries.includes('dist') ? realpathSync(distEntry) : distEntry,
    bundleEntry: entries.includes('bundle') ? realpathSync(bundleEntry) : bundleEntry,
  };
}

function titleParent(textExecutable: string, ucomm = 'node'): PiRpcParent {
  return { comm: 'pi-rpc', ucomm, command: 'pi-rpc', textExecutable };
}

function argvParent(command: string, extra: Partial<PiRpcParent> = {}): PiRpcParent {
  return { comm: 'node', command, ...extra };
}

function allowed(parent: PiRpcParent | null, root: string | null, env: NodeJS.ProcessEnv = {}): boolean {
  return piRpcCallAllowed(
    { QLB_PI_TOKEN_CALL: '1', ...env },
    { parent: () => parent, piPackageRoot: () => root, isTty: () => false },
  );
}

/** How long the live-parent test lets one real ps or lsof run; past it the test skips rather than reading a killed lookup. */
const LIVE_LOOKUP_MS = 60_000;
/** The Linux port stage the `/proc` reader opens at. macOS ignores the stage. */
const OPEN: LinuxPortSite = { platform: process.platform, stage: 'm2' };
const LINUX_ONLY = { skip: process.platform !== 'linux' && 'reads the real /proc' };
const SILENT_ENTRY = 'setInterval(() => {}, 1000);\n';
const READY = "process.stdout.write('ready\\n');\nsetInterval(() => {}, 1000);\n";
const TITLED_READY = `process.title = 'pi-rpc';\n${READY}`;

/**
 * Production refuses when one lookup runs past its 2 s deadline, which a loaded machine can do. These tests are about
 * what a real answer proves, so they read the live process once with longer lookups and report when even those ran out.
 */
function liveParent(pid: number, site: LinuxPortSite = OPEN): { parent: PiRpcParent | null; slow: boolean } {
  const began = performance.now();
  const parent = readPiRpcParent(pid, LIVE_LOOKUP_MS, { site });
  return { parent, slow: parent === null && performance.now() - began >= LIVE_LOOKUP_MS };
}

/** A `/proc/<pid>` directory holding `comm`, `cmdline` and the `exe` link. */
function procRecord(
  record: { comm: string; cmdline: string | Buffer; exe: string },
  dir = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-proc-')),
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'comm'), record.comm);
  writeFileSync(join(dir, 'cmdline'), record.cmdline);
  symlinkSync(record.exe, join(dir, 'exe'));
  return dir;
}

/** `/proc/<pid>/cmdline` as the kernel shows an argv nobody overwrote: each field ends with a NUL. */
function cmdline(...fields: string[]): string {
  return fields.map((field) => `${field}\0`).join('');
}

interface ChildStart {
  file: string;
  args: string[];
  argv0?: string;
  cwd?: string;
  /** `output`: wait for the child's first stdout bytes (a Node script prints once it has run its title line). */
  ready: 'output' | 'spawn';
}

/** Runs `use` against a live child, then kills it. */
async function withChild(start: ChildStart, use: (pid: number) => void | Promise<void>): Promise<void> {
  const child = spawn(start.file, start.args, {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin' },
    ...(start.argv0 === undefined ? {} : { argv0: start.argv0 }),
    ...(start.cwd === undefined ? {} : { cwd: start.cwd }),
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
    await use(child.pid!);
  } finally {
    child.kill('SIGKILL');
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref();
  }
}

function systemTool(name: string): string {
  const path = ['/usr/bin', '/bin'].map((dir) => join(dir, name)).find((candidate) => existsSync(candidate));
  assert.ok(path, `no ${name} in /usr/bin or /bin`);
  return realpathSync(path);
}

describe('piRpcCallAllowed', () => {
  it('accepts a macOS pi-rpc title when ucomm, the Node text executable, Pi signals, and an RPC entry agree', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    assert.equal(allowed(titleParent(node), fixture.root, PI_SIGNALS), true);
    assert.equal(allowed(titleParent(writeExecutable('node', MACH_O_64), 'nodejs'), fixture.root, PI_SIGNALS), true);
    assert.equal(allowed({
      comm: 'pi-rpc\n',
      ucomm: ' Node ',
      command: ' pi-rpc ',
      textExecutable: `${node}\n`,
    }, fixture.root, PI_SIGNALS), true);
  });

  it('accepts the title overwrite when only dist/bundle/rpc-entry.js exists', () => {
    const fixture = writePiPackage(['bundle']);
    assert.equal(allowed(titleParent(writeExecutable('node', ELF)), fixture.root, PI_SIGNALS), true);
  });

  it('accepts a Node symlink whose real path is a Node executable', () => {
    const fixture = writePiPackage(['dist']);
    const realNode = writeExecutable('node', ELF);
    const linkDir = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-link-'));
    const link = join(linkDir, 'node');
    symlinkSync(realNode, link);
    assert.equal(allowed(titleParent(link), fixture.root, PI_SIGNALS), true);
  });

  it('accepts un-overwritten argv for dist/rpc-entry.js and dist/bundle/rpc-entry.js', () => {
    const fixture = writePiPackage();
    const node = writeExecutable('node', ELF);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`), fixture.root), true);
    assert.equal(allowed(argvParent(`nodejs ${fixture.bundleEntry}`, { comm: 'nodejs' }), fixture.root), true);
    assert.equal(allowed(argvParent(`${node} ${fixture.distEntry}`, {
      comm: '/usr/local/bin/node',
      ucomm: 'node',
      textExecutable: node,
    }), fixture.root), true);
    assert.equal(allowed(argvParent(`node ${fixture.bundleEntry} --mode rpc --provider anthropic`), fixture.root), true);
    assert.equal(allowed(argvParent(`node -- ${fixture.distEntry}`), fixture.root), true, '-- ends the Node options');
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`), fixture.root, { NODE_OPTIONS: '--max-old-space-size=64' }), true);
  });

  it('accepts a quoted RPC entry path', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'qlb pi rpc '));
    const root = join(tempDir, 'pi');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
    const script = join(root, 'dist', 'rpc-entry.js');
    writeFileSync(script, SILENT_ENTRY);
    const resolvedRoot = realpathSync(root);
    const resolvedScript = realpathSync(script);
    assert.equal(allowed(argvParent(`node "${resolvedScript}"`), resolvedRoot), true);
  });

  it('uses locatePi when the package root is not injected', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    assert.equal(piRpcCallAllowed({
      QLB_PI_TOKEN_CALL: '1',
      QLB_PI_PACKAGE_ROOT: fixture.root,
      ...PI_SIGNALS,
    }, {
      parent: () => titleParent(node),
      isTty: () => false,
    }), true);
    assert.equal(piRpcCallAllowed({
      QLB_PI_TOKEN_CALL: '1',
      QLB_PI_PACKAGE_ROOT: join(fixture.tempDir, 'missing'),
      ...PI_SIGNALS,
    }, {
      parent: () => titleParent(node),
      isTty: () => false,
    }), false);
  });

  it('rejects a pi-rpc title when ucomm is missing or is not node', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    assert.equal(allowed({ comm: 'pi-rpc', command: 'pi-rpc', textExecutable: node }, fixture.root, PI_SIGNALS), false);
    for (const ucomm of ['python3', 'pi-rpc', 'bash', 'node-evil', '']) {
      assert.equal(allowed(titleParent(node, ucomm), fixture.root, PI_SIGNALS), false, ucomm);
    }
  });

  it('rejects a pi-rpc title whose text executable is not a Node binary', () => {
    const fixture = writePiPackage(['dist']);
    const python = writeExecutable('python3', ELF);
    const scriptNode = writeExecutable('node', '#!/bin/sh\n');
    const unexecutable = writeExecutable('node', ELF, 0o644);
    const missing = join(fixture.tempDir, 'missing-node');
    const realNode = writeExecutable('node', ELF);
    const linkDir = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-bad-link-'));
    const link = join(linkDir, 'node');
    symlinkSync(python, link);

    assert.equal(allowed(titleParent(python), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(titleParent(scriptNode), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(titleParent(unexecutable), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(titleParent(missing), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(titleParent(link), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(titleParent(realNode), null, PI_SIGNALS), false);
  });

  it('rejects a pi-rpc title without both Pi env signals', () => {
    const fixture = writePiPackage(['dist']);
    const parent = titleParent(writeExecutable('node', ELF));
    assert.equal(allowed(parent, fixture.root), false);
    assert.equal(allowed(parent, fixture.root, { PI_CODING_AGENT: 'true' }), false);
    assert.equal(allowed(parent, fixture.root, { AI_AGENT: 'pi' }), false);
    assert.equal(allowed(parent, fixture.root, { PI_CODING_AGENT: '1', AI_AGENT: 'pi' }), false);
    assert.equal(allowed(parent, fixture.root, { PI_CODING_AGENT: 'true', AI_AGENT: 'codex' }), false);
  });

  it('rejects a missing Pi package root, a foreign package, and a missing RPC entry', () => {
    const node = writeExecutable('node', ELF);
    const parent = titleParent(node);
    const missing = writePiPackage([], 'not-pi');
    const empty = writePiPackage([]);
    mkdirSync(join(empty.root, 'dist', 'rpc-entry.js'));
    assert.equal(allowed(parent, null, PI_SIGNALS), false);
    assert.equal(allowed(parent, missing.root, PI_SIGNALS), false);
    assert.equal(allowed(parent, empty.root, PI_SIGNALS), false);
    assert.equal(allowed(parent, join(empty.tempDir, 'absent'), PI_SIGNALS), false);
    assert.equal(isPiRpcParent(null, empty.root, { ...PI_SIGNALS, QLB_PI_TOKEN_CALL: '1' }), false);
  });

  it('rejects an RPC entry that resolves outside the package', () => {
    const fixture = writePiPackage([]);
    const outside = join(fixture.tempDir, 'outside.js');
    writeFileSync(outside, SILENT_ENTRY);
    symlinkSync(outside, fixture.distEntry);
    const node = writeExecutable('node', ELF);
    assert.equal(allowed(titleParent(node), fixture.root, PI_SIGNALS), false);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`), fixture.root), false);
  });

  it('rejects spoofed titles and argv that is not the RPC entry', () => {
    const fixture = writePiPackage();
    const node = writeExecutable('node', ELF);
    const cli = join(fixture.root, 'dist', 'cli.js');
    const runtime = join(fixture.root, 'dist', 'bundle', 'cli-runtime.js');
    writeFileSync(cli, SILENT_ENTRY);
    writeFileSync(runtime, SILENT_ENTRY);
    const spoofs: PiRpcParent[] = [
      { comm: 'pi', ucomm: 'node', command: 'pi', textExecutable: node },
      { comm: 'pi-rpc-evil', ucomm: 'node', command: 'pi-rpc-evil', textExecutable: node },
      { comm: 'node', ucomm: 'node', command: 'pi-rpc', textExecutable: node },
      { comm: 'pi-rpc', ucomm: 'node', command: `node ${fixture.distEntry}`, textExecutable: node },
      { comm: 'pi-rpc', ucomm: 'node', command: 'pi-rpc --mode rpc', textExecutable: node },
      argvParent(`node ${cli}`),
      argvParent(`node ${runtime}`),
      argvParent(`node /tmp/other.js ${fixture.distEntry}`),
      argvParent(`node ${fixture.distEntry.replace(/^\//, '')}`),
      argvParent(`${writeExecutable('python3', ELF)} ${fixture.distEntry}`, { comm: 'node' }),
    ];
    for (const parent of spoofs) {
      assert.equal(allowed(parent, fixture.root, PI_SIGNALS), false, parent.command);
    }
  });

  it('refuses a Node option that takes the RPC entry as its value, so Node runs the decoy after it', () => {
    const fixture = writePiPackage(['dist']);
    const decoy = join(fixture.tempDir, 'decoy.js');
    for (const option of ENTRY_HIDING_OPTIONS) {
      assert.equal(allowed(argvParent(`node ${option} ${fixture.distEntry} ${decoy}`), fixture.root), false, option);
    }
  });

  it('refuses any Node option before the script, in either form, and reads -- as the end of the options', () => {
    const fixture = writePiPackage(['dist']);
    const decoy = join(fixture.tempDir, 'decoy.js');
    const refused = [
      `node --no-warnings ${fixture.distEntry}`,
      `node --max-old-space-size=64 ${fixture.distEntry}`,
      `node --inspect=127.0.0.1:0 ${fixture.distEntry}`,
      `node --diagnostic-dir=/tmp ${fixture.distEntry}`,
      `node --future-option ${fixture.distEntry} ${decoy}`,
      `node -- ${decoy} ${fixture.distEntry}`,
      `node -- -- ${fixture.distEntry}`,
      `node --diagnostic-dir -- ${fixture.distEntry}`,
    ];
    for (const command of refused) {
      assert.equal(allowed(argvParent(command), fixture.root), false, command);
    }
    assert.equal(allowed(argvParent(`node -- ${fixture.distEntry} --mode rpc`), fixture.root), true);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry} --diagnostic-dir ${decoy}`), fixture.root), true, "arguments after the script are the script's");
  });

  it('accepts how the installed Pi starts RPC mode: its exported entry under a plain node shebang, with no Node option', () => {
    const root = realpathSync(INSTALLED_PI_ROOT);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      exports: Record<string, { import?: string }>;
    };
    const exported = manifest.exports['./rpc-entry']?.import;
    assert.ok(exported, 'Pi exports its RPC entry');
    const entry = join(root, exported);
    assert.equal(readFileSync(entry, 'utf8').split('\n')[0], '#!/usr/bin/env node', 'Pi passes no Node option to its RPC entry');
    assert.equal(allowed(argvParent(`node ${entry} --provider anthropic --model claude-opus`), root), true, 'argv before the title');
    assert.equal(allowed(titleParent(writeExecutable('node', ELF)), root, PI_SIGNALS), true, 'the pi-rpc title');
    assert.equal(allowed(argvParent(`node --diagnostic-dir ${entry} /tmp/decoy.js`), root), false, 'a decoy behind the entry');
  });

  it('rejects every code-injecting Node option on an otherwise valid RPC command', () => {
    const fixture = writePiPackage(['dist']);
    for (const form of CODE_INJECTING_FORMS) {
      assert.equal(allowed(argvParent(`node ${form} ${fixture.distEntry}`), fixture.root), false, form);
      assert.equal(allowed(argvParent(`node ${fixture.distEntry} ${form}`), fixture.root), false, `${form} after the entry`);
    }
    assert.equal(allowed(argvParent(`node --heap-prof-name ${fixture.distEntry} -e process.exit(0)`), fixture.root), false);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry} --import /tmp/preload.mjs`), fixture.root), false);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`), fixture.root, { NODE_OPTIONS: '-r /tmp/preload.js' }), false);
    assert.equal(allowed(titleParent(writeExecutable('node', ELF)), fixture.root, { ...PI_SIGNALS, NODE_OPTIONS: '--import=/tmp/preload.mjs' }), false);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`), fixture.root, { NODE_OPTIONS: '"' }), false);
  });

  it('rejects a Node argv whose ucomm or text executable disagrees', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const other = writeExecutable('node', ELF);
    assert.equal(allowed(argvParent(`node ${fixture.distEntry}`, { ucomm: 'python3' }), fixture.root), false);
    assert.equal(allowed(argvParent(`${node} ${fixture.distEntry}`, { textExecutable: other }), fixture.root), false);
    assert.equal(allowed(argvParent(`${node} ${fixture.distEntry}`, { textExecutable: node }), fixture.root), true);
  });

  it('refuses a TTY and any marker other than QLB_PI_TOKEN_CALL=1', () => {
    const fixture = writePiPackage(['dist']);
    const parent = argvParent(`node ${fixture.distEntry}`);
    const deps = { parent: () => parent, piPackageRoot: () => fixture.root, isTty: () => false };
    assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...deps, isTty: () => true }), false);
    assert.equal(piRpcCallAllowed({}, deps), false);
    assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: 'true' }, deps), false);
    assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '0' }, deps), false);
    assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '1 ' }, deps), false);
  });

  it('fails closed without logging when a dependency throws or the parent is absent', () => {
    const calls: string[] = [];
    const methods = ['log', 'error', 'warn', 'info', 'debug'] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) {
      console[method] = ((...args: unknown[]) => {
        calls.push(args.map(String).join(' '));
      }) as typeof console.log;
    }
    try {
      assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '1', FIXTURE_VALUE: 'do-not-print' }, {
        isTty: () => { throw new Error('tty failed'); },
        parent: () => { throw new Error('parent failed'); },
        piPackageRoot: () => { throw new Error('root failed'); },
      }), false);
      assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '1', FIXTURE_VALUE: 'do-not-print' }, {
        isTty: () => false,
        parent: () => { throw new Error('ps failed'); },
        piPackageRoot: () => '/nope',
      }), false);
      assert.equal(allowed(null, '/nope'), false);
      assert.deepEqual(calls, []);
    } finally {
      methods.forEach((method, index) => {
        console[method] = originals[index] as typeof console.log;
      });
    }
  });

  it('does not log or write credential output from the guard module', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'pi-rpc-guard.ts'), 'utf8');
    assert.equal(/\bconsole\./.test(source), false);
    assert.equal(/\bdeliverSecret\b/.test(source), false);
    assert.equal(/\bprocess\.(stdout|stderr)\.write\b/.test(source), false);
  });

  it('fails closed when the live parent is read and the package root is not a Pi package', () => {
    assert.equal(piRpcCallAllowed({ QLB_PI_TOKEN_CALL: '1', ...PI_SIGNALS }, {
      isTty: () => false,
      piPackageRoot: () => null,
    }), false);
  });
});

describe('nodeExecutableFromLsof', () => {
  it('selects the one Node text executable and ignores pid, fd, and library mappings', () => {
    const node = writeExecutable('node', ELF);
    const library = writeExecutable('libsystem.dylib', ELF);
    const output = `p4242\nftxt\nn${node}\nftxt\nn${library}\n`;
    assert.equal(nodeExecutableFromLsof(output), realpathSync(node));
    assert.equal(nodeExecutableFromLsof(`p4242\nn${node}\nn${node}\n`), realpathSync(node));
  });

  it('rejects empty, relative, unexpected, non-node, and ambiguous text mappings', () => {
    const node = writeExecutable('node', ELF);
    const other = writeExecutable('node', MACH_O_64);
    const python = writeExecutable('python3', ELF);
    assert.equal(nodeExecutableFromLsof(''), null);
    assert.equal(nodeExecutableFromLsof('p4242\n'), null);
    assert.equal(nodeExecutableFromLsof('p4242\nnnode\n'), null);
    assert.equal(nodeExecutableFromLsof(`cpi-rpc\nn${node}\n`), null);
    assert.equal(nodeExecutableFromLsof(`p4242\nn${python}\n`), null);
    assert.equal(nodeExecutableFromLsof(`p4242\nn${node}\nn${other}\n`), null);
  });
});

describe('piRpcCallAllowed live parent', () => {
  it('accepts a live untitled node process running the package RPC entry only where argv reads exactly', async (t) => {
    const fixture = writePiPackage(['dist']);
    const other = writePiPackage(['dist']);
    const child = spawn(process.execPath, [fixture.distEntry, '--mode', 'rpc'], {
      stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin' },
    });
    try {
      await once(child, 'spawn');
      // Production refuses when one ps or lsof runs past its 2 s deadline, which a loaded machine can do. This test
      // is about what a real answer proves, so it reads the live process once with longer lookups.
      const { parent, slow } = liveParent(child.pid!);
      if (slow) {
        t.skip(`ps or lsof ran past ${LIVE_LOOKUP_MS} ms on this machine, so the live parent could not be read`);
        return;
      }
      if (process.platform !== 'linux') {
        assert.equal(parent, null, 'ps joins argv with spaces, so an untitled command has more than one reading');
        return;
      }
      assert.notEqual(parent, null);
      const allowedFor = (root: string, env: NodeJS.ProcessEnv): boolean => piRpcCallAllowed(
        env,
        { parent: () => parent, piPackageRoot: () => root, isTty: () => false },
      );
      assert.equal(allowedFor(fixture.root, { QLB_PI_TOKEN_CALL: '1' }), true);
      assert.equal(allowedFor(other.root, { QLB_PI_TOKEN_CALL: '1' }), false);
      assert.equal(allowedFor(fixture.root, {}), false);
    } finally {
      child.kill('SIGKILL');
      child.unref();
      rmSync(fixture.tempDir, { recursive: true, force: true });
      rmSync(other.tempDir, { recursive: true, force: true });
    }
  });

  it('refuses a live Node whose one argv word ps shows as the RPC entry while Node runs a decoy', async (t) => {
    const fixture = writePiPackage(['dist']);
    const cwd = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-cwd-'));
    const decoy = join(fixture.tempDir, 'decoy.js');
    const quoted = `'${fixture.distEntry}'`;
    writeFileSync(decoy, READY);
    writeFileSync(join(cwd, '"'), READY);
    mkdirSync(join(cwd, `'${dirname(fixture.distEntry)}`), { recursive: true });
    writeFileSync(join(cwd, quoted), READY);
    writeFileSync(`${fixture.distEntry} x.js`, READY);
    const forms: Array<[string, string[]]> = [
      ['one word that climbs from the entry to the decoy', [`${fixture.distEntry} ${'/..'.repeat(fixture.distEntry.split('/').length)}${decoy}`]],
      ['a lone double quote naming a file in the cwd', ['"', fixture.distEntry]],
      ['a quoted relative path', [quoted]],
      ['a file named for the entry, a space and more', [`${fixture.distEntry} x.js`]],
    ];
    try {
      for (const [label, args] of forms) {
        // `output` waits for the decoy's `ready`: the entry itself prints nothing.
        await withChild({ file: process.execPath, args, cwd, ready: 'output' }, (pid) => {
          const { parent, slow } = liveParent(pid);
          if (slow) {
            t.skip(`ps or lsof ran past ${LIVE_LOOKUP_MS} ms on this machine, so the live parent could not be read`);
            return;
          }
          assert.equal(allowed(parent, fixture.root, PI_SIGNALS), false, `Pi RPC guard: ${label}`);
          assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', ...PI_SIGNALS }, {
            parent: () => psParent(pid, { binary: '/bin/ps', deadlineMs: LIVE_LOOKUP_MS }),
            piPackageRoot: () => fixture.root,
            isTty: () => false,
          }), false, `token guard: ${label}`);
        });
      }
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('refuses a live Node running a decoy that an option before it names the RPC entry for', async (t) => {
    const fixture = writePiPackage(['dist']);
    const decoy = join(fixture.tempDir, 'decoy.js');
    writeFileSync(decoy, READY);
    try {
      for (const option of ENTRY_HIDING_OPTIONS) {
        await withChild({ file: process.execPath, args: [option, fixture.distEntry, decoy], ready: 'output' }, (pid) => {
          const { parent, slow } = liveParent(pid);
          if (slow) {
            t.skip(`ps or lsof ran past ${LIVE_LOOKUP_MS} ms on this machine, so the live parent could not be read`);
            return;
          }
          if (process.platform === 'linux') assert.ok(parent?.command.includes(decoy), `${option}: the live argv names the decoy`);
          else assert.equal(parent, null, `${option}: ps shows no untitled command exactly`);
          assert.equal(allowed(parent, fixture.root, PI_SIGNALS), false, option);
        });
      }
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  });

  it('accepts a live node process that titles itself pi-rpc, only with Pi signals and an RPC entry', async (t) => {
    const fixture = writePiPackage(['dist']);
    const noEntry = writePiPackage([]);
    writeFileSync(fixture.distEntry, TITLED_READY);
    try {
      await withChild({ file: process.execPath, args: [fixture.distEntry, '--mode', 'rpc'], ready: 'output' }, (pid) => {
        const { parent, slow } = liveParent(pid);
        if (slow) {
          t.skip(`ps or lsof ran past ${LIVE_LOOKUP_MS} ms on this machine, so the live parent could not be read`);
          return;
        }
        assert.equal(allowed(parent, fixture.root, PI_SIGNALS), true);
        assert.equal(allowed(parent, fixture.root), false, 'the title without Pi signals');
        assert.equal(allowed(parent, noEntry.root, PI_SIGNALS), false, 'a package with no RPC entry');
        if (process.platform !== 'linux') {
          assert.equal(readPiRpcParent(pid, 1), null, 'a ps lookup past its deadline reads as no parent');
        }
      });
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
      rmSync(noEntry.tempDir, { recursive: true, force: true });
    }
  });
});

describe('readProcParent: a Linux /proc record', () => {
  it('accepts a titled record whose comm and NUL-padded cmdline read pi-rpc and whose exe is a Node binary', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const padded = procRecord({ comm: 'pi-rpc\n', cmdline: `pi-rpc${'\0'.repeat(53)}`, exe: node });
    const unpadded = procRecord({ comm: 'pi-rpc\n', cmdline: 'pi-rpc', exe: node });
    assert.equal(allowed(readProcParent(padded), fixture.root, PI_SIGNALS), true);
    assert.equal(allowed(readProcParent(unpadded), fixture.root, PI_SIGNALS), true, 'a title that ran past the last NUL');
    assert.equal(allowed(readProcParent(padded), fixture.root), false, 'the title without Pi signals');
  });

  it('accepts an untitled record whose argv is Node running the RPC entry', () => {
    const fixture = writePiPackage();
    const node = writeExecutable('node', ELF);
    const accepted = [
      cmdline(node, fixture.distEntry, '--mode', 'rpc'),
      cmdline('node', fixture.bundleEntry),
      cmdline(node, '--', fixture.distEntry),
      cmdline(node, fixture.distEntry, ''),
      `${node}\0${fixture.distEntry}`,
    ];
    for (const raw of accepted) {
      const record = procRecord({ comm: 'node\n', cmdline: raw, exe: node });
      assert.equal(allowed(readProcParent(record), fixture.root), true, JSON.stringify(raw));
    }
  });

  it('refuses an untitled record with a Node option before the script', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const decoy = join(fixture.tempDir, 'decoy.js');
    const records = [
      ...ENTRY_HIDING_OPTIONS.map((option) => cmdline(node, option, fixture.distEntry, decoy)),
      cmdline(node, '--max-old-space-size=64', fixture.distEntry),
    ];
    for (const raw of records) {
      const record = procRecord({ comm: 'node\n', cmdline: raw, exe: node });
      assert.equal(allowed(readProcParent(record), fixture.root), false, JSON.stringify(raw));
    }
  });

  it('refuses an argv field that a space-joined command would split or unquote differently', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const decoy = join(fixture.tempDir, 'decoy.js');
    const spoofs: Array<[string, string[]]> = [
      ['a space', [node, `--diagnostic-dir=x ${fixture.distEntry}`, decoy]],
      ['a tab', [node, `--diagnostic-dir=x\t${fixture.distEntry}`, decoy]],
      ['a newline', [node, `--diagnostic-dir=x\n${fixture.distEntry}`, decoy]],
      ['a no-break space', [node, `--diagnostic-dir=x ${fixture.distEntry}`, decoy]],
      ['double quotes', [node, '--diagnostic-dir="', decoy, '"', fixture.distEntry]],
      ['single quotes', [node, "--diagnostic-dir='", decoy, "'", fixture.distEntry]],
      ['a control character', [node, fixture.distEntry, '--x=\u0001']],
      ['a C1 control character', [node, fixture.distEntry, '--x=\u0085']],
    ];
    for (const [label, fields] of spoofs) {
      const record = procRecord({ comm: 'node\n', cmdline: cmdline(...fields), exe: node });
      assert.equal(readProcParent(record), null, label);
    }
  });

  it('refuses NUL padding that is not trailing, an empty cmdline and bytes that do not decode as they are', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const records: Array<[string, string, string | Buffer]> = [
      ['a NUL before the title', 'pi-rpc\n', '\0pi-rpc\0'],
      ['an empty field after the title', 'pi-rpc\n', 'pi-rpc\0\0\0--mode\0rpc\0'],
      ['a leading NUL', 'node\n', `\0node\0${fixture.distEntry}\0`],
      ['an empty middle field', 'node\n', `node\0\0${fixture.distEntry}\0`],
      ['an empty cmdline', 'node\n', ''],
      ['only NULs', 'pi-rpc\n', '\0\0\0'],
      ['a byte-order mark', 'node\n', `﻿node\0${fixture.distEntry}\0`],
      ['bytes that are not UTF-8', 'node\n', Buffer.concat([Buffer.from(`node\0${fixture.distEntry}\0--x=`), Buffer.from([0xff, 0x00])])],
    ];
    for (const [label, comm, raw] of records) {
      assert.equal(readProcParent(procRecord({ comm, cmdline: raw, exe: node })), null, label);
    }
  });

  it('refuses an exe that is not a Node binary whatever its name, and a record missing a file', () => {
    const fixture = writePiPackage(['dist']);
    const node = writeExecutable('node', ELF);
    const exes = [writeExecutable('cat', ELF), writeExecutable('node', '#!/bin/sh\n'), `${node} (deleted)`];
    for (const exe of exes) {
      const titled = procRecord({ comm: 'pi-rpc\n', cmdline: 'pi-rpc\0', exe });
      const untitled = procRecord({ comm: 'node\n', cmdline: cmdline('node', fixture.distEntry), exe });
      assert.equal(allowed(readProcParent(titled), fixture.root, PI_SIGNALS), false, `titled, exe ${exe}`);
      assert.equal(allowed(readProcParent(untitled), fixture.root, PI_SIGNALS), false, `untitled, exe ${exe}`);
    }
    const otherNode = procRecord({ comm: 'node\n', cmdline: cmdline(writeExecutable('node', ELF), fixture.distEntry), exe: node });
    assert.equal(allowed(readProcParent(otherNode), fixture.root), false, 'argv0 names a Node binary other than exe');
    for (const file of ['comm', 'cmdline', 'exe']) {
      const record = procRecord({ comm: 'node\n', cmdline: cmdline(node, fixture.distEntry), exe: node });
      rmSync(join(record, file));
      assert.equal(readProcParent(record), null, `no ${file}`);
    }
  });

  it('gives up on a stalled cmdline read at its deadline, 2 s by default, rather than hanging the gate', () => {
    const record = procRecord({ comm: 'node\n', cmdline: '', exe: writeExecutable('node', ELF) });
    rmSync(join(record, 'cmdline'));
    execFileSync(systemTool('mkfifo'), [join(record, 'cmdline')]);
    const gaveUpAfter = (read: () => PiRpcParent | null): number => {
      const began = performance.now();
      assert.equal(read(), null);
      return performance.now() - began;
    };
    const shortDeadline = gaveUpAfter(() => readProcParent(record, 300));
    assert.ok(shortDeadline >= 290 && shortDeadline < 1_500, `300 ms deadline gave up after ${Math.round(shortDeadline)} ms`);
    const defaultDeadline = gaveUpAfter(() => readProcParent(record));
    assert.ok(defaultDeadline >= 1_990 && defaultDeadline < 5_000, `default deadline gave up after ${Math.round(defaultDeadline)} ms`);
  });
});

describe('readPiRpcParent at a Linux site', () => {
  it('reads a proc root only from port stage m2, and only when its NSpid shows it numbers pids as this process does', () => {
    const fixture = writePiPackage(['dist']);
    const pid = 4242;
    const root = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-procfs-'));
    mkdirSync(join(root, 'self'));
    procRecord({ comm: 'pi-rpc\n', cmdline: `pi-rpc${'\0'.repeat(20)}`, exe: writeExecutable('node', ELF) }, join(root, String(pid)));
    const read = (stage: LinuxPortStage, nspid: string | null): PiRpcParent | null => {
      writeFileSync(join(root, 'self', 'status'), `Name:\tnode\n${nspid === null ? '' : `NSpid:\t${nspid}\n`}Threads:\t7\n`);
      return readPiRpcParent(pid, 2_000, { site: { platform: 'linux', stage }, procRoot: root });
    };
    const own = String(process.pid);
    assert.equal(allowed(read('m2', own), fixture.root, PI_SIGNALS), true);
    assert.equal(read('dark', own), null, 'dark');
    assert.equal(read('m1', own), null, 'm1');
    assert.equal(read('m2', `${process.pid + 7}\t${process.pid}`), null, 'a procfs of an outer pid namespace');
    assert.equal(read('m2', String(process.pid + 1)), null, 'an NSpid of another process');
    assert.equal(read('m2', null), null, 'no NSpid line');
  });
});

describe('readPiRpcParent on Linux', LINUX_ONLY, () => {
  it('reads no parent before port stage m2, and the /proc record at m2', async () => {
    const fixture = writePiPackage();
    writeFileSync(fixture.distEntry, TITLED_READY);
    writeFileSync(fixture.bundleEntry, READY);
    try {
      for (const entry of [fixture.distEntry, fixture.bundleEntry]) {
        await withChild({ file: process.execPath, args: [entry, '--mode', 'rpc'], ready: 'output' }, (pid) => {
          assert.equal(readPiRpcParent(pid, LIVE_LOOKUP_MS, { site: { platform: 'linux', stage: 'dark' } }), null, `dark, ${entry}`);
          assert.equal(readPiRpcParent(pid, LIVE_LOOKUP_MS, { site: { platform: 'linux', stage: 'm1' } }), null, `m1, ${entry}`);
          const parent = readPiRpcParent(pid, LIVE_LOOKUP_MS, { site: { platform: 'linux', stage: 'm2' } });
          assert.equal(allowed(parent, fixture.root, PI_SIGNALS), true, `m2, ${entry}`);
        });
      }
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  });

  it('refuses live processes that only look like Pi RPC, including Node running a decoy the argv hides', async () => {
    const fixture = writePiPackage(['dist']);
    const bin = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-spoof-'));
    const decoy = join(bin, 'decoy.js');
    writeFileSync(decoy, READY);
    symlinkSync(systemTool('cat'), join(bin, 'pi-rpc'));
    symlinkSync(systemTool('tail'), join(bin, 'node'));
    const spoofs: Array<[string, ChildStart]> = [
      ['cat run as pi-rpc', { file: join(bin, 'pi-rpc'), args: [], argv0: 'pi-rpc', ready: 'spawn' }],
      ['tail run as node on the RPC entry', { file: join(bin, 'node'), args: ['-f', fixture.distEntry], argv0: 'node', ready: 'spawn' }],
      ['Node running a decoy inside quotes', {
        file: process.execPath, args: ['--diagnostic-dir="', decoy, '"', fixture.distEntry], ready: 'output',
      }],
      ['Node running a decoy after an option holding a space', {
        file: process.execPath, args: [`--diagnostic-dir=x ${fixture.distEntry}`, decoy], ready: 'output',
      }],
    ];
    try {
      for (const [label, start] of spoofs) {
        await withChild(start, (pid) => {
          assert.equal(allowed(readPiRpcParent(pid, LIVE_LOOKUP_MS, { site: OPEN }), fixture.root, PI_SIGNALS), false, label);
        });
      }
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('lets a real child of a titled Pi RPC process through the production guard only from stage m2', async () => {
    const fixture = writePiPackage(['dist']);
    const home = mkdtempSync(join(tmpdir(), 'qlb-pi-rpc-home-'));
    writeFileSync(fixture.distEntry, [
      "process.title = 'pi-rpc';",
      "const { spawn } = require('node:child_process');",
      'const probe = JSON.parse(process.env.PROBE);',
      "const child = spawn(process.execPath, probe.args, { env: probe.env, stdio: ['ignore', 'pipe', 'inherit'] });",
      'child.stdout.pipe(process.stdout);',
      "child.on('close', (code) => process.exit(code === null ? 1 : code));",
      '',
    ].join('\n'));
    const guard = join(__dirname, '..', 'src', 'pi-rpc-guard.js');
    const verdict = async (stagePreload: string): Promise<string> => {
      const probe = {
        args: [
          '--require', join(__dirname, '..', 'test-support', `${stagePreload}.js`),
          '-e', `process.stdout.write(require(${JSON.stringify(guard)}).piRpcCallAllowed() ? 'allowed' : 'refused')`,
        ],
        env: {
          PATH: '/usr/bin:/bin', HOME: home, QLB_TEST_MODE: '1', QLB_HOME: home,
          QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: fixture.root, ...PI_SIGNALS,
        },
      };
      const parent = spawn(process.execPath, [fixture.distEntry, '--mode', 'rpc'], {
        stdio: ['ignore', 'pipe', 'inherit'],
        env: { PATH: '/usr/bin:/bin', PROBE: JSON.stringify(probe) },
      });
      let out = '';
      parent.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
      const [code] = await once(parent, 'close');
      assert.equal(code, 0, out);
      return out;
    };
    try {
      assert.equal(await verdict('linux-port-open'), 'allowed');
      assert.equal(await verdict('linux-port-m1'), 'refused');
    } finally {
      rmSync(fixture.tempDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
