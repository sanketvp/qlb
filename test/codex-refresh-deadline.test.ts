import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { pbkdf2, pbkdf2Sync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { brotliCompressSync, constants as zlibConstants, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';

import { codexRefreshHoldCheck } from '../src/checks/codex-refresh-hold';
import { refreshActiveCodexLogin, type CodexActiveDeps } from '../src/codex-active';
import { readCodexAuthStableWithStat, type CodexAuthDocument } from '../src/codex-auth';
import { consumeCodexSlot, sendCodexRefresh, type CodexConsumeOptions } from '../src/codex-consume';
import type { RequestDescription } from '../src/codex-oauth';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { checkCodexSwitchPreconditions, freshenCodexTarget, type CodexSwitchDeps } from '../src/codex-switch';
import { runCodexRefreshCommand } from '../src/commands/codex-refresh';
import { createSwitchOpenAiCodexCommand } from '../src/commands/switch-openai-codex';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { FileKeychain } from '../test-support/file-keychain';

const NOW = Date.parse('2026-11-01T12:00:00.000Z');
const A = 'user-a:account-a';
const UNANSWERED_DEADLINE_MS = 150;
const BOUND_MS = 10_000;

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function document(tag: string): CodexAuthDocument {
  return {
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'user-a', chatgpt_account_id: 'account-a' } }),
      access_token: jwt({ exp: Math.floor((NOW + 60_000) / 1_000), tag }),
      refresh_token: `fixture-refresh-${tag}`,
      account_id: 'account-a',
    },
    last_refresh: '2026-11-01T11:00:00.000Z',
  };
}

const GRANT = JSON.stringify({ refresh_token: 'fixture-refresh-a1', access_token: jwt({ exp: Math.floor((NOW + 3_600_000) / 1_000), tag: 'a1' }) });

type Answer = 'silent' | 'stalled-body' | 'drop' | { status: number; body: string };

type Transport = (request: RequestDescription) => ReturnType<typeof sendCodexRefresh>;

interface TokenServer {
  url: string;
  transport: Transport;
  posts: () => number;
  close: () => Promise<void>;
}

function track(server: Server): () => Promise<void> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

interface TlsFixture {
  key: Buffer;
  cert: Buffer;
}

async function tokenServer(answers: Answer | ((post: number) => Answer), onPost?: (listener: Server) => void, tls?: TlsFixture): Promise<TokenServer> {
  let posts = 0;
  const handler: RequestListener = (request, response) => {
    request.resume();
    request.on('end', () => {
      posts += 1;
      onPost?.(server);
      const answer = typeof answers === 'function' ? answers(posts) : answers;
      if (answer === 'silent') return;
      if (answer === 'drop') {
        request.socket.destroy();
        return;
      }
      if (answer === 'stalled-body') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"access_token":');
        return;
      }
      response.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(answer.body);
    });
  };
  const server = tls ? createHttpsServer(tls, handler) : createServer(handler);
  const close = track(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `${tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`;
  return { url, transport: to(url, typeof answers === 'string' ? UNANSWERED_DEADLINE_MS : undefined), posts: () => posts, close };
}

function selfSignedCertificate(): TlsFixture {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-codex-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-subj', '/CN=localhost', '-days', '1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withoutCertificateCheck<T>(work: () => Promise<T>): Promise<T> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    return await work();
  } finally {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  }
}

async function rawServer(onSocket: (socket: Socket) => void): Promise<{ url: (scheme: 'http' | 'https') => string; connections: () => number; close: () => Promise<void> }> {
  let connections = 0;
  const server = createNetServer((socket) => {
    connections += 1;
    socket.on('error', () => undefined);
    onSocket(socket);
  });
  const close = track(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: (scheme) => `${scheme}://127.0.0.1:${port}/oauth/token`, connections: () => connections, close };
}

async function closedPortUrl(): Promise<string> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/oauth/token`;
}

async function within<T>(work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`refresh still pending after ${BOUND_MS} ms`)), BOUND_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function to(url: string, deadlineMs?: number): Transport {
  return (request) => sendCodexRefresh({ ...request, url }, deadlineMs);
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-deadline-'));
  const journalDir = join(root, 'journal');
  mkdirSync(journalDir);
  const keychainPath = join(root, 'keychain.json');
  const keychain = new FileKeychain(keychainPath);
  const store = openStore(join(root, 'qlb.db'));
  const a0 = document('a0');
  importActiveCodexSlot(a0, { store, keychain, now: () => NOW - 1 });
  const stashDir = join(root, 'unclaimed');
  const slots = new CodexSlots({ keychain, stashDir, now: () => NOW });
  const slotDocument = () => slots.readSlot(A, { fresh: true }).document;
  const consume = (transport: CodexConsumeOptions['transport']) => consumeCodexSlot({
    accountId: A, snapshot: a0, trigger: 'force', force: true, slots, store: { dbPath: store.dbPath },
    holders: async () => [], now: () => NOW, transport,
  });
  return {
    root, journalDir, keychain, keychainPath, store, a0, stashDir, slots, slotDocument, consume,
    relogin: (tag: string) => importActiveCodexSlot(document(tag), { store, keychain, now: () => NOW }),
    close: () => { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

function slotRow(h: ReturnType<typeof harness>): { dead: number } {
  const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT dead FROM codex_slots WHERE account_id = ?').get(A) as { dead: number };
  } finally {
    db.close();
  }
}

describe('Codex refresh deadline and unanswered-refresh hold', () => {
  for (const answer of ['silent', 'stalled-body', 'drop'] as const) {
    it(`a ${answer} token server ends in spend-held, keeps the old token, and is never sent again`, async () => {
      const h = harness();
      const server = await tokenServer(answer);
      try {
        const first = await within(h.consume(server.transport));
        assert.equal(first.status, 'spend-held');
        assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
        assert.equal(slotRow(h).dead, 0);
        const second = await within(h.consume(server.transport));
        assert.equal(second.status, 'spend-held');
        assert.equal(server.posts(), 1);
      } finally {
        await server.close();
        h.close();
      }
    });
  }

  it('a refused connection is transient and does not hold the token', async () => {
    const h = harness();
    const server = await tokenServer({ status: 200, body: GRANT });
    try {
      assert.equal((await within(h.consume(to(await closedPortUrl())))).status, 'transient');
      assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
      assert.equal(server.posts(), 1);
    } finally {
      await server.close();
      h.close();
    }
  });

  for (const [label, answer, status] of [
    ['a 200 grant', { status: 200, body: GRANT }, 'refreshed'],
    ['a 400 invalid_grant', { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }, 'dead'],
    ['a 401', { status: 401, body: '{}' }, 'dead'],
  ] as const) {
    it(`${label} keeps its outcome (${status}) and leaves no hold`, async () => {
      const h = harness();
      const server = await tokenServer(answer);
      try {
        assert.equal((await within(h.consume(server.transport))).status, status);
        assert.equal(codexRefreshHold(h).level, 'PASS');
      } finally {
        await server.close();
        h.close();
      }
    });
  }

  for (const [label, answer] of [
    ['a 503', { status: 503, body: '{}' }],
    ['a 504 gateway timeout', { status: 504, body: '<html>gateway timeout</html>' }],
    ['a 524 origin timeout', { status: 524, body: '' }],
    ['a 200 with no usable grant', { status: 200, body: '<html>ok</html>' }],
    ['a 303 see other', { status: 303, body: '' }],
  ] as const) {
    it(`${label} may follow a rotation, so the token is held and not sent again`, async () => {
      const h = harness();
      const server = await tokenServer(answer);
      try {
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        assert.equal(server.posts(), 1);
        assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
      } finally {
        await server.close();
        h.close();
      }
    });
  }

  it('a 429 refused the request unspent, so it stays transient and is sent again', async () => {
    const h = harness();
    const server = await tokenServer({ status: 429, body: '{}' });
    try {
      assert.equal((await within(h.consume(server.transport))).status, 'transient');
      assert.equal((await within(h.consume(server.transport))).status, 'transient');
      assert.equal(server.posts(), 2);
    } finally {
      await server.close();
      h.close();
    }
  });

  it('a 200 that keeps the refresh token leaves it unheld and refreshable', async () => {
    const h = harness();
    const renewal = JSON.stringify({ access_token: jwt({ exp: Math.floor((NOW + 3_600_000) / 1_000), tag: 'a0-renewed' }) });
    const server = await tokenServer({ status: 200, body: renewal });
    try {
      assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
      assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
      assert.equal(codexRefreshHold(h).level, 'PASS');
      assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
      assert.equal(server.posts(), 2);
    } finally {
      await server.close();
      h.close();
    }
  });

  it('a 200 whose successor cannot be saved keeps the spent token held', async () => {
    const h = harness();
    const server = await tokenServer({ status: 200, body: GRANT });
    try {
      const unsaved = {
        readSlot: h.slots.readSlot.bind(h.slots),
        writeSlot: () => { throw new Error('fixture keychain write failed'); },
        stashUnclaimed: () => { throw new Error('fixture stash write failed'); },
      };
      const first = await within(consumeCodexSlot({
        accountId: A, snapshot: h.a0, trigger: 'force', force: true, slots: unsaved,
        store: { dbPath: h.store.dbPath }, holders: async () => [], now: () => NOW, transport: server.transport,
      }));
      assert.equal(first.status, 'successor-unpersisted');
      assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
      assert.equal(server.posts(), 1);
    } finally {
      await server.close();
      h.close();
    }
  });

  it('a stashed successor keeps the spent token held until a forced refresh adopts it with no POST', async () => {
    const h = harness();
    const server = await tokenServer({ status: 200, body: GRANT });
    try {
      let reads = 0;
      const flaky = Object.create(h.slots) as typeof h.slots;
      flaky.readSlot = (accountId, options) => {
        reads += 1;
        if (reads === 2) throw new Error('fixture keychain read failed after the POST');
        return h.slots.readSlot(accountId, options);
      };
      const first = await within(consumeCodexSlot({
        accountId: A, snapshot: h.a0, trigger: 'force', force: true, slots: flaky,
        store: { dbPath: h.store.dbPath }, holders: async () => [], now: () => NOW, transport: server.transport,
      }));
      assert.equal(first.status, 'stashed');
      const held = codexRefreshHold(h);
      assert.equal(held.level, 'WARN');
      assert.match(held.message, /qlb codex refresh <id> --force/);
      assert.equal((await within(h.consume(server.transport))).status, 'fresh');
      assert.equal(server.posts(), 1);
      assert.equal(h.slotDocument().tokens.refresh_token, 'fixture-refresh-a1');
      assert.equal(codexRefreshHold(h).level, 'PASS');
    } finally {
      await server.close();
      h.close();
    }
  });

  it('a process killed while its POST is unanswered leaves the token held', async () => {
    const h = harness();
    let child: ReturnType<typeof spawn> | undefined;
    const silent = await tokenServer('silent', () => child?.kill('SIGKILL'));
    const granting = await tokenServer({ status: 200, body: GRANT });
    try {
      child = spawn(process.execPath, [join(__dirname, '..', 'test-support', 'codex-refresh-child.js'),
        h.store.dbPath, h.keychainPath, h.stashDir, silent.url, A], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const exit = await new Promise<NodeJS.Signals | null>((resolve) => child?.on('close', (_code, signal) => resolve(signal)));
      assert.equal(exit, 'SIGKILL', stderr);
      assert.equal(silent.posts(), 1);
      assert.equal((await within(h.consume(granting.transport))).status, 'spend-held');
      assert.equal(granting.posts(), 0);
      assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
    } finally {
      child?.kill('SIGKILL');
      await silent.close();
      await granting.close();
      h.close();
    }
  });

  it('a new login for the held account releases the hold', async () => {
    const h = harness();
    const silent = await tokenServer('silent');
    const granting = await tokenServer({ status: 200, body: GRANT });
    try {
      assert.equal((await within(h.consume(silent.transport))).status, 'spend-held');
      h.relogin('a-relogin');
      const result = await within(consumeCodexSlot({
        accountId: A, snapshot: h.slotDocument(), trigger: 'force', force: true, slots: h.slots,
        store: { dbPath: h.store.dbPath }, holders: async () => [], now: () => NOW, transport: granting.transport,
      }));
      assert.equal(result.status, 'refreshed');
      assert.equal(granting.posts(), 1);
    } finally {
      await silent.close();
      await granting.close();
      h.close();
    }
  });

  describe('a transport failure is held unless the connection provably never opened', () => {
    for (const [label, onSocket] of [
      ['a reset as the connection opens', (socket: Socket) => socket.resetAndDestroy()],
      ['a reset after the TLS ClientHello', (socket: Socket) => { socket.once('data', () => socket.resetAndDestroy()); }],
      ['a close before the TLS handshake ends', (socket: Socket) => { socket.once('data', () => socket.end()); }],
    ] as const) {
      it(`${label} is transient and the token is sent again`, async () => {
        const h = harness();
        const broken = await rawServer(onSocket);
        const granting = await tokenServer({ status: 200, body: GRANT });
        try {
          assert.equal((await within(h.consume(to(broken.url('https'))))).status, 'transient');
          assert.equal((await within(h.consume(granting.transport))).status, 'refreshed');
          assert.equal(granting.posts(), 1);
        } finally {
          await broken.close();
          await granting.close();
          h.close();
        }
      });
    }

    it('a plain HTTP server on the TLS port is transient and the token is sent again', async () => {
      const h = harness();
      const server = await tokenServer({ status: 200, body: GRANT });
      try {
        assert.equal((await within(h.consume(to(server.url.replace('http:', 'https:'))))).status, 'transient');
        assert.equal(server.posts(), 0);
        assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
      } finally {
        await server.close();
        h.close();
      }
    });

    it('every address of localhost refusing is transient', async () => {
      const h = harness();
      try {
        assert.equal((await within(h.consume(to((await closedPortUrl()).replace('127.0.0.1', 'localhost'))))).status, 'transient');
      } finally {
        h.close();
      }
    });

    it('a reset after the request was written is spend-held and not sent again', async () => {
      const h = harness();
      const server = await rawServer((socket) => { socket.once('data', () => socket.resetAndDestroy()); });
      try {
        assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
        assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
        assert.equal(server.connections(), 1);
      } finally {
        await server.close();
        h.close();
      }
    });

    for (const [label, thrown] of [['a plain Error', new Error('fixture transport failure')], ['a non-Error value', 'fixture']] as const) {
      it(`an injected transport throwing ${label} is spend-held`, async () => {
        const h = harness();
        try {
          assert.equal((await within(h.consume(async () => { throw thrown; }))).status, 'spend-held');
          assert.equal((await within(h.consume(async () => { throw new Error('a held token must not be sent'); }))).status, 'spend-held');
        } finally {
          h.close();
        }
      });
    }
  });

  describe('a refresh puts one POST on the wire', () => {
    for (const [label, onPost] of [
      ['the listener then stops accepting', (listener: Server) => { listener.close(); }],
      ['a new connection would be granted', undefined],
    ] as const) {
      it(`a 421 is held and never sent again when ${label}`, async () => {
        const h = harness();
        const server = await tokenServer((post) => post === 1 ? { status: 421, body: '{}' } : { status: 200, body: GRANT }, onPost);
        try {
          assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
          assert.equal(server.posts(), 1);
          assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
          assert.equal(server.posts(), 1);
          assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    it('a listener that accepts and closes before reading is spend-held: the request bytes may have reached it', async () => {
      const h = harness();
      const server = await rawServer((socket) => socket.destroy());
      try {
        assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
        assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
        assert.equal(server.connections(), 1);
      } finally {
        await server.close();
        h.close();
      }
    });

    it('a TLS handshake still unfinished at the deadline is transient and the token is sent again', async () => {
      const h = harness();
      const stalled = await rawServer(() => undefined);
      const granting = await tokenServer({ status: 200, body: GRANT });
      try {
        assert.equal((await within(h.consume(to(stalled.url('https'), UNANSWERED_DEADLINE_MS)))).status, 'transient');
        assert.equal((await within(h.consume(granting.transport))).status, 'refreshed');
        assert.equal(granting.posts(), 1);
      } finally {
        await stalled.close();
        await granting.close();
        h.close();
      }
    });

    for (const [label, after] of [['keeps the connection open', () => undefined], ['closes the connection', (socket: Socket) => socket.end()]] as const) {
      it(`a 101 answer that ${label} is spend-held by the deadline`, async () => {
        const h = harness();
        const server = await rawServer((socket) => {
          socket.once('data', () => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n');
            after(socket);
          });
        });
        try {
          assert.equal((await within(h.consume(to(server.url('http'), UNANSWERED_DEADLINE_MS)))).status, 'spend-held');
          assert.equal((await within(h.consume(to(server.url('http'), UNANSWERED_DEADLINE_MS)))).status, 'spend-held');
          assert.equal(server.connections(), 1);
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    for (const [label, after] of [['closes the connection', (socket: Socket) => socket.end()], ['keeps it open', () => undefined]] as const) {
      it(`a whole 200 grant followed by stray bytes is refreshed when the server then ${label}`, async () => {
        const h = harness();
        const server = await rawServer((socket) => {
          socket.once('data', () => {
            socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(GRANT)}\r\n\r\n${GRANT}stray`);
            after(socket);
          });
        });
        try {
          assert.equal((await within(h.consume(to(server.url('http'), UNANSWERED_DEADLINE_MS)))).status, 'refreshed');
          assert.equal(h.slotDocument().tokens.refresh_token, 'fixture-refresh-a1');
          assert.equal(server.connections(), 1);
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    for (const [label, cut] of [['closes', (socket: Socket) => socket.end()], ['resets', (socket: Socket) => socket.resetAndDestroy()]] as const) {
      it(`a 200 whose body the server ${label} part way is spend-held and not sent again`, async () => {
        const h = harness();
        const server = await rawServer((socket) => {
          socket.once('data', () => {
            socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(GRANT)}\r\n\r\n${GRANT.slice(0, 10)}`, () => cut(socket));
          });
        });
        try {
          assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
          assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
          assert.equal(server.connections(), 1);
          assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    const refusal = (code: string) => JSON.stringify({ error: { code, message: 'fixture refusal' } });
    for (const [status, body] of [[401, refusal('refresh_token_reused')], [400, refusal('invalid_grant')]] as const) {
      // Linux reports a reset behind a partial no-length body as a clean end of stream, so a close is the portable form of that cut.
      for (const [label, cut] of [
        ['resets', (socket: Socket) => socket.resetAndDestroy()],
        ['closes', (socket: Socket) => socket.end()],
        ['stalls past the deadline', () => undefined],
      ] as const) {
        it(`a ${status} with no length whose body the server ${label} part way is spend-held and not sent again`, async () => {
          const h = harness();
          const server = await rawServer((socket) => {
            socket.once('data', () => {
              socket.write(`HTTP/1.1 ${status} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${body.slice(0, 10)}`, () => cut(socket));
            });
          });
          try {
            assert.equal((await within(h.consume(to(server.url('http'), UNANSWERED_DEADLINE_MS)))).status, 'spend-held');
            assert.equal((await within(h.consume(to(server.url('http'), UNANSWERED_DEADLINE_MS)))).status, 'spend-held');
            assert.equal(server.connections(), 1);
            assert.equal(slotRow(h).dead, 0);
          } finally {
            await server.close();
            h.close();
          }
        });
      }
    }

    for (const [status, body, outcome] of [[200, GRANT, 'refreshed'], [400, refusal('invalid_grant'), 'dead'], [401, refusal('refresh_token_reused'), 'dead']] as const) {
      it(`a whole ${status} with no length that the server then closes is ${outcome}`, async () => {
        const h = harness();
        const server = await rawServer((socket) => {
          socket.once('data', () => {
            socket.end(`HTTP/1.1 ${status} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${body}`);
          });
        });
        try {
          assert.equal((await within(h.consume(to(server.url('http'))))).status, outcome);
          assert.equal(server.connections(), 1);
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    it('a 400 with no length whose body is a bare number is spend-held, since a cut number still parses', async () => {
      const h = harness();
      const server = await rawServer((socket) => {
        socket.once('data', () => socket.end('HTTP/1.1 400 Fixture\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n12'));
      });
      try {
        assert.equal((await within(h.consume(to(server.url('http'))))).status, 'spend-held');
        assert.equal(slotRow(h).dead, 0);
      } finally {
        await server.close();
        h.close();
      }
    });

    for (const [label, framing] of [['a length','Content-Length: 4\r\n\r\nnope'], ['chunks', 'Transfer-Encoding: chunked\r\n\r\n4\r\nnope\r\n0\r\n\r\n']] as const) {
      it(`a whole 401 framed by ${label} with a body that is not JSON is dead`, async () => {
        const h = harness();
        const server = await rawServer((socket) => {
          socket.once('data', () => socket.end(`HTTP/1.1 401 Fixture\r\nConnection: close\r\n${framing}`));
        });
        try {
          assert.equal((await within(h.consume(to(server.url('http'))))).status, 'dead');
        } finally {
          await server.close();
          h.close();
        }
      });
    }

    describe('a compressed response is decoded before it is classified', () => {
      // Each server compresses whatever the request's Accept-Encoding says, as a server may.
      async function encodedServer(status: number, encoding: string | readonly string[], body: Buffer) {
        let posts = 0;
        const accepted: (string | undefined)[] = [];
        const server = createServer((request, response) => {
          request.resume();
          request.on('end', () => {
            posts += 1;
            accepted.push(request.headers['accept-encoding']);
            response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Encoding': typeof encoding === 'string' ? encoding : [...encoding] }).end(body);
          });
        });
        const close = track(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return { transport: to(`http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`), posts: () => posts, accepted, close };
      }

      const grant = Buffer.from(GRANT);
      const gzipLayers = (raw: Buffer, layers: number) => Array.from({ length: layers }).reduce<Buffer>((body) => gzipSync(body), raw);
      // A non-final stored block whose length's low byte is 0x9c, so the raw stream opens with the zlib header bytes 78 9c.
      const rawDeflateOpeningLikeZlib = (raw: Buffer) => {
        const padded = Buffer.concat([raw, Buffer.alloc(0x9c, ' ')]);
        const rest = padded.subarray(0x9c);
        return Buffer.concat([
          Buffer.from([0x78, 0x9c, 0x00, 0x63, 0xff]), padded.subarray(0, 0x9c),
          Buffer.from([0x01, rest.length & 0xff, rest.length >> 8, ~rest.length & 0xff, (~rest.length >> 8) & 0xff]), rest,
        ]);
      };
      const encodings: readonly (readonly [string, string | readonly string[], (raw: Buffer) => Buffer])[] = [
        ['gzip', 'gzip', (raw) => gzipSync(raw)],
        ['x-gzip', 'x-gzip', (raw) => gzipSync(raw)],
        ['upper-case GZIP', 'GZIP', (raw) => gzipSync(raw)],
        ['zlib deflate', 'deflate', (raw) => deflateSync(raw)],
        ['raw deflate', 'deflate', (raw) => deflateRawSync(raw)],
        ['raw deflate that opens with the zlib header bytes 78 9c', 'deflate', rawDeflateOpeningLikeZlib],
        ['br', 'br', (raw) => brotliCompressSync(raw)],
        ['identity', 'identity', (raw) => raw],
        ['deflate then gzip', 'deflate, gzip', (raw) => gzipSync(deflateSync(raw))],
        ['deflate then br on two header lines', ['deflate', 'br'], (raw) => brotliCompressSync(deflateSync(raw))],
        ['four gzip layers', 'gzip, gzip, gzip, gzip', (raw) => gzipLayers(raw, 4)],
      ];
      for (const [label, encoding, encode] of encodings) {
        it(`a 200 grant encoded as ${label} is refreshed and saved after one identity-only POST`, async () => {
          const h = harness();
          const server = await encodedServer(200, encoding, encode(grant));
          try {
            assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
            assert.equal(h.slotDocument().tokens.refresh_token, 'fixture-refresh-a1');
            assert.equal(server.posts(), 1);
            assert.deepEqual(server.accepted, ['identity']);
          } finally {
            await server.close();
            h.close();
          }
        });
      }

      const refused = (code: string) => Buffer.from(JSON.stringify({ error: { code, message: 'fixture refusal' } }));
      for (const [status, code] of [[400, 'invalid_grant'], [401, 'refresh_token_reused']] as const) {
        it(`a gzip ${status} ${code} marks the slot dead`, async () => {
          const h = harness();
          const server = await encodedServer(status, 'gzip', gzipSync(refused(code)));
          try {
            assert.equal((await within(h.consume(server.transport))).status, 'dead');
            assert.equal(slotRow(h).dead, 1);
            assert.equal(server.posts(), 1);
          } finally {
            await server.close();
            h.close();
          }
        });
      }

      const truncated = (raw: Buffer) => { const packed = gzipSync(raw); return packed.subarray(0, packed.length - 12); };
      const held: readonly (readonly [string, number, string | readonly string[], Buffer])[] = [
        ['a malformed gzip 200', 200, 'gzip', truncated(grant)],
        ['a malformed gzip 400', 400, 'gzip', truncated(refused('invalid_grant'))],
        ['a malformed gzip 401', 401, 'gzip', truncated(refused('refresh_token_reused'))],
        ['a 401 that is not gzip at all', 401, 'gzip', Buffer.from('not gzip')],
        ['a 200 in an unknown encoding', 200, 'compress', grant],
        ['a 400 in an unknown encoding', 400, 'zstd', refused('invalid_grant')],
        ['a 200 with an unknown encoding after gzip', 200, 'gzip, snappy', gzipSync(grant)],
        ['a 200 that decodes past the size cap', 200, 'gzip', gzipSync(Buffer.concat([grant, Buffer.alloc(16 * 1024 * 1024, ' ')]))],
        ['a 400 that decodes past the size cap', 400, 'gzip', gzipSync(Buffer.concat([refused('invalid_grant'), Buffer.alloc(16 * 1024 * 1024, ' ')]))],
        ['a 200 deflate body that is neither zlib nor raw deflate', 200, 'deflate', Buffer.from('not deflate at all')],
        ['a 200 zlib deflate grant followed by stray bytes', 200, 'deflate', Buffer.concat([deflateSync(grant), Buffer.from('stray')])],
        ['a 200 in five gzip layers', 200, 'gzip, gzip, gzip, gzip, gzip', gzipLayers(grant, 5)],
        ['a 200 whose two layers decode past the size cap together', 200, 'deflate, gzip',
          gzipSync(deflateSync(Buffer.concat([grant, Buffer.alloc(600 * 1024, ' ')]), { level: zlibConstants.Z_NO_COMPRESSION }))],
      ];
      for (const [label, status, encoding, body] of held) {
        it(`${label} is spend-held, keeps the old token and slot, and is not sent again`, async () => {
          const h = harness();
          const server = await encodedServer(status, encoding, body);
          try {
            assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
            assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
            assert.equal(server.posts(), 1);
            assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
            assert.equal(slotRow(h).dead, 0);
          } finally {
            await server.close();
            h.close();
          }
        });
      }
    });

    it('a decode still running at the deadline is spend-held at the deadline, not when the decode ends', async () => {
      // Fill the zlib worker pool once the request arrives, so decoding the whole multi-layer grant cannot finish before the deadline.
      const deadlineMs = 300;
      const workers = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
      const probe = performance.now();
      pbkdf2Sync('fixture', 'salt', 20_000, 32, 'sha256');
      const iterations = Math.ceil(20_000 * 2_000 / Math.max(1, performance.now() - probe));
      const busy: Promise<void>[] = [];
      const h = harness();
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          for (let i = 0; i < workers; i += 1) busy.push(new Promise((resolve) => pbkdf2('fixture', 'salt', iterations, 32, 'sha256', () => resolve())));
          response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip, gzip' }).end(gzipSync(gzipSync(Buffer.from(GRANT))));
        });
      });
      const close = track(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const started = performance.now();
        const result = await within(h.consume(to(`http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`, deadlineMs)));
        const elapsed = performance.now() - started;
        let poolFreed = false;
        void Promise.all(busy).then(() => { poolFreed = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(result.status, 'spend-held');
        assert.equal(poolFreed, false, `the refresh waited ${Math.round(elapsed)} ms, until the decode could run`);
        assert.ok(elapsed < 1_500, `spend-held after ${Math.round(elapsed)} ms`);
        assert.equal(h.slotDocument().tokens.refresh_token, h.a0.tokens.refresh_token);
      } finally {
        await Promise.all(busy);
        await close();
        h.close();
      }
    });

    it('a later refresh in the same process opens its own connection, so a drop after its request is spend-held', async () => {
      const h = harness();
      const server = await tokenServer((post) => post === 1 ? { status: 200, body: GRANT } : 'drop');
      try {
        assert.equal((await within(h.consume(server.transport))).status, 'refreshed');
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        assert.equal(server.posts(), 2);
      } finally {
        await server.close();
        h.close();
      }
    });

    describe('over TLS', () => {
      const certificate = selfSignedCertificate();

      it('a 200 is refreshed with one POST', async () => {
        const h = harness();
        const server = await tokenServer({ status: 200, body: GRANT }, undefined, certificate);
        try {
          assert.equal((await withoutCertificateCheck(() => within(h.consume(server.transport)))).status, 'refreshed');
          assert.equal(server.posts(), 1);
        } finally {
          await server.close();
          h.close();
        }
      });

      it('a connection dropped after the request is spend-held and not sent again', async () => {
        const h = harness();
        const server = await tokenServer('drop', undefined, certificate);
        try {
          await withoutCertificateCheck(async () => {
            assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
            assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
          });
          assert.equal(server.posts(), 1);
        } finally {
          await server.close();
          h.close();
        }
      });

      it('a rejected certificate is transient and the listener receives no request byte', async () => {
        const h = harness();
        let received = 0;
        const listener = createTlsServer(certificate, (socket) => {
          socket.on('error', () => undefined);
          socket.on('data', (chunk: Buffer) => { received += chunk.length; });
        });
        const disconnected = new Promise<void>((resolve) => listener.once('connection', (socket: Socket) => socket.once('close', () => resolve())));
        const close = track(listener);
        await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
        try {
          const url = `https://127.0.0.1:${(listener.address() as AddressInfo).port}/oauth/token`;
          assert.equal((await within(h.consume(to(url)))).status, 'transient');
          await within(disconnected);
          assert.equal(received, 0);
        } finally {
          await close();
          h.close();
        }
      });
    });
  });

  describe('callers', () => {
    it('qlb codex refresh reports spend-held with the way out, exit 1', async () => {
      const h = harness();
      const server = await tokenServer('silent');
      const out: string[] = [];
      const err: string[] = [];
      try {
        const code = await within(runCodexRefreshCommand([A, '--force'], {
          getConfig: () => null, write: (line) => out.push(line), error: (line) => err.push(line),
          consume: () => h.consume(server.transport),
        }));
        assert.equal(code, 1);
        assert.deepEqual(out, [`${A}: spend-held`]);
        assert.equal(err.length, 1);
        assert.match(err[0]!, /already sent and may be spent/);
        assert.match(err[0]!, new RegExp(`qlb codex add --replace ${A}`));
      } finally {
        await server.close();
        h.close();
      }
    });

    it('a switch target freshen refuses target-freshen-spend-held and sends nothing the second time', async () => {
      const h = harness();
      const server = await tokenServer('silent');
      try {
        h.store.setActiveLogin('openai-codex', 'user-z:account-z', 'import', NOW);
        const deps = {
          store: h.store, dbPath: h.store.dbPath, journalDir: h.journalDir, slots: h.slots,
          list: async () => [], transport: server.transport, now: () => NOW,
        } as unknown as CodexSwitchDeps;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          assert.deepEqual(await within(freshenCodexTarget(deps, { target: A, now: NOW, trigger: 'manual' })),
            { kind: 'refused', reason: 'target-freshen-spend-held' });
        }
        assert.equal(server.posts(), 1);
      } finally {
        await server.close();
        h.close();
      }
    });

    it('a switch refuses a held target before publishing its token', async () => {
      const h = harness();
      const server = await tokenServer('silent');
      try {
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        h.store.setActiveLogin('openai-codex', 'user-z:account-z', 'import', NOW);
        const deps = { store: h.store, cswapProcesses: () => [], now: () => NOW, attempt: 'deadline-fixture' } as unknown as CodexSwitchDeps;
        assert.deepEqual(checkCodexSwitchPreconditions(deps, { target: A, trigger: 'manual' }), { kind: 'refused', reason: 'target-spend-held' });
      } finally {
        await server.close();
        h.close();
      }
    });

    it('the switch command prints the target-freshen-spend-held reason', async () => {
      const out: string[] = [];
      const command = createSwitchOpenAiCodexCommand({
        enabled: true,
        openStore: (() => ({ close: () => undefined })) as never,
        makeSwitchDeps: () => ({}) as never,
        switchCodex: async () => ({ outcome: 'refused', from: 'user-z:account-z', reason: 'target-freshen-spend-held' }),
      });
      const ctx = { stdout: (line: string) => out.push(line), stderr: (line: string) => out.push(line), env: {}, config: { dbPath: ':memory:' } };
      assert.equal(await command.execute!([A], ctx as unknown as CommandContext), 3);
      assert.deepEqual(out, [`Codex switch user-z:account-z → ${A}: refused: target-freshen-spend-held`]);
    });

    it('the active-login refresh is refused spend-held and sends nothing the second time', async () => {
      const h = harness();
      const server = await tokenServer('silent');
      try {
        h.store.setActiveLogin('openai-codex', A, 'import', NOW);
        const authPath = join(h.root, 'auth.json');
        writeFileSync(authPath, JSON.stringify(h.a0));
        const deps: CodexActiveDeps = {
          store: h.store, dbPath: h.store.dbPath, journalDir: h.journalDir, authPath, keychain: h.keychain, slots: h.slots as never,
          readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }),
          cswapProcesses: () => [], now: () => NOW, attempt: 'deadline-fixture', list: async () => [],
          transport: server.transport,
          withLocks: async (_accountId, fn) => fn(() => undefined),
        };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          assert.deepEqual(await within(refreshActiveCodexLogin(deps, { trigger: 'scheduled' })), { status: 'refused', reason: 'spend-held' });
        }
        assert.equal(server.posts(), 1);
      } finally {
        await server.close();
        h.close();
      }
    });

    it('qlb doctor names a held Codex slot until a new login replaces it', async () => {
      const h = harness();
      const server = await tokenServer('silent');
      try {
        assert.equal(codexRefreshHold(h).level, 'PASS');
        assert.equal((await within(h.consume(server.transport))).status, 'spend-held');
        const held = codexRefreshHold(h);
        assert.equal(held.level, 'WARN');
        assert.match(held.message, new RegExp(A));
        h.relogin('a-relogin');
        assert.equal(codexRefreshHold(h).level, 'PASS');
      } finally {
        await server.close();
        h.close();
      }
    });
  });
});

function codexRefreshHold(h: ReturnType<typeof harness>): { level: string; message: string } {
  return codexRefreshHoldCheck(h.store.dbPath, 'cutover');
}
