import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const LINE_COMMENT = /\/\/[^\n]*/y;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//y;
const QUOTED = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/y;
const REGEX_LITERAL = /\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const TEMPLATE_TEXT = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*/y;
const REGEX_MAY_FOLLOW = /(?:^|[(,=:[!&|?{};]|\breturn)\s*$/;

function stickyMatch(pattern: RegExp, source: string, index: number): string | null {
  pattern.lastIndex = index;
  return pattern.exec(source)?.[0] ?? null;
}

function blank(text: string): string {
  return text.replace(/[^\n]/g, ' ');
}

function maskNonCode(source: string): string {
  let out = '';
  let recent = '';
  let index = 0;
  let braces = 0;
  let inTemplate = false;
  const templateBraces: number[] = [];
  while (index < source.length) {
    if (inTemplate) {
      const text = stickyMatch(TEMPLATE_TEXT, source, index) ?? '';
      out += blank(text);
      index += text.length;
      if (source.startsWith('${', index)) {
        templateBraces.push(braces);
        braces = 0;
        out += '${';
        recent = '{';
        index += 2;
      } else {
        out += source.slice(index, index + 1);
        recent = "'";
        index += 1;
      }
      inTemplate = false;
      continue;
    }
    const comment = stickyMatch(LINE_COMMENT, source, index) ?? stickyMatch(BLOCK_COMMENT, source, index);
    const quoted = comment === null ? stickyMatch(QUOTED, source, index) : null;
    const regex = comment === null && quoted === null && REGEX_MAY_FOLLOW.test(recent) ? stickyMatch(REGEX_LITERAL, source, index) : null;
    const skipped = comment ?? quoted ?? regex;
    if (skipped !== null) {
      out += quoted !== null && /^.\w+.$/.test(quoted) ? quoted : blank(skipped);
      index += skipped.length;
      if (comment === null) recent = `${recent}'`.slice(-16);
      continue;
    }
    const char = source.charAt(index);
    index += 1;
    out += char;
    recent = (recent + char).slice(-16);
    if (char === '`') inTemplate = true;
    else if (char === '{') braces += 1;
    else if (char === '}' && braces === 0 && templateBraces.length > 0) {
      braces = templateBraces.pop() ?? 0;
      inTemplate = true;
    } else if (char === '}') braces -= 1;
  }
  return out;
}

function callArguments(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1;
    if (source[index] === ')' && --depth === 0) return source.slice(open, index + 1);
  }
  return source.slice(open);
}

const FETCH_REFERENCE = /(?<!['"])\bfetch(Fn)?\b(?!['"])|\[\s*(['"])fetch\2\s*\]/g;
const CALLED = /^(?:\s+as\s+[\w.]+)*(?:\s*\))*\s*\(/;
const TYPE_POSITION = /\btypeof\s*$/;
const DECLARED = /^\s*\??:/;
const HANDED_TO_HELPER = /\b(?:fetchWithinOrigin|sendClaudeRequest)\(\s*(?:[\w.]+\s*\?\?\s*)?$/;
const BOUND_AS_FETCH_FN = /\bfetchFn\s*=\s*(?:[\w.]+\s*\?\?\s*)?\(?$/;

function followsRedirects(code: string, start: number, end: number, injected: boolean): boolean {
  const before = code.slice(Math.max(0, start - 120), start);
  const after = code.slice(end, end + 200);
  const call = CALLED.exec(after);
  if (call !== null) return !/redirect\s*:\s*'manual'/.test(callArguments(code, end + call[0].length - 1));
  if (injected || TYPE_POSITION.test(before) || DECLARED.test(after)) return false;
  return !HANDED_TO_HELPER.test(before) && !BOUND_AS_FETCH_FN.test(before);
}

interface Scanner {
  setText(text: string): void;
  scan(): number;
  reScanSlashToken(): number;
  reScanTemplateToken(isTaggedTemplate: boolean): number;
  getTokenText(): string;
  getTokenValue(): string;
  getTokenStart(): number;
  getTokenEnd(): number;
}

// TypeScript 7 has no in-process parser; its scanner is the in-tree compiler API.
const ts = require('typescript/unstable/ast') as { createScanner(skipTrivia: boolean): Scanner; SyntaxKind: Record<string, number> };
const K = ts.SyntaxKind;

interface Token {
  kind: number;
  text: string;
  value: string;
  start: number;
  end: number;
}

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const OPENERS = new Map([[K.OpenParenToken, K.CloseParenToken], [K.OpenBracketToken, K.CloseBracketToken], [K.OpenBraceToken, K.CloseBraceToken]]);
const CLOSERS = new Map([...OPENERS].map(([open, close]) => [close, open]));
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window']);
const DECLARING = new Set(['const', 'let', 'var', 'function', 'class']);
const SYMBOL_KEY = Symbol('symbol key');
const ALLOW_TRAILING = /\/\/ redirect-guard: allow \S/;
const ALLOW_LINE = /^\s*\/\/ redirect-guard: allow \S/;

type Key = string | typeof SYMBOL_KEY | undefined;

function regexMayFollow(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind >= K.FirstPunctuation && prev.kind <= K.LastPunctuation) return !CLOSERS.has(prev.kind);
  return REGEX_AFTER_WORD.has(prev.text);
}

function tokenize(source: string): Token[] {
  const scanner = ts.createScanner(true);
  scanner.setText(source);
  const tokens: Token[] = [];
  const templateBraces: number[] = [];
  let braces = 0;
  for (let kind = scanner.scan(); kind !== K.EndOfFile; kind = scanner.scan()) {
    if ((kind === K.SlashToken || kind === K.SlashEqualsToken) && regexMayFollow(tokens.at(-1))) kind = scanner.reScanSlashToken();
    else if (kind === K.CloseBraceToken && braces === 0 && templateBraces.length > 0) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === K.TemplateTail) braces = templateBraces.pop() ?? 0;
    } else if (kind === K.TemplateHead) {
      templateBraces.push(braces);
      braces = 0;
    } else if (kind === K.OpenBraceToken) braces += 1;
    else if (kind === K.CloseBraceToken) braces -= 1;
    const text = kind === K.Identifier ? scanner.getTokenValue() : scanner.getTokenText();
    tokens.push({ kind, text, value: scanner.getTokenValue(), start: scanner.getTokenStart(), end: scanner.getTokenEnd() });
  }
  return tokens;
}

function matching(tokens: Token[], at: number): number {
  const step = OPENERS.has(tokens[at]?.kind ?? -1) ? 1 : -1;
  let depth = 0;
  for (let index = at; index >= 0 && index < tokens.length; index += step) {
    const kind = tokens[index]!.kind;
    if ((step === 1 ? OPENERS : CLOSERS).has(kind)) depth += 1;
    else if ((step === 1 ? CLOSERS : OPENERS).has(kind) && --depth === 0) return index;
  }
  return step === 1 ? tokens.length : -1;
}

/** The index of the first token in [from, to) that ends an expression at depth 0: a comma, semicolon or closer. */
function expressionEnd(tokens: Token[], from: number, to: number): number {
  for (let index = from; index < to; index = OPENERS.has(tokens[index]!.kind) ? matching(tokens, index) + 1 : index + 1) {
    const kind = tokens[index]!.kind;
    if (kind === K.CommaToken || kind === K.SemicolonToken || CLOSERS.has(kind)) return index;
  }
  return to;
}

/** Fold tokens [from, to) to the property key they name, or undefined when it is not a constant. */
function foldKey(tokens: Token[], from: number, to: number, consts: Map<string, Key>): Key {
  let index = from;
  const term = (): Key => {
    const token = tokens[index];
    if (token === undefined || index >= to) return undefined;
    index += 1;
    if (token.kind === K.StringLiteral || token.kind === K.NoSubstitutionTemplateLiteral || token.kind === K.NumericLiteral) return token.value;
    if (token.kind === K.OpenParenToken) {
      const value = sum();
      return tokens[index++]?.kind === K.CloseParenToken ? value : undefined;
    }
    if (token.text === 'Symbol') {
      if (tokens[index]?.kind === K.DotToken && tokens[index + 1]?.text === 'for') index += 2;
      if (tokens[index]?.kind !== K.OpenParenToken) return undefined;
      index = matching(tokens, index) + 1;
      return SYMBOL_KEY;
    }
    return token.kind === K.Identifier ? consts.get(token.text) : undefined;
  };
  const sum = (): Key => {
    let value = term();
    while (value !== undefined && index < to && tokens[index]!.kind === K.PlusToken) {
      index += 1;
      const right = term();
      value = typeof value === 'string' && typeof right === 'string' ? value + right : undefined;
    }
    return value;
  };
  const value = sum();
  return index === to ? value : undefined;
}

/** How often each name is declared: after a declaring keyword, as a typed or arrow parameter, or as a catch binding. */
function declarationCounts(tokens: Token[]): Map<string, number> {
  const counts = new Map<string, number>();
  const openers: number[] = [];
  tokens.forEach((token, index) => {
    if (OPENERS.has(token.kind)) openers.push(index);
    else if (CLOSERS.has(token.kind)) openers.pop();
    if (token.kind !== K.Identifier && !GLOBAL_OBJECTS.has(token.text)) return;
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    const listStart = prev?.kind === K.OpenParenToken || prev?.kind === K.CommaToken;
    const inParens = tokens[openers.at(-1) ?? -1]?.kind === K.OpenParenToken;
    const declared =
      DECLARING.has(prev?.text ?? '') ||
      (listStart && inParens && next?.kind === K.ColonToken) ||
      next?.kind === K.EqualsGreaterThanToken ||
      (prev?.kind === K.OpenParenToken && next?.kind === K.CloseParenToken && tokens[index + 2]?.kind === K.EqualsGreaterThanToken) ||
      (prev?.kind === K.OpenParenToken && tokens[index - 2]?.text === 'catch');
    if (declared) counts.set(token.text, (counts.get(token.text) ?? 0) + 1);
  });
  return counts;
}

/** Names declared once in the file, by `const NAME = <constant key>`. */
function constantKeys(tokens: Token[], declared: Map<string, number>): Map<string, Key> {
  const consts = new Map<string, Key>();
  tokens.forEach((token, index) => {
    const name = tokens[index + 1];
    if (token.text !== 'const' || name?.kind !== K.Identifier || tokens[index + 2]?.kind !== K.EqualsToken) return;
    consts.set(name.text, foldKey(tokens, index + 3, expressionEnd(tokens, index + 3, tokens.length), consts));
  });
  for (const name of consts.keys()) if (declared.get(name) !== 1) consts.delete(name);
  return consts;
}

function isMemberDot(token: Token | undefined): boolean {
  return token?.kind === K.DotToken || token?.kind === K.QuestionDotToken;
}

/** A `(` that groups an expression rather than starting a call's arguments. */
function isGroupingParen(tokens: Token[], open: number): boolean {
  if (tokens[open]?.kind !== K.OpenParenToken) return false;
  const callee = tokens[open - 1];
  if (callee === undefined) return true;
  if (callee.kind === K.Identifier || callee.kind === K.CloseParenToken || callee.kind === K.CloseBracketToken || callee.kind === K.GreaterThanToken) return false;
  return !(callee.kind >= K.FirstKeyword && callee.kind <= K.LastKeyword) || REGEX_AFTER_WORD.has(callee.text);
}

/** The token span of a global-object expression at `at`: `globalThis`, `globalThis.self`, `(globalThis as T)!`, an alias. */
function globalObjectAt(tokens: Token[], at: number, roots: Set<string>): { first: number; after: number } | undefined {
  if (!roots.has(tokens[at]!.text) || isMemberDot(tokens[at - 1])) return undefined;
  let first = at;
  let after = at + 1;
  for (;;) {
    if (isMemberDot(tokens[after]) && GLOBAL_OBJECTS.has(tokens[after + 1]?.text ?? '')) after += 2;
    else if (tokens[after]?.kind === K.ExclamationToken) after += 1;
    else if (isGroupingParen(tokens, first - 1) && [K.CloseParenToken, K.AsKeyword, K.SatisfiesKeyword].includes(tokens[after]?.kind ?? -1)) {
      after = matching(tokens, first - 1) + 1;
      first -= 1;
    } else return { first, after };
  }
}

/** The token an `=` assigns to, past any `: Type` annotation between them. */
function assignedTarget(tokens: Token[], equals: number): number {
  for (let index = equals - 1; index >= 0; index -= 1) {
    const token = tokens[index]!;
    if (CLOSERS.has(token.kind)) index = matching(tokens, index);
    else if (token.kind === K.ColonToken) return index - 1;
    else if (OPENERS.has(token.kind) || token.kind === K.SemicolonToken || token.kind === K.EqualsToken || DECLARING.has(token.text)) break;
  }
  return equals - 1;
}

function lineOf(source: string, offset: number): number {
  return source.slice(0, offset).split('\n').length;
}

function allowed(lines: string[], line: number): boolean {
  return ALLOW_TRAILING.test(lines[line - 1] ?? '') || ALLOW_LINE.test(lines[line - 2] ?? '');
}

/**
 * Lines that reach the global fetch by an escaped or computed name, destructuring, an alias of the global object or `Reflect.get`,
 * and lines that index a global object with a key that is not a constant.
 */
function globalFetchLines(source: string, code: string): number[] {
  const tokens = tokenize(source);
  const declared = declarationCounts(tokens);
  const consts = constantKeys(tokens, declared);
  const sourceLines = source.split('\n');
  const roots = new Set([...GLOBAL_OBJECTS].filter((name) => name === 'globalThis' || !declared.has(name)));
  const lines: number[] = [];
  let reporting = false;
  const judge = (key: Key, at: Token, reference?: { start: number; end: number }) => {
    const line = lineOf(source, at.start);
    if (!reporting) return;
    if (key === 'fetch' && (reference === undefined || followsRedirects(code, reference.start, reference.end, false))) lines.push(line);
    if (key === undefined && !allowed(sourceLines, line)) lines.push(line);
  };
  const checkPattern = (open: number, close: number): void => {
    for (let entry = open + 1; entry > 0 && entry < close; entry = expressionEnd(tokens, entry, close) + 1) {
      const key = tokens[entry]!;
      if (key.kind === K.DotDotDotToken) {
        judge(undefined, key);
        continue;
      }
      const keyEnd = key.kind === K.OpenBracketToken ? matching(tokens, entry) : entry;
      const name = key.kind === K.OpenBracketToken ? foldKey(tokens, entry + 1, keyEnd, consts) : key.kind === K.StringLiteral ? key.value : key.text;
      if (name === 'fetch' || name === undefined) judge(name, key);
      else if (typeof name === 'string' && GLOBAL_OBJECTS.has(name) && tokens[keyEnd + 1]?.kind === K.ColonToken) {
        const value = keyEnd + 2;
        if (tokens[value]?.kind === K.OpenBraceToken) checkPattern(value, matching(tokens, value));
        else if (tokens[value]?.kind === K.Identifier) roots.add(tokens[value]!.text);
      }
    }
  };
  const visit = (token: Token, at: number) => {
    if (token.kind === K.Identifier && token.text === 'fetch' && source.slice(token.start, token.end) !== 'fetch') judge('fetch', token, token);
    const object = globalObjectAt(tokens, at, roots);
    if (object === undefined) return;
    const { first, after } = object;
    const before = (offset: number) => tokens[first - offset];
    const bindsTheObject = !isMemberDot(tokens[after]) && tokens[after]?.kind !== K.OpenBracketToken && tokens[after]?.kind !== K.OpenParenToken;
    if (bindsTheObject && before(1)?.kind === K.EqualsToken) {
      const target = assignedTarget(tokens, first - 1);
      const binding = tokens[target];
      if (binding?.kind === K.Identifier && (['const', 'let', 'var'].includes(tokens[target - 1]?.text ?? '') || tokens[target - 1]?.kind === K.CommaToken)) roots.add(binding.text);
      if (binding?.kind === K.CloseBraceToken) checkPattern(matching(tokens, target), target);
    }
    const open = tokens[after]?.kind === K.QuestionDotToken ? after + 1 : after;
    if (tokens[open]?.kind === K.OpenBracketToken) {
      const close = matching(tokens, open);
      judge(foldKey(tokens, open + 1, close, consts), token, { start: tokens[first]!.start, end: tokens[close]?.end ?? source.length });
    }
    if (before(1)?.kind === K.OpenParenToken && before(2)?.text === 'get' && isMemberDot(before(3)) && before(4)?.text === 'Reflect') {
      const close = matching(tokens, first - 1);
      const comma = expressionEnd(tokens, after, close);
      if (tokens[comma]?.kind === K.CommaToken) {
        judge(foldKey(tokens, comma + 1, expressionEnd(tokens, comma + 1, close), consts), token, { start: before(4)!.start, end: tokens[close]?.end ?? source.length });
      }
    }
  };
  // The first pass only collects aliases, so a use above its alias's declaration is still judged.
  tokens.forEach(visit);
  reporting = true;
  tokens.forEach(visit);
  return lines;
}

function followingFetchLines(source: string): number[] {
  const code = maskNonCode(source);
  const lines = globalFetchLines(source, code);
  for (const match of code.matchAll(FETCH_REFERENCE)) {
    if (followsRedirects(code, match.index, match.index + match[0].length, match[1] !== undefined)) lines.push(lineOf(code, match.index));
  }
  return [...new Set(lines)].sort((a, b) => a - b);
}

describe('every fetch in src/ and extensions/ refuses to follow redirects on its own', () => {
  it('flags a fetch that would follow a redirect and accepts a manual one', () => {
    assert.deepEqual(followingFetchLines("await fetch(URL, {\n  headers: { Authorization: `Bearer ${key}` },\n});"), [1]);
    assert.deepEqual(followingFetchLines("\nawait fetchFn(url, { headers: h, signal: AbortSignal.timeout(1) });"), [2]);
    assert.deepEqual(followingFetchLines("await (deps.fetchFn ?? fetch)(url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await fetch(url, { method: 'POST', body: JSON.stringify({ refresh_token: t }), redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("await fetchWithinOrigin(fetch, { url, method: 'GET', headers });"), []);
    assert.deepEqual(followingFetchLines("await fetch(url, {\n  headers: h,\n  // redirect: 'manual'\n});"), [1]);
    assert.deepEqual(followingFetchLines("await fetch(url, { headers: h /* redirect: 'manual' */ });"), [1]);
    assert.deepEqual(followingFetchLines("await (0, fetch)(url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await globalThis['fetch'](url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await globalThis.fetch(url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await fetch(url, { headers: { x: '(' } });\nconst o = { redirect: 'manual' };"), [1]);
    assert.deepEqual(followingFetchLines("const f = fetch;\nawait f(url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await fetch(`${base}(`, { redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("await fetch(`${base}(`, { headers: h });\nconst o = { redirect: 'manual' };"), [1]);
    assert.deepEqual(followingFetchLines("const u = `${a}` / 2;\nawait fetch(`${a ? /\\(/.source : b}`, { headers: h });"), [2]);
    assert.deepEqual(followingFetchLines("const half = 'a'.length / 2; await fetch(url, { redirect: 'manual' }); const b = 1 / 2;"), []);
    assert.deepEqual(followingFetchLines("await fetch(u.replace(/\\(/g, ''), { headers: h });\nconst o = { redirect: 'manual' };"), [1]);
    assert.deepEqual(followingFetchLines("const kind = 'fetch';\nconst re = /\\(/;\nawait fetch(url, { redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("type F = typeof fetch;\nconst fetchFn = deps.fetchFn ?? fetch;\nconst g = deps.fetchFn ?? (fetch as unknown as G);"), [3]);
    assert.deepEqual(followingFetchLines("const fetchFn = deps.fetchFn ?? (fetch as unknown as G);\nawait sendClaudeRequest(fetch, d);\nawait fetchWithinOrigin(deps.fetchFn ?? fetch, r);"), []);
  });

  it('flags the global fetch reached by a computed name, destructuring, alias or Reflect.get', () => {
    assert.deepEqual(followingFetchLines('await globalThis[`fetch`](url, { headers: h });'), [1]);
    assert.deepEqual(followingFetchLines("await globalThis['fe' + 'tch'](url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines('await globalThis["fetch"](url, { headers: h });'), [1]);
    assert.deepEqual(followingFetchLines("await globalThis['fe\\x74ch'](url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines("await (globalThis as any)[('fe') + `tch`](url, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines('await globalThis?.[`fetch`](url, { headers: h });'), [1]);
    assert.deepEqual(followingFetchLines("await self['fetch'](u, { headers: h });\nawait global[`fetch`](u, {});\nawait window['fe' + 'tch'](u, {});"), [1, 2, 3]);
    assert.deepEqual(followingFetchLines("await globalThis.self['fe' + 'tch'](u, { headers: h });"), [1]);
    assert.deepEqual(followingFetchLines('const f = globalThis.fetch;\nconst g = self.fetch;\nconst w = window.fetch;'), [1, 2, 3]);
    assert.deepEqual(followingFetchLines('const { fetch: f } = globalThis;'), [1]);
    assert.deepEqual(followingFetchLines("const { 'fetch': f } = self;"), [1]);
    assert.deepEqual(followingFetchLines("const {\n  x,\n  ['fe' + 'tch']: f,\n} = (window as any);"), [3]);
    assert.deepEqual(followingFetchLines('const { setTimeout, ...rest } = global;'), [1]);
    assert.deepEqual(followingFetchLines("const f = Reflect.get(globalThis, 'fetch');"), [1]);
    assert.deepEqual(followingFetchLines("const g = globalThis as any;\nawait g['fe' + 'tch'](url, { headers: h });"), [2]);
    assert.deepEqual(followingFetchLines("const K = 'fe' + 'tch';\nawait globalThis[K](url, { headers: h });"), [2]);
    assert.deepEqual(followingFetchLines("const s = `a${globalThis['fe' + 'tch']}b`;"), [1]);
    assert.deepEqual(followingFetchLines("const half = a / 2; await globalThis['fe' + 'tch'](u, {}); const b = c / 3;"), [1]);
    assert.deepEqual(followingFetchLines("const re = /'/;\nawait globalThis['fe' + 'tch'](u, {});"), [2]);
    assert.deepEqual(followingFetchLines("await (globalThis)['fe' + 'tch'](u, {});\nawait ((globalThis as any))['fe' + 'tch'](u, {});"), [1, 2]);
    assert.deepEqual(followingFetchLines("await (globalThis as any).self['fe' + 'tch'](u, {});\nawait globalThis!.self['fe' + 'tch'](u, {});"), [1, 2]);
    assert.deepEqual(followingFetchLines("const f = Reflect.get(globalThis as any, 'fe' + 'tch');"), [1]);
    assert.deepEqual(followingFetchLines("const g: any = globalThis;\nconst a = 1, h = (self);\nawait g['fe' + 'tch'](u, {});\nawait h['fe' + 'tch'](u, {});"), [3, 4]);
    assert.deepEqual(followingFetchLines("const { self: { fetch: f } } = globalThis;\nconst { self: g }: any = globalThis;\nawait g['fe' + 'tch'](u, {});"), [1, 3]);
    assert.deepEqual(followingFetchLines("function f() { return g['fe' + 'tch'](u, {}); }\nconst g = globalThis;"), [1]);
    assert.deepEqual(followingFetchLines('await \\u0066etch(url, { headers: h });\nawait globalTh\\u0069s.f\\u0065tch(url, { headers: h });'), [1, 2]);
    assert.deepEqual(followingFetchLines("await \\u0066etch(url, { redirect: 'manual' });\nconst { \\u0066etch: f } = globalThis;"), [2]);
  });

  it('flags any non-constant key on a global object unless the line carries an allow comment', () => {
    assert.deepEqual(followingFetchLines('const k = name();\nawait globalThis[k](url, { headers: h });'), [2]);
    assert.deepEqual(followingFetchLines("let K = 'x';\nK = 'fetch';\nglobalThis[K](url, {});"), [3]);
    assert.deepEqual(followingFetchLines('const f = Reflect.get(self, `fe${part}`);'), [1]);
    assert.deepEqual(followingFetchLines('const { [key]: v } = globalThis;'), [1]);
    assert.deepEqual(followingFetchLines('const v = globalThis[key]; // redirect-guard: allow'), [1]);
    assert.deepEqual(followingFetchLines("const K = 'setTimeout';\nfunction q(K: string) { return globalThis[K](u, {}); }"), [2]);
    assert.deepEqual(followingFetchLines("const K = 'setTimeout';\nconst q = (K) => globalThis[K](u, {});"), [2]);
    assert.deepEqual(followingFetchLines('const v = Reflect.get(globalThis as any, key);'), [1]);
    assert.deepEqual(followingFetchLines('// redirect-guard: allow test hook keyed by caller\nconst v = globalThis[key];'), []);
    assert.deepEqual(followingFetchLines('const v = globalThis[key]; // redirect-guard: allow test hook keyed by caller'), []);
  });

  it('accepts a manual-redirect call, symbol keys and other global properties', () => {
    assert.deepEqual(followingFetchLines("await globalThis['fe' + 'tch'](url, { headers: h, redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("const f = Reflect.get(globalThis, 'fetch')(url, { redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("const KEY = Symbol.for('qlb.marker');\n(globalThis as Record<PropertyKey, unknown>)[KEY] = true;\nconst m = globalThis as Record<PropertyKey, unknown>;\ndelete m[KEY];"), []);
    assert.deepEqual(followingFetchLines("const t = globalThis['setTimeout'];\nconst { clearTimeout } = globalThis;\nconst v = Reflect.get(globalThis, 'process');"), []);
    assert.deepEqual(followingFetchLines('const window = rows[i];\nconst minutes = window.duration * 60;\nreturn global;'), []);
    assert.deepEqual(followingFetchLines('const window = rows.slice(0, 3);\nconst first = window[i];\nfunction f(global: Record<string, number>, k: string) { return global[k]; }'), []);
    assert.deepEqual(followingFetchLines('const v = wrap(globalThis as any)[i];\nconst g: { [k: string]: unknown } = globalThis;'), []);
  });

  it('finds no such fetch: credentialed requests go through fetchWithinOrigin or set redirect: manual', () => {
    const files = execFileSync('git', ['ls-files', 'src/*.ts', 'extensions/*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const offenders = files.flatMap((file) => followingFetchLines(readFileSync(file, 'utf8')).map((line) => `${file}:${line}`));
    assert.deepEqual(offenders, []);
  });
});
