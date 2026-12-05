/**
 * Runs `call` while `hold` keeps a lock. `call` receives `reached` and invokes it once it is
 * about to wait on the lock; `during` then runs, still under the hold, and the hold ends. The
 * order comes from that handshake, not a timer, so a slow call under load cannot find the lock
 * already released (SAN-323).
 */
export async function underHeldLock<T>(
  hold: (fn: () => Promise<void>) => Promise<void>,
  call: (reached: () => void) => Promise<T>,
  during: () => void,
): Promise<T> {
  let reached!: () => void;
  const atLock = new Promise<void>((resolve) => { reached = resolve; });
  let pending: Promise<T> | undefined;
  await hold(async () => {
    pending = call(reached);
    // A call that settles without reaching the lock ends the wait too, so its result fails the test rather than hanging it.
    await Promise.race([atLock, pending.then(() => undefined, () => undefined)]);
    during();
  });
  if (!pending) throw new Error('the hold never ran its callback');
  return pending;
}
