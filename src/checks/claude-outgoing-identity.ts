import { check } from './_check';
import type { HealthCheck } from './claude-slots';
import { outgoingRefusalCheck, replaceCommands } from './claude-outgoing-lineage';

export default check('claude:outgoing-identity');

export function claudeOutgoingIdentityCheck(dbPath: string, phase: string): HealthCheck {
  return outgoingRefusalCheck('claude:outgoing-identity', phase, dbPath, { outcome: 'refused', reason: 'outgoing-identity-unknown' }, {
    pass: 'no Claude account is held by a refused switch with an unconfirmed live login',
    warn: (stuck) => `Claude switch away refused, QLB could not confirm the live login belongs to: ${stuck.join(', ')}; QLB changes neither until it can; for each, wait until the Claude profile lookup works, then switch again, or log in to Claude Code as that account and run ${replaceCommands(stuck)}`,
  });
}
