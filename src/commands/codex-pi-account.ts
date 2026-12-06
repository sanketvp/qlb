import { isManagedCodexSlot, openPiCodexDbReadOnly, readPiCodexKey, writePiCodexKey, type PiCodexDbRefusal } from '../pi-codex-db';
import { derivePiCodexIdentity } from '../pi-codex-observe';
import { PI_CODEX_EXPECTED_ACCOUNT_KEY, slotIdPrefix } from '../pi-codex-observation';
import type { CommandContext, CommandDefinition } from '../registry';

const USAGE = 'usage: qlb codex pi-account set <slotId> | set --current | clear | show';

type Action = { kind: 'show' | 'clear' | 'set-current' } | { kind: 'set'; slotId: string };

function parse(args: string[]): Action | null {
  const [verb, target] = args;
  if (args.length === 1 && (verb === 'show' || verb === 'clear')) return { kind: verb };
  if (args.length !== 2 || verb !== 'set' || target === undefined) return null;
  return target === '--current' ? { kind: 'set-current' } : { kind: 'set', slotId: target };
}

function expectedLine(slotId: string | null, managed: boolean): string {
  return slotId === null ? 'expected account: unset' : `expected account: ${slotIdPrefix(slotId)} (${managed ? 'managed' : 'unmanaged'})`;
}

function refuse(ctx: CommandContext, refusal: PiCodexDbRefusal): number {
  ctx.stderr(`qlb codex pi-account: ${refusal.kind === 'missing' ? 'no QLB database; run any normal qlb command first' : refusal.reason}`);
  return 1;
}

function show(ctx: CommandContext): number {
  const opened = openPiCodexDbReadOnly(ctx.config.dbPath);
  if (opened.kind === 'missing') {
    ctx.stdout('no QLB database');
    return 0;
  }
  if (opened.kind === 'refused') return refuse(ctx, opened);
  try {
    const expected = readPiCodexKey(opened.db, PI_CODEX_EXPECTED_ACCOUNT_KEY);
    ctx.stdout(expectedLine(expected, expected !== null && isManagedCodexSlot(opened.db, expected)));
    return 0;
  } finally {
    opened.db.close();
  }
}

function write(ctx: CommandContext, slotId: string | null, managed: boolean): number {
  const written = writePiCodexKey(ctx.config.dbPath, PI_CODEX_EXPECTED_ACCOUNT_KEY, slotId);
  if (written.kind !== 'written') return refuse(ctx, written);
  ctx.stdout(expectedLine(slotId, managed));
  return 0;
}

function set(ctx: CommandContext, slotId: string, managedOnly: boolean): number {
  const opened = openPiCodexDbReadOnly(ctx.config.dbPath);
  if (opened.kind !== 'open') return refuse(ctx, opened);
  let managed: boolean;
  try {
    managed = isManagedCodexSlot(opened.db, slotId);
  } finally {
    opened.db.close();
  }
  if (managedOnly && !managed) {
    ctx.stderr('qlb codex pi-account set: not a managed Codex slot; set --current takes Pi\'s own account');
    return 1;
  }
  return write(ctx, slotId, managed);
}

function setCurrent(ctx: CommandContext): number {
  const identity = derivePiCodexIdentity(ctx.config.piAuthJsonPath);
  if (identity.slotId === null) {
    ctx.stderr(`qlb codex pi-account set --current: Pi has no attributable Codex account (${identity.status}); nothing was written`);
    return 1;
  }
  return set(ctx, identity.slotId, false);
}

function run(action: Action, ctx: CommandContext): number {
  switch (action.kind) {
    case 'show': return show(ctx);
    case 'clear': return write(ctx, null, false);
    case 'set': return set(ctx, action.slotId, true);
    case 'set-current': return setCurrent(ctx);
  }
}

export async function runCodexPiAccountCommand(args: string[], ctx: CommandContext): Promise<number> {
  const action = parse(args);
  if (action === null) {
    ctx.stderr(USAGE);
    return 2;
  }
  try {
    return run(action, ctx);
  } catch {
    // Database errors can carry file bytes; print none of them.
    ctx.stderr('qlb codex pi-account: input unavailable');
    return 1;
  }
}

const command: CommandDefinition = { name: 'codex pi-account', execute: runCodexPiAccountCommand };
export default command;
