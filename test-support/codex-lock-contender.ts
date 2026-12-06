import './runtime-guard';

import { ClaudeCodeLockTimeout, withCodexAuthLock } from '../src/cc-locks';

/**
 * Tries once to take the Codex auth lock under `root`, for a parent that puts a fake `ps` first on PATH. Prints
 * `acquired` when it took the lock, or `waited` when the lock stayed held until `timeoutMs` ran out.
 */
const [root, timeoutMs] = process.argv.slice(2) as [string, string];

withCodexAuthLock({ home: root, timeoutMs: Number(timeoutMs) }, () => {
  process.stdout.write('acquired\n');
}).catch((error: unknown) => {
  process.stdout.write(error instanceof ClaudeCodeLockTimeout ? 'waited\n' : `failed: ${String(error)}\n`);
});
