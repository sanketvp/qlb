import { PHASE_RULES, type LifecycleState } from '../lifecycle';
import {
  decidePiRepair, PI_REPAIR_PROVIDERS, piRepairAdvice, readPiRepairState,
  type PiRepairFacts, type PiRepairPaths, type PiRepairProvider,
} from '../pi-repair';
import { openStoreConnection } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';

const NAME = 'pi:placeholder';

export default check(NAME, NAME);

/** One row per provider whose owner entry needs the placeholder; reads only. */
export function piPlaceholderChecks(dbPath: string, phase: string, paths: PiRepairPaths): HealthCheck[] {
  if (phase === 'unknown') return [{ name: NAME, level: 'WARN', message: 'lifecycle phase unavailable; Pi placeholders cannot be evaluated' }];
  if (!PHASE_RULES[phase as LifecycleState]?.has('gate')) return [{ name: NAME, level: 'N/A', message: `not applicable in phase=${phase}` }];
  let rows: HealthCheck[] = [];
  const summary = guardCheck(NAME, () => {
    const db = openStoreConnection(dbPath, true);
    try {
      rows = PI_REPAIR_PROVIDERS.flatMap((provider) => placeholderRow(provider, readPiRepairState(db, provider, paths)));
    } finally {
      db.close();
    }
    return { name: NAME, level: 'N/A', message: 'not applicable: QLB keeps no placeholder in Pi' };
  });
  return rows.length > 0 ? rows : [summary];
}

function placeholderRow(provider: PiRepairProvider, facts: PiRepairFacts): HealthCheck[] {
  const name = `${NAME}:${provider}`;
  const decision = decidePiRepair(facts);
  const fix = decision.kind === 'refuse' ? piRepairAdvice(decision.code, provider) : `qlb pi repair ${provider}`;
  if (facts.owner === 'malformed') {
    return [{ name, level: 'WARN', code: 'owner-file-malformed', message: 'Pi owner file is malformed; placeholder not evaluated', detail: { fix } }];
  }
  if (facts.owner !== 'v2') return [];
  if (facts.fault === null) return [{ name, level: 'PASS', message: 'Pi auth.json holds the QLB placeholder' }];
  return [{
    name, level: 'FAIL', code: facts.fault, detail: { fix },
    message: `Pi auth.json does not hold the QLB placeholder (${facts.fault}), so Pi requests to ${provider} fail; next: ${fix}`,
  }];
}
