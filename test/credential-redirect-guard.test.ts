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

  it('finds no such fetch: credentialed requests go through fetchWithinOrigin or set redirect: manual', () => {
    const files = execFileSync('git', ['ls-files', 'src/*.ts', 'extensions/*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const offenders = files.flatMap((file) => followingFetchLines(readFileSync(file, 'utf8')).map((line) => `${file}:${line}`));
    assert.deepEqual(offenders, []);
  });
});
