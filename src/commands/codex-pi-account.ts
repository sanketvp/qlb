import type { CommandContext, CommandDefinition } from '../registry';

export async function runCodexPiAccountCommand(_args: string[], ctx: CommandContext): Promise<number> {
  ctx.stderr('qlb codex pi-account: not implemented');
  return 1;
}

const command: CommandDefinition = { name: 'codex pi-account', execute: runCodexPiAccountCommand };
export default command;
