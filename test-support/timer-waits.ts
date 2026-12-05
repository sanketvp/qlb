/**
 * Sums the delays of the global `setTimeout` timers that fire while installed. A test bounds the
 * waiting the code asked for with it, which load cannot stretch the way it stretches a wall clock.
 * `counts` decides, when a timer is scheduled, whether it belongs to the code under test.
 */
export function recordTimerWaits(counts: () => boolean = () => true): { waitedMs(): number; restore(): void } {
  const original = globalThis.setTimeout;
  let waited = 0;
  const recording = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!counts()) return original(callback, ms, ...args);
    return original((...fired: unknown[]) => {
      waited += Math.max(0, ms ?? 0);
      callback(...fired);
    }, ms, ...args);
  };
  globalThis.setTimeout = recording as unknown as typeof setTimeout;
  return { waitedMs: () => waited, restore: () => { globalThis.setTimeout = original; } };
}
