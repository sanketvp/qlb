import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type AutoswitchSwitchDecision } from './autoswitch';
import { withProperLockfile } from './cc-locks';
import { atomicWriteText, errno, fsyncDirSync, mkdirDurable, type ParentSync } from './fsutil';
import { qlbHomeDir } from './home';

const MAX_SWITCH_ATTEMPT_ID_LENGTH = 4 * 1024;
export type SwitchDecisionTrigger = AutoswitchSwitchDecision['leftTrigger'];
const DECISION_TRIGGERS: Record<SwitchDecisionTrigger, true> = {
  proactive: true, 'at-limit': true, failover: true, 'consume-first': true, parked: true,
};
export const SWITCH_DECISION_TRIGGERS = Object.keys(DECISION_TRIGGERS) as SwitchDecisionTrigger[];

export function isSwitchAttemptId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SWITCH_ATTEMPT_ID_LENGTH;
}
export function isSwitchDecisionTrigger(value: unknown): value is SwitchDecisionTrigger {
  return typeof value === 'string' && Object.hasOwn(DECISION_TRIGGERS, value);
}

const ownerHandle = Symbol('switch-journal-owner');

export interface SwitchJournalOptions {
  journalDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fsyncDirectory?: (path: string) => void;
  ownerLockTimeoutMs?: number;
  ownerLockStalenessMs?: number;
  ownerLockRetryMinMs?: number;
  ownerLockRetryJitterMs?: number;
  onOwnerLockCompromised?: (error: Error) => void;
}

export type SwitchJournalRead<J> =
  | { state: 'absent' }
  | { state: 'ok'; journal: J }
  | { state: 'malformed' };

export interface HeldSwitchJournalOwner<P extends string> {
  readonly [ownerHandle]: P;
  readonly journalDir: string;
  assertHeld(): void;
}

export interface SwitchJournalSpec<P extends string, J, O extends SwitchJournalOptions> {
  provider: P;
  file: string;
  label: string;
  parse: (value: unknown, options: O) => J | null;
  ownerLock: { timeoutMs: number; stalenessMs: number };
}

export function assertNotSymlink(path: string, what: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${what} must not be a symlink`);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
  }
}

export function switchJournalStore<P extends string, J, O extends SwitchJournalOptions>(spec: SwitchJournalSpec<P, J, O>) {
  const dir = (options: SwitchJournalOptions = {}): string =>
    options.journalDir ? resolve(options.journalDir) : join(options.home ?? qlbHomeDir(options.env), '.qlb', 'journal');
  const path = (options: SwitchJournalOptions = {}): string => join(dir(options), spec.file);
  const ownerLockPath = (options: SwitchJournalOptions = {}): string => `${path(options)}.lock`;

  const assertDir = (options: SwitchJournalOptions): string => {
    const journalDir = dir(options);
    try {
      if (!lstatSync(journalDir).isDirectory()) throw new Error(`${spec.label} directory must be a real directory, not a file or a symlink`);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
    return journalDir;
  };

  const createDir = (options: SwitchJournalOptions, parentSync: ParentSync): string => {
    mkdirDurable(assertDir(options), 0o700, options.fsyncDirectory ?? fsyncDirSync, parentSync);
    const journalDir = assertDir(options);
    chmodSync(journalDir, 0o700);
    return journalDir;
  };

  const ensureDir = (options: SwitchJournalOptions): string => createDir(options, 'created-levels-and-parent');

  const fsync = (options: SwitchJournalOptions, sync: (path: string) => void = fsyncDirSync): void =>
    (options.fsyncDirectory ?? sync)(dir(options));

  const read = (options: O): SwitchJournalRead<J> => {
    try {
      assertDir(options);
      const journal = spec.parse(JSON.parse(readFileSync(path(options), 'utf8')), options);
      return journal === null ? { state: 'malformed' } : { state: 'ok', journal };
    } catch (error) {
      return errno(error) === 'ENOENT' ? { state: 'absent' } : { state: 'malformed' };
    }
  };

  const persist = (journal: J, options: O): J => {
    const parsed = spec.parse(journal, options);
    if (parsed === null) throw new Error(`Invalid ${spec.label}`);
    const journalDir = ensureDir(options);
    const target = path({ ...options, journalDir });
    assertNotSymlink(target, `${spec.label} path`);
    atomicWriteText(target, `${JSON.stringify(parsed)}\n`, {
      mode: 0o600, followSymlinks: false, reportEveryFailure: true, syncDirectory: options.fsyncDirectory ?? fsyncDirSync,
    });
    return parsed;
  };

  const withOwner = async <T>(options: SwitchJournalOptions, fn: (held: HeldSwitchJournalOwner<P>) => Promise<T> | T): Promise<T> => {
    const journalDir = createDir(options, 'created-levels');
    return withProperLockfile(ownerLockPath({ ...options, journalDir }), {
      timeoutMs: options.ownerLockTimeoutMs ?? spec.ownerLock.timeoutMs,
      stalenessMs: options.ownerLockStalenessMs ?? spec.ownerLock.stalenessMs,
      retryMinMs: options.ownerLockRetryMinMs, retryJitterMs: options.ownerLockRetryJitterMs,
      onCompromised: (error) => { options.onOwnerLockCompromised?.(error); },
    }, async (proper) => {
      const result = await fn({ [ownerHandle]: spec.provider, journalDir, assertHeld: () => proper.assertNotCompromised() });
      proper.assertNotCompromised();
      return result;
    });
  };

  const assertOwner = (held: HeldSwitchJournalOwner<P>, options: SwitchJournalOptions): void => {
    if (!held || held[ownerHandle] !== spec.provider || held.journalDir !== dir(options)) {
      throw new Error(`${spec.label} owner lock must be held`);
    }
    held.assertHeld();
  };

  const unlink = (options: SwitchJournalOptions): boolean => {
    assertDir(options);
    try {
      unlinkSync(path(options));
      return true;
    } catch (error) {
      if (errno(error) === 'ENOENT') return false;
      throw error;
    }
  };

  return { dir, path, ownerLockPath, assertDir, ensureDir, fsync, read, persist, withOwner, assertOwner, unlink };
}
