import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import {
  spawn,
  spawnSync,
  type ChildProcess,
} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { startCollecting, type ChildCollector } from '../test-support/child-output';
import { identitySource } from '../src/process-sighting';
import { procStartedBefore } from '../test-support/fake-proc';
import { OPEN_STAGE_NODE_OPTIONS, recordFor } from '../test-support/proxy-identity';

const ROOT = join(__dirname, '..', '..');
const CLI = join(__dirname, '..', 'src', 'cli.js');
const MUTEX = join(ROOT, 'harness', 'qlb-proxy-mutex');
const WRAPPER = join(ROOT, 'harness', 'claude');

const temps: string[] = [];
const children: ChildProcess[] = [];

function closePipes(child: ChildProcess): void {
  try { child.stdout?.destroy(); } catch { /* ignore */ }
  try { child.stderr?.destroy(); } catch { /* ignore */ }
  try { child.stdin?.destroy(); } catch { /* ignore */ }
}

function pidsFromOutput(stdout: string): number[] {
  return stdout.split('\n').map((line) => Number(line.trim())).filter((n) => Number.isInteger(n) && n > 1);
}

/** How long a step may take only because a loaded machine starts or reaps processes slowly; a healthy run never waits it out. */
const SLOW_START_MS = 30_000;

/** A process listing that fails or runs past SLOW_START_MS fails the test; it is never read as an empty answer. */
function lookup(command: string, args: string[]): string {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: SLOW_START_MS });
  if (r.error) throw new Error(`${command} ${args.join(' ')} did not answer: ${r.error.message}`);
  return r.stdout;
}

function pidsReferencing(path: string): number[] {
  return pidsFromOutput(lookup('lsof', ['-t', path]));
}

/** A pid this test started and reaped, so signal 0 gives ESRCH. */
async function reapedPid(): Promise<number> {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  return child.pid!;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Pids of every qlb-proxy-mutex that found the lock busy, read from its QLB_PROXY_MUTEX_WAITING_MARKER file. */
async function mutexWaiters(marker: string): Promise<number[]> {
  const read = () => (existsSync(marker) ? pidsFromOutput(readFileSync(marker, 'utf8')) : []);
  await waitFor(() => read().length > 0, SLOW_START_MS, 'a helper waiting on the mutex');
  return read();
}

function fixtureProxyProcs(dir: string): Array<{ pid: number; cmd: string }> {
  const out: Array<{ pid: number; cmd: string }> = [];
  for (const line of lookup('ps', ['-ax', '-o', 'pid=,command=']).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(' ');
    if (sp <= 0) continue;
    const pid = Number(trimmed.slice(0, sp));
    const cmd = trimmed.slice(sp + 1);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    if (!cmd.includes(dir + sep)) continue;
    if (cmd.includes('proxy --') || cmd.includes('cli.js proxy') || cmd.includes('fake-claude')) {
      out.push({ pid, cmd });
    }
  }
  return out;
}

function killPid(pid: number): void {
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function reapDir(dir: string): void {
  for (const proc of fixtureProxyProcs(dir)) killPid(proc.pid);
}

async function portIsClosed(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => resolve(true));
  });
}

async function assertCaseQuiet(dir: string, port: number): Promise<void> {
  const info = join(dir, 'proxy.json');
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const listening = !(await portIsClosed(port));
    const procs = fixtureProxyProcs(dir).filter((p) => p.cmd.includes('proxy'));
    // lsof scans every process, so it runs only once the cheap checks are quiet.
    if (!listening && procs.length === 0 && (!existsSync(info) || pidsReferencing(info).length === 0)) return;
    await delay(50);
  }
  reapDir(dir);
  assert.fail(`fixture still live for ${dir} port ${port}`);
}

function descendants(pid: number): number[] {
  const kids = pidsFromOutput(spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout || '');
  return kids.flatMap((kid) => [kid, ...descendants(kid)]);
}

function reapChild(child: ChildProcess): void {
  const pid = child.exitCode === null && child.signalCode === null ? child.pid : undefined;
  const tree = pid === undefined ? [] : descendants(pid);
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  for (const pid of tree) killPid(pid);
  closePipes(child);
}

after(() => {
  for (const child of children) reapChild(child);
  const leftover: Array<{ pid: number; cmd: string }> = [];
  for (const dir of temps) {
    leftover.push(...fixtureProxyProcs(dir).filter((p) => p.cmd.includes('cli.js proxy') || /\sproxy\s+--/.test(p.cmd)));
    reapDir(dir);
  }
  try {
    assert.equal(
      leftover.length,
      0,
      `fixture proxy processes remained: ${leftover.map((p) => `${p.pid} ${p.cmd}`).join('; ')}`,
    );
  } finally {
    for (const dir of temps) {
      spawnSync('rm', ['-rf', dir]);
    }
  }
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-wrapper-'));
  temps.push(dir);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function writeFakeClaude(dir: string): string {
  const path = join(dir, 'fake-claude');
  writeFileSync(
    path,
    `#!/usr/bin/python3
import json, os, signal, subprocess, sys, time, urllib.error, urllib.request
print("ANTHROPIC_BASE_URL=" + os.environ.get("ANTHROPIC_BASE_URL", ""), flush=True)
print("HAS_AUTH_TOKEN=" + ("1" if "ANTHROPIC_AUTH_TOKEN" in os.environ else "0"), flush=True)
print("HAS_API_KEY=" + ("1" if "ANTHROPIC_API_KEY" in os.environ else "0"), flush=True)
print("HAS_HELPER=" + ("1" if os.environ.get("CLAUDE_CODE_API_KEY_HELPER") else "0"), flush=True)
if "--write-env" in sys.argv:
    with open(sys.argv[sys.argv.index("--write-env") + 1], "w") as f: json.dump(dict(os.environ), f)
    sys.exit(0)
if "--exit" in sys.argv:
    sys.exit(int(sys.argv[sys.argv.index("--exit") + 1]))
if "--exit0-on-signal" in sys.argv:
    def handle0(signum, _frame):
        sys.exit(0)
    signal.signal(signal.SIGINT, handle0)
    signal.signal(signal.SIGTERM, handle0)
    print("READY", flush=True)
    time.sleep(60)
    sys.exit(0)
if "--exit-on-file" in sys.argv:
    gate = sys.argv[sys.argv.index("--exit-on-file") + 1]
    while not os.path.exists(gate):
        time.sleep(0.05)
    sys.exit(0)
if "--wait-signal" in sys.argv:
    def handle(signum, _frame):
        sys.exit(128 + signum)
    signal.signal(signal.SIGINT, handle)
    signal.signal(signal.SIGTERM, handle)
    time.sleep(60)
    sys.exit(0)
if "--request-health" in sys.argv:
    helper = os.environ.get("CLAUDE_CODE_API_KEY_HELPER") or ""
    base = os.environ.get("ANTHROPIC_BASE_URL") or ""
    token = ""
    if helper:
        token = subprocess.check_output([helper], text=True, env=os.environ).strip()
    host = base.split("://", 1)[-1]
    req = urllib.request.Request(
        base.rstrip("/") + "/qlb/health",
        headers={"Authorization": "Bearer " + token, "Host": host},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            print("PROXY_STATUS=" + str(getattr(resp, "status", 200)), flush=True)
            print("HELPER_USED=" + ("1" if helper else "0"), flush=True)
            sys.exit(0)
    except (urllib.error.URLError, TimeoutError, OSError):
        print("PROXY_STATUS=0", flush=True)
        sys.exit(1)
sys.exit(0)
`,
  );
  chmodSync(path, 0o755);
  return path;
}

function envFor(home: string, port: number, fake: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    QLB_HOME: home,
    QLB_PROXY_PORT: String(port),
    QLB_PROXY_INFO_PATH: join(home, 'proxy.json'),
    QLB_DB_PATH: join(home, 'qlb.db'),
    QLB_BIN: CLI,
    QLB_NODE: process.execPath,
    QLB_CLAUDE_NATIVE: fake,
    QLB_PLUGINS_DIR: join(home, 'plugins'),
    QLB_ANTHROPIC_POOL_PATH: join(home, 'missing-pool.json'),
    QLB_CSWAP_SEQUENCE_PATH: join(home, 'missing-seq.json'),
    QLB_CSWAP_USAGE_PATH: join(home, 'missing-usage.json'),
    NODE_OPTIONS: OPEN_STAGE_NODE_OPTIONS,
    ...extra,
  };
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  return env;
}

const collectors = new Map<ChildProcess, ChildCollector>();

function spawnTracked(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; detached?: boolean }): ChildProcess {
  const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  collectors.set(child, startCollecting(child));
  children.push(child);
  return child;
}

function collect(child: ChildProcess): { stdout: string; stderr: string } {
  const out = { stdout: '', stderr: '' };
  child.stdout?.on('data', (c: Buffer) => { out.stdout += c.toString('utf8'); });
  child.stderr?.on('data', (c: Buffer) => { out.stderr += c.toString('utf8'); });
  return out;
}

async function waitExit(child: ChildProcess, timeoutMs = 15_000): Promise<number> {
  const { code } = await collectors.get(child)!.result({ deadlineMs: timeoutMs, kill: reapChild });
  return code ?? 128;
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await delay(40);
  }
  throw new Error(`timeout waiting for ${path}`);
}

async function waitFor(pred: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await delay(40);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function health(port: number, token: string): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/qlb/health',
        method: 'GET',
        headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', () => resolve(0));
    req.end();
  });
}

describe('fixture cleanup', () => {
  it('kills the fixture proxy and spares another suite\'s proxy connected to its port', async () => {
    const dir = tmp();
    const port = await freePort();
    const listen = `require('node:net').createServer(() => {}).listen(${port}, '127.0.0.1', () => console.log('READY'))`;
    const fixture = spawnTracked(process.execPath, ['-e', listen, 'proxy', '--info-path', join(dir, 'proxy.json')], {});
    const fixtureOut = collect(fixture);
    await waitFor(() => fixtureOut.stdout.includes('READY'), 5_000, 'fixture listen');
    const connect = `const s = require('node:net').connect(${port}, '127.0.0.1', () => console.log('READY')); s.on('error', () => {}); setInterval(() => {}, 1000)`;
    const bystander = spawn(process.execPath, ['-e', connect, 'proxy', '--info-path', join(tmp(), 'proxy.json')], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const bystanderOut = collect(bystander);
      await waitFor(() => bystanderOut.stdout.includes('READY'), 5_000, 'bystander connect');
      reapDir(dir);
      await waitExit(fixture, 5_000);
      await delay(200);
      assert.equal(bystander.signalCode, null);
      assert.equal(bystander.exitCode, null);
    } finally {
      bystander.kill('SIGKILL');
      closePipes(bystander);
    }
  });

  it('spares a proxy whose directory only starts with the case directory', async () => {
    const dir = tmp();
    const fixture = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'proxy', '--info-path', join(dir, 'proxy.json')], {});
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'proxy', '--info-path', join(`${dir}9`, 'proxy.json')], { stdio: 'ignore' });
    try {
      await waitFor(() => fixtureProxyProcs(dir).some((p) => p.pid === fixture.pid), 5_000, 'fixture listed');
      reapDir(dir);
      await waitExit(fixture, 5_000);
      await delay(200);
      assert.equal(bystander.signalCode, null);
      assert.equal(bystander.exitCode, null);
    } finally {
      bystander.kill('SIGKILL');
    }
  });

  it('kills a wrapper\'s waiting setup helper so it cannot launch a proxy after teardown', async () => {
    const dir = tmp();
    const port = await freePort();
    const lock = join(dir, 'proxy.lock');
    const fifo = join(dir, 'hold.fifo');
    spawnSync('mkfifo', [fifo]);
    const holder = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo HELD; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const holdOut = collect(holder);
    await waitFor(() => holdOut.stdout.includes('HELD'), 5_000, 'mutex held');
    const waiting = join(dir, 'mutex-waiting');
    // The helper's own lock wait outlasts the check below, so the helper is gone only if teardown killed it.
    const env = envFor(dir, port, writeFakeClaude(dir), { QLB_PROXY_MUTEX_WAITING_MARKER: waiting, QLB_PROXY_LOCK_TIMEOUT_S: '120' });
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    const [helper] = await mutexWaiters(waiting);
    reapChild(w);
    await waitFor(() => !pidAlive(helper!), SLOW_START_MS, 'setup helper killed by teardown while the lock is still held');
    writeFileSync(fifo, 'x');
    await waitExit(holder, 5_000);
    await assertCaseQuiet(dir, port);
  });

  it('reaps the wrapper\'s descendants when waiting for its exit times out', async () => {
    const forkHelper = `const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
console.log(helper.pid);
setInterval(() => {}, 1000);`;
    const wrapper = spawnTracked(process.execPath, ['-e', forkHelper], {});
    const out = collect(wrapper);
    await waitFor(() => out.stdout.includes('\n'), 5_000, 'helper started');
    const helper = Number(out.stdout.trim());
    const alive = () => { try { process.kill(helper, 0); return true; } catch { return false; } };
    await assert.rejects(waitExit(wrapper, 100), /did not exit within 100 ms/);
    await waitFor(() => !alive(), 5_000, 'helper reaped');
  });
});

describe('wrapper / mutex / proxy lifecycle', () => {
  it('does not pass the wrapper QLB_HOME to its qlb proxy child', () => {
    const dir = tmp();
    const received = join(dir, 'proxy-env.json');
    const fakeQlb = join(dir, 'fake-qlb');
    writeFileSync(fakeQlb, `#!/usr/bin/python3
import json, os, sys
with open(${JSON.stringify(received)}, 'w') as f: json.dump(dict(os.environ), f)
info = sys.argv[sys.argv.index('--info-path') + 1]
with open(info, 'w') as f: json.dump({'token': 'fake-token', 'pid': os.getpid(), 'lstart': '', 'startedBy': 'wrapper'}, f)
`, { mode: 0o755 });
    const result = spawnSync('/usr/bin/python3', [WRAPPER, '--qlb-critical-section'], {
      env: {
        ...process.env,
        QLB_TEST_MODE: undefined,
        QLB_HOME: dir,
        QLB_BIN: fakeQlb,
        QLB_PROXY_INFO_PATH: join(dir, 'proxy.json'),
        QLB_PROXY_PORT: '47391',
        QLB_WRAPPER_PID: String(process.pid),
        QLB_WRAPPER_LSTART: 'test',
        QLB_SESSION: 'test',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const proxyEnv = JSON.parse(readFileSync(received, 'utf8')) as NodeJS.ProcessEnv;
    assert.equal(proxyEnv.QLB_HOME, undefined);
  });

  it('passes the wrapper QLB_HOME to its qlb proxy child in test mode', () => {
    const dir = tmp();
    const received = join(dir, 'proxy-env.json');
    const fakeQlb = join(dir, 'fake-qlb');
    writeFileSync(fakeQlb, `#!/usr/bin/python3
import json, os, sys
with open(${JSON.stringify(received)}, 'w') as f: json.dump(dict(os.environ), f)
info = sys.argv[sys.argv.index('--info-path') + 1]
with open(info, 'w') as f: json.dump({'token': 'fake-token', 'pid': os.getpid(), 'lstart': '', 'startedBy': 'wrapper'}, f)
`, { mode: 0o755 });
    const result = spawnSync('/usr/bin/python3', [WRAPPER, '--qlb-critical-section'], {
      env: {
        ...process.env,
        QLB_TEST_MODE: '1',
        QLB_HOME: dir,
        QLB_BIN: fakeQlb,
        QLB_PROXY_INFO_PATH: join(dir, 'proxy.json'),
        QLB_PROXY_PORT: '47391',
        QLB_WRAPPER_PID: String(process.pid),
        QLB_WRAPPER_LSTART: 'test',
        QLB_SESSION: 'test',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const proxyEnv = JSON.parse(readFileSync(received, 'utf8')) as NodeJS.ProcessEnv;
    assert.equal(proxyEnv.QLB_HOME, dir);
  });

  it('passes QLB_HOME to the native child only in test mode', () => {
    for (const testMode of [undefined, '1']) {
      const dir = tmp();
      const port = testMode === '1' ? 47393 : 47392;
      const received = join(dir, 'native-env.json');
      const fakeQlb = join(dir, 'fake-qlb');
      writeFileSync(fakeQlb, `#!/usr/bin/python3
import json, os, sys
info = sys.argv[sys.argv.index('--info-path') + 1]
with open(info, 'w') as f: json.dump({'token': 'fake-token', 'pid': os.getpid(), 'lstart': '', 'startedBy': 'wrapper'}, f)
`, { mode: 0o755 });
      const result = spawnSync('/usr/bin/python3', [WRAPPER, '--write-env', received], {
        env: envFor(dir, port, writeFakeClaude(dir), {
          QLB_TEST_MODE: testMode,
          QLB_BIN: fakeQlb,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(result.status, 0, result.stderr);
      const nativeEnv = JSON.parse(readFileSync(received, 'utf8')) as NodeJS.ProcessEnv;
      assert.equal(nativeEnv.QLB_HOME, testMode === '1' ? dir : undefined);
    }
  });

  it('mutex-inherited-lock', async () => {
    const dir = tmp();
    const lock = join(dir, 'proxy.lock');
    const fifo = join(dir, 'hold.fifo');
    spawnSync('mkfifo', [fifo]);
    const child = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo LOCKED; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const out = collect(child);
    await waitFor(() => out.stdout.includes('LOCKED'), 5_000, 'LOCKED');
    const blocked = spawnSync('/usr/bin/python3', ['-c', `
import fcntl, os, sys
fd = os.open(${JSON.stringify(lock)}, os.O_RDWR)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print('UNEXPECTED_ACQUIRE')
    sys.exit(2)
except BlockingIOError:
    print('EWOULDBLOCK')
    sys.exit(0)
`], { encoding: 'utf8' });
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.match(blocked.stdout, /EWOULDBLOCK/);
    writeFileSync(fifo, 'x');
    await waitExit(child, 5_000);
  });

  it('mutex-released-while-child-alive', async () => {
    const dir = tmp();
    const lock = join(dir, 'proxy.lock');
    const script = join(dir, 'critical.py');
    writeFileSync(script, `
import os, subprocess, sys, time
child = subprocess.Popen(["sleep", "30"], close_fds=True)
fd = int(os.environ.get("QLB_PROXY_LOCK_FD", "0"))
if fd:
    os.close(fd)
print("STARTED " + str(child.pid), flush=True)
time.sleep(8)
child.kill()
`);
    const crit = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/usr/bin/python3', script], {
      env: process.env,
    });
    const out = collect(crit);
    await waitFor(() => out.stdout.includes('STARTED '), 5_000, 'STARTED');
    const startedLine = out.stdout.split('\n').find((line) => line.startsWith('STARTED '));
    const childPid = startedLine ? Number(startedLine.slice('STARTED '.length).trim()) : 0;
    assert.ok(childPid > 0);
    const second = spawnSync('/usr/bin/python3', ['-c', `
import fcntl, os, sys
fd = os.open(${JSON.stringify(lock)}, os.O_RDWR)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
print('SECOND_ACQUIRED')
`], { encoding: 'utf8', timeout: 3_000 });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /SECOND_ACQUIRED/);
    try { process.kill(childPid, 'SIGKILL'); } catch { /* ignore */ }
    try { crit.kill('SIGKILL'); } catch { /* ignore */ }
    await waitExit(crit, 5_000).catch(() => undefined);
  });

  it('direct-second-start', async () => {
    const dir = tmp();
    const port = await freePort();
    const info = join(dir, 'proxy.json');
    const env = envFor(dir, port, writeFakeClaude(dir));
    const first = spawnTracked(process.execPath, [CLI, 'proxy', '--port', String(port), '--no-idle', '--info-path', info, '--db', join(dir, 'qlb.db')], { env });
    collect(first);
    await waitForFile(info, 8_000);
    const before = readFileSync(info);
    const second = spawnSync(process.execPath, [CLI, 'proxy', '--port', String(port), '--no-idle', '--info-path', info, '--db', join(dir, 'qlb.db')], {
      env,
      encoding: 'utf8',
      timeout: 8_000,
    });
    assert.notEqual(second.status, 0);
    const afterBytes = readFileSync(info);
    assert.deepEqual(afterBytes, before);
    first.kill('SIGTERM');
    await waitExit(first, 5_000).catch(() => undefined);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-attach-sequential', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const o1 = collect(w1);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    const info = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { token: string; port: number };
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const o2 = collect(w2);
    await delay(500);
    const h1 = await health(port, info.token);
    const h2 = await health(port, info.token);
    assert.equal(h1, 200);
    assert.equal(h2, 200);
    const again = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { token: string };
    assert.equal(again.token, info.token);
    w1.kill('SIGTERM');
    w2.kill('SIGTERM');
    await Promise.all([waitExit(w1, 8_000), waitExit(w2, 8_000)]);
    void o1;
    void o2;
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-attach-simultaneous', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const o1 = collect(w1);
    const o2 = collect(w2);
    await waitForFile(join(dir, 'proxy.json'), 12_000);
    await waitFor(
      () => o1.stdout.includes('ANTHROPIC_BASE_URL=') && o2.stdout.includes('ANTHROPIC_BASE_URL='),
      10_000,
      'both children',
    );
    await waitFor(() => {
      try {
        const info = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { token: string };
        return typeof info.token === 'string' && info.token.length > 0;
      } catch {
        return false;
      }
    }, 12_000, 'token');
    const info = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { token: string };
    const status = await health(port, info.token);
    assert.equal(status, 200);
    w1.kill('SIGTERM');
    w2.kill('SIGTERM');
    const codes = await Promise.all([waitExit(w1, 10_000), waitExit(w2, 10_000)]);
    assert.ok(
      codes.every((c) => c === 143 || c === 0 || c === 130 || c === 1),
      `exit codes ${codes.join(',')}`,
    );
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-normal-exit', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '7'], { env });
    collect(w);
    const code = await waitExit(w, 12_000);
    assert.equal(code, 7);
    const leases = join(dir, 'proxy-leases');
    const leftover = existsSync(leases)
      ? spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim()
      : '';
    assert.equal(leftover, '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-sigint', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    await delay(200);
    w.kill('SIGINT');
    const code = await waitExit(w, 8_000);
    assert.equal(code, 130);
    console.log(out.stdout.includes('SIGNAL=INT') ? 'SIGNAL=INT' : out.stdout);
    assert.match(out.stdout, /SIGNAL=INT/);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-sigterm', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    await delay(200);
    w.kill('SIGTERM');
    const code = await waitExit(w, 8_000);
    assert.equal(code, 143);
    console.log(out.stdout.includes('SIGNAL=TERM') ? 'SIGNAL=TERM' : out.stdout);
    assert.match(out.stdout, /SIGNAL=TERM/);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-stale-lease', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    // macOS reads any signal-0 error as dead; Linux proves a legacy lease dead only by ESRCH.
    const pid = identitySource() === 'ps' ? 1 : await reapedPid();
    writeFileSync(join(leases, '1'), JSON.stringify({ pid, lstart: 'never', session: 'x', startedAt: 1 }));
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'native launch');
    await waitExit(w, 12_000);
    assert.equal(existsSync(join(leases, '1')), false);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-pid-reuse', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    writeFileSync(join(leases, String(process.pid)), JSON.stringify({
      pid: process.pid,
      lstart: identitySource() === 'ps' ? 'not-the-real-lstart' : procStartedBefore(await recordFor(process.pid)),
      session: 'x',
      startedAt: 1,
    }));
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'native launch');
    await waitExit(w, 12_000);
    console.log(out.stdout.includes('PID_REUSE_REAP=1') ? 'PID_REUSE_REAP=1' : out.stdout);
    assert.match(out.stdout, /PID_REUSE_REAP=1/);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-death-before-ownership', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const marker = join(dir, 'pause-listen');
    const env = envFor(dir, port, fake, { QLB_PROXY_PAUSE_AFTER_LISTEN: marker });
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    collect(w1);
    await waitForFile(marker, 10_000);
    await delay(150);
    assert.equal(existsSync(join(dir, 'proxy.json')), false);
    const kids = spawnSync('pgrep', ['-P', String(w1.pid)], { encoding: 'utf8' });
    w1.kill('SIGKILL');
    for (const line of kids.stdout.split('\n')) {
      const pid = Number(line.trim());
      if (pid > 1) killPid(pid);
    }
    await delay(150);
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env: envFor(dir, port, fake) });
    const o2 = collect(w2);
    const code = await waitExit(w2, 8_000);
    assert.notEqual(code, 0);
    console.log(o2.stdout.includes('ORPHAN_LISTEN=fail-closed') ? 'ORPHAN_LISTEN=fail-closed' : o2.stdout);
    assert.match(o2.stdout, /ORPHAN_LISTEN=fail-closed/);
    reapDir(dir);
    try { unlinkSync(marker); } catch { /* ignore */ }
    await waitExit(w1, 5_000).catch(() => undefined);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-forced-death', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    collect(w1);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    w1.kill('SIGKILL');
    await waitExit(w1, 5_000).catch(() => undefined);
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    const o2 = collect(w2);
    await waitFor(() => o2.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'native launch');
    const code = await waitExit(w2, 12_000);
    assert.equal(code, 0);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-final-shutdown', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    collect(w);
    await waitExit(w, 12_000);
    await delay(400);
    assert.equal(existsSync(join(dir, 'proxy.json')), false);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-orphan-cleanup', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    collect(w1);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    w1.kill('SIGKILL');
    await waitExit(w1, 5_000).catch(() => undefined);
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    const o2 = collect(w2);
    await waitExit(w2, 12_000);
    console.log(o2.stdout.includes('ORPHAN_CLEANUP=1') ? 'ORPHAN_CLEANUP=1' : o2.stdout);
    assert.match(o2.stdout, /ORPHAN_CLEANUP=1/);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-passthrough', async () => {
    const dir = tmp();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, 47391, fake);
    for (const arg of ['plugin', 'update', '--version']) {
      const r = spawnSync('/usr/bin/python3', [WRAPPER, arg], { env, encoding: 'utf8', timeout: 5_000 });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /ANTHROPIC_BASE_URL=$/m);
    }
  });

  it('wrapper-claude-requests-proxy-with-helper', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--request-health'], { env });
    const out = collect(w);
    const code = await waitExit(w, 15_000);
    assert.equal(code, 0, out.stderr + out.stdout);
    assert.match(out.stdout, /HAS_AUTH_TOKEN=0/);
    assert.match(out.stdout, /HAS_HELPER=1/);
    assert.match(out.stdout, /HELPER_USED=1/);
    assert.match(out.stdout, /PROXY_STATUS=200/);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-native-launch-failure', async () => {
    for (const variant of ['missing', 'not-executable'] as const) {
      const dir = tmp();
      const leases = join(dir, 'proxy-leases');
      mkdirSync(leases, { recursive: true });
      const port = await freePort();
      const native = join(dir, 'no-such-claude');
      if (variant === 'not-executable') writeFileSync(native, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const env = envFor(dir, port, native);
      const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
      const out = collect(w);
      const code = await waitExit(w, 15_000);
      assert.equal(code, variant === 'missing' ? 127 : 126, out.stderr + out.stdout);
      assert.match(out.stderr, /cannot launch/);
      assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
      assert.equal(existsSync(join(dir, 'proxy.json')), false);
      await assertCaseQuiet(dir, port);
    }
  });

  it('wrapper-shutdown-stuck-proxy', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 8_000, 'child');
    const info = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { pid: number };
    // A request whose headers never finish keeps server.close() pending past the grace period.
    const held = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => held.once('connect', () => resolve()));
    held.write(`GET /qlb/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
    held.on('error', () => undefined);
    try {
      w.kill('SIGTERM');
      const code = await waitExit(w, 15_000);
      assert.equal(code, 143);
      assert.match(out.stdout, /PROXY_SIGKILL=1/);
      let alive = true;
      try { process.kill(info.pid, 0); } catch { alive = false; }
      assert.equal(alive, false, 'proxy process must be gone before metadata is removed');
      assert.equal(existsSync(join(dir, 'proxy.json')), false);
      await assertCaseQuiet(dir, port);
    } finally {
      held.destroy();
    }
  });

  it('wrapper-signal-before-launch', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const marker = join(dir, 'pause-launch');
    const env = envFor(dir, port, fake, { QLB_WRAPPER_PAUSE_BEFORE_LAUNCH: marker });
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitForFile(marker, 10_000);
    w.kill('SIGTERM');
    const code = await waitExit(w, 10_000);
    assert.equal(code, 143);
    assert.match(out.stdout, /SIGNAL=TERM/);
    assert.doesNotMatch(out.stdout, /ANTHROPIC_BASE_URL=/, 'native must not start after an early signal');
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-signal-during-proxy-setup', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const marker = join(dir, 'pause-listen');
    const env = envFor(dir, port, fake, { QLB_PROXY_PAUSE_AFTER_LISTEN: marker });
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    // The critical section is now waiting for the paused proxy's ownership record.
    await waitForFile(marker, 10_000);
    w.kill('SIGTERM');
    await waitFor(() => out.stdout.includes('SIGNAL=TERM'), 5_000, 'signal queued');
    unlinkSync(marker);
    const code = await waitExit(w, 15_000);
    assert.equal(code, 143, out.stderr + out.stdout);
    assert.doesNotMatch(out.stdout, /ANTHROPIC_BASE_URL=/, 'native must not start after a setup-time signal');
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-signal-at-spawn-boundary', async () => {
    for (const variant of ['launches', 'launch-fails'] as const) {
      const dir = tmp();
      const leases = join(dir, 'proxy-leases');
      mkdirSync(leases, { recursive: true });
      const port = await freePort();
      const native = variant === 'launches' ? writeFakeClaude(dir) : join(dir, 'no-such-claude');
      const env = envFor(dir, port, native, { QLB_WRAPPER_SELF_SIGNAL_AT_SPAWN: '1' });
      const started = Date.now();
      const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
      const out = collect(w);
      // The launched fake would otherwise sleep 60s: a prompt 143 proves the
      // boundary signal was forwarded (it may die before printing anything).
      const code = await waitExit(w, 15_000);
      assert.equal(code, 143, `${variant}: ${out.stderr}${out.stdout}`);
      assert.ok(Date.now() - started < 12_000, 'signal must not wait for the native sleep');
      assert.match(out.stdout, /SIGNAL=TERM/);
      if (variant === 'launch-fails') assert.match(out.stderr, /cannot launch/);
      assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
      await assertCaseQuiet(dir, port);
    }
  });

  it('wrapper-signal-during-final-shutdown', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const gate = join(dir, 'exit-gate');
    const lock = join(dir, 'proxy.lock');
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit-on-file', gate], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'child');
    const fifo = join(dir, 'hold-final.fifo');
    spawnSync('mkfifo', [fifo]);
    const holder = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo HELD; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const holdOut = collect(holder);
    await waitFor(() => holdOut.stdout.includes('HELD'), 5_000, 'mutex held');
    writeFileSync(gate, 'go'); // native exits 0; wrapper now blocks in final shutdown
    await delay(600);
    const leaseFile = join(leases, String(w.pid));
    const before = readFileSync(leaseFile, 'utf8');
    w.kill('SIGTERM');
    await waitFor(() => out.stdout.includes('SIGNAL=TERM'), 5_000, 'signal seen');
    await delay(200);
    assert.equal(readFileSync(leaseFile, 'utf8'), before, 'cleanup-time signal must not rewrite the lease');
    writeFileSync(fifo, 'x');
    await waitExit(holder, 5_000).catch(() => undefined);
    const code = await waitExit(w, 12_000);
    assert.equal(code, 143, out.stderr + out.stdout);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-signal-handled-by-native-exit-0', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit0-on-signal'], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('READY'), 12_000, 'native ready');
    w.kill('SIGTERM');
    const code = await waitExit(w, 12_000);
    assert.equal(code, 143, 'a native that swallows the signal and exits 0 must not hide it');
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-terminal-interrupt-hits-setup-helper', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const marker = join(dir, 'pause-listen');
    const env = envFor(dir, port, fake, { QLB_PROXY_PAUSE_AFTER_LISTEN: marker });
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitForFile(marker, 10_000);
    // A terminal Ctrl-C reaches the whole foreground group: wrapper and setup helper.
    const helpers = pidsFromOutput(spawnSync('pgrep', ['-P', String(w.pid)], { encoding: 'utf8' }).stdout || '');
    assert.ok(helpers.length > 0, 'setup helper must be running');
    for (const pid of helpers) process.kill(pid, 'SIGINT');
    w.kill('SIGINT');
    await waitFor(() => out.stdout.includes('SIGNAL=INT'), 5_000, 'wrapper recorded INT');
    await delay(1_500);
    // The helper must survive the interrupt and finish publishing ownership,
    // otherwise the listening proxy is stranded with no proxy.json.
    for (const pid of helpers) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      assert.equal(alive, true, 'setup helper must ignore the terminal interrupt');
    }
    unlinkSync(marker);
    const code = await waitExit(w, 15_000);
    assert.equal(code, 130, out.stderr + out.stdout);
    assert.doesNotMatch(out.stdout, /ANTHROPIC_BASE_URL=/);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
    // The next run must not be blocked by a stranded listener.
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env: envFor(dir, port, fake) });
    const o2 = collect(w2);
    assert.equal(await waitExit(w2, 12_000), 0, o2.stdout);
    await assertCaseQuiet(dir, port);
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  it(`wrapper-group-${sig}-while-final-cleanup-waits-for-mutex`, async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const waiting = join(dir, 'mutex-waiting');
    const env = envFor(dir, port, fake, { QLB_PROXY_MUTEX_WAITING_MARKER: waiting });
    const gate = join(dir, 'exit-gate');
    const lock = join(dir, 'proxy.lock');
    // Own process group, like a terminal foreground job, so the whole group can be signalled.
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit-on-file', gate], { env, detached: true });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'child');
    const fifo = join(dir, 'hold-final.fifo');
    spawnSync('mkfifo', [fifo]);
    const holder = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo HELD; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const holdOut = collect(holder);
    await waitFor(() => holdOut.stdout.includes('HELD'), 5_000, 'mutex held');
    writeFileSync(gate, 'go'); // native exits 0; final cleanup then waits on the mutex
    // Signal only once the cleanup helper is waiting; a signal while it is still starting is a different case.
    await mutexWaiters(waiting);
    process.kill(-w.pid!, sig);
    const short = sig === 'SIGINT' ? 'INT' : 'TERM';
    await waitFor(() => out.stdout.includes(`SIGNAL=${short}`), 5_000, `wrapper recorded ${short}`);
    await delay(300);
    writeFileSync(fifo, 'x');
    await waitExit(holder, 5_000).catch(() => undefined);
    const code = await waitExit(w, 15_000);
    assert.equal(code, sig === 'SIGINT' ? 130 : 143, out.stderr + out.stdout);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '', 'final cleanup must still run');
    await assertCaseQuiet(dir, port);
  });
  }

  // A group signal that lands while a mutex helper's interpreter is still starting,
  // before the helper ignores INT/HUP/TERM. A sitecustomize stalls that start so the
  // signal always lands inside the window.
  for (const phase of ['setup', 'final-cleanup'] as const) {
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  it(`wrapper-group-${sig}-while-${phase}-helper-starts`, async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const site = join(dir, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'sitecustomize.py'), [
      'import os, sys, time',
      'if os.path.basename(sys.argv[0]) == "qlb-proxy-mutex" and os.environ["SLOW_HELPER_FLAG"] in sys.argv:',
      '    with open(os.environ["SLOW_HELPER_MARKER"], "a") as f:',
      '        f.write(str(os.getpid()) + "\\n")',
      '    time.sleep(3)',
      '',
    ].join('\n'));
    const starting = join(dir, 'helper-starting');
    const gate = join(dir, 'exit-gate');
    const env = envFor(dir, port, fake, {
      PYTHONPATH: site,
      SLOW_HELPER_FLAG: phase === 'setup' ? '--qlb-critical-section' : '--qlb-final-shutdown',
      SLOW_HELPER_MARKER: starting,
    });
    // Own process group, like a terminal foreground job, so the whole group can be signalled.
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit-on-file', gate], { env, detached: true });
    const out = collect(w);
    if (phase === 'final-cleanup') {
      await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), SLOW_START_MS, 'child');
      writeFileSync(gate, 'go'); // native exits 0; final cleanup then starts its helper
    }
    await waitFor(() => existsSync(starting), SLOW_START_MS, `${phase} helper starting`);
    process.kill(-w.pid!, sig);
    const code = await waitExit(w, SLOW_START_MS);
    assert.equal(code, sig === 'SIGINT' ? 130 : 143, out.stderr + out.stdout);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '', 'final cleanup must still run');
    assert.doesNotMatch(out.stderr, /cleanup failed/);
    assert.doesNotMatch(out.stdout, /PROXY_SIGKILL/, 'the proxy stops on SIGTERM');
    if (phase === 'setup') assert.doesNotMatch(out.stdout, /ANTHROPIC_BASE_URL=/, 'an interrupted setup never starts native');
    await assertCaseQuiet(dir, port);
  });
  }
  }

  it('mutex-started-with-signals-blocked-runs-its-command-unblocked', () => {
    const dir = tmp();
    // The wrapper starts the mutex with the group signals blocked; a command that
    // restores default handling (as the proxy launch does) must then die on SIGTERM.
    const command = 'import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_DFL); os.kill(os.getpid(), signal.SIGTERM); time.sleep(0.5)';
    const r = spawnSync('/usr/bin/python3', ['-c', `
import signal, subprocess, sys
signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGINT, signal.SIGHUP, signal.SIGTERM))
print(subprocess.call([${JSON.stringify(MUTEX)}, ${JSON.stringify(join(dir, 'proxy.lock'))}, '--', sys.executable, '-c', ${JSON.stringify(command)}]))
`], { encoding: 'utf8', timeout: SLOW_START_MS });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '-15', r.stderr);
  });

  it('mutex-wait-is-bounded', async () => {
    const dir = tmp();
    const lock = join(dir, 'proxy.lock');
    const fifo = join(dir, 'hold.fifo');
    spawnSync('mkfifo', [fifo]);
    const holder = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo HELD; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const holdOut = collect(holder);
    await waitFor(() => holdOut.stdout.includes('HELD'), 5_000, 'mutex held');
    const r = spawnSync('/usr/bin/python3', [MUTEX, lock, '--', '/usr/bin/true'], {
      env: { ...process.env, QLB_PROXY_LOCK_TIMEOUT_S: '0.5' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stderr, /timed out/);
    // Non-finite / non-positive values fall back to the 60s default, never unbounded.
    for (const bad of ['inf', 'nan', '-1', '0', 'abc']) {
      // Run the real mutex source with exec replaced by printing the effective bound.
      const p = spawnSync('/usr/bin/python3', ['-c', `
import os, sys
sys.argv = ['qlb-proxy-mutex', ${JSON.stringify(join(dir, 'probe.lock'))}, '--', 'true']
os.environ['QLB_PROXY_LOCK_TIMEOUT_S'] = ${JSON.stringify(bad)}
src = open(${JSON.stringify(MUTEX)}).read().replace('os.execvp(argv[0], argv)', 'print(timeout_s)')
exec(compile(src, 'qlb-proxy-mutex', 'exec'), {'__name__': '__main__'})
`], { encoding: 'utf8', timeout: 10_000 });
      assert.equal(p.status, 0, p.stderr);
      assert.equal(p.stdout.trim(), '60.0', `${bad} -> ${p.stdout}`);
    }
    writeFileSync(fifo, 'x');
    await waitExit(holder, 5_000).catch(() => undefined);
  });

  it('wrapper-signal-with-dead-stdout-keeps-helper-alive', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const marker = join(dir, 'pause-listen');
    const env = envFor(dir, port, fake, { QLB_PROXY_PAUSE_AFTER_LISTEN: marker });
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const errOut = { stderr: '' };
    w.stderr?.on('data', (c: Buffer) => { errOut.stderr += c.toString('utf8'); });
    await waitForFile(marker, 10_000);
    const helpers = pidsFromOutput(spawnSync('pgrep', ['-P', String(w.pid)], { encoding: 'utf8' }).stdout || '');
    assert.ok(helpers.length > 0, 'setup helper must be running');
    w.stdout?.destroy(); // like a hung-up terminal: writes to stdout now fail
    await delay(200);
    w.kill('SIGHUP');
    await delay(1_000);
    for (const pid of helpers) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      assert.equal(alive, true, 'a failing handler write must not kill the setup helper');
    }
    unlinkSync(marker);
    const code = await waitExit(w, 15_000);
    assert.equal(code, 129, errOut.stderr);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-respects-nohup', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const gate = join(dir, 'exit-gate');
    const w = spawnTracked('/usr/bin/nohup', ['/usr/bin/python3', WRAPPER, '--exit-on-file', gate], { env });
    const out = collect(w);
    await waitFor(() => existsSync(join(dir, 'proxy.json')), 12_000, 'proxy up');
    await delay(500);
    w.kill('SIGHUP');
    await delay(500);
    assert.equal(w.exitCode, null, 'nohup-ignored HUP must not end the session');
    writeFileSync(gate, 'go');
    assert.equal(await waitExit(w, 12_000), 0, out.stderr + out.stdout);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-sighup-terminal-close', async () => {
    const dir = tmp();
    const leases = join(dir, 'proxy-leases');
    mkdirSync(leases, { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'child');
    w.kill('SIGHUP');
    const code = await waitExit(w, 12_000);
    assert.equal(code, 129, out.stderr + out.stdout);
    assert.match(out.stdout, /SIGNAL=HUP/);
    assert.equal(spawnSync('ls', [leases], { encoding: 'utf8' }).stdout.trim(), '');
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-cleanup-failure-is-not-masked', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const gate = join(dir, 'exit-gate');
    const lock = join(dir, 'proxy.lock');
    const w = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit-on-file', gate], { env });
    const out = collect(w);
    await waitFor(() => out.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'child');
    chmodSync(lock, 0o000); // final mutex cannot open the lock -> cleanup fails
    try {
      writeFileSync(gate, 'go');
      const code = await waitExit(w, 12_000);
      assert.notEqual(code, 0, 'native exit 0 must not hide a failed cleanup');
      assert.match(out.stderr, /proxy cleanup failed/);
    } finally {
      chmodSync(lock, 0o600);
    }
    // A later wrapper reaps the dead lease and stops the orphaned proxy.
    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--exit', '0'], { env });
    collect(w2);
    assert.equal(await waitExit(w2, 12_000), 0);
    await assertCaseQuiet(dir, port);
  });

  it('wrapper-attach-vs-final-shutdown', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'proxy-leases'), { recursive: true });
    const port = await freePort();
    const fake = writeFakeClaude(dir);
    const env = envFor(dir, port, fake);
    const lock = join(dir, 'proxy.lock');
    const w1 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const o1 = collect(w1);
    await waitForFile(join(dir, 'proxy.json'), 10_000);
    await waitFor(() => o1.stdout.includes('ANTHROPIC_BASE_URL='), 8_000, 'w1 child');

    const fifo = join(dir, 'hold-final.fifo');
    spawnSync('mkfifo', [fifo]);
    const holder = spawnTracked('/usr/bin/python3', [MUTEX, lock, '--', '/bin/sh', '-c', 'echo HELD; exec cat "$1"', 'sh', fifo], {
      env: process.env,
    });
    const holdOut = collect(holder);
    await waitFor(() => holdOut.stdout.includes('HELD'), 5_000, 'mutex held');

    w1.kill('SIGTERM');
    await waitFor(() => o1.stdout.includes('SIGNAL=TERM'), 5_000, 'w1 signal');
    await delay(400);

    const w2 = spawnTracked('/usr/bin/python3', [WRAPPER, '--wait-signal'], { env });
    const o2 = collect(w2);
    await delay(400);

    writeFileSync(fifo, 'x');
    await waitExit(holder, 5_000).catch(() => undefined);

    await waitFor(() => o2.stdout.includes('ANTHROPIC_BASE_URL='), 12_000, 'w2 attached');
    await waitFor(() => existsSync(join(dir, 'proxy.json')), 8_000, 'proxy.json after race');
    const info = JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')) as { token: string };
    const status = await health(port, info.token);
    assert.equal(status, 200);
    w2.kill('SIGTERM');
    await Promise.all([waitExit(w1, 10_000).catch(() => undefined), waitExit(w2, 10_000)]);
    await assertCaseQuiet(dir, port);
  });
});
