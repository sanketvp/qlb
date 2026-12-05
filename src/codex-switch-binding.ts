/**
 * The one production binding of the Codex switch engine (CX4). `qlb switch openai-codex`,
 * `qlb codex latch`, `qlb codex verify-l13` and the auto tick (CX12) take the engine deps,
 * the switch and auth locks, the journal directory and the flag from here, so they agree on
 * every one of them.
 */

import { randomUUID } from 'node:crypto';

import type { CodexAuthLockOptions } from './cc-locks';
import { readCodexAuthStableWithStat } from './codex-auth';
import { sendCodexRefresh } from './codex-consume';
import { list as listCodexSessions, processLstart, stillTheSameProcess } from './codex-sessions';
import { CodexSlots } from './codex-slots';
import { readBuildStamp } from './codex-stop';
import { CODEX_SWITCH_COMMAND_ENABLED, withCodexSwitchLocks, type CodexSwitchDeps } from './codex-switch';
import { codexSwitchJournalDir } from './codex-switch-journal';
import { resolveCodexAuthPath } from './config';
import { listCswapProcesses } from './cswap-processes';
import { platformKeychain } from './keychain';
import { assertAdmitted, phase } from './lifecycle';
import type { CommandContext } from './registry';
import type { Store } from './store';

export interface CodexSwitchBindingOptions {
  /** Defaults to `CODEX_SWITCH_COMMAND_ENABLED`. */
  enabled?: boolean;
  now?: () => number;
  randomUUID?: () => string;
  processLstart?: typeof processLstart;
}

export interface CodexSwitchBinding {
  readonly flagEnabled: boolean;
  readonly now: () => number;
  readonly journalDir: string;
  readonly authLockOptions: CodexAuthLockOptions;
  /** The Codex switch and auth locks, in the order every switch takes them. */
  readonly withLocks: <T>(dbPath: string, fn: (assertHeld: () => void) => Promise<T> | T) => Promise<T>;
  /** The engine deps for one `switchCodex` call: a fresh attempt id and this process's incarnation. */
  readonly switchDeps: (store: Store) => Promise<CodexSwitchDeps>;
}

const produced = new WeakSet<object>();

function mark<T extends object>(value: T): T {
  produced.add(value);
  return value;
}

/** Test hook: whether `value` is a binding, its lock function, or switch deps built by `codexSwitchBinding`. */
export function producedByCodexSwitchBinding(value: unknown): boolean {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && produced.has(value);
}

export function codexSwitchBinding(
  ctx: Pick<CommandContext, 'env' | 'config'>,
  options: CodexSwitchBindingOptions = {},
): CodexSwitchBinding {
  const now = options.now ?? Date.now;
  const flagEnabled = options.enabled ?? CODEX_SWITCH_COMMAND_ENABLED;
  const journalDir = codexSwitchJournalDir({ env: ctx.env });
  const authLockOptions: CodexAuthLockOptions = { env: ctx.env };
  const withLocks = mark(<T>(dbPath: string, fn: (assertHeld: () => void) => Promise<T> | T): Promise<T> =>
    withCodexSwitchLocks({ dbPath, authLockOptions }, fn));
  const switchDeps = async (store: Store): Promise<CodexSwitchDeps> => {
    const authPath = resolveCodexAuthPath(ctx.env, ctx.config);
    // Captured before the engine can write a journal, so recovery can tell this process from a recycled pid.
    const lstart = await (options.processLstart ?? processLstart)(process.pid) ?? '';
    return mark({
      store,
      readLive: () => readCodexAuthStableWithStat(authPath),
      cswapProcesses: listCswapProcesses,
      now,
      attempt: (options.randomUUID ?? randomUUID)(),
      dbPath: store.dbPath,
      slots: new CodexSlots({ keychain: platformKeychain }),
      keychain: platformKeychain,
      authPath,
      authLockOptions,
      list: listCodexSessions,
      sameProcess: stillTheSameProcess,
      transport: sendCodexRefresh,
      journalDir,
      admitted: (trigger) => {
        const admission = assertAdmitted(store, trigger === 'manual' ? 'switch:manual' : 'switch:auto');
        return { ok: admission.ok, reason: admission.code?.replace(/^phase=/, 'phase-') };
      },
      flagEnabled,
      buildStamp: readBuildStamp(),
      // Lifecycle id 0 is the synthetic pre-cutover row: no lifecycle.
      lifecycleId: () => phase(store).id || null,
      journalOwner: { pid: process.pid, lstart },
    } satisfies CodexSwitchDeps);
  };
  return mark({ flagEnabled, now, journalDir, authLockOptions, withLocks, switchDeps });
}
