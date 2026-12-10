import './runtime-guard';
// Runs the Codex tick, which a Linux build starts from stage m2.
import './linux-port-open';

import { writeSync } from 'node:fs';
import { join } from 'node:path';

import { runAuto, type LiveBinding } from '../src/auto';
import { productionCodexTickBinding } from '../src/auto/openai-codex';
import { CODEX_REFRESH_DEADLINE_MS, sendCodexRefresh } from '../src/codex-consume';
import { codexHome, NOW, SUCCESSOR_REFRESH_TOKEN } from './codex-auto-home';
import { FileKeychain } from './file-keychain';

/**
 * `qlb auto` with the Codex flag on, over a test home in `root`, for a parent that plays launchd: it sends SIGTERM,
 * then SIGKILL when its exit window ends. The active login is due, so the Codex tick refreshes it and POSTs to `url`.
 * Prints `codex:waiting-for-locks` when the refresh is about to take its locks, and `auto:returned` when the loop has ended.
 *
 * `mode`:
 * - `plain`: an in-memory Keychain.
 * - `hang-after-slot-write`: a file Keychain that hangs, holding every lock, once the refreshed login is in the slot and
 *   before its metadata commits, as a Keychain call that never returns would. Prints `keychain:slot-written` first.
 * - `restart`: reopens the home a hung agent left and runs one pass with the production recovery steps.
 */
const [root, url, exitAfterMs, mode = 'plain'] = process.argv.slice(2) as [string, string, string, string?];

class HangAfterSlotWrite extends FileKeychain {
  override setSync(service: string, account: string, jsonValue: string): void {
    super.setSync(service, account, jsonValue);
    if (!service.endsWith(':prev') && jsonValue.includes(SUCCESSOR_REFRESH_TOKEN)) {
      writeSync(1, 'keychain:slot-written\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  }
}

const keychainPath = join(root, 'keychain.json');
const h = mode === 'plain'
  ? codexHome({ root, activeExpiresAt: NOW + 60_000 })
  : codexHome({
    root, activeExpiresAt: NOW + 60_000, reopen: mode === 'restart',
    keychain: mode === 'restart' ? new FileKeychain(keychainPath) : new HangAfterSlotWrite(keychainPath),
  });
if (mode !== 'restart') h.stageStart(1);
const anthropic = {
  store: { setConfig: () => {} },
  close: () => {},
  reconcile: async () => {},
  poll: async () => [],
  tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
} as unknown as LiveBinding;

void runAuto({ once: mode === 'restart' }, {
  env: h.ctx.env,
  config: h.config,
  now: () => NOW,
  assertAdmitted: () => ({ ok: true }),
  listCswapProcesses: () => [],
  log: (line) => { process.stdout.write(`${line}\n`); },
  makeLiveBinding: () => anthropic,
  codexFlagEnabled: true,
  codexExitAfterMs: Number(exitAfterMs),
  makeCodexBinding: () => productionCodexTickBinding(h.ctx, {
    now: () => NOW,
    flagEnabled: true,
    makeEngineDeps: async (store, cancel) => h.engineDeps(store, {
      transport: (request) => sendCodexRefresh({ ...request, url }, CODEX_REFRESH_DEADLINE_MS, cancel.exit),
      hooks: { afterCheck: () => { process.stdout.write('codex:waiting-for-locks\n'); } },
    }, cancel),
    ...(mode === 'restart' ? {} : { steps: { reconcileRecovery: async () => ({ state: 'clear' as const }), runDueWatches: async () => {} } }),
  }),
}).then(() => {
  h.close();
  process.stdout.write('auto:returned\n');
});
