import { fetchWithinOrigin } from '../credentialed-fetch';
import { buildUsageRequest, parseUsage, usageWindowMatches, type UsageParseResult, type UsageWindow, type UsageWindowMatch } from '../codex-oauth';
import type { CodexUsageDiagnosticAttempt } from '../codex-usage-diagnostic-shared';
import { describeResponseShape, type ResponseShape } from './codex-usage-evidence';

export const CODEX_USAGE_WHAM_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const CODEX_USAGE_FALLBACK_URL = 'https://chatgpt.com/backend-api/api/codex/usage';
const USAGE_REQUEST_TIMEOUT_MS = 10_000;

export type UsageFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface CodexUsageEvidenceAttempt {
  endpoint: 'wham' | 'codex-api';
  httpStatus: number | null;
  shape: ResponseShape;
  /** The gauges this response parsed to, each with its root; empty unless the status was 2xx. */
  matches: UsageWindowMatch[];
}

export interface Attempt {
  status: number | null;
  keys: string[];
  parsed: UsageParseResult | undefined;
  evidence?: CodexUsageEvidenceAttempt;
}

function objectKeys(bodyText: string): string[] {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    return Object.keys(parsed).slice(0, 20).map((key) => key.slice(0, 64));
  } catch {
    return [];
  }
}

export function isUsable(parsed: UsageParseResult | undefined): parsed is UsageWindow[] {
  return Array.isArray(parsed) && parsed.length > 0;
}

function isUnparseable(parsed: UsageParseResult | undefined): boolean {
  return parsed !== undefined && !Array.isArray(parsed) && parsed.kind === 'unknown';
}

export function retryAfterS(attempt: Attempt): number | undefined {
  return attempt.parsed !== undefined && !Array.isArray(attempt.parsed) && attempt.parsed.kind === 'rate-limited'
    ? attempt.parsed.retryAfter
    : undefined;
}

export function diagnosticFor(attempt: Attempt, endpoint: 'wham' | 'codex-api', fallbackAttempted: boolean): CodexUsageDiagnosticAttempt {
  if (attempt.status === null) return {
    classification: 'transport-failure', httpStatus: null, endpoint, fallbackAttempted,
    parserShape: 'not-applicable', entitlementEvidence: 'unknown',
  };
  if (Array.isArray(attempt.parsed) && attempt.parsed.length > 0) return {
    classification: 'provider-gauge', httpStatus: attempt.status, endpoint, fallbackAttempted,
    parserShape: 'recognized-primary-or-secondary', entitlementEvidence: 'provider-gauge-recognized',
  };
  if (attempt.parsed && !Array.isArray(attempt.parsed)) {
    if (attempt.parsed.kind === 'unauthorized') return {
      classification: 'unauthorized', httpStatus: 401, endpoint, fallbackAttempted,
      parserShape: 'not-applicable', entitlementEvidence: 'unknown',
    };
    if (attempt.parsed.kind === 'rate-limited') return {
      classification: 'rate-limited', httpStatus: 429, endpoint, fallbackAttempted,
      parserShape: 'not-applicable', entitlementEvidence: 'unknown',
    };
    if (attempt.parsed.kind === 'unknown') return {
      classification: 'success-unrecognized-shape', httpStatus: attempt.status, endpoint, fallbackAttempted,
      parserShape: 'unrecognized-success', entitlementEvidence: 'unknown',
    };
  }
  if (attempt.status === 403) return {
    classification: 'forbidden-or-provider-ineligible', httpStatus: 403, endpoint, fallbackAttempted,
    parserShape: 'not-applicable', entitlementEvidence: 'provider-forbidden-or-ineligible',
  };
  return {
    classification: 'http-other', httpStatus: attempt.status, endpoint, fallbackAttempted,
    parserShape: 'not-applicable', entitlementEvidence: 'unknown',
  };
}

async function attemptUsage(
  url: string,
  accessToken: string,
  activeAccountId: string,
  fetchFn: UsageFetch,
  evidence: boolean,
  redirects: 'same-origin' | 'refuse',
): Promise<Attempt> {
  const endpoint = url === CODEX_USAGE_WHAM_URL ? 'wham' : 'codex-api';
  try {
    const request = buildUsageRequest(accessToken, activeAccountId);
    const response = await fetchWithinOrigin(fetchFn, {
      url,
      method: request.method,
      headers: request.headers,
      signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      redirects,
    });
    const body = await response.text();
    const parsed = parseUsage(response.status, body, response.headers);
    return {
      status: response.status, keys: objectKeys(body), parsed,
      ...(evidence ? { evidence: {
        endpoint, httpStatus: response.status, shape: describeResponseShape(body),
        matches: isUsable(parsed) ? usageWindowMatches(JSON.parse(body)) : [],
      } } : {}),
    };
  } catch {
    // Network errors are intentionally summarized as no status/keys; never surface request details.
    return {
      status: null, keys: [], parsed: undefined,
      ...(evidence ? { evidence: { endpoint, httpStatus: null, shape: 'no-response' as const, matches: [] } } : {}),
    };
  }
}

const whamGone = (wham: Attempt): boolean => wham.status === 404 || wham.status === 410 || isUnparseable(wham.parsed);

export async function attemptUsageEndpoints(
  accessToken: string,
  accountId: string,
  fetchFn: UsageFetch,
  options: { evidence: boolean; redirects: 'same-origin' | 'refuse' },
): Promise<{ wham: Attempt; fallback?: Attempt }> {
  const wham = await attemptUsage(CODEX_USAGE_WHAM_URL, accessToken, accountId, fetchFn, options.evidence, options.redirects);
  if (isUsable(wham.parsed) || !whamGone(wham)) return { wham };
  return { wham, fallback: await attemptUsage(CODEX_USAGE_FALLBACK_URL, accessToken, accountId, fetchFn, options.evidence, options.redirects) };
}

export interface CodexAccessUsageResult {
  status: number | null;
  source: 'wham' | 'codex-api' | 'unknown';
  windows?: UsageWindow[];
  retryAfterS?: number;
}

export async function probeCodexUsageWithAccess(input: { accessToken: string; wireAccountId: string; fetchFn: UsageFetch }): Promise<CodexAccessUsageResult> {
  const { wham, fallback } = await attemptUsageEndpoints(input.accessToken, input.wireAccountId, input.fetchFn, { evidence: false, redirects: 'refuse' });
  if (isUsable(wham.parsed)) return { status: wham.status, source: 'wham', windows: wham.parsed };
  if (fallback !== undefined && isUsable(fallback.parsed)) return { status: fallback.status, source: 'codex-api', windows: fallback.parsed };
  const last = fallback ?? wham;
  const retryAfter = retryAfterS(last);
  return { status: last.status, source: 'unknown', ...(retryAfter === undefined ? {} : { retryAfterS: retryAfter }) };
}
