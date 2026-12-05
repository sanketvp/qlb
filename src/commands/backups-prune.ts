import { applyBackupPrune, formatBytes, planBackupPrune, totalBytes, type BackupGroup } from '../backups';
import type { CommandContext, CommandDefinition } from '../registry';

const USAGE = 'usage: qlb backups prune [--dry-run] [--json]';

function group({ name, kind, files, bytes }: BackupGroup) {
  return { name, kind, files: files.map((file) => file.name), bytes };
}

export function executeBackupsPrune(args: string[], ctx: CommandContext, now: number = Date.now()): number {
  const dryRun = args.includes('--dry-run');
  const json = args.includes('--json');
  if (args.some((arg) => arg !== '--dry-run' && arg !== '--json')) {
    ctx.stderr(USAGE);
    return 2;
  }

  const plan = planBackupPrune(ctx.config.dbPath, now);
  if (plan.state === 'refused') {
    if (json) ctx.stdout(JSON.stringify({ ok: false, code: plan.code, message: plan.message, dir: plan.dir }));
    else ctx.stderr(`qlb backups prune: refused: ${plan.code}: ${plan.message}`);
    return 3;
  }

  const result = dryRun ? { pruned: plan.prune, failed: [] } : applyBackupPrune(plan);
  if (json) {
    ctx.stdout(JSON.stringify({
      ok: result.failed.length === 0,
      dryRun,
      dir: plan.dir,
      pruned: result.pruned.map(group),
      kept: plan.kept.map(({ group: kept, reason }) => ({ name: kept.name, kind: kept.kind, reason })),
      excluded: plan.excluded,
      failed: result.failed.map(({ group: failed, reason }) => ({ name: failed.name, reason })),
    }));
  } else {
    const verb = dryRun ? 'would delete' : 'deleted';
    for (const pruned of result.pruned) ctx.stdout(`${verb} ${pruned.files.map((file) => file.name).join(', ')}`);
    for (const { group: failed, reason } of result.failed) ctx.stderr(`not deleted ${failed.name}: ${reason}`);
    ctx.stdout(`${verb} ${result.pruned.length} database backups (${formatBytes(totalBytes(result.pruned))}) in ${plan.dir}; `
      + `kept ${plan.kept.length}; left ${plan.excluded.length} other entries untouched`);
  }
  return result.failed.length === 0 ? 0 : 1;
}

const command: CommandDefinition = { name: 'backups prune', execute: executeBackupsPrune };
export default command;
