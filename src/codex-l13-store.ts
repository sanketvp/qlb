import type { DatabaseSync } from 'node:sqlite';

import { codexL13ReceiptAt } from './codex-l13-receipt';
import {
  type L13Attempt, type L13AttemptKeys, type L13Close, type L13Evidence, type L13Finding, type L13SessionBinding, type L13State,
  type L13SwitchRow, type L13Transport,
} from './codex-l13';
import { codexSpendHeld } from './codex-consume';
import { startTime } from './codex-sessions';
import { codexStopStoreOn, readCodexLatch } from './codex-stop';
import { codexRecoveryFenceState } from './codex-switch';
import { codexSlotLineageChainsFrom } from './commands/codex-pi-sharing';
import { openStoreConnection, type CodexSlotLineageChainRow, type CodexWatchVerdict } from './store';

const PREFIX = 'codex.l13.';
const OPEN_PHASES: ReadonlySet<string> = new Set(['begun', 'message-marked', 'sent', 'refreshed']);
/** Attempt-history keys a new attempt keeps; every other `codex.l13.` key belongs to one attempt. */
const KEPT = ['closes', 'lastClose', 'findingAt', 'findingCode'];
const CLOSE_CLASSES: ReadonlySet<string> = new Set(['verified', 'finding', 'proof-gap', 'restarted']);
const BINDINGS: ReadonlySet<string> = new Set(['bound', 'foreign', 'unknown']);

/** Pane 1, the process `--begin` bound as the A session. */
export interface L13PaneSession {
  pid: number;
  lstart: string;
  exe: string | null;
  codexHome: string | null;
}

export interface L13Stored {
  state: L13State;
  aSession: L13PaneSession | null;
  /** The open or last attempt's A. */
  aSlot: string | null;
}

export class L13StateUnreadable extends Error {
  constructor(key: string) {
    super(`C9 attempt key codex.l13.${key} is unreadable`);
  }
}

type Read = (name: string) => string | null;

function reader(db: DatabaseSync): Read {
  const statement = db.prepare('SELECT value FROM config WHERE key = ?');
  return (name) => (statement.get(name) as { value: string | null } | undefined)?.value ?? null;
}

const attemptKey: (read: Read) => Read = (read) => (name) => read(`${PREFIX}${name}`);

/** A stored time or id; anything but a decimal integer is NaN, which every decision refuses as `time-invalid`. */
function num(value: string | null): number {
  return value !== null && /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

function parseJson(key: string, value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new L13StateUnreadable(key);
  }
}

function parseSession(value: string | null): L13PaneSession | null {
  if (value === null) return null;
  const session = parseJson('aSession', value) as Partial<L13PaneSession> | null;
  const nullableString = (field: unknown): field is string | null => field === null || typeof field === 'string';
  if (session === null || typeof session !== 'object' || !Number.isSafeInteger(session.pid) || typeof session.lstart !== 'string'
    || !nullableString(session.exe) || !nullableString(session.codexHome)) throw new L13StateUnreadable('aSession');
  return { pid: session.pid!, lstart: session.lstart, exe: session.exe, codexHome: session.codexHome };
}

function parseTransport(value: string | null): Exclude<L13Transport, { kind: 'not-sent' }> | null {
  if (value === null) return null;
  const transport = parseJson('transport', value) as { kind?: unknown; status?: unknown } | null;
  if (transport?.kind === 'unknown') return { kind: 'unknown' };
  if (transport?.kind === 'reached' && Number.isSafeInteger(transport.status)) return { kind: 'reached', status: transport.status as number };
  throw new L13StateUnreadable('transport');
}

function parseCloses(value: string | null): L13Close[] {
  if (value === null) return [];
  const closes = parseJson('closes', value);
  const valid = Array.isArray(closes) && closes.every((close: Partial<L13Close>) => close !== null && typeof close === 'object'
    && typeof close.attemptId === 'string' && CLOSE_CLASSES.has(close.class as string) && typeof close.code === 'string'
    && Number.isSafeInteger(close.at));
  if (!valid) throw new L13StateUnreadable('closes');
  return closes as L13Close[];
}

function readAttempt(read: Read, aSession: L13PaneSession | null): L13Attempt | null {
  const id = read('attemptId');
  const phase = read('state');
  if (id === null || phase === null || phase === 'closed') return null;
  if (!OPEN_PHASES.has(phase)) throw new L13StateUnreadable('state');
  const binding = read('aSessionBinding');
  const keys: L13AttemptKeys = {
    id,
    beginAt: num(read('beginAt')),
    aSlot: read('aSlot') ?? '',
    aLineageFp: read('aLineageFp') ?? '',
    aGrantAt: num(read('aGrantAt')),
    aJwtExp: num(read('aJwtExp')),
    aSessionStartedAt: aSession === null ? null : startTime(aSession.lstart),
    aSessionBinding: binding !== null && BINDINGS.has(binding) ? binding as L13SessionBinding : 'unknown',
  };
  const messageAfterExpAt = num(read('messageAfterExpAt'));
  const sentAt = num(read('sentAt'));
  switch (phase) {
    case 'begun':
      return { ...keys, phase };
    case 'message-marked':
      return { ...keys, phase, messageAfterExpAt };
    case 'sent':
      return { ...keys, phase, messageAfterExpAt, sentAt, transport: parseTransport(read('transport')) };
    default:
      return {
        ...keys, phase: 'refreshed', messageAfterExpAt, sentAt,
        forcedRefreshAt: num(read('aForcedRefreshAt')), successorFp: read('aForcedRefreshSuccessorFp'),
      };
  }
}

function readStored(db: DatabaseSync): L13Stored {
  const config = reader(db);
  const read = attemptKey(config);
  const aSession = parseSession(read('aSession'));
  const findingCode = read('findingCode');
  const findingAt = read('findingAt');
  const receipt = config('codex.l13VerifiedAt');
  return {
    state: {
      attempt: readAttempt(read, aSession),
      closes: parseCloses(read('closes')),
      finding: findingCode === null && findingAt === null ? null : { code: (findingCode ?? 'unknown') as L13Finding, at: num(findingAt) },
      // Any receipt row, even one that does not parse, refuses a new attempt.
      verifiedAt: receipt === null ? null : codexL13ReceiptAt(receipt) ?? 0,
    },
    aSession,
    aSlot: read('aSlot'),
  };
}

function attemptValues(attempt: L13Attempt): Array<[string, string | null]> {
  const values: Array<[string, string | null]> = [
    ['attemptId', attempt.id], ['state', attempt.phase], ['beginAt', String(attempt.beginAt)], ['aSlot', attempt.aSlot],
    ['aLineageFp', attempt.aLineageFp], ['aGrantAt', String(attempt.aGrantAt)], ['aJwtExp', String(attempt.aJwtExp)],
    ['aSessionBinding', attempt.aSessionBinding],
  ];
  if (attempt.phase !== 'begun') values.push(['messageAfterExpAt', String(attempt.messageAfterExpAt)]);
  if (attempt.phase === 'sent' || attempt.phase === 'refreshed') values.push(['sentAt', String(attempt.sentAt)]);
  if (attempt.phase === 'sent') values.push(['transport', attempt.transport === null ? null : JSON.stringify(attempt.transport)]);
  if (attempt.phase === 'refreshed') {
    values.push(['aForcedRefreshAt', String(attempt.forcedRefreshAt)], ['aForcedRefreshSuccessorFp', attempt.successorFp]);
  }
  return values;
}

const samePhase = (left: L13Attempt | null, right: L13Attempt | null): boolean =>
  left?.id === right?.id && left?.phase === right?.phase;

export type L13Apply = 'applied' | 'stale' | 'id-reused';

/**
 * Writes the step from `before` to `after`, inside the caller's `BEGIN IMMEDIATE`. A compare-and-set on the open
 * attempt's id and state and on the close count: a `before` that is no longer the stored state writes nothing. A new
 * attempt whose id was ever used writes nothing.
 */
export function applyL13Step(db: DatabaseSync, before: L13State, after: L13State, aSession: L13PaneSession | null): L13Apply {
  const stored = readStored(db);
  if (!samePhase(stored.state.attempt, before.attempt) || stored.state.closes.length !== before.closes.length) return 'stale';
  const set = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const write = (name: string, value: string | null): void => {
    if (value === null) db.prepare('DELETE FROM config WHERE key = ?').run(`${PREFIX}${name}`);
    else set.run(`${PREFIX}${name}`, value);
  };
  const next = after.attempt;
  const added = after.closes.slice(before.closes.length);
  if (next !== null && (before.attempt === null || added.length > 0 || next.id !== before.attempt.id)) {
    const usedIds = [...after.closes.map((close) => close.attemptId), attemptKey(reader(db))('attemptId')];
    if (usedIds.includes(next.id)) return 'id-reused';
    db.prepare(`DELETE FROM config WHERE key LIKE '${PREFIX}%' AND key NOT IN (${KEPT.map(() => '?').join(', ')})`)
      .run(...KEPT.map((name) => `${PREFIX}${name}`));
    write('aSession', aSession === null ? null : JSON.stringify(aSession));
  }
  if (next !== null) for (const [name, value] of attemptValues(next)) write(name, value);
  else if (before.attempt !== null) write('state', 'closed');
  const last = added.at(-1);
  if (last !== undefined) {
    write('closes', JSON.stringify(after.closes));
    write('lastClose', `${last.class}:${last.code}:${last.at}`);
  }
  if (before.finding === null && after.finding !== null) {
    const insert = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING');
    insert.run(`${PREFIX}findingAt`, String(after.finding.at));
    insert.run(`${PREFIX}findingCode`, after.finding.code);
  }
  return 'applied';
}

const WATCH_VERDICTS = new Set<CodexWatchVerdict | null>([
  'confirmed', 'reverted', 'unresolved', 'inconclusive', 'late', 'wiped', 'unknown-live-identity', 'superseded', 'not-admitted',
]);

function switchRowsSince(db: DatabaseSync, since: number): L13SwitchRow[] {
  const rows = db.prepare(`SELECT s.id, s.ts, s.published_at AS publishedAt, s.committed_at AS committedAt, s.trigger, s.outcome,
      s.from_account AS "from", s.to_account AS "to", v.verdict
    FROM switch_log s LEFT JOIN codex_watch_verdicts v ON v.switch_id = s.id
    WHERE s.provider = 'openai-codex' AND (s.ts >= ? OR s.published_at >= ? OR s.committed_at >= ?)
    ORDER BY s.id`).all(since, since, since) as Array<Omit<L13SwitchRow, 'publishedFp' | 'verdict'> & { verdict: string | null }>;
  return rows.map(({ verdict, ...row }) => ({
    ...row,
    publishedFp: null,
    verdict: WATCH_VERDICTS.has(verdict as CodexWatchVerdict) ? verdict as CodexWatchVerdict : null,
  }));
}

/** The facts `--begin` reads from the store, inside its transaction. */
export interface L13BeginStoreFacts {
  activeLogin: string | null;
  aSlotFp: string | null;
  watchOpen: boolean;
  fenceSet: boolean;
  /** The `ts` of A's newest lineage row; NaN when it has none. */
  aGrantAt: number;
  aSpendHeld: boolean;
  stopLatched: boolean;
  chains: CodexSlotLineageChainRow[];
}

export interface L13Transaction {
  readonly stored: L13Stored;
  /** The evidence the findings read: the recovery fence, read inside this transaction, and the switch rows since `since`. */
  evidence(since: number): L13Evidence;
  beginFacts(): L13BeginStoreFacts;
  apply(after: L13State, aSession: L13PaneSession | null): L13Apply;
}

function fenced(db: DatabaseSync, journalDir: string): boolean {
  const read = reader(db);
  return codexRecoveryFenceState(journalDir, { getConfig: read, hasConfig: (key) => read(key) !== null }).state === 'fenced';
}

function activeLoginOf(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT account_id AS accountId FROM active_login WHERE provider = 'openai-codex'").get() as { accountId: string | null } | undefined;
  return row?.accountId ?? null;
}

function slotFingerprint(db: DatabaseSync, accountId: string | null): string | null {
  if (accountId === null) return null;
  const row = db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(accountId) as { fingerprint: string | null } | undefined;
  return row?.fingerprint ?? null;
}

function newestLineageTs(db: DatabaseSync, accountId: string | null): number {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM lineage_log WHERE provider = 'openai-codex' AND account_id = ?").get(accountId) as { ts: number | null };
  return row.ts ?? Number.NaN;
}

function beginFacts(db: DatabaseSync, dbPath: string, journalDir: string): L13BeginStoreFacts {
  const activeLogin = activeLoginOf(db);
  const aSlotFp = slotFingerprint(db, activeLogin);
  const read = reader(db);
  return {
    activeLogin,
    aSlotFp,
    watchOpen: db.prepare('SELECT 1 FROM codex_watch LIMIT 1').get() !== undefined,
    fenceSet: fenced(db, journalDir),
    aGrantAt: newestLineageTs(db, activeLogin),
    aSpendHeld: activeLogin !== null && aSlotFp !== null && codexSpendHeld(read, activeLogin, aSlotFp),
    stopLatched: readCodexLatch(codexStopStoreOn(db, dbPath)).state !== 'clear',
    chains: codexSlotLineageChainsFrom(db),
  };
}

/**
 * Runs `fn` in one `BEGIN IMMEDIATE` on its own connection and commits after `assertHeld`. The journal and recovery
 * fence are read only through the transaction, after it began (D32).
 */
export function withL13Transaction<T>(
  dbPath: string,
  journalDir: string,
  assertHeld: () => void,
  fn: (tx: L13Transaction) => T,
): T {
  const db = openStoreConnection(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const stored = readStored(db);
      const result = fn({
        stored,
        evidence: (since) => ({
          switchInFlight: fenced(db, journalDir),
          switches: switchRowsSince(db, since),
          stop: null,
          samples: [],
          aLineageTs: [],
          pi: 'unknown',
          session: [],
          sessionCoveredTo: 0,
        }),
        beginFacts: () => beginFacts(db, dbPath, journalDir),
        apply: (after, aSession) => applyL13Step(db, stored.state, after, aSession),
      });
      assertHeld();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
      throw error;
    }
  } finally {
    db.close();
  }
}

/** What `--status` reads. */
export interface L13StatusStoreFacts {
  stored: L13Stored;
  /** The A `--status` speaks for: the open or last attempt's, else the live login. */
  a: string | null;
  aSpendHeld: boolean;
  aGrantAt: number;
  slotFps: Map<string, string | null>;
}

/** Reads `--status`'s facts in one read transaction on the caller's read-only connection. */
export function readL13StatusFacts(db: DatabaseSync, liveIdentity: string | null = null): L13StatusStoreFacts {
  db.exec('BEGIN');
  try {
    const stored = readStored(db);
    const a = stored.aSlot ?? liveIdentity;
    const aFp = slotFingerprint(db, a);
    return {
      stored,
      a,
      aSpendHeld: a !== null && aFp !== null && codexSpendHeld(reader(db), a, aFp),
      aGrantAt: newestLineageTs(db, a),
      slotFps: new Map((db.prepare('SELECT account_id AS accountId, fingerprint FROM codex_slots').all() as Array<{ accountId: string; fingerprint: string | null }>)
        .map(({ accountId, fingerprint }) => [accountId, fingerprint])),
    };
  } finally {
    db.exec('ROLLBACK');
  }
}
