import { DatabaseSync, StatementSync } from 'node:sqlite';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function isLockError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && [SQLITE_BUSY, SQLITE_LOCKED].includes(code & 0xff);
}

/**
 * Counts the SQLITE_BUSY and SQLITE_LOCKED errors any `node:sqlite` connection raises while installed, including
 * ones the code under test catches. Each one ends a busy-handler wait, which runs inside SQLite where neither a
 * timer recorder nor an injected clock can see it, so a test bounds lock waiting with this instead of wall time.
 */
export function recordSqliteContention(): { count(): number; restore(): void } {
  let contended = 0;
  const wrap = <T extends object>(proto: T, name: keyof T & string): () => void => {
    const original = proto[name] as (...args: unknown[]) => unknown;
    proto[name] = function (this: unknown, ...args: unknown[]) {
      try {
        return original.apply(this, args);
      } catch (error) {
        if (isLockError(error)) contended += 1;
        throw error;
      }
    } as T[keyof T & string];
    return () => { proto[name] = original as T[keyof T & string]; };
  };
  const restores = [
    wrap(DatabaseSync.prototype, 'exec'),
    ...(['run', 'get', 'all', 'iterate'] as const).map((name) => wrap(StatementSync.prototype, name)),
  ];
  return {
    count: () => contended,
    restore: () => { for (const restore of restores) restore(); },
  };
}
