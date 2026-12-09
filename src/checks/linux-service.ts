import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { AUTO_AGENT_UNIT } from '../auto-agent-control';
import { mapSystemdShow, SHOW_TIMEOUT_MS, showSystemdAgent, systemctl } from '../auto-agent-systemd';
import { check } from './_check';
import { agentUnitPath, readInstalledUnit, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('linux:service');

const NAME = 'linux:service';
const LOGINCTL = '/usr/bin/loginctl';

function isProblem(problem: string | null): problem is string {
  return problem !== null;
}

/** Null when linger is on, else why the agent may not outlive the owner's last session. */
function lingerProblem(host: LinuxDoctorHost): string | null {
  let answer: string;
  try {
    answer = String(host.exec(LOGINCTL, ['show-user', String(host.uid), '-p', 'Linger', '--value'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: SHOW_TIMEOUT_MS,
    }) ?? '').trim();
  } catch {
    return 'linger unknown (loginctl show-user failed)';
  }
  if (answer === 'yes') return null;
  return answer === 'no' ? 'linger disabled (loginctl enable-linger)' : `linger unknown (loginctl answered ${JSON.stringify(answer)})`;
}

function enabledProblem(host: LinuxDoctorHost): string | null {
  let state: string;
  try {
    state = String(systemctl(host.exec, ['show', '-p', 'UnitFileState', '--value', AUTO_AGENT_UNIT], SHOW_TIMEOUT_MS) ?? '').trim();
  } catch {
    return `${AUTO_AGENT_UNIT} enabled state unknown`;
  }
  return state === 'enabled' ? null : `${AUTO_AGENT_UNIT} not enabled (UnitFileState=${state || 'none'})`;
}

/** `systemctl enable` links the unit into `default.target.wants`; without the link the agent does not start at boot. */
function wantsLinkProblem(unitPath: string): string | null {
  const link = join(dirname(unitPath), 'default.target.wants', AUTO_AGENT_UNIT);
  try {
    if (realpathSync(link) === realpathSync(unitPath)) return null;
  } catch {
    return `${link} is missing or broken, so default.target does not start the agent`;
  }
  return `${link} points elsewhere, so default.target does not start this agent`;
}

function activeProblem(output: string): { problem: string | null; pid?: number } {
  const probe = mapSystemdShow(output);
  if (probe.state === 'loaded' && probe.pid !== null) return { problem: null, pid: probe.pid };
  if (probe.state === 'loaded') return { problem: `${AUTO_AGENT_UNIT} not running (starting, restarting or stopping)` };
  if (probe.state === 'unloaded') {
    return { problem: `${AUTO_AGENT_UNIT} not running${probe.exitStatus === undefined ? '' : ` (failed, exit status ${probe.exitStatus})`}` };
  }
  return { problem: `${AUTO_AGENT_UNIT} state unreadable` };
}

/** The agent's unit under `systemd --user`: reachable manager, linger, enabled, linked into `default.target`, running. */
export function linuxServiceCheck(host: LinuxDoctorHost): HealthCheck {
  const unitPath = agentUnitPath(host);
  let shown: string | null;
  try { shown = showSystemdAgent(host.exec); } catch { shown = null; }
  const hostProblems = [shown === null ? 'user manager unreachable (systemctl --user show failed)' : null, lingerProblem(host)]
    .filter(isProblem);

  if (readInstalledUnit(host).kind === 'absent') {
    return {
      name: NAME, level: 'WARN', code: 'agent-not-installed',
      message: [`${unitPath} is not installed; run qlb auto install-agent`, ...hostProblems].join('; '),
      detail: { problems: hostProblems },
    };
  }
  const running = shown === null ? null : activeProblem(shown);
  const problems = [
    ...hostProblems,
    ...(running === null ? [] : [enabledProblem(host), running.problem]),
    wantsLinkProblem(unitPath),
  ].filter(isProblem);
  if (problems.length > 0) {
    return { name: NAME, level: 'FAIL', code: 'service-unhealthy', message: problems.join('; '), detail: { problems } };
  }
  return {
    name: NAME, level: 'PASS',
    message: `${AUTO_AGENT_UNIT} is enabled, linked into default.target and running as pid ${running?.pid}; linger is on`,
  };
}
