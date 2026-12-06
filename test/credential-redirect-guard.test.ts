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

function followingFetchLines(source: string): number[] {
  const code = maskNonCode(source);
  const lines: number[] = [];
  for (const match of code.matchAll(FETCH_REFERENCE)) {
    if (followsRedirects(code, match.index, match.index + match[0].length, match[1] !== undefined)) lines.push(code.slice(0, match.index).split('\n').length);
  }
  return lines;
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
  });

  it('flags any non-constant key on a global object unless the line carries an allow comment', () => {
    assert.deepEqual(followingFetchLines('const k = name();\nawait globalThis[k](url, { headers: h });'), [2]);
    assert.deepEqual(followingFetchLines("let K = 'x';\nK = 'fetch';\nglobalThis[K](url, {});"), [3]);
    assert.deepEqual(followingFetchLines('const f = Reflect.get(self, `fe${part}`);'), [1]);
    assert.deepEqual(followingFetchLines('const { [key]: v } = globalThis;'), [1]);
    assert.deepEqual(followingFetchLines('const v = globalThis[key]; // redirect-guard: allow'), [1]);
    assert.deepEqual(followingFetchLines('// redirect-guard: allow test hook keyed by caller\nconst v = globalThis[key];'), []);
    assert.deepEqual(followingFetchLines('const v = globalThis[key]; // redirect-guard: allow test hook keyed by caller'), []);
  });

  it('accepts a manual-redirect call, symbol keys and other global properties', () => {
    assert.deepEqual(followingFetchLines("await globalThis['fe' + 'tch'](url, { headers: h, redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("const f = Reflect.get(globalThis, 'fetch')(url, { redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("const KEY = Symbol.for('qlb.marker');\n(globalThis as Record<PropertyKey, unknown>)[KEY] = true;\nconst m = globalThis as Record<PropertyKey, unknown>;\ndelete m[KEY];"), []);
    assert.deepEqual(followingFetchLines("const t = globalThis['setTimeout'];\nconst { clearTimeout } = globalThis;\nconst v = Reflect.get(globalThis, 'process');"), []);
    assert.deepEqual(followingFetchLines('const window = rows[i];\nconst minutes = window.duration * 60;\nreturn global;'), []);
  });

  it('finds no such fetch: credentialed requests go through fetchWithinOrigin or set redirect: manual', () => {
    const files = execFileSync('git', ['ls-files', 'src/*.ts', 'extensions/*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const offenders = files.flatMap((file) => followingFetchLines(readFileSync(file, 'utf8')).map((line) => `${file}:${line}`));
    assert.deepEqual(offenders, []);
  });
});
