import { join } from 'node:path';

import { AGENT_PATH_FIELDS, AGENT_PATH_FLAGS, type AgentPaths } from './agent-paths';
import { AUTO_EXIT_TIMEOUT_S } from './auto';
import { AUTO_AGENT_UNIT, type LaunchctlExec, type ServiceProbe } from './auto-agent-control';

export const SYSTEMCTL = '/usr/bin/systemctl';
/** What the unit's `ExecStart` runs first, to drop the user manager's environment. */
export const UNIT_ENV = '/usr/bin/env';
export const SHOW_TIMEOUT_MS = 5_000;
/** The `PATH` the agent runs with. */
export const UNIT_SEARCH_PATH = '/usr/local/bin:/usr/bin:/bin';
/** A value systemd and env(1) pass through as one word: no space, `%`, `$`, `=`, quote, backslash or `;`. */
const PLAIN_PATH = /^\/[\w./@+:-]*$/;
const PROPERTIES = ['LoadState', 'ActiveState', 'SubState', 'MainPID', 'ExecMainStatus'] as const;
const DIGITS = /^\d+$/;
type ShowProperty = (typeof PROPERTIES)[number];

/** The environment an install carries into the unit, only when the installing shell sets it. */
export interface CarriedEnv { CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }

export interface AutoUnitInput { nodePath: string; cliPath: string; home: string; carried: CarriedEnv; paths: AgentPaths }

export class UnitPathUnsafe extends Error {
  readonly code = 'unit-path-unsafe';
  constructor(value: string) {
    super(`unit-path-unsafe: ${JSON.stringify(value)} is not an absolute path of letters, digits and ./@+:_-`);
    this.name = 'UnitPathUnsafe';
  }
}

export function autoAgentUnitPath(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.QLB_TEST_MODE === '1' && env.QLB_HOME ? env.QLB_HOME : home;
  return join(base, '.config', 'systemd', 'user', AUTO_AGENT_UNIT);
}

function plain(value: string): string {
  if (!PLAIN_PATH.test(value)) throw new UnitPathUnsafe(value);
  return value;
}

/**
 * The agent's `systemd --user` unit. `env -i` replaces whatever the user manager would pass on (its own environment and
 * any `set-environment`), so the agent sees only this list; the `--expect-*` flags let it refuse a resolution that changed.
 */
export function renderAutoSystemdUnit({ nodePath, cliPath, home, carried, paths }: AutoUnitInput): string {
  const environment = [
    `HOME=${plain(home)}`, `PATH=${UNIT_SEARCH_PATH}`, 'LANG=C.UTF-8',
    'XDG_RUNTIME_DIR=%t', 'DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus',
    ...(['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const).flatMap((name) => {
      const value = carried[name];
      return value === undefined ? [] : [`${name}=${plain(value)}`];
    }),
  ];
  const expected = AGENT_PATH_FIELDS.flatMap((field) => [AGENT_PATH_FLAGS[field], plain(paths[field])]);
  const execStart = [UNIT_ENV, '-i', ...environment, plain(nodePath), plain(cliPath), 'auto', ...expected].join(' ');
  const logPath = join(home, '.qlb', 'auto.log');
  return `[Unit]
Description=QLB automatic account switching (qlb auto)
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=60
RestartPreventExitStatus=78
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=${AUTO_EXIT_TIMEOUT_S}
UMask=0077
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

export interface UnitExecStart { nodePath: string; cliPath: string; args: string[] }

/** The node, script and arguments of a unit `renderAutoSystemdUnit` wrote; null unless it has exactly one `env -i` `ExecStart`. */
export function parseUnitExecStart(unit: string): UnitExecStart | null {
  const lines = unit.split('\n').filter((line) => line.startsWith('ExecStart='));
  if (lines.length !== 1) return null;
  const words = lines[0]!.slice('ExecStart='.length).split(' ');
  if (words[0] !== UNIT_ENV || words[1] !== '-i') return null;
  const program = words.findIndex((word, index) => index > 1 && !word.includes('='));
  if (program === -1 || program + 1 >= words.length) return null;
  return { nodePath: words[program]!, cliPath: words[program + 1]!, args: words.slice(program + 2) };
}

export function systemctl(exec: LaunchctlExec, args: string[], timeout: number): string | void {
  return exec(SYSTEMCTL, ['--user', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout });
}

/** Throws when `systemctl --user` fails, which includes a user manager it cannot reach. */
export function showSystemdAgent(exec: LaunchctlExec): string {
  return systemctl(exec, ['show', '-p', PROPERTIES.join(','), AUTO_AGENT_UNIT], SHOW_TIMEOUT_MS) ?? '';
}

function parseShow(output: string): Record<ShowProperty, string> | null {
  const values = new Map<string, string>();
  for (const line of output.split('\n')) {
    if (line === '') continue;
    const separator = line.indexOf('=');
    if (separator <= 0 || values.has(line.slice(0, separator))) return null;
    values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  if (values.size !== PROPERTIES.length || !PROPERTIES.every((property) => values.has(property))) return null;
  return Object.fromEntries(values) as Record<ShowProperty, string>;
}

/**
 * Stopped (inactive or failed, no main pid) is `unloaded`; running with a main pid is `loaded`; starting, waiting out
 * `RestartSec` or stopping is `loaded` with no confirmed pid. Every other combination is `probe-failed`.
 */
export function mapSystemdShow(output: string): ServiceProbe {
  const show = parseShow(output);
  if (show === null || !DIGITS.test(show.MainPID) || !DIGITS.test(show.ExecMainStatus)) return { state: 'probe-failed' };
  const pid = Number(show.MainPID);
  const { LoadState: load, ActiveState: active, SubState: sub } = show;
  if ((load === 'loaded' || load === 'not-found') && pid === 0) {
    if (active === 'inactive') return { state: 'unloaded' };
    if (active === 'failed') return { state: 'unloaded', exitStatus: Number(show.ExecMainStatus) };
  }
  if (load !== 'loaded') return { state: 'probe-failed' };
  if (active === 'active' && sub === 'running' && pid > 0 && Number.isSafeInteger(pid)) return { state: 'loaded', pid };
  if (active === 'activating' || active === 'deactivating') return { state: 'loaded', pid: null };
  return { state: 'probe-failed' };
}

export function probeSystemdAgent(exec: LaunchctlExec): ServiceProbe {
  let output: string;
  try { output = showSystemdAgent(exec); } catch { return { state: 'probe-failed' }; }
  return mapSystemdShow(output);
}
