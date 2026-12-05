import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { AGENT_TICK_KEY, agentTickBuild, AUTO_HEARTBEAT_FUTURE_SKEW_MS } from '../auto-agent-control';
import { qlbHomeDir } from '../home';
import { currentReleaseSha, releaseAppDir } from '../release';
import { openStoreConnection, readConfig } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState, type LifecyclePhaseResult } from './lifecycle-phase';

export default check('auto:agent');

export const AUTO_HEARTBEAT_MAX_AGE_MS = 5 * 60 * 1_000;
export const AUTO_AGENT_KICKSTART = 'launchctl kickstart -k gui/$(id -u)/com.modus.qlb-auto';

/**
 * With a release installed, the agent's last tick must name that release's compiled modules. Matching the
 * real path, not the sha alone, keeps a dev checkout at the installed commit from passing as the release.
 */
function buildCheck(rawTick: string | null, appDir: string): HealthCheck | null {
  const installed = currentReleaseSha(appDir);
  if (installed === null) return null;
  const record = agentTickBuild(rawTick);
  let expected: string | null = null;
  try { expected = realpathSync(join(appDir, installed, 'dist')); } catch { /* reported below */ }
  if (record?.build == null || expected === null) {
    const reason = expected === null ? 'the installed release has no dist directory' : 'its last tick records no build';
    return {
      name: 'auto:agent', level: 'FAIL', code: 'build-unknown',
      message: `cannot match the automatic agent to installed release ${installed}: ${reason}; restart it: ${AUTO_AGENT_KICKSTART}`,
    };
  }
  if (record.build.dist === expected) return null;
  return {
    name: 'auto:agent', level: 'FAIL', code: 'stale-build',
    message: `automatic agent pid ${record.pid} runs build ${record.build.sha ?? 'unknown'} from ${record.build.dist}, `
      + `not installed release ${installed}; restart it: ${AUTO_AGENT_KICKSTART}`,
    detail: { pid: record.pid, build: record.build, installed },
  };
}

/** H2 applies while QLB owns cutover or retired; all other phases leave the agent alone. */
export function autoAgentCheck(
  dbPath: string,
  lifecycle: LifecyclePhaseResult,
  now = Date.now(),
  appDir?: string,
): HealthCheck {
  if (!lifecycle.available) {
    return { name: 'auto:agent', level: 'WARN', message: 'lifecycle phase unavailable; automatic agent cannot be evaluated' };
  }
  if (!isLifecycleState(lifecycle.phase)) {
    return { name: 'auto:agent', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  }
  if (lifecycle.phase !== 'cutover' && lifecycle.phase !== 'retired') {
    return { name: 'auto:agent', level: 'N/A', message: `not applicable in phase=${lifecycle.phase}` };
  }

  return guardCheck('auto:agent', () => {
    const db = openStoreConnection(dbPath, true);
    try {
      const row = db.prepare('SELECT value FROM config WHERE key = ?').get('auto.heartbeatAt') as { value?: unknown } | undefined;
      const heartbeatAt = typeof row?.value === 'string' && /^\d+$/.test(row.value) ? Number(row.value) : NaN;
      if (!Number.isSafeInteger(heartbeatAt) || heartbeatAt < 0) {
        return { name: 'auto:agent', level: 'FAIL', message: 'automatic agent heartbeat is missing or invalid' };
      }
      if (heartbeatAt > now + AUTO_HEARTBEAT_FUTURE_SKEW_MS) {
        return {
          name: 'auto:agent',
          level: 'FAIL',
          message: 'automatic agent heartbeat is more than 60 seconds in the future',
          detail: { heartbeatAt },
        };
      }
      if (now - heartbeatAt > AUTO_HEARTBEAT_MAX_AGE_MS) {
        return {
          name: 'auto:agent',
          level: 'FAIL',
          message: 'automatic agent heartbeat is older than 5 minutes',
          detail: { heartbeatAt },
        };
      }
      const build = buildCheck(readConfig(db, AGENT_TICK_KEY), appDir ?? releaseAppDir(process.env, qlbHomeDir()));
      if (build !== null) return build;
      return { name: 'auto:agent', level: 'PASS', message: 'automatic agent heartbeat is current', detail: { heartbeatAt } };
    } finally {
      db.close();
    }
  });
}
