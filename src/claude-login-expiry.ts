// Import-free on purpose: the store and the usage view sit in the consume path's
// import closure, which must not reach token-refresh code (test/consume-closure).

/**
 * The latest refresh Anthropic accepted for a Claude slot. A `post` lineage row
 * is written only after that; a usage poll proves only the access token.
 */
export const LATEST_CLAUDE_REFRESH_SQL = `SELECT MAX(ts) AS ts FROM lineage_log
  WHERE provider = 'anthropic' AND account_id = ? AND cause = 'post'`;

/** qlb auto can switch the live login away between the owner's sign-in and add --replace; the switch stashes the new login (SAN-343). */
export const CLAUDE_RELOGIN_FALLBACK = 'if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command';

export function claudeReloginStep(accountId: string): string {
  return `log in to Claude Code as that account, then qlb claude add --replace ${accountId}; ${CLAUDE_RELOGIN_FALLBACK}`;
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
