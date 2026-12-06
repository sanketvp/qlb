import { codexSlotIdFromAccessToken } from './codex-auth';
import { piCodexEntryIsQlbPlaceholder, readPiCredentialStable, type PiCredential } from './pi-codex-auth';
import { isManagedCodexSlot, openPiCodexDbReadOnly, readPiCodexKey } from './pi-codex-db';
import {
  configuredMatchLive, parsePiCodexObservation, PI_CODEX_EXPECTED_ACCOUNT_KEY, PI_CODEX_OBSERVATION_KEY,
  type ConfiguredMatch, type ParsedPiCodexObservation,
} from './pi-codex-observation';

export type PiCodexIdentity =
  | { status: 'ok'; slotId: string }
  | { status: 'no-pi-login' | 'pi-auth-unreadable' | 'qlb-placeholder' | 'unattributed'; slotId: null };

/** Pi's Codex account, derived from its auth file in this run (plan §3.1). */
export function derivePiCodexIdentity(piAuthPath: string): PiCodexIdentity {
  let credential: PiCredential | null;
  try {
    credential = readPiCredentialStable(piAuthPath);
  } catch {
    return { status: piCodexEntryIsQlbPlaceholder(piAuthPath) ? 'qlb-placeholder' : 'pi-auth-unreadable', slotId: null };
  }
  if (credential === null) return { status: 'no-pi-login', slotId: null };
  const slotId = codexSlotIdFromAccessToken(credential.access, credential.accountId);
  const claimSlotId = codexSlotIdFromAccessToken(credential.access);
  // A stored account id that disagrees with the token's claim attributes the login to no account.
  if (slotId === null || (claimSlotId !== null && claimSlotId !== slotId)) return { status: 'unattributed', slotId: null };
  return { status: 'ok', slotId };
}

export type PiCodexStatusReport = { identity: PiCodexIdentity } & (
  | { database: 'missing' }
  | { database: 'refused'; reason: string }
  | { database: 'ok'; managedSlot: boolean; expected: string | null; configuredMatch: ConfiguredMatch; observation: ParsedPiCodexObservation | null });

function withLastOkOnlyFor(liveSlotId: string | null, observation: ParsedPiCodexObservation | null): ParsedPiCodexObservation | null {
  if (observation === null || !('lastOk' in observation) || observation.lastOk === null) return observation;
  return observation.lastOk.slotId === liveSlotId ? observation : { ...observation, lastOk: null };
}

/** Read-only: Pi's live account against the expected account and the last observation (plan S1). */
export function piCodexStatusReport(paths: { piAuthJsonPath: string; dbPath: string }): PiCodexStatusReport {
  const identity = derivePiCodexIdentity(paths.piAuthJsonPath);
  const opened = openPiCodexDbReadOnly(paths.dbPath);
  if (opened.kind === 'missing') return { identity, database: 'missing' };
  if (opened.kind === 'refused') return { identity, database: 'refused', reason: opened.reason };
  try {
    const expected = readPiCodexKey(opened.db, PI_CODEX_EXPECTED_ACCOUNT_KEY);
    return {
      identity,
      database: 'ok',
      managedSlot: identity.slotId !== null && isManagedCodexSlot(opened.db, identity.slotId),
      expected,
      configuredMatch: configuredMatchLive(expected, identity.slotId),
      observation: withLastOkOnlyFor(identity.slotId, parsePiCodexObservation(readPiCodexKey(opened.db, PI_CODEX_OBSERVATION_KEY))),
    };
  } finally {
    opened.db.close();
  }
}
