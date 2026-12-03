import { check } from './_check';
import type { HealthCheck } from './claude-slots';
import { outgoingRefusalCheck } from './claude-outgoing-lineage';

export default check('claude:outgoing-backup');

export function claudeOutgoingBackupCheck(dbPath: string, phase: string): HealthCheck {
  return outgoingRefusalCheck('claude:outgoing-backup', phase, dbPath, { outcome: 'failed', reason: 'outgoing-backup-failed' }, {
    pass: 'no Claude switch away failed while saving the outgoing login',
    warn: (stuck) => `Claude switch away failed while saving the outgoing login: ${stuck.join(', ')}; QLB kept that login active and switched nothing; fix any keychain or sqlite failure this doctor run shows, then switch again`,
  });
}
