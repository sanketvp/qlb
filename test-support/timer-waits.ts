import { performance } from 'node:perf_hooks';

/**
 * Sums the in-process waits that finish while installed: global `setTimeout` callbacks that fire,
 * `node:timers/promises` `setTimeout` promises that resolve, and `Atomics.wait` calls. A test bounds
 * the waiting the code asked for with it, which load cannot stretch the way it stretches a wall
 * clock. It cannot see a child process that sleeps or a synchronous busy loop.
 * `counts` decides, when a wait starts, whether it belongs to the code under test.
 */
export function recordTimerWaits(counts: () => boolean = () => true): { waitedMs(): number; restore(): void } {
  const timersPromises = require('node:timers/promises') as { setTimeout: (ms?: number, ...rest: unknown[]) => Promise<unknown> };
  const originalTimeout = globalThis.setTimeout;
  const originalDelay = timersPromises.setTimeout;
  const originalAtomicsWait = Atomics.wait;
  let waited = 0;

  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!counts()) return originalTimeout(callback, ms, ...args);
    return originalTimeout((...fired: unknown[]) => {
      waited += Math.max(0, ms ?? 0);
      callback(...fired);
    }, ms, ...args);
  }) as unknown as typeof setTimeout;

  timersPromises.setTimeout = (ms?: number, ...rest: unknown[]) => {
    const delay = originalDelay(ms, ...rest);
    if (!counts()) return delay;
    return delay.then((value) => {
      waited += Math.max(0, ms ?? 0);
      return value;
    });
  };

  Atomics.wait = ((typedArray: Int32Array, index: number, value: number, timeout?: number) => {
    if (!counts()) return originalAtomicsWait(typedArray, index, value, timeout);
    const started = performance.now();
    const result = originalAtomicsWait(typedArray, index, value, timeout);
    waited += result === 'timed-out' && timeout !== undefined ? timeout : performance.now() - started;
    return result;
  }) as typeof Atomics.wait;

  return {
    waitedMs: () => waited,
    restore: () => {
      globalThis.setTimeout = originalTimeout;
      timersPromises.setTimeout = originalDelay;
      Atomics.wait = originalAtomicsWait;
    },
  };
}
