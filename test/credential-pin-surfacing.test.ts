import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { MacosKeychainBackend, markFakeExecutor, type ExecFileSyncFn } from '../src/credential-backends';
import { CredentialPinRefused } from '../src/credential-pin';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { runPiGate } from '../src/pi-gate';
import { defaultPiMigratePaths, migratePiSingleProvider, rollbackPiSingleProvider } from '../src/pi-migrate';
import { openStore } from '../src/store';
import { resolve as resolveKimi } from '../src/token/kimi-coding';
import { resolve as resolveOpenRouter } from '../src/token/openrouter';
import { resolve as resolveXai } from '../src/token/xai';

const CODE = 'credential-backend-unpinned';

function refusal(): CredentialPinRefused {
  return new CredentialPinRefused(CODE, 'the fixture store holds no credential pin');
}

/** A Linux file store whose pin check refuses every call, as `PinCheckedLinuxBackend` does on an unpinned host. */
function refusingKeychain(): KeychainBackend {
  const refuse = (): never => { throw refusal(); };
  return {
    kind: 'linux-file',
    getSync: refuse, setSync: refuse, deleteSync: refuse,
    get: async () => refuse(), set: async () => refuse(), delete: async () => refuse(),
  } as unknown as KeychainBackend;
}

const DARWIN_FAILURES = {
  'item not found': 44,
  'interaction not allowed': 1,
} as const;

/** The macOS backend with `security` failing as it does for a missing item (44) or a denial (1). */
function darwinKeychain(status: number): MacosKeychainBackend {
  return new MacosKeychainBackend({
    execFileSync: markFakeExecutor((() => {
      throw Object.assign(new Error(status === 44
        ? 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.'
        : 'security: User interaction is not allowed.'), { status });
    }) as ExecFileSyncFn),
  });
}

function assertPinRefusal(error: unknown): true {
  assert.ok(error instanceof CredentialPinRefused, String(error));
  assert.equal(error.code, CODE);
  assert.equal(error.exitCode, 3);
  return true;
}

const RESOLVERS = { xai: resolveXai, 'kimi-coding': resolveKimi, openrouter: resolveOpenRouter } as const;

describe('a credential pin refusal is never read as an unavailable credential', () => {
  for (const [provider, resolve] of Object.entries(RESOLVERS)) {
    it(`${provider} token resolver surfaces the refusal with its code`, () => {
      assert.throws(() => resolve({ keychain: refusingKeychain() }), assertPinRefusal);
    });

    it(`${provider} token resolver keeps credential unavailable for every macOS failure`, () => {
      for (const [failure, status] of Object.entries(DARWIN_FAILURES)) {
        assert.throws(() => resolve({ keychain: darwinKeychain(status) }), /^Error: credential unavailable$/, failure);
      }
    });
  }

  function gateDb(): string {
    const path = join(mkdtempSync(join(tmpdir(), 'qlb-pin-gate-')), 'qlb.db');
    const store = openStore(path);
    beginCutover(store);
    store.close();
    return path;
  }

  async function gate(keychain: KeychainBackend): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runPiGate('xai', {
      dbPath: gateDb(),
      env: {},
      deliver: (value) => stdout.push(value),
      stderr: (line) => stderr.push(line),
      guard: () => true,
      admitted: () => ({ ok: true }),
      prerequisites: () => undefined,
      cswapProcesses: () => [],
      provider: { read: () => resolveXai({ keychain }) },
    });
    return { code, stdout, stderr };
  }

  it('qlb gate exits 3 with the refusal code as its bare stderr line', async () => {
    assert.deepEqual(await gate(refusingKeychain()), { code: 3, stdout: [], stderr: [CODE] });
  });

  it('qlb gate keeps credential-unavailable and exit 1 for every macOS failure', async () => {
    for (const status of Object.values(DARWIN_FAILURES)) {
      assert.deepEqual(await gate(darwinKeychain(status)), { code: 1, stdout: [], stderr: ['credential-unavailable'] });
    }
  });

  it('qlb pi rollback refuses before any write instead of restoring the baseline over a refused managed read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-pin-rollback-'));
    const paths = defaultPiMigratePaths(dir);
    const store = openStore(join(dir, 'qlb.db'));
    try {
      const native = { type: 'oauth', access: 'access-native', refresh: 'refresh-native', expires: Date.now() + 60_000 };
      mkdirSync(join(dir, '.pi', 'agent'), { recursive: true, mode: 0o700 });
      writeFileSync(paths.authJsonPath, JSON.stringify({ xai: native }), { mode: 0o600 });
      const keychain = new MockKeychain();
      migratePiSingleProvider('xai', paths, { keychain, store });
      assert.ok(keychain.getSync(qlbKeychainService('xai', 'default'), QLB_KEYCHAIN_ACCOUNT));
      const before = snapshot(dir);
      assert.throws(() => rollbackPiSingleProvider('xai', paths, { keychain: refusingKeychain(), store }), assertPinRefusal);
      assert.deepEqual(snapshot(dir), before, 'no file under the Pi agent or QLB directories changed');
    } finally {
      store.close();
    }
  });
});

/** Every regular file below `dir` except SQLite sidecars, by contents. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !/\.db(-shm|-wal)?$/.test(entry.name) && !entry.name.endsWith('.lock'))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(dir, path), readFileSync(path).toString('hex')];
    })
    .sort(([a], [b]) => a.localeCompare(b)));
}

// --- every credential catch in src/ surfaces a pin refusal -----------------------------------------------------------

// `loadCswapLineages` is a command dependency whose production loader reads the Keychain (`readCswapInventoryLineages`).
const CREDENTIAL_CALL = /(\b(getSync|setSync|deleteSync|readNativeOpenRouterKey|readLiveClaudeCredentials|loadCswapLineages)\s*\(|(eychain|ackend)\s*\.\s*(get|set|delete)\s*\()/;

// TypeScript 7 exposes only its token scanner (see test/consume-closure.test.ts).
const tsAst = require('typescript/unstable/ast') as {
  createScanner: (skipTrivia: boolean, languageVariant: number, text: string) => {
    scan(): number;
    getTokenStart(): number;
    getTokenEnd(): number;
    reScanTemplateToken(isTaggedTemplate: boolean): number;
    reScanSlashToken(): number;
  };
  SyntaxKind: Record<string, number>;
};
const KIND = tsAst.SyntaxKind;
const EXPRESSION_END = new Set([
  'Identifier', 'NumericLiteral', 'StringLiteral', 'NoSubstitutionTemplateLiteral', 'TemplateTail', 'RegularExpressionLiteral',
  'CloseParenToken', 'CloseBracketToken', 'CloseBraceToken', 'ThisKeyword', 'SuperKeyword', 'TrueKeyword', 'FalseKeyword', 'NullKeyword',
].map((name) => KIND[name]!));
const LITERAL = new Set(['StringLiteral', 'NoSubstitutionTemplateLiteral', 'RegularExpressionLiteral'].map((name) => KIND[name]!));

/**
 * `source` with comments, strings, template text and regular expressions blanked by the TypeScript scanner, so a
 * brace or quote inside them never counts. A template's `${…}` code is kept. Lines are kept.
 */
function blankNonCode(source: string): string {
  const scanner = tsAst.createScanner(true, 0, source);
  const out = source.replace(/[^\n]/g, ' ').split('');
  const open: Array<'brace' | 'template'> = [];
  let previous = KIND.Unknown;
  for (let token = scanner.scan(); token !== KIND.EndOfFile; previous = token, token = scanner.scan()) {
    if ((token === KIND.SlashToken || token === KIND.SlashEqualsToken) && !EXPRESSION_END.has(previous)) token = scanner.reScanSlashToken();
    if (token === KIND.CloseBraceToken && open.at(-1) === 'template') {
      open.pop();
      token = scanner.reScanTemplateToken(false);
      if (token === KIND.TemplateMiddle) open.push('template');
      continue;
    }
    if (token === KIND.TemplateHead) { open.push('template'); continue; }
    if (LITERAL.has(token)) continue;
    if (token === KIND.OpenBraceToken) open.push('brace');
    else if (token === KIND.CloseBraceToken) open.pop();
    for (let k = scanner.getTokenStart(); k < scanner.getTokenEnd(); k += 1) out[k] = source[k]!;
  }
  return out.join('');
}

function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * The `catch` clauses after a `try` block that makes a credential call and that may read a pin refusal as something
 * else. A clause passes when it calls `rethrowPinRefusal`, rethrows its error as its last statement or after a
 * not-found test, or says in a comment why a pin refusal is left to the next credential call.
 */
function unsurfacedCatches(source: string): number[] {
  const text = blankNonCode(source);
  const lines: number[] = [];
  for (const match of text.matchAll(/\btry\s*\{/g)) {
    const open = match.index + match[0].length - 1;
    const close = blockEnd(text, open);
    const clause = /^\s*catch\s*(?:\(\s*([A-Za-z_$][\w$]*)[^)]*\))?\s*\{/.exec(text.slice(close + 1));
    if (close < 0 || clause === null || !CREDENTIAL_CALL.test(text.slice(open, close))) continue;
    const bodyOpen = close + clause[0].length;
    const bodyClose = blockEnd(text, bodyOpen);
    const body = text.slice(bodyOpen + 1, bodyClose);
    const name = clause[1];
    const surfaced = /\brethrowPinRefusal\s*\(/.test(body)
      || (name !== undefined && new RegExp(`\\bthrow\\s+${name}\\s*;?\\s*$`).test(body))
      || (name !== undefined && new RegExp(`\\bthrow\\s+${name}\\b`).test(body)
        && new RegExp(`\\b(isCredentialNotFound|missingItem)\\s*\\(\\s*${name}\\s*\\)`).test(body))
      || /\bpin refusal\b/i.test(source.slice(bodyOpen + 1, bodyClose));
    if (!surfaced) lines.push(source.slice(0, close + 1).split('\n').length);
  }
  return lines;
}

describe('the credential catch scan', () => {
  it('flags a catch that reads a credential error as absent, and passes the surfacing forms', () => {
    assert.deepEqual(unsurfacedCatches('try { k.getSync(s, a); } catch { return null; }'), [1]);
    assert.deepEqual(unsurfacedCatches('try {\n await keychain.get(s, a);\n} catch (e) { if (!isCredentialNotFound(e)) return 1; }'), [3]);
    assert.deepEqual(unsurfacedCatches('try { k.getSync(s, a); } catch (e) { rethrowPinRefusal(e); return null; }'), []);
    assert.deepEqual(unsurfacedCatches('try { k.getSync(s, a); } catch (e) { if (!isCredentialNotFound(e)) throw e; }'), []);
    assert.deepEqual(unsurfacedCatches('try { k.getSync(s, a); } catch (e) { cleanup(); throw e; }'), []);
    assert.deepEqual(unsurfacedCatches('try { k.getSync(s, a); } catch {\n // A pin refusal recurs at the next call.\n}'), []);
    assert.deepEqual(unsurfacedCatches('try { parse("{"); } catch { return null; }'), []);
    // A loader the command receives as a dependency reads the Keychain behind its name (SAN-405).
    assert.deepEqual(unsurfacedCatches('try { deps.loadCswapLineages(p); } catch { return 1; }'), [1]);
    // A quote in a regular expression or a brace in template text must not hide the code after it.
    assert.deepEqual(unsurfacedCatches('const QUOTE = /["\\\\]/;\nfunction f() {\n  try { k.getSync(s, a); } catch { return null; }\n}'), [3]);
    assert.deepEqual(unsurfacedCatches('const t = `}{"${x ? `{` : y}`;\ntry { backend.set(s, a, v); } catch {\n  return { location: "file" };\n}'), [2]);
  });

  it('finds no credential catch in src/ that reads a pin refusal as anything else', () => {
    const src = join(__dirname, '..', '..', 'src');
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        // The backends raise the refusal; their own catches only wrap item errors after the pin check.
        if (!name.endsWith('.ts') || name === 'credential-backends.ts') continue;
        for (const line of unsurfacedCatches(readFileSync(path, 'utf8'))) found.push(`${relative(src, path)}:${line}`);
      }
    };
    walk(src);
    assert.deepEqual(found, []);
  });
});
