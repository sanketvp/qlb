import { statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname } from 'node:path';

export class RealHomeInTestError extends Error {
  readonly code = 'REAL_HOME_IN_TEST';

  constructor() {
    super('refusing the real home in a test process: set QLB_TEST_MODE=1 and a temporary QLB_HOME');
    this.name = 'RealHomeInTestError';
  }
}

export function isSandboxedTestProcess(): boolean {
  const inTest = process.env.NODE_TEST_CONTEXT !== undefined || basename(dirname(__dirname)) === 'dist-test';
  return inTest && process.env.QLB_REAL_KEYCHAIN_TESTS !== '1';
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  const [left, right] = [a, b].map((path) => statSync(path, { bigint: true, throwIfNoEntry: false }));
  return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

/** Test-only home override; production always resolves paths from the OS home. */
export function qlbHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.QLB_TEST_MODE === '1' && typeof env.QLB_HOME === 'string' && env.QLB_HOME.length > 0
    ? env.QLB_HOME
    : homedir();
  if (isSandboxedTestProcess() && sameDirectory(home, userInfo().homedir)) throw new RealHomeInTestError();
  return home;
}
