import { existsSync } from 'node:fs';

import { AUTO_HEARTBEAT_FUTURE_SKEW_MS } from './checks/auto-agent';
import { openStoreConnection, readConfig } from './store';

export const AGENT_TICK_KEY = 'auto.agentTick';
const AUTO_AGENT_LABEL = 'com.modus.qlb-auto';
const NO_SUCH_SERVICE = 113;
const ROOT_UID = 0;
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

interface AgentTick { pid: number; seq: number; at: number }

export function agentTickValue(pid: number, seq: number, at: number): string {
  return JSON.stringify({ pid, seq, at });
}

const isSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

function parseAgentTick(raw: string | null): AgentTick | null {
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { pid, seq, at } = value as Record<string, unknown>;
  return isSafeInteger(pid) && isSafeInteger(seq) && isSafeInteger(at) ? { pid, seq, at } : null;
}

/** Only a write after `before` was read can change the record, and one process never repeats a seq. */
function writtenSince(tick: AgentTick, before: AgentTick | null): boolean {
  return before === null || tick.pid !== before.pid || tick.seq > before.seq;
}

export function probeAutoService(exec: LaunchctlExec, uid: number | undefined): ServiceProbe {
  if (uid === undefined || uid === ROOT_UID) return { state: 'probe-failed' };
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

/** `before` is the raw `auto.agentTick` the caller read when it started waiting. */
export function observeAgent(before: string | null, deps: ObserveDeps): AgentState {
  const service = deps.probe();
  if (service.state !== 'loaded') return service;
  const tick = service.pid === null ? null : parseAgentTick(deps.readTick());
  if (tick === null || tick.pid !== service.pid || !writtenSince(tick, parseAgentTick(before))
    || tick.at > deps.now() + AUTO_HEARTBEAT_FUTURE_SKEW_MS) {
    return { state: 'loaded-unconfirmed', pid: service.pid };
  }
  return { state: 'ready', pid: tick.pid, tickAt: tick.at };
}

export async function waitForAgentReady(
  before: string | null,
  deps: ObserveDeps & { monotonicNow(): number; sleep(ms: number): Promise<void> },
): Promise<AgentState> {
  const deadline = deps.monotonicNow() + READY_TIMEOUT_MS;
  for (;;) {
    const observed = observeAgent(before, deps);
    const remaining = deadline - deps.monotonicNow();
    if (observed.state === 'ready' || remaining <= 0) return observed;
    await deps.sleep(Math.min(READY_POLL_MS, remaining));
  }
}

export function readAgentTick(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  const db = openStoreConnection(dbPath, true);
  try { return readConfig(db, AGENT_TICK_KEY); } finally { db.close(); }
}
