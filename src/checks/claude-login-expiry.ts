import { loginExpiryField, parseCredentialBlob } from '../anthropic-oauth';
import { isCredentialNotFound } from '../credential-backends';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../keychain';
import { redactError } from '../redact';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

export default check('claude:login-expiry');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

interface ExpiryObservation {
  accountId: string;
  kind: 'removed' | 'unreadable' | 'not-reported' | 'passed-unused' | 'passed-in-use' | 'expiring' | 'valid';
  expiresAt?: string;
  lastUsedAt?: string;
}

interface LiveSlot {
  accountId: string;
  rotatedAt: number | null;
  polledAt: number | null;
  attemptedAt: number | null;
}

function lastWorkingLoginAt({ rotatedAt, polledAt, attemptedAt }: LiveSlot): number {
  const latestPollFailed = attemptedAt !== null && (polledAt === null || polledAt < attemptedAt);
  if (latestPollFailed && attemptedAt >= (rotatedAt ?? 0)) return 0;
  return Math.max(rotatedAt ?? 0, polledAt ?? 0);
}

export function claudeLoginExpiryCheck(
  dbPath: string,
  keychain: Pick<KeychainBackend, 'getSync'>,
  now = Date.now(),
): HealthCheck {
  return guardCheck('claude:login-expiry', () => {
    const db = openStoreConnection(dbPath, true);
    let slots: LiveSlot[];
    try {
      slots = db.prepare(`SELECT s.account_id AS accountId,
          (SELECT MAX(l.ts) FROM lineage_log l WHERE l.provider = 'anthropic' AND l.account_id = s.account_id AND l.cause = 'post') AS rotatedAt,
          p.last_fetch_at * 1000 AS polledAt, p.last_attempt_at * 1000 AS attemptedAt
        FROM claude_slots s LEFT JOIN usage_polls p ON p.provider = 'anthropic' AND p.account_id = s.account_id
        WHERE s.dead = 0 AND s.archived_at IS NULL ORDER BY s.account_id`).all() as unknown as LiveSlot[];
    } finally {
      db.close();
    }
    if (slots.length === 0) {
      return { name: 'claude:login-expiry', level: 'PASS', message: 'no live Claude slots' };
    }

    const observations = slots.map((slot): ExpiryObservation => {
      const { accountId } = slot;
      let credential: string;
      try {
        credential = keychain.getSync(qlbKeychainService('anthropic', accountId), QLB_KEYCHAIN_ACCOUNT);
      } catch (error) {
        return { accountId, kind: isCredentialNotFound(error) ? 'removed' : 'unreadable' };
      }
      try {
        const parsed = parseCredentialBlob(credential);
        if (parsed === null) return { accountId, kind: 'unreadable' };
        const expiry = loginExpiryField(parsed).iso;
        if (expiry === null) return { accountId, kind: 'not-reported' };
        const expiresAt = new Date(expiry).getTime();
        if (expiresAt <= now) {
          const lastUsedAt = lastWorkingLoginAt(slot);
          return lastUsedAt > expiresAt
            ? { accountId, kind: 'passed-in-use', expiresAt: expiry, lastUsedAt: new Date(lastUsedAt).toISOString().replace(/\.\d{3}Z$/, 'Z') }
            : { accountId, kind: 'passed-unused', expiresAt: expiry };
        }
        if (expiresAt - now <= SEVEN_DAYS_MS) return { accountId, kind: 'expiring', expiresAt: expiry };
        return { accountId, kind: 'valid', expiresAt: expiry };
      } catch {
        return { accountId, kind: 'unreadable' };
      }
    });

    const passedUnused = observations.filter((item) => item.kind === 'passed-unused');
    const passedInUse = observations.filter((item) => item.kind === 'passed-in-use');
    const unreadable = observations.filter((item) => item.kind === 'unreadable');
    const removed = observations.filter((item) => item.kind === 'removed');
    const expiring = observations.filter((item) => item.kind === 'expiring');
    const notReported = observations.filter((item) => item.kind === 'not-reported');
    const message = [
      passedUnused.length > 0 && `stored Claude sign-in date passed with no later working login on record: ${passedUnused.map((item) => `${item.accountId} (${item.expiresAt})`).join(', ')}`,
      unreadable.length > 0 && `Claude credential unreadable for slot ${unreadable.map((item) => item.accountId).join(', ')}`,
      removed.length > 0 && `Claude credential removed for slot ${removed.map((item) => item.accountId).join(', ')}; log in to Claude Code as each account and run qlb claude add --replace <id>`,
      expiring.length > 0 && `stored Claude sign-in date is within 7 days: ${expiring.map((item) => `${item.accountId} (${item.expiresAt})`).join(', ')}`,
    ].filter((item): item is string => Boolean(item)).join('; ');
    if (message !== '') return { name: 'claude:login-expiry', level: 'WARN', message };
    if (notReported.length === observations.length) {
      return { name: 'claude:login-expiry', level: 'PASS', message: 'expiry not reported' };
    }
    const detail = [
      passedInUse.length > 0 && `stored Claude sign-in date passed, login still in use: ${passedInUse.map((item) => `${item.accountId} (${item.expiresAt}, last used ${item.lastUsedAt})`).join(', ')}`,
      notReported.length > 0 && `expiry not reported for slot ${notReported.map((item) => item.accountId).join(', ')}`,
    ].filter((item): item is string => Boolean(item)).map((item) => `; ${item}`).join('');
    return { name: 'claude:login-expiry', level: 'PASS', message: `Claude login expiry is valid${detail}` };
  }, (error) => ({
    name: 'claude:login-expiry', level: 'WARN',
    message: `Claude login expiry cannot be evaluated: ${redactError(error, [])}`,
  }));
}
