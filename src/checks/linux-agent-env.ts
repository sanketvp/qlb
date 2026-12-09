import { agentPathsMismatch, parseExpectedPaths, resolveAgentPaths } from '../agent-paths';
import { parseUnitExecStart } from '../auto-agent-systemd';
import type { QlbConfig } from '../config';
import { check } from './_check';
import { agentUnitPath, readInstalledUnit, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('linux:agent-env');

const NAME = 'linux:agent-env';

type AgentPathConfig = Pick<QlbConfig, 'dbPath' | 'configPath' | 'codexAuthJsonPath'>;

/**
 * The installed unit's `--expect-*` paths against this process's own resolution, so the agent and the owner's shell
 * work on the same stores. The agent makes the same comparison against itself and exits 78 on a difference.
 */
export function linuxAgentEnvCheck(config: AgentPathConfig, host: LinuxDoctorHost): HealthCheck {
  const unitPath = agentUnitPath(host);
  const unit = readInstalledUnit(host);
  if (unit.kind === 'absent') return { name: NAME, level: 'N/A', message: `${unitPath} is not installed` };
  if (unit.kind === 'unreadable') {
    return { name: NAME, level: 'FAIL', code: 'unit-unreadable', message: `${unitPath} could not be read (${unit.reason})` };
  }
  const execStart = parseUnitExecStart(unit.text);
  const expected = execStart?.args[0] === 'auto' ? parseExpectedPaths(execStart.args.slice(1))?.expected : undefined;
  if (expected === undefined) {
    return {
      name: NAME, level: 'FAIL', code: 'unit-unparseable',
      message: `${unitPath} has no env -i ExecStart running qlb auto with the full --expect-* set; reinstall it with qlb auto install-agent`,
    };
  }
  const resolved = resolveAgentPaths(host.home, host.env, config);
  const differs = agentPathsMismatch(expected, resolved);
  if (differs.length === 0) return { name: NAME, level: 'PASS', message: `${unitPath} expects the paths this shell resolves` };
  return {
    name: NAME, level: 'FAIL', code: 'agent-env-mismatch',
    message: `${unitPath} expects other paths than this shell resolves: `
      + `${differs.map((field) => `${field} unit ${expected[field]}, here ${resolved[field]}`).join('; ')}; `
      + 'the agent refuses to start (exit 78) until the paths agree or qlb auto install-agent rewrites the unit',
    detail: { differs },
  };
}
