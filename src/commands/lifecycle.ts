import { readClaudeVersion } from '../claude-version';
import { CSWAP_RESTORE_PENDING, FINISH_CSWAP_RESTORE_FIRST, FINISH_RETIREMENT_FIRST, RETIREMENT_IN_PROGRESS, closeLifecycle, markDrillDone, phase } from '../lifecycle';
import { redactError } from '../redact';
import { openStore } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

function emit(ctx: CommandContext, json: boolean, value: unknown, message: string): void {
  if (json) ctx.stdout(JSON.stringify(value));
  else ctx.stderr(message);
}

function parseJson(args: string[]): { json: boolean; args: string[] } {
  return { json: args.includes('--json'), args: args.filter((arg) => arg !== '--json') };
}

function versionFailure(error: unknown, ctx: CommandContext): { code: string; detail?: string } {
  const message = error instanceof Error ? error.message : '';
  if (message === 'exec-seam-required' || message === 'claude-version-empty') return { code: message };
  return { code: 'claude-version-unavailable', detail: redactError(error, ctx.knownSecrets()) };
}

async function execute(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseJson(args);
  const [subcommand, ...rest] = parsed.args;
  if (subcommand === 'sentinels' && rest[0] === 'record' && rest.length === 1) {
    let version: string;
    try {
      version = readClaudeVersion(ctx.claudeVersionRunner, ctx.env);
    } catch (error) {
      const failure = versionFailure(error, ctx);
      const detail = failure.detail ? `; detail: ${failure.detail}` : '';
      emit(ctx, parsed.json, { ok: false, ...failure }, `lifecycle sentinel record refused: ${failure.code}${detail}`);
      return 3;
    }
    const recordedAt = Date.now();
    const store = openStore(ctx.config.dbPath);
    try {
      store.runImmediate(() => {
        store.setConfig('sentinel.claudeCodeVersion', version);
        store.setConfig('sentinel.recordedAt', String(recordedAt));
      });
    } finally { store.close(); }
    const result = { ok: true, claudeCodeVersion: version, recordedAt };
    emit(ctx, parsed.json, result, `lifecycle sentinel recorded: ${result.claudeCodeVersion}`);
    return 0;
  }
  const store = openStore(ctx.config.dbPath);
  try {
    if (subcommand === 'drill-done' && rest.length === 0) {
      const result = markDrillDone(store);
      const refusal = result.code === 'drill-rows-missing'
        ? `lifecycle drill refused: ${result.code}: ${result.missing?.join(',') ?? ''}`
        : `lifecycle drill refused: ${result.code}`;
      emit(ctx, parsed.json, result, result.ok ? 'lifecycle drill recorded' : refusal);
      return result.ok ? 0 : 3;
    }
    if (subcommand === 'close' && rest.length >= 3 && rest[1] === '--note') {
      const id = Number(rest[0]);
      const note = rest.slice(2).join(' ');
      if (!Number.isInteger(id) || id <= 0 || note.length === 0) {
        ctx.stderr('usage: qlb lifecycle close <id> --note <why> [--json]');
        return 2;
      }
      const result = closeLifecycle(store, id, note);
      const refusal = result.code === RETIREMENT_IN_PROGRESS
        ? `lifecycle close refused: ${result.code}; ${FINISH_RETIREMENT_FIRST}`
        : result.code === CSWAP_RESTORE_PENDING
          ? `lifecycle close refused: ${result.code}; ${FINISH_CSWAP_RESTORE_FIRST}`
          : `lifecycle close refused: ${result.code}`;
      emit(ctx, parsed.json, result, result.ok ? 'lifecycle closed' : refusal);
      return result.ok ? 0 : 3;
    }
    if (subcommand === 'status' && rest.length === 0) {
      emit(ctx, parsed.json, phase(store), `lifecycle: ${phase(store).state}`);
      return 0;
    }
  } finally { store.close(); }
  ctx.stderr('usage: qlb lifecycle status|drill-done|sentinels record|close <id> --note <why> [--json]');
  return 2;
}

export function createLifecycleCommand(_deps: unknown = {}): CommandDefinition {
  return { name: 'lifecycle', execute };
}

export default createLifecycleCommand();
