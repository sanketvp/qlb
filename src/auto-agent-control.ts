import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { CswapLockRelease } from './cswap-agent';
import { claudeConfigHome } from './cc-paths';
import { resolveCodexAuthPath, type QlbConfig } from './config';
import { openStoreConnection, readConfig } from './store';

export const AGENT_TICK_KEY = 'auto.agentTick';
export const AUTO_HEARTBEAT_FUTURE_SKEW_MS = 60 * 1_000;
const AUTO_AGENT_LABEL = 'com.modus.qlb-auto';
/** The agent's `systemd --user` unit on Linux. */
export const AUTO_AGENT_UNIT = 'qlb-auto.service';
/** The agent's launchd service target as the owner types it in a shell. */
export const AUTO_AGENT_SERVICE = `gui/$(id -u)/${AUTO_AGENT_LABEL}`;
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

/** `exitStatus` is set only for a systemd unit that failed: its main process's last exit status. */
export type ServiceProbe =
  | { state: 'unloaded'; exitStatus?: number }
  | { state: 'loaded'; pid: number | null }
  | { state: 'probe-failed' };

export type AgentState =
  | { state: 'ready'; pid: number; tickAt: number }
  | { state: 'loaded-unconfirmed'; pid: number | null }
  | { state: 'unloaded'; exitStatus?: number }
  | { state: 'probe-failed'; reason?: StartRecordProblem };

export interface AgentTick { pid: number; seq: number; at: number }

/** The build an agent loaded at start: its stamp's sha (null when unreadable) and the real path of its compiled modules. */
export interface AgentBuild { sha: string | null; dist: string }

type StartRecordProblem = 'start-record-unreadable' | 'start-record-malformed';

/** The record read before waiting. Only `absent`, proven by a successful read, lets any pid's first tick count. */
export type StartRecord =
  | { kind: 'absent' }
  | { kind: 'tick'; tick: AgentTick }
  | { kind: 'unknown'; reason: StartRecordProblem; detail: string };

export function readStartRecord(readTick: () => string | null): StartRecord {
  let raw: string | null;
  try { raw = readTick(); } catch (error) {
    return { kind: 'unknown', reason: 'start-record-unreadable', detail: (error as Error).message };
  }
  if (raw === null) return { kind: 'absent' };
  const tick = parseAgentTick(raw);
  if (tick === null) return { kind: 'unknown', reason: 'start-record-malformed', detail: 'auto.agentTick is not a {pid, seq, at} record' };
  return { kind: 'tick', tick };
}

/** `paths` is recorded only by an agent that checked them against its unit's `--expect-*` flags. */
export function agentTickValue(pid: number, seq: number, at: number, build?: AgentBuild, paths?: AgentPaths): string {
  return JSON.stringify({ pid, seq, at, ...(build === undefined ? {} : { build }), ...(paths === undefined ? {} : { paths }) });
}

/** The paths an agent works on, as it resolves them for itself. */
export interface AgentPaths { qlbHome: string; dbPath: string; configPath: string; claudeConfigDir: string; codexAuthPath: string }

/** The flags the installed unit passes so the agent can compare its own resolution with the install's. */
export const AGENT_PATH_FLAGS: Readonly<Record<keyof AgentPaths, string>> = {
  qlbHome: '--expect-qlb-home', dbPath: '--expect-db', configPath: '--expect-config',
  claudeConfigDir: '--expect-claude-config', codexAuthPath: '--expect-codex-auth',
};
export const AGENT_PATH_FIELDS = Object.keys(AGENT_PATH_FLAGS) as ReadonlyArray<keyof AgentPaths>;

export function resolveAgentPaths(
  home: string, env: NodeJS.ProcessEnv, config: Pick<QlbConfig, 'dbPath' | 'configPath' | 'codexAuthJsonPath'>,
): AgentPaths {
  return {
    qlbHome: home, dbPath: config.dbPath, configPath: config.configPath,
    claudeConfigDir: claudeConfigHome({ home, env }), codexAuthPath: resolveCodexAuthPath(env, config),
  };
}

/** The fields whose resolved path differs from the expected one, in `AGENT_PATH_FLAGS` order. */
export function agentPathsMismatch(expected: AgentPaths, resolved: AgentPaths): Array<keyof AgentPaths> {
  return AGENT_PATH_FIELDS.filter((field) => expected[field] !== resolved[field]);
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

function parseAgentBuild(value: unknown): AgentBuild | null {
  if (typeof value !== 'object' || value === null) return null;
  const { sha, dist } = value as Record<string, unknown>;
  return (sha === null || typeof sha === 'string') && typeof dist === 'string' && dist !== '' ? { sha, dist } : null;
}

/** A tick record with its build, which is null for a record from an agent that predates build identity. */
export function agentTickBuild(raw: string | null): (AgentTick & { build: AgentBuild | null }) | null {
  const tick = parseAgentTick(raw);
  if (tick === null) return null;
  return { ...tick, build: parseAgentBuild((JSON.parse(raw!) as { build?: unknown }).build) };
}

/** Only a write after `before` was read can change the record, and one process never repeats a seq. */
function writtenSince(tick: AgentTick, before: AgentTick | null): boolean {
  return before === null || tick.pid !== before.pid || tick.seq > before.seq;
}

export function probeAutoService(exec: LaunchctlExec, uid: number | undefined): ServiceProbe {
  if (uid === undefined || uid === ROOT_UID) return { state: 'probe-failed' };
  let output: string | void;
  try {
    output = runLaunchctl(exec, ['print', `gui/${uid}/${AUTO_AGENT_LABEL}`]);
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

/** `before` is the start record, or null when none existed. */
export function observeAgent(before: AgentTick | null, deps: ObserveDeps): AgentState {
  const service = deps.probe();
  if (service.state !== 'loaded') return service;
  const tick = service.pid === null ? null : parseAgentTick(deps.readTick());
  if (tick === null || tick.pid !== service.pid || !writtenSince(tick, before)
    || tick.at > deps.now() + AUTO_HEARTBEAT_FUTURE_SKEW_MS) {
    return { state: 'loaded-unconfirmed', pid: service.pid };
  }
  return { state: 'ready', pid: tick.pid, tickAt: tick.at };
}

export async function waitForAgentReady(
  start: StartRecord,
  deps: ObserveDeps & { monotonicNow(): number; sleep(ms: number): Promise<void> },
): Promise<AgentState> {
  if (start.kind === 'unknown') return { state: 'probe-failed', reason: start.reason };
  const before = start.kind === 'tick' ? start.tick : null;
  const deadline = deps.monotonicNow() + READY_TIMEOUT_MS;
  for (;;) {
    const observed = observeAgent(before, deps);
    const remaining = deadline - deps.monotonicNow();
    if (observed.state === 'ready' || remaining <= 0) return observed;
    await deps.sleep(Math.min(READY_POLL_MS, remaining));
  }
}

export type LoadedAgentTick =
  | { ok: true; agent: Extract<AgentState, { state: 'ready' }>; tick: AgentTick }
  | { ok: false; state: AgentState['state'] | 'pid-changed' };

/**
 * Waits for the agent to be ready, then asks launchd again, because a booted-out agent's last tick stays in the store.
 * Returns the tick that made it ready only while launchd still runs that pid.
 */
export async function waitForLoadedAgentTick(
  start: StartRecord,
  deps: ObserveDeps & { monotonicNow(): number; sleep(ms: number): Promise<void> },
): Promise<LoadedAgentTick> {
  let lastRead: string | null = null;
  const agent = await waitForAgentReady(start, { ...deps, readTick: () => (lastRead = deps.readTick()) });
  const tick = parseAgentTick(lastRead);
  if (agent.state !== 'ready' || tick === null) return { ok: false, state: agent.state };
  const service = deps.probe();
  if (service.state !== 'loaded') return { ok: false, state: service.state };
  if (service.pid !== agent.pid) return { ok: false, state: 'pid-changed' };
  return { ok: true, agent, tick };
}

export function stillConfirmedAgent(db: DatabaseSync, confirmed: AgentTick): boolean {
  const tick = parseAgentTick(readConfig(db, AGENT_TICK_KEY));
  return tick !== null && tick.pid === confirmed.pid && tick.seq >= confirmed.seq;
}

const SQLITE_SIDECARS = ['-wal', '-shm', '-journal'];

function pathExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Null only when the row is missing, or when the store path (not following a link) and every SQLite
 * sidecar are proven missing: a dangling link or a leftover sidecar means a store can come back.
 * Any other failure throws.
 */
export function readAgentTick(dbPath: string): string | null {
  if (!pathExists(dbPath)) {
    const sidecar = SQLITE_SIDECARS.map((suffix) => `${dbPath}${suffix}`).find(pathExists);
    if (sidecar === undefined) return null;
    throw new Error(`${sidecar} exists without its store`);
  }
  const db = openStoreConnection(dbPath, true);
  try { return readConfig(db, AGENT_TICK_KEY); } finally { db.close(); }
}

export type AcquireFlock = (lockPath: string) => Promise<CswapLockRelease | null>;

export interface AgentControlDeps {
  exec?: LaunchctlExec;
  now?: () => number;
  monotonicNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AgentClock {
  now(): number;
  monotonicNow(): number;
  sleep(ms: number): Promise<void>;
}

export function agentClock(deps: AgentControlDeps): AgentClock {
  return {
    now: deps.now ?? Date.now,
    monotonicNow: deps.monotonicNow ?? (() => performance.now()),
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
}

export function launchctlExec(env: NodeJS.ProcessEnv, exec: LaunchctlExec | undefined): LaunchctlExec | undefined {
  return exec ?? (env.QLB_TEST_MODE === '1' ? undefined : execFileSync);
}

function runLaunchctl(exec: LaunchctlExec, args: string[]): string | void {
  return exec('/bin/launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
}

function launchctlUid(): number {
  return process.getuid?.() ?? ROOT_UID;
}

export function autoAgentPlistPath(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.QLB_TEST_MODE === '1' && env.QLB_HOME ? env.QLB_HOME : home;
  return join(base, 'Library', 'LaunchAgents', `${AUTO_AGENT_LABEL}.plist`);
}

export function autoLockPath(home: string): string {
  return join(home, '.qlb', 'locks', 'auto.lock');
}

export function drillLockPath(home: string): string {
  return join(home, '.qlb', 'locks', 'drill.lock');
}

export async function tryAcquireDrillLock(home: string, acquireFlock: AcquireFlock): Promise<CswapLockRelease | null> {
  const path = drillLockPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return acquireFlock(path);
}

export type BootoutResult = { ok: true } | { ok: false; code: string };

export function bootoutAutoAgent(exec: LaunchctlExec): BootoutResult {
  try {
    runLaunchctl(exec, ['bootout', `gui/${launchctlUid()}/${AUTO_AGENT_LABEL}`]);
    return { ok: true };
  } catch (error) {
    const record = error as { code?: unknown; status?: unknown } | undefined;
    const code = typeof record?.code === 'string' ? record.code : 'bootout-failed';
    // execFileSync reports launchctl's status separately from its OS error
    // code. A missing job is therefore status 3, not an ENOENT spawn failure.
    if (code === 'ESRCH' || record?.status === 3) return { ok: true };
    if (code === 'ETIMEDOUT') return { ok: false, code: 'bootout-timeout' };
    return { ok: false, code };
  }
}

/** Its exit status is not evidence either way (D25): an already-loaded service fails it, and readiness decides. */
export function bootstrapAutoAgent(exec: LaunchctlExec, plistPath: string): void {
  try { runLaunchctl(exec, ['bootstrap', `gui/${launchctlUid()}`, plistPath]); } catch {}
}

export function agentObserver(
  exec: LaunchctlExec, dbPath: string, clock: AgentClock, probe: () => ServiceProbe = () => probeAutoService(exec, process.getuid?.()),
): ObserveDeps & AgentClock {
  return { probe, readTick: () => readAgentTick(dbPath), ...clock };
}

export async function bootstrapAndObserve(exec: LaunchctlExec, plistPath: string, dbPath: string, clock: AgentClock): Promise<AgentState> {
  const observer = agentObserver(exec, dbPath, clock);
  const recordBeforeBootstrap = readStartRecord(observer.readTick);
  bootstrapAutoAgent(exec, plistPath);
  try {
    return await waitForAgentReady(recordBeforeBootstrap, observer);
  } catch {
    return { state: 'probe-failed' };
  }
}

export function observeAgentOnce(exec: LaunchctlExec, dbPath: string, clock: AgentClock): AgentState {
  const observer = agentObserver(exec, dbPath, clock);
  const record = readStartRecord(observer.readTick);
  if (record.kind === 'unknown') return { state: 'probe-failed', reason: record.reason };
  try {
    return observeAgent(record.kind === 'tick' ? record.tick : null, observer);
  } catch {
    return { state: 'probe-failed' };
  }
}

export function describeAgent(agent: AgentState): string {
  if (agent.state === 'ready') return `agent ready: pid ${agent.pid}, ticked at ${new Date(agent.tickAt).toISOString()}`;
  if (agent.state === 'loaded-unconfirmed' && agent.pid !== null) return `agent not ready: loaded-unconfirmed (pid ${agent.pid})`;
  if (agent.state === 'probe-failed' && agent.reason !== undefined) return `agent not ready: probe-failed (${agent.reason})`;
  if (agent.state === 'unloaded' && agent.exitStatus !== undefined) return `agent not ready: unloaded (exit status ${agent.exitStatus})`;
  return `agent not ready: ${agent.state}`;
}
