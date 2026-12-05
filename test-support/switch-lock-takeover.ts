import { utimesSync } from 'node:fs';
import { join } from 'node:path';

import { withClaudeSwitchLock } from '../src/cc-locks';

export function switchLockDir(home: string): string {
  return join(home, '.qlb', 'locks', 'switch-anthropic.lock');
}

/**
 * Grok's sequence: the holder stops touching its lock for two minutes (a Mac
 * sleep or a blocking Keychain prompt), so another QLB process reclaims it as
 * stale and holds it until the test releases it.
 */
export async function takeOverSwitchLock(home: string): Promise<{ release: () => Promise<void> }> {
  const stale = new Date(Date.now() - 120_000);
  utimesSync(switchLockDir(home), stale, stale);
  let acquired!: () => void;
  const entered = new Promise<void>((resolve) => { acquired = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const holding = withClaudeSwitchLock(async () => { acquired(); await released; }, { home });
  await entered;
  return { release: async () => { release(); await holding; } };
}
