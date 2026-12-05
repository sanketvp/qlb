import { existsSync } from 'node:fs';

import { openStoreConnection, readConfig } from './store';

export const AGENT_TICK_KEY = 'auto.agentTick';
const AUTO_AGENT_LABEL = 'com.modus.qlb-auto';
/** launchctl's documented exit status for "Could not find service"; its printed text is not API. */
const NO_SUCH_SERVICE = 113;
const TOP_LEVEL_PID = /^\tpid = (\d+)$/;
const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 2_000;

export type LaunchctlExec = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; stdio: ['ignore', 'pipe', 'ignore']; timeout: number },
) => string | void;

export type ServiceProbe = { state: 'unloaded' } | { state: 'loaded'; pid: number | null } | { state: 'probe-failed' };

export type AgentState =
  | { state: 'ready'; pid: number; tickAt: number }
  | { state: 'loaded-unconfirmed'; pid: number | null }
  | { state: 'unloaded' }
  | { state: 'probe-failed' };

export function agentTickValue(pid: number, at: number): string {
  return JSON.stringify({ pid, at });
}

function parseAgentTick(raw: string | null): { pid: number; at: number } | null {
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { pid, at } = value as Record<string, unknown>;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && typeof at === 'number' && Number.isSafeInteger(at)
    ? { pid, at }
    : null;
}

export function probeAutoService(exec: LaunchctlExec, uid: number | undefined): ServiceProbe {
  // Root's gui domain is not the one the agent runs in, so a probe there proves nothing.
  if (uid === undefined || uid === 0) return { state: 'probe-failed' };
  let output: string | void;
  try {
    output = exec('/bin/launchctl', ['print', `gui/${uid}/${AUTO_AGENT_LABEL}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    });
  } catch (error) {
    return (error as { status?: unknown } | null)?.status === NO_SUCH_SERVICE ? { state: 'unloaded' } : { state: 'probe-failed' };
  }
  const pids = (output ?? '').split('\n').flatMap((line) => TOP_LEVEL_PID.exec(line)?.[1] ?? []);
  if (pids.length > 1) return { state: 'probe-failed' };
  return { state: 'loaded', pid: pids.length === 1 ? Number(pids[0]) : null };
}

export interface ObserveDeps {
  probe(): ServiceProbe;
  readTick(): string | null;
  now(): number;
}

/** Ready only when launchd's registered process for the agent wrote a loop tick after `since`. */
export function observeAgent(since: number, deps: ObserveDeps): AgentState {
  const service = deps.probe();
  if (service.state !== 'loaded') return service;
  const tick = service.pid === null ? null : parseAgentTick(deps.readTick());
  return tick !== null && tick.pid === service.pid && tick.at > since
    ? { state: 'ready', pid: tick.pid, tickAt: tick.at }
    : { state: 'loaded-unconfirmed', pid: service.pid };
}

export async function waitForAgentReady(
  since: number,
  deps: ObserveDeps & { monotonicNow(): number; sleep(ms: number): Promise<void> },
): Promise<AgentState> {
  const deadline = deps.monotonicNow() + READY_TIMEOUT_MS;
  for (;;) {
    const observed = observeAgent(since, deps);
    const remaining = deadline - deps.monotonicNow();
    if (observed.state === 'ready' || remaining <= 0) return observed;
    await deps.sleep(Math.min(READY_POLL_MS, remaining));
  }
}

/** Read-only: a missing store means no tick yet, and the store is never created. */
export function readAgentTick(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  const db = openStoreConnection(dbPath, true);
  try { return readConfig(db, AGENT_TICK_KEY); } finally { db.close(); }
}
