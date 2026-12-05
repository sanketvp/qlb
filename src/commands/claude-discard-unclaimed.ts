import { join } from 'node:path';
import { ClaudeSwitchLockLost } from '../cc-locks';
import { ClaudeSlots, isReadableUnclaimedStashId, SqliteClaudeSlotRepository, type DiscardUnclaimedProof } from '../cc-slots';
import { qlbHomeDir } from '../home';
import { platformKeychain } from '../keychain';
import type { CommandContext, CommandDefinition } from '../registry';
import { openStore } from '../store';

export interface ClaudeDiscardUnclaimedDeps {
  discard: (stashId: string, slot: string) => Promise<{ proof: DiscardUnclaimedProof }>;
}

const PROOF_TEXT: Record<DiscardUnclaimedProof, string> = {
  spent: 'its refresh token was already sent',
  rejected: 'Anthropic rejected its refresh token',
  held: 'its slot holds the same refresh token',
  'body-gone': 'its body was already gone, so only its index row was removed',
};

function defaultDeps(ctx: CommandContext): ClaudeDiscardUnclaimedDeps {
  const store = openStore(ctx.config.dbPath);
  store.close();
  const repository = SqliteClaudeSlotRepository.open(ctx.config.dbPath);
  const slots = new ClaudeSlots({
    backend: platformKeychain,
    repository,
    stashDir: join(qlbHomeDir(ctx.env), '.qlb', 'unclaimed'),
  });
  return {
    async discard(stashId: string, slot: string) {
      try {
        return await slots.discardUnclaimed(stashId, slot);
      } finally {
        repository.close();
      }
    },
  };
}

export async function runClaudeDiscardUnclaimedCommand(
  args: string[],
  ctx: CommandContext,
  deps?: ClaudeDiscardUnclaimedDeps,
): Promise<number> {
  if (args.length !== 2 || !isReadableUnclaimedStashId(args[0]) || !args[1] || /[\0/\\:]/.test(args[1])) {
    ctx.stderr('qlb claude discard-unclaimed: expected <stash> <slot>');
    return 2;
  }
  const [stashId, slot] = args;
  try {
    const { proof } = await (deps ?? defaultDeps(ctx)).discard(stashId, slot);
    ctx.stdout(`discarded unclaimed Claude stash ${stashId}: ${PROOF_TEXT[proof]}`);
    return 0;
  } catch (error) {
    if (error instanceof ClaudeSwitchLockLost && error.wrote) {
      ctx.stderr(`qlb claude discard-unclaimed: ${error.message} Run the same command again to finish the discard.`);
      return 1;
    }
    ctx.stderr(`qlb claude discard-unclaimed: ${error instanceof Error ? error.message : 'failed'}`);
    return 3;
  }
}

const command: CommandDefinition = {
  name: 'claude discard-unclaimed',
  execute: runClaudeDiscardUnclaimedCommand,
};

export default command;
