import { qlbHomeDir } from '../home';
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

  let result: PiRepairResult;
  const db = openStoreConnection(ctx.config.dbPath, true);
  try {
    result = repairPiPlaceholder(db, provider, piRepairPaths(ctx.config.piAuthJsonPath, qlbHomeDir(ctx.env)));
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'pi-auth-locked') throw error;
    ctx.stderr('pi-auth-locked');
    return 3;
  } finally {
    db.close();
  }

  if (result.state === 'refused') {
    const message = piRepairAdvice(result.code, provider);
    if (json) ctx.stdout(JSON.stringify({ ok: false, provider, code: result.code, message }));
    else ctx.stderr(`qlb pi repair: refused: ${result.code}: ${message}`);
    return 3;
  }
  if (json) ctx.stdout(JSON.stringify({ ok: true, provider, ...result }));
  else if (result.state === 'present') ctx.stdout(`${provider}: placeholder already in auth.json; nothing changed`);
  else {
    ctx.stdout(`${provider}: placeholder restored (${result.fault})`);
    if (result.keptAt !== undefined) ctx.stdout(`The login it replaced is kept at ${result.keptAt}; delete that file when you no longer need it.`);
  }
  return 0;
}

const command: CommandDefinition = { name: 'pi repair', execute: executePiRepair };
export default command;
