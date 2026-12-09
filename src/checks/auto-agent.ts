import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { AGENT_TICK_KEY, agentTickBuild, AUTO_AGENT_SERVICE, AUTO_AGENT_UNIT, AUTO_HEARTBEAT_FUTURE_SKEW_MS } from '../auto-agent-control';
import { qlbHomeDir } from '../home';
import { currentReleaseSha, releaseAppDir } from '../release';
import { openStoreConnection, readConfig } from '../store';
import { check, guardCheck } from './_check';
import type { HealthCheck } from './claude-slots';
import { isLifecycleState, type LifecyclePhaseResult } from './lifecycle-phase';

export default check('auto:agent');

export const AUTO_HEARTBEAT_MAX_AGE_MS = 5 * 60 * 1_000;
const LAUNCHD_SAFE_RESTART = `stop it with launchctl kill SIGTERM ${AUTO_AGENT_SERVICE}, wait until launchctl print shows no pid, `
  + 'then bootout, bootstrap and qlb auto ready ("Install a build", docs/CODEX-GO-LIVE-RUNBOOK.md)';
const SYSTEMD_SAFE_RESTART = `stop it with systemctl --user stop ${AUTO_AGENT_UNIT}, `
  + `wait until systemctl --user show -p MainPID --value ${AUTO_AGENT_UNIT} prints 0, then systemctl --user start ${AUTO_AGENT_UNIT} and qlb auto ready`;

/**
 * With a release installed, the agent's last tick must be recent and name that release's compiled modules.
 * Matching the real path, not the sha alone, keeps a dev checkout at the installed commit from passing as the
 * release; requiring a recent tick keeps a `--once` heartbeat over a dead loop's last tick from passing.
 */
function buildCheck(rawTick: string | null, appDir: string, now: number, safeRestart: string): HealthCheck | null {
  const installed = currentReleaseSha(appDir);
  if (installed === null) return null;
  const unknown = (reason: string, fix: string): HealthCheck => ({
    name: 'auto:agent', level: 'FAIL', code: 'build-unknown',
    message: `cannot match the automatic agent to installed release ${installed}: ${reason}; ${fix}`,
  });
  let expected: string;
  try { expected = realpathSync(join(appDir, installed, 'dist')); } catch {
    return unknown('the installed release has no dist directory', 'reinstall it: qlb release install');
  }
  const record = agentTickBuild(rawTick);
  if (record?.build == null) return unknown('its last tick records no build', safeRestart);
  if (now - record.at > AUTO_HEARTBEAT_MAX_AGE_MS) return unknown('its last tick is older than 5 minutes', safeRestart);
  if (record.build.dist === expected) return null;
  return {
    name: 'auto:agent', level: 'FAIL', code: 'stale-build',
    message: `automatic agent pid ${record.pid} runs build ${record.build.sha ?? 'unknown'} from ${record.build.dist}, `
      + `not installed release ${installed}; ${safeRestart}`,
    detail: { pid: record.pid, build: record.build, installed },
  };
}

/** H2 applies while QLB owns cutover or retired; all other phases leave the agent alone. */
export function autoAgentCheck(
  dbPath: string,
  lifecycle: LifecyclePhaseResult,
  now = Date.now(),
  appDir?: string,
  platform: NodeJS.Platform = process.platform,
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
      const safeRestart = platform === 'linux' ? SYSTEMD_SAFE_RESTART : LAUNCHD_SAFE_RESTART;
      const build = buildCheck(readConfig(db, AGENT_TICK_KEY), appDir ?? releaseAppDir(process.env, qlbHomeDir()), now, safeRestart);
      if (build !== null) return build;
      return { name: 'auto:agent', level: 'PASS', message: 'automatic agent heartbeat is current', detail: { heartbeatAt } };
    } finally {
      db.close();
    }
  });
}
