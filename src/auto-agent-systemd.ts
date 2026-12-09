import type { AgentPaths, LaunchctlExec, ServiceProbe } from './auto-agent-control';

/** The environment an install carries into the unit, only when the installing shell sets it. */
export interface CarriedEnv { CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }

export interface AutoUnitInput { nodePath: string; cliPath: string; home: string; carried: CarriedEnv; paths: AgentPaths }

export function autoAgentUnitPath(_env: NodeJS.ProcessEnv, _home: string): string {
  throw new Error('G10: not implemented');
}

export function renderAutoSystemdUnit(_input: AutoUnitInput): string {
  return '';
}

export function probeSystemdAgent(_exec: LaunchctlExec): ServiceProbe {
  return { state: 'probe-failed' };
}
