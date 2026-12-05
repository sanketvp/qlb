/**
 * A value-free description of a Codex usage response for `qlb usage probe
 * openai-codex --evidence`. Only allowlisted key names survive; every other
 * key becomes `<other-N>` and every scalar becomes its type name, so the
 * output holds no token, identifier, email or free text from the response.
 */

/** The parser's vocabulary (`src/codex-oauth.ts`) plus field names a usage body is expected to carry. */
const SHAPE_KEYS = new Set([
  'rate_limits', 'rateLimits', 'limits', 'primary', 'secondary',
  'used_percent', 'usedPercent', 'used_pct',
  'reset_at', 'resets_at', 'resetAt', 'resetsAt', 'window_minutes', 'windowMinutes',
  'retry_after', 'retryAfter',
  'rate_limit', 'primary_window', 'secondary_window', 'additional_rate_limits',
  'allowed', 'limit_reached', 'limit_window_seconds', 'reset_after_seconds',
  'plan_type', 'credits', 'has_credits', 'unlimited', 'balance',
  'account_id', 'user_id', 'email',
  'error', 'message', 'code', 'type', 'detail', 'status',
]);

const MAX_DEPTH = 8;
const MAX_KEYS = 64;
const MAX_ITEMS = 3;

export type UsageShape =
  | 'string' | 'number' | 'boolean' | 'null' | '<deeper>'
  | { array: number; items: UsageShape[] }
  | { [key: string]: UsageShape | number };

/** `empty`, `non-json` and `no-response` describe a body that has no JSON shape. */
export type ResponseShape = UsageShape | 'empty' | 'non-json' | 'no-response';

/** Maps keys to themselves when allowlisted, else to `<other-N>` numbered in key order. */
export function safeKeys(keys: string[]): string[] {
  let other = 0;
  return keys.map((key) => (SHAPE_KEYS.has(key) ? key : `<other-${++other}>`));
}

function shapeOf(value: unknown, depth: number): UsageShape {
  if (value === null) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value !== 'object' || depth >= MAX_DEPTH) return '<deeper>';
  if (Array.isArray(value)) {
    return { array: value.length, items: value.slice(0, MAX_ITEMS).map((item) => shapeOf(item, depth + 1)) };
  }
  const all = Object.entries(value);
  const entries = all.slice(0, MAX_KEYS);
  const names = safeKeys(entries.map(([key]) => key));
  const shape: { [key: string]: UsageShape | number } = {};
  entries.forEach(([, child], index) => { shape[names[index]] = shapeOf(child, depth + 1); });
  if (all.length > MAX_KEYS) shape['<more-keys>'] = all.length - MAX_KEYS;
  return shape;
}

export function describeResponseShape(bodyText: string): ResponseShape {
  if (bodyText.trim() === '') return 'empty';
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return 'non-json';
  }
  return shapeOf(body, 0);
}
