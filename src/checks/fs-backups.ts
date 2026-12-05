import { backupsDirFor, backupsUsage, formatBytes, planBackupPrune, totalBytes } from '../backups';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

export default check('fs:backups');

const WARN_RECLAIMABLE_BYTES = 64 * 1024 * 1024;

function files(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

export function backupsCheck(dbPath: string, now: number = Date.now()): HealthCheck {
  return guardCheck('fs:backups', () => {
    const dir = backupsDirFor(dbPath);
    const usage = backupsUsage(dir);
    const held = `${files(usage.files)}, ${formatBytes(usage.bytes)} in ${dir}`;
    const plan = planBackupPrune(dbPath, now);
    if (plan.state === 'refused') {
      return { name: 'fs:backups', level: 'INFO', message: `${held}; qlb backups prune cannot run: ${plan.code}: ${plan.message}` };
    }
    if (plan.prune.length === 0) return { name: 'fs:backups', level: 'PASS', message: `${held}; nothing to prune` };
    const reclaimable = totalBytes(plan.prune);
    const count = plan.prune.reduce((total, group) => total + group.files.length, 0);
    const message = `${held}; qlb backups prune would remove ${files(count)} (${formatBytes(reclaimable)})`;
    return reclaimable >= WARN_RECLAIMABLE_BYTES
      ? { name: 'fs:backups', level: 'WARN', code: 'backups-reclaimable', message: `${message}; run qlb backups prune` }
      : { name: 'fs:backups', level: 'PASS', message };
  });
}
