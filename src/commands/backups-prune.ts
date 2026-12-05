import { applyBackupPrune, formatBytes, planBackupPrune, totalBytes, type BackupGroup } from '../backups';
import { applyPiAuthPrune, planPiAuthPrune } from '../pi-auth-prune';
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

  const { dbPath, piAuthJsonPath, anthropicPoolPath } = ctx.config;
  const plan = planBackupPrune(dbPath, now);
  const piAuth = planPiAuthPrune({ home: ctx.home, dbPath, piAuthJsonPath, anthropicPoolPath }, now);
  const refuse = ({ code, message, dir }: { code: string; message: string; dir: string }): number => {
    if (json) ctx.stdout(JSON.stringify({ ok: false, code, message, dir }));
    else ctx.stderr(`qlb backups prune: refused: ${code}: ${message}`);
    return 3;
  };
  if (plan.state === 'refused') return refuse(plan);
  if (piAuth.state === 'refused') return refuse(piAuth);

  const result = dryRun ? { pruned: plan.prune, failed: [] } : applyBackupPrune(plan);
  const piResult = dryRun ? { pruned: piAuth.prune, failed: [] } : applyPiAuthPrune(piAuth);
  const ok = result.failed.length === 0 && piResult.failed.length === 0;
  if (json) {
    ctx.stdout(JSON.stringify({
      ok,
      dryRun,
      dir: plan.dir,
      pruned: result.pruned.map(group),
      kept: plan.kept.map(({ group: kept, reason }) => ({ name: kept.name, kind: kept.kind, reason })),
      excluded: plan.excluded,
      failed: result.failed.map(({ group: failed, reason }) => ({ name: failed.name, reason })),
      piAuth: {
        dir: piAuth.dir,
        pruned: piResult.pruned.map(({ name, key, size }) => ({ path: name, key, bytes: size })),
        kept: piAuth.kept.map(({ copy, reason }) => ({ path: copy.name, key: copy.key, reason })),
        excluded: piAuth.excluded,
        failed: piResult.failed.map(({ copy, reason }) => ({ path: copy.name, reason })),
      },
    }));
  } else {
    const verb = dryRun ? 'would delete' : 'deleted';
    for (const pruned of result.pruned) ctx.stdout(`${verb} ${pruned.files.map((file) => file.name).join(', ')}`);
    for (const { group: failed, reason } of result.failed) ctx.stderr(`not deleted ${failed.name}: ${reason}`);
    ctx.stdout(`${verb} ${result.pruned.length} database backups (${formatBytes(totalBytes(result.pruned))}) in ${plan.dir}; `
      + `kept ${plan.kept.length}; left ${plan.excluded.length} other entries untouched`);
    for (const copy of piResult.pruned) ctx.stdout(`${verb} pi-auth/by-auth/${copy.name}`);
    for (const { copy, reason } of piResult.failed) ctx.stderr(`not deleted pi-auth/by-auth/${copy.name}: ${reason}`);
    ctx.stdout(`${verb} ${piResult.pruned.length} Pi auth backups (${formatBytes(piResult.pruned.reduce((total, copy) => total + copy.size, 0))}) `
      + `in ${piAuth.dir}; kept ${piAuth.kept.length}; left ${piAuth.excluded.length} other entries untouched`);
  }
  return ok ? 0 : 1;
}

const command: CommandDefinition = { name: 'backups prune', execute: executeBackupsPrune };
export default command;
