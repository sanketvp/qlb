import { isWhitespaceFreeId } from '../codex-auth';
import { CODEX_SWITCH_COMMAND_ENABLED, codexOldAccountLine, codexRecoveryFenceMessage, listCodexOldAccountSessions, switchCodex, type CodexOldAccountSession, type CodexSwitchDeps, type CodexSwitchLatch, type CodexSwitchResult } from '../codex-switch';
import { codexSwitchBinding, type CodexSwitchBindingOptions } from '../codex-switch-binding';
import { isCodexStopPointer } from '../codex-stop';
import { openStore, type Store } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

type ParsedArgs = { target: string; json: boolean };

const NOT_ENABLED = "qlb switch openai-codex is not enabled yet: it turns on together with QLB's background checks (C8).";

export interface SwitchOpenAiCodexCommandDeps extends CodexSwitchBindingOptions {
  /** C8 is the only production owner permitted to activate this command. */
  enabled?: boolean;
  openStore?: typeof openStore;
  switchCodex?: typeof switchCodex;
  listCodexOldAccountSessions?: typeof listCodexOldAccountSessions;
  codexOldAccountLine?: typeof codexOldAccountLine;
  /** Construction seam covering the engine's filesystem, process, Keychain and HTTP dependencies. */
  makeSwitchDeps?: (ctx: CommandContext, store: Store) => Promise<CodexSwitchDeps> | CodexSwitchDeps;
}

function parse(args: string[]): ParsedArgs | null {
  if (!isWhitespaceFreeId(args[0]) || args[0].startsWith('-')) return null;
  let json = false;
  let triggerSeen = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json' && !json) { json = true; continue; }
    if (arg === '--trigger' && !triggerSeen && args[index + 1] === 'manual') {
      triggerSeen = true;
      index += 1;
      continue;
    }
    return null;
  }
  return { target: args[0], json };
}

function usage(ctx: CommandContext): number {
  ctx.stderr('usage: qlb switch openai-codex <slot-id> [--trigger manual] [--json]');
  return 2;
}

function safeReason(reason: string | undefined): string | undefined {
  return reason !== undefined && /^[a-z0-9-]+$/.test(reason)
    && !/(token|secret|credential|access|refresh)/i.test(reason) ? reason : undefined;
}

function safeMessage(message: string | undefined): string | undefined {
  // Engine messages are fixed operator guidance. Do not print arbitrary error text.
  const reason = safeReason(/^Codex switch recovery needs you \(([^)]*)\)/.exec(message ?? '')?.[1]);
  return reason !== undefined && message === codexRecoveryFenceMessage(reason) ? message : undefined;
}

/** A stop's evidence pointer as the sweep (`<table>:<id>`) or the doctor gate writes it; anything else is not printed. */
function safePointer(pointer: string | null): string | null {
  return pointer !== null && isCodexStopPointer(pointer) ? pointer : null;
}

function safeLatch(latch: CodexSwitchLatch | undefined): CodexSwitchLatch | undefined {
  if (latch === undefined) return undefined;
  if (latch.state === 'set') return { state: 'set', newestStopId: latch.newestStopId, evidence: safePointer(latch.evidence) };
  return { state: 'unknown', reason: safeReason(latch.reason) ?? 'unrecognized' };
}

/** R13: which stop latched qlb, and the way out. */
function latchLine(latch: CodexSwitchLatch | undefined): string | undefined {
  const safe = safeLatch(latch);
  if (safe === undefined) return undefined;
  if (safe.state === 'set') {
    return `latched by stop ${safe.newestStopId} (evidence ${safe.evidence ?? 'unrecognized'}); see qlb codex stage report, then qlb codex latch clear --through ${safe.newestStopId} --reason <text>`;
  }
  return safe.reason === 'initialize-required'
    ? 'the latch state is unknown (initialize-required); see qlb codex stage report, then qlb codex latch clear --initialize --reason <text>'
    : `the latch state is unknown (${safe.reason}); see qlb codex stage report`;
}

function receipt(
  result: CodexSwitchResult,
  to: string,
  oldAccountPids: number[],
): Record<string, unknown> {
  const latch = safeLatch(result.latch);
  return {
    outcome: result.outcome,
    from: result.from,
    to,
    switchId: result.switchId ?? null,
    ...(safeReason(result.reason) === undefined ? {} : { reason: safeReason(result.reason) }),
    ...(safeMessage(result.message) === undefined ? {} : { message: safeMessage(result.message) }),
    watch: result.watch ?? null,
    ...(latch === undefined ? {} : { latch }),
    lockLostAfterCommit: result.lockLostAfterCommit === true,
    oldAccountPids,
  };
}

function recoveryFenceMessage(result: CodexSwitchResult): string | undefined {
  const message = safeMessage(result.message);
  if (message !== undefined) return message;
  const reason = result.watch?.state === 'unresolved' ? safeReason(result.watch.reason) : undefined;
  return reason === undefined ? undefined : codexRecoveryFenceMessage(reason);
}

function exitCode(result: CodexSwitchResult, fenced: boolean): 0 | 1 | 3 {
  if (fenced || result.outcome === 'refused') return 3;
  if (result.lockLostAfterCommit) return 1;
  if (result.outcome === 'ok' || result.outcome === 'noop') return 0;
  return 1;
}

/** `qlb switch openai-codex <slot-id> [--trigger manual] [--json]` (C6-24). */
export function createSwitchOpenAiCodexCommand(deps: SwitchOpenAiCodexCommandDeps = {}): CommandDefinition {
  return {
    name: 'switch openai-codex',
    async execute(args: string[], ctx: CommandContext): Promise<number> {
      // Dark launch is intentionally before parsing, store opening, process
      // inspection and every other side effect.
      if (!(deps.enabled ?? CODEX_SWITCH_COMMAND_ENABLED)) {
        ctx.stderr(NOT_ENABLED);
        return 3;
      }
      const parsed = parse(args);
      if (!parsed) return usage(ctx);

      const store = (deps.openStore ?? openStore)(ctx.config.dbPath);
      try {
        // Injected engine deps own their complete test topology.
        const engineDeps = deps.makeSwitchDeps
          ? await deps.makeSwitchDeps(ctx, store)
          : await codexSwitchBinding(ctx, deps).switchDeps(store);
        const result = await (deps.switchCodex ?? switchCodex)(engineDeps, { target: parsed.target, trigger: 'manual' });
        const from = result.from;
        let oldSessions: CodexOldAccountSession[] = [];
        let oldAccountLines: string[] = [];
        if (result.outcome === 'reverted-by-codex' && from !== null) {
          oldSessions = await (deps.listCodexOldAccountSessions ?? listCodexOldAccountSessions)(engineDeps, { from });
          oldAccountLines = oldSessions.map((session) => (deps.codexOldAccountLine ?? codexOldAccountLine)(from, session));
        }
        const oldAccountPids = oldSessions.map(({ pid }) => pid);
        const fenceMessage = recoveryFenceMessage(result);
        if (parsed.json) {
          ctx.stdout(JSON.stringify(receipt(result, parsed.target, oldAccountPids)));
        } else if (fenceMessage !== undefined) {
          ctx.stderr(fenceMessage);
        } else {
          const reason = (result.outcome === 'failed' || result.outcome === 'refused') ? safeReason(result.reason) : undefined;
          ctx.stdout(`Codex switch ${from ?? '-'} → ${parsed.target}: ${result.outcome}${reason === undefined ? '' : `: ${reason}`}`);
          const latched = latchLine(result.latch);
          if (latched !== undefined) ctx.stdout(latched);
          if (result.outcome === 'reverted-by-codex') {
            ctx.stdout(`Codex reverted the switch at ${new Date((deps.now ?? Date.now)()).toISOString()}; ${oldSessions.length} sessions on old account`);
            for (const line of oldAccountLines) ctx.stdout(line);
          }
          if (result.watch?.state === 'pending') ctx.stdout(`QLB keeps checking until ${new Date(result.watch.until).toISOString()}`);
          if (result.lockLostAfterCommit) ctx.stdout('the switch committed, but its lock was lost afterwards; run qlb status');
        }
        return exitCode(result, fenceMessage !== undefined);
      } finally {
        store.close();
      }
    },
  };
}

const command = createSwitchOpenAiCodexCommand();
export default command;
