import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  commandPresence, isQlbTestMode, readLinuxCredentialKeyId, selectBackendKind, withPinnableLinuxKey, type CommandPresence, type CredentialBackendKind,
} from './credential-backends';
import { comparePin, CREDENTIAL_PIN_KEY, parseCredentialPin, readMachineId, type CredentialPin, type PinComparison } from './credential-pin';
import { probeCswapEvidence, type CswapEvidenceDeps, type CswapSurface } from './cswap-evidence';
import { insertGreenfieldRow, type LifecycleRow } from './lifecycle';
import { GREENFIELD_NOTE } from './lifecycle-read';
import { linuxPortSite, type LinuxPortSite } from './linux-stage';
import { openStore, openStoreConnection } from './store';
import { checkStoreContent, storeContentPaths, storeRowsFinding } from './store-content';
import type { TraceFinding, TraceState } from './trace-state';

export type GreenfieldRefusal =
  | 'greenfield-linux-only' | 'linux-port-dark' | 'greenfield-attestation-missing' | 'greenfield-backend-unknown' | 'greenfield-backend-unsupported'
  | 'greenfield-machine-id-unknown' | 'store-not-empty' | 'store-state-unknown' | 'cswap-trace-present' | 'cswap-trace-unknown'
  | Exclude<PinComparison, 'match'>;

export interface GreenfieldPass { content: TraceState; evidence: TraceState }

/** Everything the entry rule reads. An IO fact is `pending` until the shell has read it. */
export interface GreenfieldEntryFacts {
  site: LinuxPortSite;
  attested: boolean;
  backend: CredentialBackendKind | 'unknown' | 'pending';
  machineId: 'readable' | 'unreadable' | 'pending';
  /** What the store already holds: no greenfield row and pin, an unreadable store, or how its pin compares with this host. */
  initialised: 'none' | 'unknown' | PinComparison | 'pending';
  /** The content and claude-swap evidence passes, in the order taken; the key step sits between the first and the second. */
  passes: readonly GreenfieldPass[];
  key: 'usable' | 'foreign' | 'pending';
  /** The store's rows as the commit transaction sees them. */
  inTransaction: TraceState | 'pending';
}

export type GreenfieldEntryDecision =
  | { kind: 'refuse'; code: GreenfieldRefusal }
  | { kind: 'already-initialised' }
  | { kind: 'continue' }
  | { kind: 'commit' };

const CONTINUE: GreenfieldEntryDecision = { kind: 'continue' };

function refuse(code: GreenfieldRefusal): GreenfieldEntryDecision {
  return { kind: 'refuse', code };
}

function contentRefusal(state: TraceState): GreenfieldRefusal | null {
  if (state === 'present') return 'store-not-empty';
  if (state === 'unknown') return 'store-state-unknown';
  return null;
}

function passRefusal(pass: GreenfieldPass): GreenfieldRefusal | null {
  const content = contentRefusal(pass.content);
  if (content !== null) return content;
  if (pass.evidence === 'present') return 'cswap-trace-present';
  if (pass.evidence === 'unknown') return 'cswap-trace-unknown';
  return null;
}

/**
 * The entry rule (plan r3, C-G), first applicable rule first. A rule whose fact is still `pending` answers `continue`,
 * so the shell reads facts in this order and asks again after each. Only a full set of good facts commits.
 */
export function greenfieldEntryDecision(facts: GreenfieldEntryFacts): GreenfieldEntryDecision {
  if (facts.site.platform !== 'linux') return refuse('greenfield-linux-only');
  if (facts.site.stage === 'dark') return refuse('linux-port-dark');
  if (!facts.attested) return refuse('greenfield-attestation-missing');
  if (facts.backend === 'pending') return CONTINUE;
  if (facts.backend === 'unknown') return refuse('greenfield-backend-unknown');
  if (facts.backend !== 'linux-file') return refuse('greenfield-backend-unsupported');
  if (facts.machineId === 'pending') return CONTINUE;
  if (facts.machineId === 'unreadable') return refuse('greenfield-machine-id-unknown');
  switch (facts.initialised) {
    case 'pending': return CONTINUE;
    case 'match': return { kind: 'already-initialised' };
    case 'unknown': return refuse('store-state-unknown');
    case 'none': break;
    default: return refuse(facts.initialised);
  }
  const [first, second] = facts.passes;
  if (first === undefined) return CONTINUE;
  const firstRefusal = passRefusal(first);
  if (firstRefusal !== null) return refuse(firstRefusal);
  if (facts.key === 'pending') return CONTINUE;
  if (facts.key === 'foreign') return refuse('credential-key-foreign');
  if (second === undefined) return CONTINUE;
  const secondRefusal = passRefusal(second);
  if (secondRefusal !== null) return refuse(secondRefusal);
  if (facts.inTransaction === 'pending') return CONTINUE;
  const transactionRefusal = contentRefusal(facts.inTransaction);
  return transactionRefusal === null ? { kind: 'commit' } : refuse(transactionRefusal);
}

/** The backend `selectBackendKind` picks, or `unknown` when a command lookup it made failed rather than answered. */
function hostBackend(platform: NodeJS.Platform, presence: (name: string) => CommandPresence): CredentialBackendKind | 'unknown' {
  let failed = false;
  const kind = selectBackendKind({
    platform,
    commandExists: (name) => {
      const found = presence(name);
      failed ||= found === 'unknown';
      return found === 'present';
    },
  });
  return failed ? 'unknown' : kind;
}

/** Where a test stops or interleaves an init. */
export type GreenfieldStep = 'first-pass' | 'key-ready' | 'second-pass' | 'row-inserted' | 'pin-written';

export interface GreenfieldDeps {
  site?: LinuxPortSite;
  /** The filesystem root the machine id and the claude-swap probes are read under: `/`, or a test fixture. */
  root?: string;
  commandPresence?: (name: string) => CommandPresence;
  evidence?: Partial<Pick<CswapEvidenceDeps, 'home' | 'env' | 'run' | 'runPs'>>;
  now?: () => number;
  onStep?: (step: GreenfieldStep) => void;
}

/** Where a test preload (`test-support/greenfield-host.ts`) puts its `GreenfieldDeps`; read only in test mode. */
export const GREENFIELD_TEST_HOST = Symbol.for('qlb.greenfieldHost.test');

export const GREENFIELD_ATTESTATION = '--confirm-no-cswap-history';
export const GREENFIELD_EVIDENCE_KEY = 'lifecycle.greenfieldEvidence';

export interface GreenfieldInput {
  attested: boolean;
  dbPath: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

export type GreenfieldOutcome =
  | { kind: 'initialised'; row: LifecycleRow; pin: CredentialPin }
  | { kind: 'already-initialised' }
  | { kind: 'refused'; code: GreenfieldRefusal; findings: TraceFinding<string>[] };

interface PassRecord {
  at: number;
  content: TraceState;
  evidence: { verdict: TraceState; surfaces: TraceFinding<CswapSurface>[] };
}

type Initialised = GreenfieldEntryFacts['initialised'];

function testHost(env: NodeJS.ProcessEnv): GreenfieldDeps {
  const host = isQlbTestMode(env) ? (globalThis as Record<symbol, unknown>)[GREENFIELD_TEST_HOST] : undefined;
  return typeof host === 'object' && host !== null ? host as GreenfieldDeps : {};
}

function readInitialised(db: DatabaseSync, machineId: string, keyId: () => string | null): Initialised {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => name));
  const marked = tables.has('lifecycle')
    && (db.prepare('PRAGMA table_info(lifecycle)').all() as { name: unknown }[]).some((column) => column.name === 'note')
    && db.prepare('SELECT 1 FROM lifecycle WHERE note = ? AND closed_at IS NULL').get(GREENFIELD_NOTE) !== undefined;
  const pin = tables.has('config')
    ? db.prepare('SELECT value FROM config WHERE key = ?').get(CREDENTIAL_PIN_KEY) as { value: unknown } | undefined
    : undefined;
  // A row without its pin, or a pin without its row, is left to the content rule, which refuses both.
  if (!marked || pin === undefined) return 'none';
  return comparePin(typeof pin.value === 'string' ? parseCredentialPin(pin.value) : null, { kind: 'linux-file', machineId, keyId: keyId() });
}

function readInitialisedAt(dbPath: string, machineId: string, keyId: () => string | null): Initialised {
  try {
    lstatSync(dbPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown';
  }
  try {
    const db = openStoreConnection(dbPath, true);
    try { return readInitialised(db, machineId, keyId); } finally { db.close(); }
  } catch {
    return 'unknown';
  }
}

function unsettled(findings: readonly TraceFinding<string>[]): TraceFinding<string>[] {
  return findings.filter((finding) => finding.state !== 'absent');
}

/**
 * `qlb lifecycle init-greenfield` (plan r3, C-G): checks the host, then commits the greenfield row, the credential pin and the
 * evidence record in one transaction. No store is opened until the content rule and the first evidence pass hold, and the
 * credential lock is held from the key step to the commit.
 */
export function initGreenfield(input: GreenfieldInput, deps: GreenfieldDeps = {}): GreenfieldOutcome {
  const options = { ...testHost(input.env), ...deps };
  const site = options.site ?? linuxPortSite();
  const root = options.root ?? '/';
  const now = options.now ?? Date.now;
  const onStep = options.onStep ?? (() => {});
  const qlbDir = join(input.home, '.qlb');
  let facts: GreenfieldEntryFacts = {
    site, attested: input.attested, backend: 'pending', machineId: 'pending', initialised: 'pending', passes: [], key: 'pending', inTransaction: 'pending',
  };
  let findings: TraceFinding<string>[] = [];
  const records: PassRecord[] = [];
  const decide = (learned: Partial<GreenfieldEntryFacts>): GreenfieldEntryDecision => {
    facts = { ...facts, ...learned };
    return greenfieldEntryDecision(facts);
  };
  const settle = (decision: GreenfieldEntryDecision): GreenfieldOutcome | null => {
    if (decision.kind === 'refuse') return { kind: 'refused', code: decision.code, findings };
    return decision.kind === 'already-initialised' ? { kind: 'already-initialised' } : null;
  };
  const takePass = (): GreenfieldPass[] => {
    const content = checkStoreContent(storeContentPaths(input.home, input.dbPath));
    const evidence = probeCswapEvidence({
      platform: site.platform, root, home: options.evidence?.home ?? input.home, env: options.evidence?.env ?? input.env,
      run: options.evidence?.run, runPs: options.evidence?.runPs,
    });
    const verdict = evidence.verdict === 'not-applicable' ? 'unknown' : evidence.verdict;
    const surfaces = evidence.verdict === 'not-applicable' ? [] : evidence.surfaces;
    records.push({ at: now(), content: content.state, evidence: { verdict, surfaces } });
    findings = unsettled([...content.findings, ...surfaces]);
    return [...facts.passes, { content: content.state, evidence: verdict }];
  };

  let outcome = settle(decide({}));
  if (outcome !== null) return outcome;
  const backend = hostBackend(site.platform, options.commandPresence ?? commandPresence);
  outcome = settle(decide({ backend }));
  if (outcome !== null) return outcome;
  const machineId = readMachineId(root);
  outcome = settle(decide({ machineId: machineId === null ? 'unreadable' : 'readable' }));
  if (outcome !== null || machineId === null) return outcome!;
  outcome = settle(decide({ initialised: readInitialisedAt(input.dbPath, machineId, () => readLinuxCredentialKeyId(qlbDir)) }));
  if (outcome !== null) return outcome;
  outcome = settle(decide({ passes: takePass() }));
  if (outcome !== null) return outcome;
  onStep('first-pass');

  openStore(input.dbPath).close();
  return withPinnableLinuxKey(qlbDir, (keyId): GreenfieldOutcome => {
    findings = [];
    const keyed = settle(decide({ key: keyId === null ? 'foreign' : 'usable' }));
    if (keyed !== null || keyId === null) return keyed!;
    onStep('key-ready');
    const rechecked = settle(decide({ initialised: readInitialisedAt(input.dbPath, machineId, () => keyId), passes: takePass() }));
    if (rechecked !== null) return rechecked;
    onStep('second-pass');
    return commit(input.dbPath, { kind: 'linux-file', machineId, keyId });
  });

  function commit(dbPath: string, pin: CredentialPin): GreenfieldOutcome {
    const db = openStoreConnection(dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = storeRowsFinding(db, dbPath);
        findings = unsettled([rows]);
        const decision = decide({ initialised: readInitialised(db, pin.machineId, () => pin.keyId), inTransaction: rows.state });
        if (decision.kind !== 'commit') {
          db.exec('ROLLBACK');
          return settle(decision)!;
        }
        const row = insertGreenfieldRow(db, now());
        onStep('row-inserted');
        const setConfig = db.prepare('INSERT INTO config (key, value) VALUES (?, ?)');
        setConfig.run(CREDENTIAL_PIN_KEY, JSON.stringify(pin));
        onStep('pin-written');
        setConfig.run(GREENFIELD_EVIDENCE_KEY, JSON.stringify({ attestation: GREENFIELD_ATTESTATION, passes: records }));
        db.exec('COMMIT');
        return { kind: 'initialised', row, pin };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
        throw error;
      }
    } finally {
      db.close();
    }
  }
}
