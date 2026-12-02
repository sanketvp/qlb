import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Leaf module: imports nothing from QLB, so credential-backends can use it
// without a load-order cycle through diagnostics.

const CODESIGN_TIMEOUT_MS = 5_000;

export interface HelperSigningState {
  authority: string;
  binaryHash: string;
  identityHash: string;
}

/** Injectable only to parse captured `codesign` output in hermetic tests. */
export type CodesignSpawn = (
  command: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; killSignal: 'SIGKILL' },
) => {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

export class CodesignIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodesignIncompleteError';
  }
}

const retryable = (detail: string): CodesignIncompleteError =>
  new CodesignIncompleteError(`helper check incomplete: codesign ${detail}; retry`);

function completedCodesign(spawn: CodesignSpawn, args: string[]): ReturnType<CodesignSpawn> {
  let result: ReturnType<CodesignSpawn>;
  try {
    // SIGKILL: spawnSync waits for the child to exit, so a child that ignores SIGTERM would outlive the bound.
    result = spawn('/usr/bin/codesign', args, { encoding: 'utf8', timeout: CODESIGN_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } catch (error) {
    throw retryable(`failed to run (${error instanceof Error ? error.name : typeof error})`);
  }
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') throw new CodesignIncompleteError('helper check unavailable: codesign not found');
  if (code === 'ETIMEDOUT') throw retryable(`timed out after ${CODESIGN_TIMEOUT_MS / 1_000} s`);
  if (result.error) throw retryable(`failed to run (${code ?? result.error.name})`);
  if (result.signal || result.status === null) throw retryable(`was stopped by ${result.signal ?? 'an unknown signal'}`);
  return result;
}

/** Validates the code signature and reads its metadata; no Keychain values are read. */
export function inspectHelperSigning(
  path: string,
  spawn: CodesignSpawn = spawnSync,
): HelperSigningState | null {
  if (!existsSync(path)) return null;
  if (completedCodesign(spawn, ['--verify', '--strict', path]).status !== 0) return null;
  // Authority needs -vv and CDHash needs -vvv on current macOS codesign output.
  const result = completedCodesign(spawn, ['-d', '-vvv', '-r-', path]);
  if (result.status !== 0) return null;
  const details = `${result.stdout?.toString() ?? ''}\n${result.stderr?.toString() ?? ''}`;
  const authority = /^Authority=(.+)$/m.exec(details)?.[1]?.trim();
  const binaryHash = /^CDHash=([0-9a-fA-F]+)$/m.exec(details)?.[1]?.toLowerCase();
  const identityHash = /certificate leaf = H"([0-9a-fA-F]{40})"/.exec(details)?.[1]?.toLowerCase();
  return authority && binaryHash && identityHash ? { authority, binaryHash, identityHash } : null;
}

export type HelperIdentityVerification =
  | { trusted: true }
  | { trusted: false; reason: string };

/** Verifies the helper's exact pinned leaf identity using codesign's requirement evaluator. */
export function verifyHelperIdentity(
  path: string,
  pin: string,
  spawn: CodesignSpawn = spawnSync,
): HelperIdentityVerification {
  if (!/^[0-9a-fA-F]{40}$/.test(pin)) {
    return { trusted: false, reason: 'pinned helper identity is invalid' };
  }
  if (!existsSync(path)) return { trusted: false, reason: 'helper is missing' };
  return completedCodesign(spawn, ['--verify', '--strict', '-R', `=certificate leaf = H"${pin}"`, path]).status === 0
    ? { trusted: true }
    : { trusted: false, reason: 'pinned leaf certificate did not verify' };
}
