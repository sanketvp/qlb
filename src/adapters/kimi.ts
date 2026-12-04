import { readFile } from 'node:fs/promises';
import { config } from '../config';
import { fetchWithinOrigin } from '../credentialed-fetch';
import { fetchAndCache } from '../single-flight';
import { getStore } from '../store';
import type { AccountSnapshot, Adapter, BucketReading, FetchOutcome } from '../types';

const KEY_FILE = config.kimiCredentialsFile;
const USAGES_URL = 'https://api.kimi.com/coding/v1/usages';
const TIMEOUT_MS = 10_000;

interface KimiAmount {
  limit?: string;
  used?: string;
  remaining?: string;
  resetTime?: string;
}

interface KimiWindowLimit {
  window?: { duration?: number; timeUnit?: string };
  detail?: KimiAmount;
}

interface KimiUsagesResponse {
  user?: {
    userId?: string;
    region?: string;
    membership?: { level?: string };
  };
  usage?: KimiAmount;
  limits?: KimiWindowLimit[];
  parallel?: { limit?: string };
}

async function readStaticKey(): Promise<string> {
  let content: string;
  try {
    content = await readFile(KEY_FILE, 'utf8');
  } catch {
    throw new Error(
      `Kimi credentials file not found at ${KEY_FILE}; set QLB_KIMI_CREDENTIALS_FILE or configure kimiCredentialsFile`,
    );
  }
  const match = content.match(/sk-kimi-[A-Za-z0-9]+/);
  if (!match) {
    throw new Error(`no sk-kimi key found in ${KEY_FILE}`);
  }
  return match[0];
}

function parseNumber(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function parseResetAt(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function toReading(amount: KimiAmount, fetchedAt: number, windowMin?: number): BucketReading {
  const limit = parseNumber(amount.limit);
  const used = parseNumber(amount.used);
  const remaining = parseNumber(amount.remaining);
  const usedPct = limit != null && limit > 0 && used != null ? (used / limit) * 100 : null;
  const reading: BucketReading = {
    usedPct,
    used,
    limit,
    remaining,
    resetAt: parseResetAt(amount.resetTime),
    source: 'provider-poll',
    confidence: 'authoritative',
    fetchedAt,
  };
  if (windowMin != null) reading.windowMin = windowMin;
  return reading;
}

function windowMinutes(window: KimiWindowLimit['window']): number | undefined {
  if (!window || typeof window.duration !== 'number') return undefined;
  switch (window.timeUnit) {
    case 'TIME_UNIT_MINUTE':
      return window.duration;
    case 'TIME_UNIT_HOUR':
      return window.duration * 60;
    case 'TIME_UNIT_DAY':
      return window.duration * 60 * 24;
    default:
      return undefined;
  }
}

function windowBucketKey(minutes: number | undefined): string {
  if (minutes === 300) return '5h';
  if (minutes != null) return `window:${minutes}min`;
  return 'window:unknown';
}

function errorSnapshot(reason: string): AccountSnapshot {
  return {
    accountId: 'kimi-default',
    provider: 'kimi-coding',
    label: 'Kimi K3',
    buckets: {},
    error: reason,
  };
}

export const kimiAdapter: Adapter = {
  id: 'kimi-coding',
  displayName: 'Kimi K3',

  async fetchSnapshots(): Promise<AccountSnapshot[]> {
    const claimId = 'kimi-default';
    getStore().upsertAccount(claimId, 'kimi-coding', 'Kimi K3');

    let key: string;
    try {
      key = await readStaticKey();
    } catch (err) {
      return [errorSnapshot(err instanceof Error ? err.message : String(err))];
    }

    let liveAccountId = claimId;
    let liveLabel = 'Kimi K3';
    let lastError: string | undefined;
    let probeOutcome: FetchOutcome | undefined;
    let probeDetail: string | undefined;

    try {
      const buckets = await fetchAndCache(claimId, async () => {
        const fetchedAt = Date.now();
        let res: Response;
        try {
          res = await fetchWithinOrigin(fetch, {
            url: USAGES_URL,
            method: 'GET',
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          lastError = `request failed: ${err instanceof Error ? err.message : String(err)}`;
          throw new Error(lastError);
        }
        if (!res.ok) {
          lastError = `usages endpoint returned HTTP ${res.status}`;
          throw new Error(lastError);
        }
        let body: KimiUsagesResponse;
        try {
          body = (await res.json()) as KimiUsagesResponse;
        } catch {
          lastError = 'malformed JSON from usages endpoint';
          throw new Error(lastError);
        }
        if (!body.usage) {
          lastError = 'response missing usage block';
          throw new Error(lastError);
        }
        const parsed: Record<string, BucketReading> = {
          weekly: toReading(body.usage, fetchedAt),
        };
        for (const entry of body.limits ?? []) {
          if (!entry.detail) continue;
          const minutes = windowMinutes(entry.window);
          parsed[windowBucketKey(minutes)] = toReading(entry.detail, fetchedAt, minutes);
        }
        liveAccountId = body.user?.userId ?? claimId;
        const level = body.user?.membership?.level;
        liveLabel = level ? `Kimi K3 (${level})` : 'Kimi K3';
        return parsed;
      }, {
        onOutcome(outcome, detail) {
          probeOutcome = outcome;
          probeDetail = detail;
        },
      });

      const probe = probeOutcome
        ? {
            outcome: probeOutcome,
            detail: probeOutcome === 'cached-after-failure' ? (lastError ?? probeDetail) : probeDetail,
          }
        : undefined;
      if (buckets && Object.keys(buckets).length > 0) {
        return [
          {
            accountId: liveAccountId,
            provider: 'kimi-coding',
            label: liveLabel,
            buckets,
            ...(probe ? { probe } : {}),
          },
        ];
      }
      return [{
        ...errorSnapshot(lastError ?? probeDetail ?? 'response missing usage block'),
        ...(probe ? { probe } : {}),
      }];
    } catch (err) {
      return [errorSnapshot(err instanceof Error ? err.message : String(err))];
    }
  },
};
