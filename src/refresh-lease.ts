import { refreshLeaseName, type Store } from './store';
import type { Grant } from './types';

export const DEFAULT_LEASE_TTL_MS = 15_000;
export const DEFAULT_HEARTBEAT_MS = 5_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_WAIT_POLL_MS = 100;

export function parseGrant(raw: string): Grant {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('invalid grant JSON');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.access !== 'string' || typeof obj.refresh !== 'string') {
    throw new Error('invalid grant: access/refresh required');
  }
  const extra =
    obj.extra && typeof obj.extra === 'object'
      ? (obj.extra as Record<string, unknown>)
      : undefined;
  const grant: Grant = {
    access: obj.access,
    refresh: obj.refresh,
    expires: Number(obj.expires) || 0,
    generation: Number(obj.generation) || 0,
  };
  if (typeof obj.writtenBy === 'string') grant.writtenBy = obj.writtenBy;
  if (extra) grant.extra = extra;
  return grant;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForRefreshLease(
  store: Pick<Store, 'getGrantGeneration' | 'getLease'>,
  accountId: string,
  gen: number,
  opts: { timeoutMs: number; pollMs: number },
): Promise<'advanced' | 'expired' | 'timeout'> {
  const start = Date.now();
  while (Date.now() - start < opts.timeoutMs) {
    await sleep(opts.pollMs);
    const current = store.getGrantGeneration(accountId);
    if (current != null && current > gen) return 'advanced';
    const lease = store.getLease(refreshLeaseName(accountId));
    if (!lease || lease.until <= Date.now()) return 'expired';
  }
  return 'timeout';
}
