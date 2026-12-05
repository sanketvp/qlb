import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';
import { LoopbackProxy } from '../src/proxy';
import { openStore } from '../src/store';
import { startCollecting, type ChildOutcome } from '../test-support/child-output';

const ROOT = join(__dirname, '..', '..');
const WRAPPER = join(ROOT, 'harness', 'claude');
const HERMES_TOKEN_HELPER = join(ROOT, 'harness', 'hermes', 'qlb-proxy-token');
const PYTHON = '/usr/bin/python3';
const TOKEN = 'fixture-proxy-token';
const HEALTH_DEADLINE_MS = 2_000;
const PROXY_ENV_VARS = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY'];

const temps: string[] = [];
const children: ChildProcess[] = [];
const servers: Array<Server | NetServer> = [];
const sockets: Socket[] = [];

after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const socket of sockets) socket.destroy();
  for (const server of servers) {
    if ('closeAllConnections' in server) server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-health-'));
  temps.push(dir);
  return dir;
}

type Seen = { url: string; headers: IncomingHttpHeaders };

type Listener = { port: number; seen: Seen[] };

async function listen<T extends Server | NetServer>(server: T): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function httpListener(respond: (res: ServerResponse, url: string) => void): Promise<Listener> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    req.resume();
    respond(res, req.url ?? '');
  });
  return { port: await listen(server), seen };
}

function otherOrigin(): Promise<Listener> {
  return httpListener((res) => res.writeHead(200).end('ok'));
}

function redirectingProxy(status: number, location: (port: number) => string): Promise<Listener> {
  let self = 0;
  return httpListener((res, url) => {
    if (url === '/qlb/health') res.writeHead(status, { Location: location(self) }).end();
    else res.writeHead(200).end('ok');
  }).then((listener) => { self = listener.port; return listener; });
}

async function rawListener(onSocket: (socket: Socket) => void): Promise<number> {
  return listen(createNetServer((socket) => { sockets.push(socket); socket.on('error', () => {}); onSocket(socket); }));
}

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of PROXY_ENV_VARS) delete env[name];
  return { ...env, ...extra };
}

async function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, deadlineMs = 20_000): Promise<ChildOutcome> {
  const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  return startCollecting(child).result({ deadlineMs });
}

const PROBE = `
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("qlb_wrapper", sys.argv[1])
module = importlib.util.module_from_spec(importlib.util.spec_from_loader("qlb_wrapper", loader))
loader.exec_module(module)
import time
started = time.monotonic()
healthy = module.health_ok(int(sys.argv[2]), sys.argv[3])
print("HEALTHY=%d ELAPSED_MS=%d" % (healthy, (time.monotonic() - started) * 1000), flush=True)
`;

type Probe = { healthy: boolean; elapsedMs: number; out: ChildOutcome };

async function probe(port: number, env: NodeJS.ProcessEnv = cleanEnv(), token = TOKEN): Promise<Probe> {
  const out = await run(PYTHON, ['-c', PROBE, WRAPPER, String(port), token], env);
  assert.equal(out.code, 0, `probe crashed: ${out.stderr}`);
  const match = /^HEALTHY=([01]) ELAPSED_MS=(\d+)$/m.exec(out.stdout);
  assert.ok(match, `no HEALTHY line in ${JSON.stringify(out.stdout)}`);
  return { healthy: match[1] === '1', elapsedMs: Number(match[2]), out };
}

function sentToken(seen: Seen[]): boolean {
  return seen.some((s) => String(s.headers.authorization ?? '').includes(TOKEN));
}

describe('harness/claude health_ok', () => {
  it('reports a 200 from the proxy port healthy and sends the bearer only there', async () => {
    const proxy = await httpListener((res) => res.writeHead(200).end('{"ok":true}'));
    const { healthy } = await probe(proxy.port);
    assert.equal(healthy, true);
    assert.equal(proxy.seen.length, 1);
    assert.equal(proxy.seen[0].url, '/qlb/health');
    assert.equal(proxy.seen[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(proxy.seen[0].headers.host, `127.0.0.1:${proxy.port}`);
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`treats a cross-origin ${status} as unhealthy and the other origin receives nothing`, async () => {
      const other = await otherOrigin();
      const proxy = await redirectingProxy(status, () => `http://127.0.0.1:${other.port}/steal`);
      const { healthy } = await probe(proxy.port);
      assert.equal(healthy, false);
      assert.deepEqual(other.seen, []);
      assert.equal(proxy.seen.length, 1);
    });
  }

  it('treats a same-origin redirect as unhealthy without following it', async () => {
    const proxy = await redirectingProxy(302, (self) => `http://127.0.0.1:${self}/qlb/health-moved`);
    const { healthy } = await probe(proxy.port);
    assert.equal(healthy, false);
    assert.deepEqual(proxy.seen.map((s) => s.url), ['/qlb/health']);
  });

  for (const name of ['http_proxy', 'HTTP_PROXY']) {
    it(`ignores ${name} and never sends the bearer to that proxy`, async () => {
      const other = await otherOrigin();
      const proxy = await httpListener((res) => res.writeHead(200).end());
      const { healthy } = await probe(proxy.port, cleanEnv({ [name]: `http://127.0.0.1:${other.port}` }));
      assert.equal(healthy, true);
      assert.deepEqual(other.seen, []);
      assert.equal(sentToken(proxy.seen), true);
    });
  }

  it('gives up on a listener that never answers within its timeout', async () => {
    const port = await rawListener(() => {});
    const started = performance.now();
    const { healthy } = await probe(port);
    const elapsedMs = performance.now() - started;
    assert.equal(healthy, false);
    assert.ok(elapsedMs < 6_000, `health_ok took ${Math.round(elapsedMs)} ms`);
  });

  const broken: Array<[string, (socket: Socket) => void]> = [
    ['an empty reply', (socket) => socket.end()],
    ['a malformed status line', (socket) => socket.end('NOT-HTTP garbage\r\n\r\n')],
    ['a reset connection', (socket) => socket.resetAndDestroy()],
  ];
  for (const [label, behave] of broken) {
    it(`treats ${label} as unhealthy without crashing`, async () => {
      const port = await rawListener(behave);
      const { healthy } = await probe(port);
      assert.equal(healthy, false);
    });
  }

  it('treats a refused connection as unhealthy', async () => {
    const port = await rawListener(() => {});
    const server = servers.pop() as NetServer;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const { healthy } = await probe(port);
    assert.equal(healthy, false);
  });

  for (const status of [401, 500]) {
    it(`treats a ${status} as unhealthy`, async () => {
      const proxy = await httpListener((res) => res.writeHead(status).end());
      const { healthy } = await probe(proxy.port);
      assert.equal(healthy, false);
    });
  }

  const stalling: Array<[string, string, string]> = [
    ['endless 100 Continue responses', '', 'HTTP/1.1 100 Continue\r\n\r\n'],
    ['a status line followed by headers that never end', 'HTTP/1.1 200 OK\r\n', 'X-Drip: 1\r\n'],
    ['a 200 whose body drips and never completes', 'HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n', 'x'],
  ];
  for (const [label, head, drip] of stalling) {
    it(`treats ${label} as unhealthy within the total deadline`, async () => {
      const port = await rawListener((socket) => {
        socket.once('data', () => {
          socket.write(head);
          const timer = setInterval(() => socket.write(drip), 100);
          socket.on('close', () => clearInterval(timer));
        });
      });
      const { healthy, elapsedMs } = await probe(port);
      assert.equal(healthy, false);
      assert.ok(elapsedMs < HEALTH_DEADLINE_MS + 500, `health_ok took ${elapsedMs} ms`);
    });
  }

  it('reports a 200 that follows a 100 Continue healthy', async () => {
    const port = await rawListener((socket) => {
      socket.once('data', () => socket.end('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    });
    const { healthy } = await probe(port);
    assert.equal(healthy, true);
  });

  it('treats a 200 with an oversize body as unhealthy', async () => {
    const port = await rawListener((socket) => {
      socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${1 << 20}\r\n\r\n${'x'.repeat(1 << 20)}`));
    });
    const { healthy, elapsedMs } = await probe(port);
    assert.equal(healthy, false);
    assert.ok(elapsedMs < HEALTH_DEADLINE_MS + 500, `health_ok took ${elapsedMs} ms`);
  });

  for (const [label, token] of [['a newline', 'a\nb'], ['a non-latin-1 character', '\u20ac'], ['a CRLF header injection', 'a\r\nX-Injected: 1'], ['an empty value', '']]) {
    it(`treats a token with ${label} as unhealthy, sends nothing and prints no traceback`, async () => {
      const proxy = await httpListener((res) => res.writeHead(200).end());
      const { healthy, out } = await probe(proxy.port, cleanEnv(), token);
      assert.equal(healthy, false);
      assert.equal(out.stderr, '');
      assert.deepEqual(proxy.seen, []);
    });
  }
});

describe('harness/claude health_ok against the real proxy', () => {
  it('is healthy with the proxy token well inside the deadline and unhealthy with another token', async () => {
    const store = openStore(':memory:');
    const proxy = new LoopbackProxy({ store, infoPath: join(tmp(), 'proxy.json'), getCredentialForAccount: async () => 'upstream-secret' });
    try {
      const info = await proxy.start();
      const good = await probe(info.port, cleanEnv(), info.token);
      assert.equal(good.healthy, true);
      assert.ok(good.elapsedMs < HEALTH_DEADLINE_MS / 2, `health_ok took ${good.elapsedMs} ms`);
      const bad = await probe(info.port, cleanEnv(), 'not-the-proxy-token');
      assert.equal(bad.healthy, false);
    } finally {
      await proxy.stop();
      store.close();
    }
  });
});

describe('harness/claude attach', () => {
  it('refuses to attach to a recorded proxy whose health check redirects cross-origin', async () => {
    const dir = tmp();
    const other = await otherOrigin();
    const proxy = await redirectingProxy(302, () => `http://127.0.0.1:${other.port}/steal`);
    const lstart = spawnSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(lstart, '');
    const info = join(dir, 'proxy.json');
    writeFileSync(info, JSON.stringify({ token: TOKEN, pid: process.pid, lstart, port: proxy.port }), { mode: 0o600 });
    const out = await run(PYTHON, [WRAPPER, '--qlb-critical-section'], cleanEnv({
      QLB_HOME: dir,
      QLB_BIN: '/usr/bin/false',
      QLB_PROXY_INFO_PATH: info,
      QLB_PROXY_PORT: String(proxy.port),
      QLB_WRAPPER_PID: String(process.pid),
      QLB_WRAPPER_LSTART: 'test',
      QLB_SESSION: 'test',
    }));
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.match(out.stdout, /ORPHAN_LISTEN=fail-closed/);
    assert.deepEqual(other.seen, []);
    assert.ok(proxy.seen.length > 0);
  });
});

function freePort(): Promise<number> {
  const server = createNetServer();
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  }));
}

async function nativeEnv(proxyEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const dir = tmp();
  const received = join(dir, 'native-env.json');
  const fakeQlb = join(dir, 'fake-qlb');
  writeFileSync(fakeQlb, `#!/usr/bin/python3
import json, os, sys
info = sys.argv[sys.argv.index('--info-path') + 1]
with open(info, 'w') as f: json.dump({'token': 'fake-token', 'pid': os.getpid(), 'lstart': '', 'startedBy': 'wrapper'}, f)
`, { mode: 0o755 });
  const fakeClaude = join(dir, 'fake-claude');
  writeFileSync(fakeClaude, `#!/usr/bin/python3
import json, os, sys
with open(sys.argv[sys.argv.index('--write-env') + 1], 'w') as f: json.dump(dict(os.environ), f)
`, { mode: 0o755 });
  const inherited = { http_proxy: 'http://proxy.corp.example:3128', HTTPS_PROXY: 'http://proxy.corp.example:3128', ...proxyEnv };
  const out = await run(PYTHON, [WRAPPER, '--write-env', received], cleanEnv({
    QLB_HOME: dir,
    QLB_BIN: fakeQlb,
    QLB_CLAUDE_NATIVE: fakeClaude,
    QLB_PROXY_INFO_PATH: join(dir, 'proxy.json'),
    QLB_PROXY_PORT: String(await freePort()),
    QLB_PLUGINS_DIR: join(dir, 'plugins'),
    ...inherited,
  }));
  assert.equal(out.code, 0, out.stdout + out.stderr);
  const env = JSON.parse(readFileSync(received, 'utf8')) as NodeJS.ProcessEnv;
  assert.equal(env.ANTHROPIC_BASE_URL?.startsWith('http://127.0.0.1:'), true);
  assert.equal(env.http_proxy, inherited.http_proxy);
  assert.equal(env.HTTPS_PROXY, inherited.HTTPS_PROXY);
  return env;
}

async function curlToLoopback(env: NodeJS.ProcessEnv, target: Listener): Promise<void> {
  const out = await run('curl', ['-q', '-sS', '-o', '/dev/null', '-m', '5', '-H', `Authorization: Bearer ${TOKEN}`,
    `http://127.0.0.1:${target.port}/v1/messages`], { ...env, HOME: tmp() });
  assert.equal(out.code, 0, out.stderr);
}

const BYPASS_CASES: Array<{ name: string; inherited: Record<string, string>; no_proxy: string; NO_PROXY: string }> = [
  { name: 'no_proxy=* beside NO_PROXY=corp.example', inherited: { no_proxy: '*', NO_PROXY: 'corp.example' }, no_proxy: '*', NO_PROXY: 'corp.example,127.0.0.1' },
  { name: 'NO_PROXY=* with no_proxy unset', inherited: { NO_PROXY: '*' }, no_proxy: '*', NO_PROXY: '*' },
  { name: 'a list holding *', inherited: { no_proxy: '*,corp.example' }, no_proxy: '*,corp.example,127.0.0.1', NO_PROXY: '*,corp.example,127.0.0.1' },
  { name: 'a padded *', inherited: { no_proxy: ' * ' }, no_proxy: '*,127.0.0.1', NO_PROXY: '*,127.0.0.1' },
  { name: 'both empty', inherited: { no_proxy: '', NO_PROXY: '' }, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' },
  { name: 'an empty no_proxy beside a list', inherited: { no_proxy: '', NO_PROXY: 'corp.example' }, no_proxy: 'corp.example,127.0.0.1', NO_PROXY: 'corp.example,127.0.0.1' },
  { name: 'both unset', inherited: {}, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' },
  { name: 'two ordinary lists', inherited: { NO_PROXY: 'internal.example', no_proxy: 'other.example' }, no_proxy: 'other.example,127.0.0.1', NO_PROXY: 'internal.example,127.0.0.1' },
  { name: 'a list already holding loopback', inherited: { no_proxy: ' a.example , 127.0.0.1 ,a.example' }, no_proxy: 'a.example,127.0.0.1', NO_PROXY: 'a.example,127.0.0.1' },
];

describe('harness/claude native launch', { concurrency: true }, () => {
  it('curl sends to an inherited http_proxy when nothing bypasses loopback', async () => {
    const decoy = await otherOrigin();
    const target = await otherOrigin();
    const env = await nativeEnv({ http_proxy: `http://127.0.0.1:${decoy.port}` });
    delete env.no_proxy;
    delete env.NO_PROXY;
    await curlToLoopback(env, target);
    assert.equal(decoy.seen.length, 1);
    assert.deepEqual(target.seen, []);
  });

  for (const c of BYPASS_CASES) {
    it(`${c.name}: curl reaches loopback directly and the inherited http_proxy sees nothing`, async () => {
      const decoy = await otherOrigin();
      const target = await otherOrigin();
      const env = await nativeEnv({ http_proxy: `http://127.0.0.1:${decoy.port}`, ...c.inherited });
      await curlToLoopback(env, target);
      assert.deepEqual(decoy.seen, []);
      assert.equal(target.seen.length, 1);
      assert.equal(sentToken(target.seen), true);
      assert.deepEqual({ no_proxy: env.no_proxy, NO_PROXY: env.NO_PROXY }, { no_proxy: c.no_proxy, NO_PROXY: c.NO_PROXY });
    });
  }
});

function hermesEnv(dir: string, port: number, extra: NodeJS.ProcessEnv = {}, recorded: object = { token: TOKEN, port }): NodeJS.ProcessEnv {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const launchctl = join(bin, 'launchctl');
  writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> "${join(dir, 'launchctl.log')}"\n`);
  chmodSync(launchctl, 0o755);
  const info = join(dir, 'proxy.json');
  writeFileSync(info, JSON.stringify(recorded), { mode: 0o600 });
  const curlHome = join(dir, 'curl-home');
  mkdirSync(curlHome);
  return cleanEnv({
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    CURL_HOME: curlHome,
    QLB_PROXY_INFO: info,
    QLB_PROXY_PORT: String(port),
    QLB_LAUNCHD_LABEL: 'com.qlb.test.absent',
    ...extra,
  });
}

function launchctlCalled(dir: string): boolean {
  return existsSync(join(dir, 'launchctl.log'));
}

describe('harness/hermes/qlb-proxy-token', () => {
  it('prints the token after a 200 from the proxy port', async () => {
    const dir = tmp();
    const proxy = await httpListener((res) => res.writeHead(200).end());
    const out = await run(HERMES_TOKEN_HELPER, [], hermesEnv(dir, proxy.port));
    assert.equal(out.code, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).access_token, TOKEN);
    assert.equal(launchctlCalled(dir), false);
    assert.equal(sentToken(proxy.seen), true);
  });

  it('treats a cross-origin redirect as not alive and the other origin receives nothing', async () => {
    const dir = tmp();
    const other = await otherOrigin();
    const proxy = await redirectingProxy(302, () => `http://127.0.0.1:${other.port}/steal`);
    const out = await run(HERMES_TOKEN_HELPER, [], hermesEnv(dir, proxy.port));
    assert.equal(out.code, 1, out.stdout);
    assert.equal(out.stdout, '');
    assert.deepEqual(other.seen, []);
    assert.equal(launchctlCalled(dir), true);
  });

  it('ignores a .curlrc that would follow the redirect with the bearer', async () => {
    const dir = tmp();
    const other = await otherOrigin();
    const proxy = await redirectingProxy(302, () => `http://127.0.0.1:${other.port}/steal`);
    const env = hermesEnv(dir, proxy.port);
    writeFileSync(join(env.CURL_HOME as string, '.curlrc'), 'location-trusted\n');
    const out = await run(HERMES_TOKEN_HELPER, [], env);
    assert.equal(out.code, 1, out.stdout);
    assert.deepEqual(other.seen, []);
  });

  const unmatched: Array<[string, (port: number) => object]> = [
    ['records another port', (port) => ({ token: TOKEN, port: port + 1 })],
    ['records no port', () => ({ token: TOKEN })],
    ['records a non-integer port', (port) => ({ token: TOKEN, port: String(port) })],
  ];
  for (const [label, recorded] of unmatched) {
    it(`sends nothing to QLB_PROXY_PORT when proxy.json ${label}`, async () => {
      const dir = tmp();
      const proxy = await httpListener((res) => res.writeHead(200).end());
      const out = await run(HERMES_TOKEN_HELPER, [], hermesEnv(dir, proxy.port, {}, recorded(proxy.port)));
      assert.equal(out.code, 1, out.stdout);
      assert.equal(out.stdout, '');
      assert.deepEqual(proxy.seen, []);
    });
  }

  it('accepts a zero-padded QLB_PROXY_PORT that names the recorded port', async () => {
    const dir = tmp();
    const proxy = await httpListener((res) => res.writeHead(200).end());
    const out = await run(HERMES_TOKEN_HELPER, [], hermesEnv(dir, proxy.port, { QLB_PROXY_PORT: `0${proxy.port}` }));
    assert.equal(out.code, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).access_token, TOKEN);
  });

  for (const name of ['http_proxy', 'ALL_PROXY']) {
    it(`ignores ${name} and never sends the bearer to that proxy`, async () => {
      const dir = tmp();
      const other = await otherOrigin();
      const proxy = await httpListener((res) => res.writeHead(200).end());
      const out = await run(HERMES_TOKEN_HELPER, [], hermesEnv(dir, proxy.port, { [name]: `http://127.0.0.1:${other.port}` }));
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(other.seen, []);
      assert.equal(sentToken(proxy.seen), true);
    });
  }
});
