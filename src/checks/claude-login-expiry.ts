import { expiredClaudeLogin, loginExpiryField, parseCredentialBlob } from '../anthropic-oauth';
import { rethrowPinRefusal } from '../credential-pin';
import { LATEST_CLAUDE_REFRESH_SQL } from '../claude-login-expiry';
import { isCredentialNotFound } from '../credential-backends';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../keychain';
import { redactError } from '../redact';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import { CLAUDE_RELOGIN, type HealthCheck } from './claude-slots';

export default check('claude:login-expiry');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

interface ExpiryObservation {
  accountId: string;
  kind: 'removed' | 'unreadable' | 'not-reported' | 'expired' | 'expired-refreshed' | 'expiring' | 'valid';
  expiresAt?: string;
  refreshedAt?: string;
}

interface SlotRow {
  accountId: string;
  dead: number;
  refreshedAt: number | null;
}

const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function claudeLoginExpiryCheck(
  dbPath: string,
  keychain: Pick<KeychainBackend, 'getSync'>,
  now = Date.now(),
): HealthCheck {
  return guardCheck('claude:login-expiry', () => {
    const db = openStoreConnection(dbPath, true);
    let rows: SlotRow[];
    try {
      const slotRows = db.prepare(`SELECT account_id AS accountId, dead FROM claude_slots
        WHERE archived_at IS NULL ORDER BY account_id`).all() as unknown as Array<Omit<SlotRow, 'refreshedAt'>>;
      const latestRefresh = db.prepare(LATEST_CLAUDE_REFRESH_SQL);
      rows = slotRows.map((row) => ({ ...row, refreshedAt: (latestRefresh.get(row.accountId) as { ts: number | null } | undefined)?.ts ?? null }));
    } finally {
      db.close();
    }
    const struckDead = rows.filter((row) => Number(row.dead) !== 0).map((row) => row.accountId);
    const deadDetail = struckDead.length > 0 ? `; struck dead (see claude:slots): ${struckDead.join(', ')}` : '';
    const slots = rows.filter((row) => Number(row.dead) === 0);
    if (slots.length === 0) {
      return { name: 'claude:login-expiry', level: 'PASS', message: `no live Claude slots${deadDetail}` };
    }

    const observations = slots.map(({ accountId, refreshedAt }): ExpiryObservation => {
      let credential: string;
      try {
        credential = keychain.getSync(qlbKeychainService('anthropic', accountId), QLB_KEYCHAIN_ACCOUNT);
      } catch (error) {
        rethrowPinRefusal(error);
        return { accountId, kind: isCredentialNotFound(error) ? 'removed' : 'unreadable' };
      }
      try {
        const parsed = parseCredentialBlob(credential);
        if (parsed === null) return { accountId, kind: 'unreadable' };
        const expiry = loginExpiryField(parsed).iso;
        if (expiry === null) return { accountId, kind: 'not-reported' };
        const expiresAt = new Date(expiry).getTime();
        if (expiresAt <= now) {
          return expiredClaudeLogin(credential, now, () => refreshedAt) !== null
            ? { accountId, kind: 'expired', expiresAt: expiry }
            : { accountId, kind: 'expired-refreshed', expiresAt: expiry, refreshedAt: isoSeconds(refreshedAt!) };
        }
        if (expiresAt - now <= SEVEN_DAYS_MS) return { accountId, kind: 'expiring', expiresAt: expiry };
        return { accountId, kind: 'valid', expiresAt: expiry };
      } catch {
        return { accountId, kind: 'unreadable' };
      }
    });

    const of = (kind: ExpiryObservation['kind']) => observations.filter((item) => item.kind === kind);
    const dated = (items: ExpiryObservation[]) => items.map((item) => `${item.accountId} (${item.expiresAt})`).join(', ');
    const ids = (items: ExpiryObservation[]) => items.map((item) => item.accountId).join(', ');
    const expired = of('expired');
    const refreshed = of('expired-refreshed');
    const unreadable = of('unreadable');
    const removed = of('removed');
    const expiring = of('expiring');
    const notReported = of('not-reported');
    const message = [
      expired.length > 0 && `stored Claude login expired: ${dated(expired)}`,
      refreshed.length > 0 && `stored Claude sign-in date passed but a refresh succeeded after it: ${refreshed.map((item) => `${item.accountId} (${item.expiresAt}, refreshed ${item.refreshedAt})`).join(', ')}`,
      unreadable.length > 0 && `Claude credential unreadable for slot ${ids(unreadable)}`,
      removed.length > 0 && `Claude credential removed for slot ${ids(removed)}`,
      expiring.length > 0 && `stored Claude login expires within 7 days: ${dated(expiring)}`,
      expired.length + removed.length + expiring.length > 0 && CLAUDE_RELOGIN,
    ].filter((item): item is string => Boolean(item)).join('; ');
    if (message !== '') {
      return { name: 'claude:login-expiry', level: expired.length > 0 ? 'FAIL' : 'WARN', message: `${message}${deadDetail}` };
    }
    if (notReported.length === observations.length) {
      return { name: 'claude:login-expiry', level: 'PASS', message: `expiry not reported${deadDetail}` };
    }
    const unreported = notReported.length > 0 ? `; expiry not reported for slot ${ids(notReported)}` : '';
    const scope = struckDead.length > 0 ? ' for live slots' : '';
    return { name: 'claude:login-expiry', level: 'PASS', message: `Claude login expiry is valid${scope}${unreported}${deadDetail}` };
  }, (error) => ({
    name: 'claude:login-expiry', level: 'WARN',
    message: `Claude login expiry cannot be evaluated: ${redactError(error, [])}`,
  }));
}
