#!/usr/bin/env node
'use strict';
// Lists every proof escape in Lean source, outside comments and string and
// char literals. Usage: node scripts/lean-escapes.cjs <file or dir>...
// Directories are walked for *.lean files, skipping .lake. Prints one
// `path:line:col: <word>` line per escape; exits 1 if any were found and 2 if a
// file has an unterminated comment or literal.

const fs = require('node:fs');
const path = require('node:path');

const ESCAPES = new Set([
  'sorry',
  'sorryAx',
  'admit',
  'axiom',
  'native_decide',
  // decide +native and native := true compile the goal and trust the result.
  'native',
  'ofReduceBool',
  'ofReduceNat',
  'unsafe',
  'implemented_by',
  'extern',
  'opaque',
  // set_option debug.skipKernelTC adds declarations the kernel never checked,
  // which no axiom listing shows.
  'skipKernelTC',
  // #exit makes Lean ignore the rest of the file.
  '#exit',
]);

const idStart = (c) => /[\p{L}_]/u.test(c) && !'λΠΣ'.includes(c);
const idRest = (c) => idStart(c) || /[\p{N}'!?₀-ₜᵢ-ᵪⱼ]/u.test(c);

class Unterminated extends Error {}

// Returns the escapes found in src as { index, word }.
function scan(src) {
  const found = [];
  const at = (i) => (i < src.length ? String.fromCodePoint(src.codePointAt(i)) : '');

  const blockComment = (i) => {
    let depth = 1;
    i += 2;
    while (depth > 0) {
      if (i >= src.length) throw new Unterminated('block comment');
      if (src.startsWith('/-', i)) { depth++; i += 2; }
      else if (src.startsWith('-/', i)) { depth--; i += 2; }
      else i++;
    }
    return i;
  };

  // i is just past the opening quote. An interpolated string's `{...}` is code.
  const string = (i, interpolated) => {
    for (;;) {
      if (i >= src.length) throw new Unterminated('string');
      const c = src[i];
      if (c === '"') return i + 1;
      if (c === '\\') i += 2;
      else if (interpolated && c === '{') i = code(i + 1, true);
      else i++;
    }
  };

  const rawString = (i) => {
    let hashes = 0;
    while (src[i] === '#') { hashes++; i++; }
    const close = '"' + '#'.repeat(hashes);
    const end = src.indexOf(close, i + 1);
    if (end < 0) throw new Unterminated('raw string');
    return end + close.length;
  };

  // i is at a `'` that does not continue an identifier. Returns the index past a
  // char literal, or i + 1 when the quote starts none.
  const charLiteral = (i) => {
    let j = i + 1;
    if (src[j] === '\\') {
      j += 2;
      while (j < src.length && src[j] !== "'" && j - i < 12) j++;
    } else {
      j += at(j).length;
    }
    return src[j] === "'" ? j + 1 : i + 1;
  };

  const word = (i, w) => { if (ESCAPES.has(w)) found.push({ index: i, word: w }); };

  // Scans code from i; inside an interpolation it stops past the closing brace.
  function code(i, untilBrace) {
    let depth = 0;
    while (i < src.length) {
      const c = at(i);
      if (src.startsWith('--', i)) {
        const nl = src.indexOf('\n', i);
        i = nl < 0 ? src.length : nl + 1;
      } else if (src.startsWith('/-', i)) {
        i = blockComment(i);
      } else if (c === '"') {
        i = string(i + 1, false);
      } else if (c === "'") {
        i = charLiteral(i);
      } else if (c === '«') {
        const end = src.indexOf('»', i + 1);
        if (end < 0) throw new Unterminated('«name»');
        word(i, src.slice(i + 1, end));
        i = end + 1;
      } else if (idStart(c)) {
        let j = i;
        while (j < src.length && idRest(at(j))) j += at(j).length;
        const w = src.slice(i, j);
        if (w === 'r' && (src[j] === '"' || src[j] === '#')) i = rawString(j);
        else if (w.endsWith('!') && src[j] === '"') i = string(j + 1, true);
        else {
          word(i, w);
          if (src[i - 1] === '#') word(i - 1, '#' + w);
          i = j;
        }
      } else if (/[0-9]/.test(c)) {
        while (i < src.length && /[0-9A-Za-z_]/.test(src[i])) i++;
      } else {
        if (untilBrace && c === '{') depth++;
        if (untilBrace && c === '}' && depth-- === 0) return i + 1;
        i += c.length;
      }
    }
    if (untilBrace) throw new Unterminated('string interpolation');
    return i;
  }

  code(0, false);
  return found;
}

function leanFiles(target) {
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs.readdirSync(target, { withFileTypes: true })
    .filter((e) => e.name !== '.lake')
    .flatMap((e) => (e.isDirectory() ? leanFiles(path.join(target, e.name))
      : e.name.endsWith('.lean') ? [path.join(target, e.name)] : []))
    .sort();
}

let status = 0;
for (const file of process.argv.slice(2).flatMap(leanFiles)) {
  const src = fs.readFileSync(file, 'utf8');
  try {
    for (const { index, word } of scan(src)) {
      const before = src.slice(0, index).split('\n');
      console.log(`${file}:${before.length}:${before[before.length - 1].length + 1}: ${word}`);
      status = Math.max(status, 1);
    }
  } catch (err) {
    if (!(err instanceof Unterminated)) throw err;
    console.log(`${file}: unterminated ${err.message}`);
    status = 2;
  }
}
process.exit(status);
