export type LaunchctlExec = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; stdio: ['ignore', 'pipe', 'ignore']; timeout: number },
) => string | void;

export type ServiceProbe = { state: 'unloaded' } | { state: 'loaded'; pid: number | null } | { state: 'probe-failed' };

export function probeAutoService(_exec: LaunchctlExec, _uid = process.getuid?.()): ServiceProbe {
  return { state: 'probe-failed' };
}

export type AgentState =
  | { state: 'ready'; pid: number; tickAt: number }
  | { state: 'loaded-unconfirmed'; pid: number | null }
  | { state: 'unloaded' }
  | { state: 'probe-failed' };

export function observeAgent(_since: number, _deps: { probe(): ServiceProbe; readTick(): string | null }): AgentState {
  return { state: 'probe-failed' };
}
