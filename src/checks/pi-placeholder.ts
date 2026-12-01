import { PHASE_RULES, type LifecycleState } from '../lifecycle';
import { readPiPlaceholder, type PiPlaceholderReading } from '../pi-gate';
import { PI_REPAIR_PROVIDERS, piPlaceholderFix, piRepairAdvice, type PiRepairPaths, type PiRepairProvider } from '../pi-repair';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

const NAME = 'pi:placeholder';

export default check(NAME, NAME);

export function piPlaceholderChecks(dbPath: string, phase: string, paths: PiRepairPaths): HealthCheck[] {
  if (phase === 'unknown') return [{ name: NAME, level: 'WARN', message: 'lifecycle phase unavailable; Pi placeholders cannot be evaluated' }];
  if (!PHASE_RULES[phase as LifecycleState]?.has('gate')) return [{ name: NAME, level: 'N/A', message: `not applicable in phase=${phase}` }];
  let rows: HealthCheck[] = [];
  const summary = guardCheck(NAME, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      rows = PI_REPAIR_PROVIDERS.flatMap((provider) => placeholderRow(provider, readPiPlaceholder(db, provider, paths.agentDir, paths.journalDir)));
    } finally {
      db.close();
    }
    return { name: NAME, level: 'N/A', message: 'not applicable: QLB keeps no placeholder in Pi' };
  });
  return rows.length > 0 ? rows : [summary];
}

function placeholderRow(provider: PiRepairProvider, { owner, verdict }: PiPlaceholderReading): HealthCheck[] {
  const name = `${NAME}:${provider}`;
  if (owner === 'malformed') {
    return [{
      name, level: 'WARN', code: 'owner-file-malformed', message: 'Pi owner file is malformed; placeholder not evaluated',
      detail: { fix: piRepairAdvice('owner-file-malformed', provider) },
    }];
  }
  if (owner !== 'v2') return [];
  if (verdict.kind === 'present') return [{ name, level: 'PASS', message: 'Pi auth.json holds the QLB placeholder' }];
  const fix = piPlaceholderFix(verdict, provider);
  return [{
    name, level: 'FAIL', code: verdict.code, detail: { fix },
    message: `Pi auth.json does not hold the QLB placeholder (${verdict.code}), so Pi requests to ${provider} fail; next: ${fix}`,
  }];
}
