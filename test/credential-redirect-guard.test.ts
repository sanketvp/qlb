import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const FETCH_CALL = /\b(?:fetch|fetchFn)\s*\(|\?\?\s*fetch\)\s*\(/g;

function callArguments(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1;
    if (source[index] === ')' && --depth === 0) return source.slice(open, index + 1);
  }
  return source.slice(open);
}

function followingFetchLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(FETCH_CALL)) {
    const open = match.index + match[0].lastIndexOf('(');
    if (!/redirect:\s*'manual'/.test(callArguments(source, open))) lines.push(source.slice(0, match.index).split('\n').length);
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
    assert.deepEqual(followingFetchLines("const re = /\\(/;\nawait fetch(url, { redirect: 'manual' });"), []);
    assert.deepEqual(followingFetchLines("type F = typeof fetch;\nconst fetchFn = deps.fetchFn ?? fetch;\nconst g = deps.fetchFn ?? (fetch as unknown as G);"), [3]);
    assert.deepEqual(followingFetchLines("const fetchFn = deps.fetchFn ?? (fetch as unknown as G);\nawait sendClaudeRequest(fetch, d);\nawait fetchWithinOrigin(deps.fetchFn ?? fetch, r);"), []);
  });

  it('finds no such fetch: credentialed requests go through fetchWithinOrigin or set redirect: manual', () => {
    const files = execFileSync('git', ['ls-files', 'src/*.ts', 'extensions/*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const offenders = files.flatMap((file) => followingFetchLines(readFileSync(file, 'utf8')).map((line) => `${file}:${line}`));
    assert.deepEqual(offenders, []);
  });
});
