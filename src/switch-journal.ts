import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withProperLockfile } from './cc-locks';
import { atomicWriteText, errno, fsyncDirSync } from './fsutil';
import { qlbHomeDir } from './home';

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

/** Opaque capability valid only in its store's withOwner callback, for that store's provider. */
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

/** One durable, symlink-refusing journal file per provider in the QLB journal directory. */
export function switchJournalStore<P extends string, J, O extends SwitchJournalOptions>(spec: SwitchJournalSpec<P, J, O>) {
  const dir = (options: SwitchJournalOptions = {}): string =>
    options.journalDir || join(options.home ?? qlbHomeDir(options.env), '.qlb', 'journal');
  const path = (options: SwitchJournalOptions = {}): string => join(dir(options), spec.file);
  const ownerLockPath = (options: SwitchJournalOptions = {}): string => `${path(options)}.lock`;

  const assertDir = (options: SwitchJournalOptions): string => {
    const journalDir = dir(options);
    try {
      if (!lstatSync(journalDir).isDirectory()) throw new Error(`${spec.label} directory must be a directory, not a symlink`);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
    return journalDir;
  };

  const ensureDir = (options: SwitchJournalOptions): string => {
    mkdirSync(assertDir(options), { recursive: true, mode: 0o700 });
    const journalDir = assertDir(options);
    chmodSync(journalDir, 0o700);
    return journalDir;
  };

  const fsync = (options: SwitchJournalOptions): void => (options.fsyncDirectory ?? fsyncDirSync)(dir(options));

  /** Reads without treating corrupt, mismatched or obsolete records, or a symlinked directory, as absent. */
  const read = (options: O): SwitchJournalRead<J> => {
    try {
      assertDir(options);
      const journal = spec.parse(JSON.parse(readFileSync(path(options), 'utf8')), options);
      return journal === null ? { state: 'malformed' } : { state: 'ok', journal };
    } catch (error) {
      return errno(error) === 'ENOENT' ? { state: 'absent' } : { state: 'malformed' };
    }
  };

  /** Persists only the parsed fields, never through a symlink, followed by a directory fsync. */
  const persist = (journal: J, options: O): J => {
    const parsed = spec.parse(journal, options);
    if (parsed === null) throw new Error(`Invalid ${spec.label}`);
    const journalDir = ensureDir(options);
    const target = path({ ...options, journalDir });
    assertNotSymlink(target, `${spec.label} path`);
    atomicWriteText(target, `${JSON.stringify(parsed)}\n`, { mode: 0o600, followSymlinks: false });
    fsync({ ...options, journalDir });
    return parsed;
  };

  /** Serializes journal mutations and fails closed if a stale holder was taken over. */
  const withOwner = async <T>(options: SwitchJournalOptions, fn: (held: HeldSwitchJournalOwner<P>) => Promise<T> | T): Promise<T> => {
    const journalDir = ensureDir(options);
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

  /** Removes the journal file; false when it was already gone. */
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
