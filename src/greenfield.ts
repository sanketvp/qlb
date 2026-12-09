import type { CredentialBackendKind } from './credential-backends';
import type { CswapEvidenceDeps } from './cswap-evidence';
import type { LifecycleRow } from './lifecycle';
import type { LinuxPortSite } from './linux-stage';
import type { PinComparison, CredentialPin } from './credential-pin';
import type { TraceFinding, TraceState } from './trace-state';

export type GreenfieldRefusal =
  | 'greenfield-linux-only' | 'linux-port-dark' | 'greenfield-attestation-missing' | 'greenfield-backend-unsupported'
  | 'greenfield-machine-id-unknown' | 'store-not-empty' | 'store-state-unknown' | 'cswap-trace-present' | 'cswap-trace-unknown'
  | Exclude<PinComparison, 'match'>;

export interface GreenfieldPass { content: TraceState; evidence: TraceState }

/** Everything the entry rule reads. An IO fact is `pending` until the shell has read it. */
export interface GreenfieldEntryFacts {
  site: LinuxPortSite;
  attested: boolean;
  backend: CredentialBackendKind | 'pending';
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

export function greenfieldEntryDecision(_facts: GreenfieldEntryFacts): GreenfieldEntryDecision {
  throw new Error('not implemented');
}

/** Where a test stops or interleaves an init. */
export type GreenfieldStep = 'first-pass' | 'key-ready' | 'second-pass' | 'row-inserted' | 'pin-written';

export interface GreenfieldDeps {
  site?: LinuxPortSite;
  /** The filesystem root the machine id and the claude-swap probes are read under: `/`, or a test fixture. */
  root?: string;
  backendKind?: () => CredentialBackendKind;
  evidence?: Partial<Pick<CswapEvidenceDeps, 'home' | 'env' | 'run' | 'runPs'>>;
  now?: () => number;
  onStep?: (step: GreenfieldStep) => void;
}

/** Where a test preload (`test-support/greenfield-host.ts`) puts its `GreenfieldDeps`; read only in test mode. */
export const GREENFIELD_TEST_HOST = Symbol.for('qlb.greenfieldHost.test');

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

export function initGreenfield(_input: GreenfieldInput, _deps: GreenfieldDeps = {}): GreenfieldOutcome {
  throw new Error('not implemented');
}
