import { resolve } from 'node:path';

type MkdirFn = (path: unknown, ...rest: unknown[]) => Promise<unknown>;

/**
 * Runs `call` while `hold` keeps the lock directory `lockDir`, then runs `during`, still under
 * the hold, once the call has tried that lock and found it held (its `mkdir(lockDir)` failed
 * with EEXIST); then the hold ends. The order comes from observing that contention, not from a
 * timer, so a call slowed by load can neither find the lock released nor have `during` run
 * before it reaches the lock (SAN-323).
 */
export async function underHeldLock<T>(
  lockDir: string,
  hold: (fn: () => Promise<void>) => Promise<void>,
  call: () => Promise<T>,
  during: () => void,
): Promise<T> {
  const fsPromises = require('node:fs/promises') as { mkdir: MkdirFn };
  const target = resolve(lockDir);
  let pending: Promise<T> | undefined;
  await hold(async () => {
    const original = fsPromises.mkdir;
    let contended!: () => void;
    const met = new Promise<void>((settle) => { contended = settle; });
    fsPromises.mkdir = async (path, ...rest) => {
      try {
        return await original(path, ...rest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && resolve(String(path)) === target) contended();
        throw error;
      }
    };
    try {
      pending = call();
      // A call that settles without meeting the held lock ends the wait too, so its result fails the test rather than hanging it.
      await Promise.race([met, pending.then(() => undefined, () => undefined)]);
      during();
    } finally {
      fsPromises.mkdir = original;
    }
  });
  if (!pending) throw new Error('the hold never ran its callback');
  return pending;
}
