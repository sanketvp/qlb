// TB-A1b (T-B plan): the real Pi request path for QLB-owned anthropic, xai,
// kimi-coding and openrouter. Runs the installed Pi CLI (`pi -p`) in an isolated agent dir
// with the production qlb-pi extension laid out the way `qlb pi deploy`
// installs it, a fake `qlb` on PATH, and each provider's models.json baseUrl
// pointed at a local stub server. This goes through Pi's own provider
// composer, auth resolution and request runtime, which the jiti fixture in
// qlb-pi-default-export.test.ts bypasses. Skipped when Pi is not installed.

import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { QLB_RUNTIME_AUTH_SENTINEL } from '../extensions/qlb-pi/providers/openai-codex';
import { beginCutover } from '../src/lifecycle';
import { resolvePiPackageRoot } from '../src/pi-integration';
import { openStore } from '../src/store';

const ROOT = join(__dirname, '..', '..');
const PI_ROOT = process.env.QLB_TEST_PI_ROOT ?? resolvePiPackageRoot() ?? '/nonexistent-pi';
const PI_CLI = join(PI_ROOT, 'dist', 'cli.js');
const piAvailable = existsSync(PI_CLI);
const FAKE_QLB = join(ROOT, 'test-support', 'fixtures', 'qlb-pi-owned', 'fake-qlb.js');
const NETGUARD = join(ROOT, 'test-support', 'fixtures', 'qlb-pi-owned', 'netguard.cjs');

const OAUTH_PROVIDERS = ['anthropic', 'xai', 'kimi-coding'] as const;
type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];
type Provider = OAuthProvider | 'openrouter' | 'openai-codex';
/** Ids from Pi's built-in catalog; each provider's models.json baseUrl reroutes them. */
const MODELS: Partial<Record<Provider, string>> = {
  anthropic: 'claude-opus-4-5',
  xai: 'grok-4.6',
  'kimi-coding': 'k3',
  openrouter: '~deepseek/deepseek-flash-latest',
};
const UNSERVED_APIS: Record<OAuthProvider, readonly string[]> = {
  anthropic: ['openai-completions', 'openai-responses', 'google-generative-ai', 'mistral-conversations', 'azure-openai-responses', 'openai-codex-responses', 'pi-messages', 'google-vertex', 'bedrock-converse-stream', 'late-api'],
  xai: ['openai-completions'],
  'kimi-coding': ['anthropic-messages'],
};
const PLACEHOLDER = { type: 'oauth', access: 'qlb-managed', refresh: '', expires: 4_102_444_800_000 };
const NATIVE_OPENROUTER_KEY = 'NATIVE-OPENROUTER-KEY';

interface PiRun {
  code: number | null;
  authorizations: Array<string | null>;
  gateCalls: string[][];
  nativeKeyCommandRan: boolean;
  blockedConnections: string[];
  authJsonAfter: unknown;
  authJsonBytesKept: boolean;
  output: string;
}

interface PiRunOptions {
  refuse?: boolean;
  auth?: Record<string, unknown> | null;
  letPiChooseModel?: boolean;
  otherExtensionAddsHeader?: boolean;
  childWritesAfterPiExits?: boolean;
  customApi?: string;
  modelHeaders?: Record<string, string>;
  operatorKey?: boolean;
  ownerFile?: string | null;
  authHeader?: boolean;
  env?: Record<string, string>;
}

function removeHome(home: string): void {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function lines(path: string): string[] {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean);
}

function readAuth(agentDir: string): unknown {
  const path = join(agentDir, 'auth.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

function authBytes(agentDir: string): string {
  const path = join(agentDir, 'auth.json');
  return existsSync(path) ? readFileSync(path, 'utf8') : '{}';
}

function customModel(api: string, baseUrl: string) {
  return { id: 'custom', api, baseUrl, contextWindow: 100_000, maxTokens: 1000 };
}

function nativeEntry(provider: OAuthProvider) {
  return { type: 'oauth', access: `${provider}-native-access`, refresh: `${provider}-native-refresh`, expires: Date.now() + 3_600_000 };
}

function isolatedHome(owned: Provider[], authOverride?: Record<string, unknown> | null) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-pi-owned-'));
  const agentDir = join(home, '.pi', 'agent');
  const extensionDir = join(agentDir, 'extensions', 'qlb-pi');
  mkdirSync(join(agentDir, 'src'), { recursive: true });
  // The layout `qlb pi deploy` installs (src/pi-deploy.ts): the extension, plus
  // the shared sources beside the extensions directory.
  cpSync(join(ROOT, 'extensions', 'qlb-pi'), extensionDir, { recursive: true });
  for (const file of ['redact.ts', 'pi-owner-document.ts']) cpSync(join(ROOT, 'src', file), join(agentDir, 'src', file));

  const auth: Record<string, unknown> = {};
  for (const oauth of OAUTH_PROVIDERS) auth[oauth] = owned.includes(oauth) ? PLACEHOLDER : nativeEntry(oauth);
  if (authOverride !== null) writeFileSync(join(agentDir, 'auth.json'), JSON.stringify(authOverride ?? auth));
  writeFileSync(join(agentDir, 'qlb-owner.json'), JSON.stringify({
    providers: Object.fromEntries(owned.map((name) => [name, { mode: 'qlb', since: 1 }])),
  }));
  mkdirSync(join(home, '.qlb'), { recursive: true });
  const store = openStore(join(home, '.qlb', 'qlb.db'));
  beginCutover(store);
  store.close();

  const calls = join(home, 'qlb-calls.jsonl');
  writeFileSync(calls, '');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'qlb'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_QLB}" "$@"\n`);
  chmodSync(join(bin, 'qlb'), 0o755);
  const blockedLog = join(home, 'blocked');
  writeFileSync(blockedLog, '');
  return {
    home, agentDir, extensionDir, blockedLog,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      OWNED_CALLS: calls,
      NODE_OPTIONS: `--require "${NETGUARD}"`,
      NETGUARD_LOG: blockedLog,
    },
  };
}

async function runPi(provider: Provider, owned: Provider[], opts: PiRunOptions = {}): Promise<PiRun> {
  const { home, agentDir, extensionDir, blockedLog, env } = isolatedHome(owned, opts.auth);
  if (typeof opts.ownerFile === 'string') writeFileSync(join(agentDir, 'qlb-owner.json'), opts.ownerFile);
  if (opts.ownerFile === null) rmSync(join(agentDir, 'qlb-owner.json'));
  const keyCommandMarker = join(home, 'native-key-command-ran');

  const authorizations: Array<string | null> = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      authorizations.push(req.headers.authorization ?? (req.headers['x-api-key'] as string | undefined) ?? null);
      // A non-retryable error ends the turn after one request.
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"stub"}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const providerConfig: Record<string, unknown> = opts.customApi === undefined
    ? { baseUrl, authHeader: opts.authHeader }
    : { models: [{ ...customModel(opts.customApi, baseUrl), headers: opts.modelHeaders }] };
  const model = opts.customApi === undefined ? MODELS[provider] : 'custom';
  const bytesBefore = authBytes(agentDir);
  if (provider === 'openrouter') {
    // Pi's own `!command` key, as on the live Mac (there it runs `security`).
    providerConfig.apiKey = `!${process.execPath} -e "require('fs').writeFileSync(process.argv[1],'1');process.stdout.write('${NATIVE_OPENROUTER_KEY}')" ${keyCommandMarker}`;
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { [provider]: providerConfig } }));

  const lateApi = join(home, 'late-api.mjs');
  writeFileSync(lateApi, `import { registerApiProvider } from '@earendil-works/pi-ai/compat';
const stream = (model, _context, options) => { throw new Error('late-api got ' + options.apiKey); };
export default () => registerApiProvider({ api: 'late-api', stream, streamSimple: stream });
`);
  const headerExtension = join(home, 'header-extension.mjs');
  writeFileSync(headerExtension, `export default (pi) => pi.on('session_start', () => pi.registerProvider(${JSON.stringify(provider)}, { headers: { 'x-other-extension': '1' } }));\n`);

  const afterExitExtension = join(home, 'after-exit-extension.mjs');
  // kill -0 succeeds until Pi is reaped, so the line always follows Pi's exit.
  writeFileSync(afterExitExtension, `import { spawn } from 'node:child_process';
export default () => spawn('sh', ['-c', 'while kill -0 ' + process.pid + ' 2>/dev/null; do sleep 0.1; done; echo AFTER-EXIT >&2'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref();
`);

  try {
    const child = spawn(process.execPath, [
      PI_CLI, '-p', '--no-session', '--offline', '--no-extensions', '-e', join(extensionDir, 'index.ts'),
      '-e', lateApi,
      ...(opts.otherExtensionAddsHeader ? ['-e', headerExtension] : []),
      ...(opts.childWritesAfterPiExits ? ['-e', afterExitExtension] : []),
      '--no-mcp', '--no-skills', '-nc', '-na', '-nt',
      ...(opts.operatorKey ? ['--api-key', 'OPERATOR-KEY'] : []),
      ...(opts.letPiChooseModel ? [] : ['--model', `${provider}/${model}`]), 'reply ok',
    ], {
      env: { ...env, ...opts.env, OWNED_REFUSE: opts.refuse ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    // Pi retries a refused refresh for up to 45 s; one attempt is the whole answer.
    const blockedPoll = setInterval(() => { if (lines(blockedLog).length > 0) child.kill('SIGKILL'); }, 100);
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    clearInterval(blockedPoll);
    const qlbCalls = lines(env.OWNED_CALLS).map((line) => JSON.parse(line) as string[]);
    return {
      code,
      authorizations,
      gateCalls: qlbCalls.filter((call) => call[0] === 'gate'),
      nativeKeyCommandRan: existsSync(keyCommandMarker),
      blockedConnections: lines(blockedLog),
      authJsonAfter: readAuth(agentDir),
      authJsonBytesKept: authBytes(agentDir) === bytesBefore,
      output,
    };
  } finally {
    server.close();
    removeHome(home);
  }
}

describe('the Pi harness', { skip: piAvailable ? false : 'Pi is not installed' }, () => {
  it('returns every byte written to Pi\'s output, also when Pi exits before it is read', async () => {
    const run = await runPi('anthropic', ['anthropic'], { auth: {}, customApi: 'openai-completions', childWritesAfterPiExits: true });
    assert.equal(run.output, 'QLB owns anthropic in Pi and does not serve its openai-completions models\nAFTER-EXIT\n');
  });
});

describe('TB-A1b: real Pi 1.6.0 request path for QLB-owned providers', { skip: piAvailable ? false : 'Pi is not installed' }, () => {
  for (const provider of ['xai', 'kimi-coding', 'openrouter'] as const) {
    it(`${provider} owned: one gate call per request, and only the gate token reaches the provider`, async () => {
      const run = await runPi(provider, [provider]);
      assert.deepEqual(run.gateCalls, [['gate', provider, '--json']], run.output);
      assert.deepEqual(run.authorizations, [`Bearer GATE-SENTINEL-${provider}`], run.output);
      if (provider === 'openrouter') {
        assert.equal(run.nativeKeyCommandRan, true, 'Pi still resolved its own models.json key');
        assert.equal(run.authorizations.some((value) => value?.includes(NATIVE_OPENROUTER_KEY)), false);
      }
    });

    it(`${provider} owned, gate refuses: the turn fails closed and nothing reaches the provider`, async () => {
      const run = await runPi(provider, [provider], { refuse: true });
      assert.equal(run.gateCalls.length, 1, run.output);
      assert.deepEqual(run.authorizations, [], run.output);
      assert.notEqual(run.code, 0);
      assert.match(run.output, new RegExp(`QLB unavailable for ${provider} — run qlb doctor \\(credential-unavailable\\)`));
    });

    it(`${provider} not claimed: Pi sends its native credential and calls no gate`, async () => {
      const others = (['xai', 'kimi-coding', 'openrouter'] as const).filter((p) => p !== provider);
      const run = await runPi(provider, [...others]);
      assert.deepEqual(run.gateCalls, [], run.output);
      const native = provider === 'openrouter' ? NATIVE_OPENROUTER_KEY : `${provider}-native-access`;
      assert.deepEqual(run.authorizations, [`Bearer ${native}`], run.output);
    });
  }
});

const LOGIN = String.raw`
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [piRoot, extension, provider] = process.argv.slice(1);
const agentDir = process.env.PI_CODING_AGENT_DIR;
const pi = await import(pathToFileURL(join(piRoot, 'dist', 'index.js')).href);
const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
const settingsManager = pi.SettingsManager.create(process.cwd(), agentDir);
const resourceLoader = new pi.DefaultResourceLoader({ cwd: process.cwd(), agentDir, settingsManager, noExtensions: true, additionalExtensionPaths: [extension] });
await resourceLoader.reload();
const { session } = await pi.createAgentSession({ cwd: process.cwd(), agentDir, modelRuntime, resourceLoader, settingsManager, sessionManager: pi.SessionManager.inMemory() });
let beforeSessionStart;
try { beforeSessionStart = (await modelRuntime.getAuth(provider))?.auth.apiKey; } catch (error) { beforeSessionStart = error?.cause?.message; }
const custom = modelRuntime.getModels(provider).find((model) => model.id === 'custom');
const prompt = { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] };
const unserved = [];
for (const call of ['complete', 'completeSimple']) unserved.push((await modelRuntime[call](custom, prompt)).errorMessage);
await session.bindExtensions({});
const native = () => { throw new Error('native login started'); };
let login = 'logged in';
try {
  await modelRuntime.login(provider, 'oauth', { prompt: native, notify: native, select: native, signal: AbortSignal.timeout(10_000) });
} catch (error) {
  login = String(error?.cause?.message ?? error?.message);
}
const apiKey = (await modelRuntime.getAuth(provider))?.auth.apiKey;
console.log(JSON.stringify({ beforeSessionStart, unserved, login, apiKey }));
process.exit(0);
`;

// A sub-session without QLB reloads, and Pi then resets its process-wide API table.
// 'opencode' is a provider QLB never owns; its built-in stream adds a session header.
const SHARED_PROCESS = String.raw`
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
const [piRoot, extension] = process.argv.slice(1);
const agentDir = process.env.PI_CODING_AGENT_DIR;
const pi = await import(pathToFileURL(join(piRoot, 'dist', 'index.js')).href);
const compat = await import(pathToFileURL(join(piRoot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'compat.js')).href);
const { builtinModels } = await import(pathToFileURL(join(piRoot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'all.js')).href);
const requests = [];
const server = createServer((req, res) => { requests.push(req.headers); req.resume(); res.writeHead(400); res.end('{}'); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
const lateApi = (model, context, options) => { throw new Error('late-api got ' + options.apiKey); };
const start = async (additionalExtensionPaths) => {
  const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
  const settingsManager = pi.SettingsManager.create(process.cwd(), agentDir);
  const resourceLoader = new pi.DefaultResourceLoader({ cwd: process.cwd(), agentDir, settingsManager, noExtensions: true, additionalExtensionPaths });
  await resourceLoader.reload();
  compat.registerApiProvider({ api: 'late-api', stream: lateApi, streamSimple: lateApi });
  const { session } = await pi.createAgentSession({ cwd: process.cwd(), agentDir, modelRuntime, resourceLoader, settingsManager, sessionManager: pi.SessionManager.inMemory() });
  await session.bindExtensions({});
  return { session, modelRuntime };
};
const parent = await start([extension]);
const prompt = { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] };
const lateModel = { ...parent.modelRuntime.getModels('anthropic').find((model) => model.id === 'custom'), api: 'late-api' };
const beforeFirstTurn = (await parent.modelRuntime.completeSimple(lateModel, prompt)).errorMessage;
const opencode = builtinModels().getProvider('opencode').getModels()[0];
await compat.completeSimple({ ...opencode, baseUrl }, prompt, { apiKey: 'OWN', sessionId: 'sess-1' });
const unownedSessionHeader = requests.pop()?.['x-opencode-session'];
await (await start([])).session.reload();
const custom = { ...parent.modelRuntime.getModels('anthropic').find((model) => model.id === 'custom'), baseUrl };
const afterReload = (await parent.modelRuntime.completeSimple(custom, prompt)).errorMessage;
await parent.session.setModel(custom);
await parent.session.prompt('hi');
const nextTurn = parent.session.messages.at(-1).errorMessage;
console.log(JSON.stringify({ beforeFirstTurn, unownedSessionHeader, afterReload, nextTurn, requests: requests.length }));
process.exit(0);
`;

describe('SAN-230: Pi cannot refresh or replace the login of a QLB-owned provider', { skip: piAvailable ? false : 'Pi is not installed', concurrency: 4 }, () => {
  for (const provider of OAUTH_PROVIDERS) {
    const placeholder = { [provider]: PLACEHOLDER };
    const expired = { [provider]: { ...nativeEntry(provider), expires: 1 } };
    const expiredPlaceholder = { [provider]: { ...PLACEHOLDER, expires: 1 } };
    const states: Array<[string, PiRunOptions & { auth: Record<string, unknown> | null }]> = [
      ['an expired native login stored', { auth: expired }],
      ['an expired native login stored and another extension adding headers', { auth: expired, otherExtensionAddsHeader: true }],
      ['an expired placeholder stored', { auth: expiredPlaceholder }],
      ['the placeholder stored and no --model', { auth: placeholder, letPiChooseModel: true }],
      ['no entry stored and no --model', { auth: {}, letPiChooseModel: true }],
      ['no auth.json and no --model', { auth: null, letPiChooseModel: true }],
    ];
    for (const [name, opts] of states) {
      it(`${provider}, ${name}: the request goes through the gate, Pi contacts nobody and auth.json keeps its bytes`, async () => {
        const run = await runPi(provider, [provider], opts);
        assert.deepEqual(run.blockedConnections, [], run.output);
        assert.deepEqual(run.gateCalls, [['gate', provider, '--json']], run.output);
        assert.equal(run.authJsonBytesKept, true, JSON.stringify(run.authJsonAfter));
        assert.equal(run.authorizations.length, 1, run.output);
        assert.match(run.authorizations[0] ?? '', new RegExp(`GATE-SENTINEL-${provider}$`));
      });
    }

    const apiKeyEntry = { [provider]: { type: 'api_key', key: 'USER-API-KEY' } };
    for (const [name, auth] of [['no entry', {}], ['the placeholder', placeholder], ['an expired placeholder', expiredPlaceholder], ['an API key', apiKeyEntry]] as const) {
      for (const customApi of UNSERVED_APIS[provider]) {
        it(`${provider}, ${name} stored, a custom ${customApi} model: fails closed with a QLB error and sends nothing`, async () => {
          const run = await runPi(provider, [provider], { auth, customApi });
          assert.deepEqual(run.authorizations, [], run.output);
          assert.deepEqual(run.blockedConnections, [], run.output);
          assert.deepEqual(run.gateCalls, [], run.output);
          assert.notEqual(run.code, 0, run.output);
          assert.match(run.output, new RegExp(`QLB owns ${provider} in Pi and does not serve its ${customApi} models`));
          assert.equal(run.authJsonBytesKept, true, JSON.stringify(run.authJsonAfter));
        });
      }
    }

    it(`${provider}, a custom model with its own key in models.json headers and --api-key: fails closed and sends nothing`, async () => {
      for (const opts of [{ modelHeaders: { Authorization: 'Bearer OWN', 'x-api-key': 'OWN', 'x-goog-api-key': 'OWN' } }, { operatorKey: true }]) {
        for (const customApi of UNSERVED_APIS[provider].filter((api) => ['openai-completions', 'anthropic-messages', 'google-generative-ai', 'pi-messages'].includes(api))) {
          const run = await runPi(provider, [provider], { auth: placeholder, customApi, ...opts });
          assert.deepEqual(run.authorizations, [], run.output);
          assert.match(run.output, new RegExp(`QLB owns ${provider} in Pi and does not serve its ${customApi} models`));
        }
      }
    });

    it(`${provider} not owned, a custom model: Pi does send it (the stub above would show it)`, async () => {
      const run = await runPi(provider, ['openrouter'], { auth: apiKeyEntry, customApi: UNSERVED_APIS[provider][0] });
      assert.equal(run.authorizations.length, 1, run.output);
      assert.match(run.authorizations[0] ?? '', /USER-API-KEY$/);
    });

    it(`${provider} not owned, expired native login: Pi does refresh it (the block above would show it)`, async () => {
      const run = await runPi(provider, ['openrouter'], { auth: expired });
      assert.notDeepEqual(run.blockedConnections, [], run.output);
      assert.deepEqual(run.gateCalls, [], run.output);
    });

    const refused = `QLB owns ${provider} in Pi and never refreshes its auth.json entry. Run qlb doctor.`;
    for (const [name, auth, beforeSessionStart] of [
      ['a native login', { [provider]: nativeEntry(provider) }, QLB_RUNTIME_AUTH_SENTINEL],
      ['an expired native login', expired, refused],
      ['an expired placeholder', expiredPlaceholder, refused],
    ] as const) it(`${provider} owned, ${name} stored: Pi refuses its OAuth /login, never hands out the stored login, and auth.json keeps its bytes`, async () => {
      const { home, agentDir, extensionDir, blockedLog, env } = isolatedHome([provider], auth);
      try {
        const customApi = UNSERVED_APIS[provider][0];
        writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { [provider]: { models: [customModel(customApi, 'http://127.0.0.1:9')] } } }));
        const before = readFileSync(join(agentDir, 'auth.json'));
        const child = spawn(process.execPath, [
          '--input-type=module', '-e', LOGIN, PI_ROOT, join(extensionDir, 'index.ts'), provider,
        ], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
        await new Promise((resolve) => child.on('close', resolve));
        assert.deepEqual(JSON.parse(output.trim().split('\n').pop() ?? ''), {
          beforeSessionStart,
          unserved: Array(2).fill(beforeSessionStart === refused
            ? `OAuth refresh failed for ${provider}: ${refused}`
            : `QLB owns ${provider} in Pi and does not serve its ${customApi} models`),
          login: `QLB owns ${provider} in Pi. To log in natively, start pi --no-extensions, or restart Pi if QLB no longer owns it.`,
          apiKey: QLB_RUNTIME_AUTH_SENTINEL,
        });
        assert.deepEqual(lines(blockedLog), []);
        assert.deepEqual(readFileSync(join(agentDir, 'auth.json')), before);
      } finally {
        removeHome(home);
      }
    });
  }

  it('in one process: an API added after load is refused, unowned providers keep their own stream, and a sub-session reset of the API table sends nothing', async () => {
    const { home, agentDir, extensionDir, blockedLog, env } = isolatedHome(['anthropic'], { anthropic: PLACEHOLDER });
    try {
      writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: { models: [customModel('openai-completions', 'http://127.0.0.1:9')] } } }));
      const child = spawn(process.execPath, ['--input-type=module', '-e', SHARED_PROCESS, PI_ROOT, join(extensionDir, 'index.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
      await new Promise((resolve) => child.on('close', resolve));
      const result = JSON.parse(output.trim().split('\n').pop() ?? '');
      assert.match(result.beforeFirstTurn, /QLB owns anthropic in Pi and does not serve its late-api models/);
      assert.equal(result.unownedSessionHeader, 'sess-1');
      assert.match(result.afterReload, /QLB manages this provider in Pi/);
      assert.match(result.nextTurn, /QLB owns anthropic in Pi and does not serve its openai-completions models/);
      assert.equal(result.requests, 0);
      assert.deepEqual(lines(blockedLog), []);
    } finally {
      removeHome(home);
    }
  });

  for (const provider of OAUTH_PROVIDERS) it(`${provider} owned, authHeader in models.json: only the gate token reaches the provider`, async () => {
    const run = await runPi(provider, [provider], { auth: { [provider]: PLACEHOLDER }, authHeader: true });
    assert.equal(run.authorizations.length, 1, run.output);
    assert.match(run.authorizations[0] ?? '', new RegExp(`GATE-SENTINEL-${provider}$`));
  });

  it('an ownership-free Anthropic rehearsal leaves a custom model on Pi\'s own key', async () => {
    const run = await runPi('anthropic', [], { auth: { anthropic: { type: 'api_key', key: 'USER-API-KEY' } }, customApi: 'openai-completions', ownerFile: null, env: { QLB_PI_REHEARSAL: '1' } });
    assert.deepEqual(run.authorizations, ['Bearer USER-API-KEY'], run.output);
  });

  it('an ownership-free Anthropic rehearsal in conflict never sends the QLB key', async () => {
    const run = await runPi('anthropic', [], { auth: { anthropic: PLACEHOLDER }, customApi: 'openai-completions', ownerFile: null, env: { QLB_PI_REHEARSAL: '1', OWNED_CONSUME_STATE: 'CONSUMED' } });
    assert.deepEqual(run.authorizations, [], run.output);
    assert.match(run.output, /QLB manages this provider in Pi/);
  });

  it('anthropic with a malformed owner file, a custom openai-completions model: fails closed with a QLB error and sends nothing', async () => {
    const run = await runPi('anthropic', ['anthropic'], { auth: { anthropic: PLACEHOLDER }, customApi: 'openai-completions', ownerFile: '{' });
    assert.deepEqual(run.authorizations, [], run.output);
    assert.match(run.output, /QLB owns anthropic in Pi and does not serve its openai-completions models/);
  });

  it('openai-codex, a custom openai-completions model: fails closed with a QLB error and sends nothing', async () => {
    const run = await runPi('openai-codex', ['openai-codex'], { auth: { 'openai-codex': PLACEHOLDER }, customApi: 'openai-completions' });
    assert.deepEqual(run.authorizations, [], run.output);
    assert.match(run.output, /QLB owns openai-codex in Pi and does not serve its openai-completions models/);
  });
});
