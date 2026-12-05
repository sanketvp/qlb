import { backupsDirFor, backupsUsage, formatBytes, planBackupPrune, totalBytes } from '../backups';
import { planPiAuthPrune, type PiAuthPruneScope } from '../pi-auth-prune';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

export default check('fs:backups');

const WARN_RECLAIMABLE_BYTES = 64 * 1024 * 1024;

function files(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

export function backupsCheck(scope: PiAuthPruneScope, now: number = Date.now()): HealthCheck {
  return guardCheck('fs:backups', () => {
    const dir = backupsDirFor(scope.dbPath);
    const usage = backupsUsage(dir);
    const held = `${files(usage.files)}, ${formatBytes(usage.bytes)} in ${dir}`;
    const plan = planBackupPrune(scope.dbPath, now);
    const piAuth = planPiAuthPrune(scope, now);
    const cannotRun = ({ code, message }: { code: string; message: string }): HealthCheck => (
      { name: 'fs:backups', level: 'INFO', message: `${held}; qlb backups prune cannot run: ${code}: ${message}` });
    if (plan.state === 'refused') return cannotRun(plan);
    if (piAuth.state === 'refused') return cannotRun(piAuth);
    const count = plan.prune.reduce((total, group) => total + group.files.length, 0) + piAuth.prune.length;
    if (count === 0) return { name: 'fs:backups', level: 'PASS', message: `${held}; nothing to prune` };
    const reclaimable = totalBytes(plan.prune) + piAuth.prune.reduce((total, copy) => total + copy.size, 0);
    const message = `${held}; qlb backups prune would remove ${files(count)} (${formatBytes(reclaimable)})`;
    return reclaimable >= WARN_RECLAIMABLE_BYTES
      ? { name: 'fs:backups', level: 'WARN', code: 'backups-reclaimable', message: `${message}; run qlb backups prune` }
      : { name: 'fs:backups', level: 'PASS', message };
  });
}
