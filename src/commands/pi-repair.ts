import { qlbHomeDir } from '../home';
import { PI_AUTH_SYMLINK_CHAIN } from '../pi-migrate';
import { PI_REPAIR_PROVIDERS, piRepairAdvice, piRepairPaths, repairPiPlaceholder, type PiRepairResult } from '../pi-repair';
import { openStoreConnection } from '../store';
import type { CommandContext, CommandDefinition } from '../registry';

export function executePiRepair(args: string[], ctx: CommandContext): number {
  const json = args.includes('--json');
  const [name, ...rest] = args.filter((arg) => arg !== '--json');
  const provider = PI_REPAIR_PROVIDERS.find((candidate) => candidate === name);
  if (!provider || rest.length > 0) {
    ctx.stderr(`usage: qlb pi repair ${PI_REPAIR_PROVIDERS.join('|')} [--json]`);
    return 2;
  }

  const nameKept = (keptAt: string): void => ctx.stderr(`A copy of the auth.json it read is kept whole, logins included, at ${keptAt}.`);
  const refuse = (code: string, message: string, keptAt?: string): number => {
    if (json) ctx.stdout(JSON.stringify({ ok: false, provider, code, message, keptAt }));
    else {
      ctx.stderr(`qlb pi repair: refused: ${code}: ${message}`);
      if (keptAt !== undefined) nameKept(keptAt);
    }
    return keptAt === undefined ? 3 : 1;
  };

  let result: PiRepairResult;
  const db = openStoreConnection(ctx.config.dbPath, true);
  try {
    result = repairPiPlaceholder(db, provider, piRepairPaths(ctx.config.piAuthJsonPath, qlbHomeDir(ctx.env)));
  } catch (error) {
    const { code, keptAt } = error as { code?: unknown; keptAt?: string };
    if (code === 'pi-auth-locked') return refuse('pi-auth-locked', 'Pi or another QLB run holds the auth lock; try again');
    if (code === PI_AUTH_SYMLINK_CHAIN) return refuse(code, piRepairAdvice(code, provider));
    if (keptAt !== undefined) nameKept(keptAt);
    throw error;
  } finally {
    db.close();
  }

  if (result.state === 'refused') return refuse(result.code, piRepairAdvice(result.code, provider), result.keptAt);
  if (json) ctx.stdout(JSON.stringify({ ok: true, provider, ...result }));
  else if (result.state === 'present') ctx.stdout(`${provider}: placeholder already in auth.json; nothing changed`);
  else {
    ctx.stdout(`${provider}: placeholder restored (${result.fault})`);
    if (result.keptAt !== undefined) ctx.stdout(`The auth.json it changed is kept whole, logins included, at ${result.keptAt}; delete that file when you no longer need it.`);
  }
  return 0;
}

const command: CommandDefinition = { name: 'pi repair', execute: executePiRepair };
export default command;
