import './runtime-guard';

import { runAuto, type LiveBinding } from '../src/auto';
import { productionCodexTickBinding } from '../src/auto/openai-codex';
import { CODEX_REFRESH_DEADLINE_MS, sendCodexRefresh } from '../src/codex-consume';
import { codexHome, NOW } from './codex-auto-home';

/**
 * `qlb auto` with the Codex flag on, over a test home in `root`, for a parent that plays launchd: it sends SIGTERM,
 * then SIGKILL when its exit window ends. The active login is due, so the Codex tick refreshes it and POSTs to `url`.
 * Prints `codex:waiting-for-locks` when the refresh is about to take its locks, and `auto:returned` when the loop has ended.
 */
const [root, url, exitAfterMs] = process.argv.slice(2) as [string, string, string];
const h = codexHome({ root, activeExpiresAt: NOW + 60_000 });
h.stageStart(1);
const anthropic = {
  store: { setConfig: () => {} },
  close: () => {},
  reconcile: async () => {},
  poll: async () => [],
  tick: async () => ({ decision: { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 } }),
} as unknown as LiveBinding;

void runAuto({}, {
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
      transport: (request) => sendCodexRefresh({ ...request, url }, CODEX_REFRESH_DEADLINE_MS, cancel?.exit),
      hooks: { afterCheck: () => { process.stdout.write('codex:waiting-for-locks\n'); } },
    }, cancel),
    steps: { reconcileRecovery: async () => ({ state: 'clear' }), runDueWatches: async () => {} },
  }),
}).then(() => {
  h.close();
  process.stdout.write('auto:returned\n');
});
