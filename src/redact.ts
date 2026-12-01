import { createHash } from 'node:crypto';

export const REDACTED = '[redacted]';
const CIRCULAR = '[circular]';

// Explicit token-character lookarounds avoid the \b false-negative when a
// credential ends in punctuation such as -, ~, +, /, or =.
const TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])xai-[A-Za-z0-9]{32,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9\-._~+/=])Bearer[ \t]+[A-Za-z0-9\-._~+/]{16,}(?:=+|(?![A-Za-z0-9\-._~+/=]))/gi,
];

const SENSITIVE_KEY = new Set([
  'token',
  'tokens',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'apikey',
  'xapikey',
  'secret',
  'clientsecret',
  'consumersecret',
  'apisecret',
  'secretkey',
  'privatekey',
  'password',
  'authorization',
  'credential',
  'credentials',
  'cookie',
  'setcookie',
]);

function fingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.has(key.replace(/[_-]/g, '').toLowerCase());
}

/**
 * Replaces supplied credentials (and their fingerprints) plus recognisable
 * credential shapes. This is deliberately safe to use on arbitrary error text.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const values = [...new Set(secrets.filter(Boolean))];
  const replacements = [...new Set(values.flatMap((secret) => [fingerprint(secret), secret]))]
    .sort((a, b) => b.length - a.length);
  const known = replacements.length > 0 ? new RegExp(replacements.map(escapeRegExp).join('|'), 'g') : undefined;
  // Whole registered secrets win before anything is decoded, so a registered
  // credential blob is never split by the literal pass below.
  const exact = known ? text.replace(known, REDACTED) : text;
  // A JSON escape (\n, \t, \u0001, ...) hides a token boundary from the raw
  // patterns, so literals are redacted after decoding. Nested serialized JSON
  // is decoded before its token patterns run, matching the outer pass order.
  // Markers already inserted are skipped, so a registered secret that is a
  // substring of the marker cannot corrupt it.
  const redactKnown = (value: string): string => known
    ? value.split(REDACTED).map((part) => part.replace(known, REDACTED)).join(REDACTED)
    : value;
  return redactTokenPatterns(redactJsonStringLiterals(exact, redactKnown, 0));
}

function redactTokenPatterns(text: string): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

// A decoded literal that itself holds serialized JSON is scanned once more.
const MAX_LITERAL_DEPTH = 2;

/**
 * Yields every complete JSON string literal span with one linear scan (no
 * regex, so no backtracking). A span is replaced when known-secret
 * replacement, nested literal scanning, or token patterns change its decoded
 * value. Unterminated text and non-JSON spans are untouched.
 */
function redactJsonStringLiterals(text: string, redactKnown: (value: string) => string, depth: number): string {
  let out = '';
  let copied = 0;
  let backslash = text.indexOf('\\');
  let cursor = text.indexOf('"');
  while (cursor !== -1) {
    // Jump between quotes and backslashes with native searches; a backslash
    // escapes the next character, so the literal ends at the first quote that
    // no backslash consumed.
    let scan = cursor + 1;
    let escaped = false;
    let end = text.indexOf('"', scan);
    while (end !== -1 && backslash !== -1 && backslash < end) {
      if (backslash >= scan) {
        escaped = true;
        scan = backslash + 2;
        if (scan > end) end = text.indexOf('"', scan);
      }
      backslash = text.indexOf('\\', Math.max(scan, backslash + 1));
    }
    if (end === -1) break;
    // A literal with no escape decodes to itself; the raw pass sees it exactly.
    const replaced = escaped ? redactJsonStringLiteral(text.slice(cursor, end + 1), redactKnown, depth) : undefined;
    if (replaced !== undefined) {
      out += text.slice(copied, cursor) + replaced;
      copied = end + 1;
    }
    cursor = text.indexOf('"', end + 1);
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function redactJsonStringLiteral(span: string, redactKnown: (value: string) => string, depth: number): string | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(span);
  } catch {
    return undefined;
  }
  if (typeof decoded !== 'string') return undefined;
  let redacted = redactKnown(decoded);
  if (depth + 1 < MAX_LITERAL_DEPTH && redacted.includes('"')) {
    redacted = redactJsonStringLiterals(redacted, redactKnown, depth + 1);
  }
  redacted = redactTokenPatterns(redacted);
  return redacted === decoded ? undefined : JSON.stringify(redacted);
}

const SENSITIVE_KEY_NAME = [...SENSITIVE_KEY]
  .sort((left, right) => right.length - left.length)
  .map((key) => key.split('').map(escapeRegExp).join('[_-]*'))
  .join('|');
// Keep every textual key-value redaction rule on this matcher so the
// line-oriented and multiline paths recognise the same sensitive key forms.
const SENSITIVE_KEY_MATCHER = `(?<![A-Za-z0-9])(?:${SENSITIVE_KEY_NAME})[_-]*(?:["']?[ \\t]*[=:])`;
const SENSITIVE_KEY_VALUE_TO_EOL = new RegExp(
  `(${SENSITIVE_KEY_MATCHER}\\s*)[^\\r\\n]*`,
  'gi',
);
const SENSITIVE_YAML_VALUE = new RegExp(
  `^([^\\r\\n]*?)(${SENSITIVE_KEY_MATCHER}[ \\t]*)([^\\r\\n]*)`,
  'gim',
);
const PEM_BEGIN = /-----BEGIN ([A-Za-z0-9][A-Za-z0-9 ]*)-----/g;

function lineIndent(value: string): number {
  return value.match(/^[ \t]*/)?.[0].length ?? 0;
}

function lineContentEnd(text: string, start: number): number {
  const newline = text.indexOf('\n', start);
  const end = newline === -1 ? text.length : newline;
  return text[end - 1] === '\r' ? end - 1 : end;
}

function sequenceKeyIndent(prefix: string): number {
  return /^[ \t]*(?:-[ \t]+)+$/.test(prefix) ? prefix.length : lineIndent(prefix);
}

function followingIndentedValueEnd(text: string, start: number, keyIndent: number): number | undefined {
  let cursor = start;
  let end: number | undefined;
  let sawIndentedLine = false;
  while (cursor < text.length) {
    const contentEnd = lineContentEnd(text, cursor);
    const line = text.slice(cursor, contentEnd);
    if (line.trim() === '') {
      if (sawIndentedLine) end = contentEnd;
    } else if (lineIndent(line) > keyIndent) {
      sawIndentedLine = true;
      end = contentEnd;
    } else {
      break;
    }
    const newline = text.indexOf('\n', contentEnd);
    if (newline === -1) break;
    cursor = newline + 1;
  }
  return sawIndentedLine ? end : undefined;
}

function redactPemBlocks(text: string): string {
  let out = '';
  let cursor = 0;
  for (let begin = PEM_BEGIN.exec(text); begin; begin = PEM_BEGIN.exec(text)) {
    const endPattern = new RegExp(`^[ \\t]*-----END ${escapeRegExp(begin[1])}-----[ \\t]*(?=\\r?$)`, 'gm');
    endPattern.lastIndex = begin.index + begin[0].length;
    const end = endPattern.exec(text);
    const blockEnd = end ? end.index + end[0].length : text.length;

    out += text.slice(cursor, begin.index) + REDACTED;
    cursor = blockEnd;
    PEM_BEGIN.lastIndex = blockEnd;
  }
  return out + text.slice(cursor);
}

function redactIndentedSensitiveValues(text: string): string {
  let out = '';
  let cursor = 0;
  for (let match = SENSITIVE_YAML_VALUE.exec(text); match; match = SENSITIVE_YAML_VALUE.exec(text)) {
    const valueStart = match.index + match[1].length + match[2].length;
    const keyIndent = sequenceKeyIndent(match[1]);
    const newline = text.indexOf('\n', valueStart + match[3].length);
    const nextLine = newline === -1 ? undefined : newline + 1;
    const indentedEnd = nextLine === undefined ? undefined : followingIndentedValueEnd(text, nextLine, keyIndent);
    const isBlockScalar = /^[>|][0-9+-]*[ \t]*(?:#.*)?$/.test(match[3]);

    // A block scalar always owns its marker. Other values only extend beyond
    // their line when a more-indented continuation makes that ownership clear.
    if (!isBlockScalar && indentedEnd === undefined) continue;

    const valueEnd = indentedEnd ?? valueStart + match[3].length;
    // Preserve the line break and its indentation for an empty next-line
    // value, matching the diagnostic-text behaviour for `key=\n value`.
    const redactionStart = match[3] === '' && nextLine !== undefined
      ? nextLine + lineIndent(text.slice(nextLine, lineContentEnd(text, nextLine)))
      : valueStart;
    out += text.slice(cursor, redactionStart) + REDACTED;
    cursor = valueEnd;
    SENSITIVE_YAML_VALUE.lastIndex = valueEnd;
  }
  return out + text.slice(cursor);
}

/** Redacts credentials in diagnostic key/value text that is not valid JSON. */
export function redactKeyValueText(text: string, secrets: readonly string[]): string {
  // PEM blocks may occur without a recognisable key. Redact these before
  // interpreting YAML so an unterminated block safely consumes the remainder.
  const pemRedacted = redactPemBlocks(redactSecrets(text, secrets));
  const multilineRedacted = redactIndentedSensitiveValues(pemRedacted);
  // Once a sensitive key has introduced a value, prefer losing the remainder
  // of that diagnostic line to retaining an unrecognised credential fragment.
  return multilineRedacted.replace(SENSITIVE_KEY_VALUE_TO_EOL, `$1${REDACTED}`);
}

type RedactedValue = unknown | undefined;

interface RedactOptions {
  /** Persisted sinks redact sensitive property names; live events preserve their payload shape. */
  keyRules: boolean;
}

function arrayLength(descriptors: PropertyDescriptorMap): number {
  const length = descriptors.length;
  if (!length || !('value' in length) || typeof length.value !== 'number' || !Number.isSafeInteger(length.value) || length.value < 0) {
    throw new Error('unreadable array length');
  }
  return length.value;
}

function uniqueKey(key: string, used: Set<string>): string {
  if (!used.has(key)) {
    used.add(key);
    return key;
  }
  let suffix = 2;
  while (used.has(`${key}#${suffix}`)) suffix += 1;
  const unique = `${key}#${suffix}`;
  used.add(unique);
  return unique;
}

function defineOwn(out: Record<string, unknown>, key: string, value: unknown): void {
  // Assignment to __proto__ invokes Object.prototype's legacy setter.
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

function redactValue(
  value: unknown,
  secrets: readonly string[],
  ancestors: WeakSet<object>,
  memo: WeakMap<object, object>,
  options: RedactOptions,
): RedactedValue {
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'undefined') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return CIRCULAR;
  const prior = memo.get(value);
  if (prior) return prior;

  ancestors.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      memo.set(value, out);
      const length = arrayLength(descriptors);
      out.length = length;
      for (let index = 0; index < length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor) {
          out[index] = undefined;
        } else if (!('value' in descriptor)) {
          // Never invoke event accessors. Persisted output marks them redacted;
          // live events use undefined rather than inventing a string payload.
          out[index] = options.keyRules ? REDACTED : undefined;
        } else {
          out[index] = redactValue(descriptor.value, secrets, ancestors, memo, options);
        }
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    memo.set(value, out);
    const used = new Set<string>();
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable) continue;
      const redactedKey = options.keyRules ? redactSecrets(key, secrets) : key;
      if (options.keyRules && (isSensitiveKey(key) || !('value' in descriptor))) {
        defineOwn(out, uniqueKey(redactedKey, used), REDACTED);
        continue;
      }
      // Accessors are omitted from live events: invoking them could execute
      // arbitrary code, and a fabricated redaction string corrupts the payload.
      if (!('value' in descriptor)) continue;
      const redacted = redactValue(descriptor.value, secrets, ancestors, memo, options);
      if (redacted !== undefined) defineOwn(out, uniqueKey(redactedKey, used), redacted);
    }
    return out;
  } catch {
    // A proxy may reject descriptor inspection. Do not fall back to property reads,
    // and drop the half-built clone so a later reference to the value is redacted too.
    memo.delete(value);
    return REDACTED;
  } finally {
    ancestors.delete(value);
  }
}

/** Serializes an arbitrary value without retaining credential values. */
export function redactJson(value: unknown, secrets: readonly string[]): string {
  try {
    const json = JSON.stringify(redactValue(value, secrets, new WeakSet<object>(), new WeakMap<object, object>(), { keyRules: true }));
    return json === undefined ? 'null' : json;
  } catch {
    return JSON.stringify(REDACTED);
  }
}

/** Redacts Pi stream strings without mutating payload keys or primitive value types. */
export function redactEvent(event: unknown, secrets: readonly string[]): unknown {
  return redactValue(event, secrets, new WeakSet<object>(), new WeakMap<object, object>(), { keyRules: false });
}

function escapeControls(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => {
    switch (character) {
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\t': return '\\t';
      default: return `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`;
    }
  });
}

const UNREADABLE = '[unreadable]';
const MAX_PROTOTYPE_STEPS = 32;
const ERROR_PROTOTYPE: object = Error.prototype;
const apply = Reflect.apply;

interface DomExceptionGetters {
  message: () => unknown;
  name: () => unknown;
}

function captureDomExceptionGetters(): DomExceptionGetters | undefined {
  if (typeof DOMException !== 'function') return undefined;
  const message = Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')?.get;
  const name = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get;
  return message && name ? { message, name } : undefined;
}

// Captured at module load so a later replacement of the prototype getters is never run.
const DOM_EXCEPTION_GETTERS = captureDomExceptionGetters();

/**
 * Reads a genuine DOMException's message and name through the original
 * getters. Their brand check rejects anything else, proxies included,
 * without running a trap.
 */
function domExceptionText(value: object): { message: string; name: string } | undefined {
  if (!DOM_EXCEPTION_GETTERS) return undefined;
  try {
    return {
      message: String(apply(DOM_EXCEPTION_GETTERS.message, value, [])),
      name: String(apply(DOM_EXCEPTION_GETTERS.name, value, [])),
    };
  } catch {
    return undefined;
  }
}

interface PrototypeWalk {
  chain: object[];
  /** True when the walk stopped at `stop`, false when it reached null. */
  stopped: boolean;
}

/**
 * Walks at most MAX_PROTOTYPE_STEPS objects, starting at the value itself,
 * until `stop` or the end of the chain. Returns undefined when the value is
 * opaque: a cycle, a throwing trap, or a chain longer than the bound.
 */
function boundedChain(value: object, stop?: object): PrototypeWalk | undefined {
  const chain: object[] = [];
  let target: object | null = value;
  try {
    for (let step = 0; step < MAX_PROTOTYPE_STEPS; step += 1) {
      if (target === null) return { chain, stopped: false };
      if (chain.includes(target)) return undefined;
      chain.push(target);
      if (target === stop) return { chain, stopped: true };
      target = Object.getPrototypeOf(target);
    }
  } catch {
    // Proxies can reject prototype inspection.
  }
  return undefined;
}

/**
 * Walks at most MAX_PROTOTYPE_STEPS prototypes in place of `instanceof Error`.
 * Returns the chain from the value up to Error.prototype, null when the chain
 * ends without reaching it, or undefined when the value is opaque: a cycle, a
 * throwing trap, or a chain longer than the bound.
 */
function errorChain(value: object): object[] | null | undefined {
  const walk = boundedChain(value, ERROR_PROTOTYPE);
  if (walk === undefined) return undefined;
  return walk.stopped ? walk.chain : null;
}

function isObjectLike(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/**
 * Bounded `value instanceof ctor` for classifying thrown values. It never runs
 * a getter, `Symbol.hasInstance` or an unbounded walk, and never throws: an
 * opaque value (a cycle, a throwing trap, or a chain longer than
 * MAX_PROTOTYPE_STEPS) is not an instance.
 */
export function isInstanceOf(value: unknown, ctor: abstract new (...args: never[]) => unknown): boolean {
  if (!isObjectLike(value)) return false;
  const prototype: unknown = ctor.prototype;
  if (!isObjectLike(prototype)) return false;
  const walk = boundedChain(value, prototype);
  // instanceof starts at the value's prototype, so the prototype itself is not an instance.
  return walk !== undefined && walk.stopped && walk.chain.length > 1;
}

/**
 * Bounded property read for classifying thrown values: the value of the first
 * data descriptor for `key` on the value's bounded prototype chain. It never
 * runs a getter or throws; an accessor, an opaque value or a missing key reads
 * as undefined.
 */
export function dataProperty(value: unknown, key: PropertyKey): unknown {
  if (!isObjectLike(value)) return undefined;
  const walk = boundedChain(value);
  if (walk === undefined) return undefined;
  try {
    for (const target of walk.chain) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor) continue;
      return 'value' in descriptor ? descriptor.value : undefined;
    }
  } catch {
    // Proxies can reject descriptor inspection.
  }
  return undefined;
}

function errorProperty(chain: readonly object[], key: 'message' | 'name'): string {
  try {
    for (const target of chain) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor) continue;
      if (!('value' in descriptor)) return UNREADABLE;
      const { value } = descriptor;
      if (typeof value === 'string') return value;
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value);
      return UNREADABLE;
    }
  } catch {
    // Proxies can reject descriptor inspection.
  }
  return UNREADABLE;
}

function describeError(error: unknown, secrets: readonly string[]): string {
  if (typeof error === 'string') return redactSecrets(error, secrets);
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return redactJson(error, secrets);
  const domException = domExceptionText(error);
  if (domException) return redactSecrets(domException.message || domException.name, secrets);
  const chain = errorChain(error);
  if (chain === undefined) return UNREADABLE;
  if (chain === null) return redactJson(error, secrets);
  return redactSecrets(errorProperty(chain, 'message') || errorProperty(chain, 'name'), secrets);
}

/** Returns a safe, single-line error description for persisted error columns and stderr. */
export function redactError(error: unknown, secrets: readonly string[]): string {
  try {
    return escapeControls(describeError(error, secrets));
  } catch {
    return UNREADABLE;
  }
}
