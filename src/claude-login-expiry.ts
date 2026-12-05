import { loginExpiryField, parseCredentialBlob } from './anthropic-oauth';

/**
 * The latest refresh Anthropic accepted for a Claude slot. A `post` lineage row
 * is written only after that; a usage poll proves only the access token.
 */
export const LATEST_CLAUDE_REFRESH_SQL = `SELECT MAX(ts) AS ts FROM lineage_log
  WHERE provider = 'anthropic' AND account_id = ? AND cause = 'post'`;

export const CLAUDE_RELOGIN_STEP = 'log in to Claude Code as that account, then qlb claude add --replace';

/**
 * The stored login date when it has passed with no refresh after it, else null.
 * An unreported or unreadable date is not proof of expiry.
 */
export function expiredClaudeLogin(credential: string, nowMs: number, latestRefreshAt: () => number | null): string | null {
  let iso: string | null;
  try { iso = loginExpiryField(parseCredentialBlob(credential)).iso; } catch { return null; }
  if (iso === null) return null;
  const expiresAt = Date.parse(iso);
  if (expiresAt > nowMs) return null;
  const refreshedAt = latestRefreshAt();
  return refreshedAt !== null && refreshedAt > expiresAt ? null : iso;
}

/** Config key where `qlb auto` records the inactive logins it excluded, for status and why. */
export const CLAUDE_LOGIN_EXPIRED_KEY = 'auto.anthropic.loginExpired';

export interface ExpiredClaudeLogin {
  accountId: string;
  /** The slot credential this verdict was made on; a new login or refresh changes it. */
  fingerprint: string | null;
  expiresAt: string;
}

/** The logins a live `qlb auto` tick recorded under CLAUDE_LOGIN_EXPIRED_KEY; malformed entries are ignored. */
export function recordedExpiredClaudeLogins(raw: string | null): ExpiredClaudeLogin[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item: Record<string, unknown> | null) => {
    if (typeof item?.accountId !== 'string' || typeof item.expiresAt !== 'string') return [];
    if (item.fingerprint !== null && typeof item.fingerprint !== 'string') return [];
    return [{ accountId: item.accountId, fingerprint: item.fingerprint, expiresAt: item.expiresAt }];
  });
}
