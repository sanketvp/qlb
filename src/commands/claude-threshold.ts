import type { CommandContext, CommandDefinition } from '../registry';

export async function runClaudeThresholdCommand(_args: string[], _ctx: CommandContext): Promise<number> {
  return 1;
}

const command: CommandDefinition = { name: 'claude threshold', execute: runClaudeThresholdCommand };
export default command;
