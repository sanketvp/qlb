/**
 * The one production binding of the Codex switch engine (CX4). `qlb switch openai-codex`,
 * `qlb codex latch`, `qlb codex verify-l13` and the `qlb auto` Codex tick take the engine deps,
 * the switch and auth locks, the journal directory and the flag from here, so they agree on
 * every one of them.
 */

import { randomUUID } from 'node:crypto';

import type { CodexAuthLockOptions } from './cc-locks';
import type { CodexActiveDeps } from './codex-active';
import { readCodexAuthStableWithStat } from './codex-auth';
import { CODEX_REFRESH_DEADLINE_MS, sendCodexRefresh } from './codex-consume';
import { list as listCodexSessions } from './codex-sessions';
import { CodexSlots } from './codex-slots';
import { readBuildStamp } from './codex-stop';
import { CODEX_RUN_SEAL, CODEX_SWITCH_COMMAND_ENABLED, withCodexSwitchLocks, type CodexSwitchDeps } from './codex-switch';
import { codexSwitchJournalDir } from './codex-switch-journal';
import { resolveCodexAuthPath } from './config';
import { listCswapProcesses } from './cswap-processes';
import { platformKeychain } from './keychain';
import { assertAdmitted, phase } from './lifecycle';
import { ownStartTime, provenLiveness } from './process-sighting';
import type { CommandContext } from './registry';
import type { Store } from './store';

export interface CodexSwitchBindingOptions {
  /** Defaults to `CODEX_SWITCH_COMMAND_ENABLED`. */
  enabled?: boolean;
  now?: () => number;
  randomUUID?: () => string;
  ownStartTime?: typeof ownStartTime;
  /** Where the engine's stop and refresh lines go. Unset, the stop sweep appends its lines to `auto.log` beside the store and the active refresh writes none. */
  autoLog?: (line: string) => void;
}

/**
 * One set of engine deps: the switch engine's and the active refresh's, frozen so no caller can replace a field, and
 * sealed so an engine entry refuses a copy that replaces the attempt or journal directory.
 */
export type CodexProductionDeps = Readonly<CodexSwitchDeps & CodexActiveDeps & { store: Store }>;

/** How a caller that may be stopped ends its Codex work. */
export interface CodexEngineCancel {
  /** Aborted when the caller is stopping: no lock is waited for, and no refresh is sent, after it. */
  stop: AbortSignal;
  /** Aborted when a refresh already sent must end so the locks are released before the process is killed. */
  exit: AbortSignal;
  /**
   * True once the exit cut is due, by the clock: a synchronous step keeps the cut's timer from aborting `exit`, so a
   * check between two such steps reads this. No persistence step starts once it is true.
   */
  exitDue: () => boolean;
}

export interface CodexSwitchBinding {
  readonly flagEnabled: boolean;
  readonly now: () => number;
  readonly journalDir: string;
  readonly authLockOptions: CodexAuthLockOptions;
  /** The Codex switch and auth locks, in the order every switch takes them. */
  readonly withLocks: <T>(dbPath: string, fn: (assertHeld: () => void) => Promise<T> | T) => Promise<T>;
  /** The engine deps for one `switchCodex` call or one auto tick: a fresh attempt id and this process's incarnation. */
  readonly switchDeps: (store: Store, cancel?: CodexEngineCancel) => Promise<CodexProductionDeps>;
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
  const switchDeps = async (store: Store, cancel?: CodexEngineCancel): Promise<CodexProductionDeps> => {
    const authPath = resolveCodexAuthPath(ctx.env, ctx.config);
    const attempt = (options.randomUUID ?? randomUUID)();
    return Object.freeze(mark({
      store,
      readLive: () => readCodexAuthStableWithStat(authPath),
      cswapProcesses: listCswapProcesses,
      now,
      attempt,
      dbPath: store.dbPath,
      slots: new CodexSlots({ keychain: platformKeychain }),
      keychain: platformKeychain,
      authPath,
      authLockOptions: cancel ? { ...authLockOptions, signal: cancel.stop } : authLockOptions,
      list: listCodexSessions,
      liveness: provenLiveness,
      transport: cancel ? (request) => sendCodexRefresh(request, CODEX_REFRESH_DEADLINE_MS, cancel.exit) : sendCodexRefresh,
      stop: cancel?.stop,
      exitDue: cancel?.exitDue,
      journalDir,
      admitted: (trigger) => {
        const admission = assertAdmitted(store, trigger === 'manual' ? 'switch:manual' : 'switch:auto');
        return { ok: admission.ok, reason: admission.code?.replace(/^phase=/, 'phase-') };
      },
      flagEnabled,
      buildStamp: readBuildStamp(),
      // Lifecycle id 0 is the synthetic pre-cutover row: no lifecycle.
      lifecycleId: () => phase(store).id || null,
      // Read only when a journal is written, so a caller that never publishes never runs `ps`.
      ownStartTime: options.ownStartTime ?? ownStartTime,
      autoLog: options.autoLog,
      [CODEX_RUN_SEAL]: Object.freeze({ attempt, journalDir }),
    } satisfies CodexSwitchDeps & CodexActiveDeps));
  };
  return Object.freeze(mark({ flagEnabled, now, journalDir, authLockOptions, withLocks, switchDeps }));
}
