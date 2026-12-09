/*
 * The paths `qlb auto` works on and the `--expect-*` check against its installed unit.
 * `src/cli.ts` runs the check before `app` loads, so keep this module's imports to path
 * resolution: no store, adapter or plugin.
 */
import { isAbsolute } from 'node:path';

import { claudeConfigHome } from './cc-paths';
import { resolveCodexAuthPath, type QlbConfig } from './config';

/** The paths an agent works on, as it resolves them for itself. */
export interface AgentPaths { qlbHome: string; dbPath: string; configPath: string; claudeConfigDir: string; codexAuthPath: string }

/** The flags the installed unit passes so the agent can compare its own resolution with the install's. */
export const AGENT_PATH_FLAGS: Readonly<Record<keyof AgentPaths, string>> = {
  qlbHome: '--expect-qlb-home', dbPath: '--expect-db', configPath: '--expect-config',
  claudeConfigDir: '--expect-claude-config', codexAuthPath: '--expect-codex-auth',
};
export const AGENT_PATH_FIELDS = Object.keys(AGENT_PATH_FLAGS) as ReadonlyArray<keyof AgentPaths>;

/** EX_CONFIG: the agent's paths differ from its unit's; the unit's `RestartPreventExitStatus` keeps it stopped. */
export const AGENT_ENV_MISMATCH_EXIT = 78;

const EXPECT_FIELDS = new Map(AGENT_PATH_FIELDS.map((field) => [AGENT_PATH_FLAGS[field], field]));

type AgentPathConfig = Pick<QlbConfig, 'dbPath' | 'configPath' | 'codexAuthJsonPath'>;

export function resolveAgentPaths(home: string, env: NodeJS.ProcessEnv, config: AgentPathConfig): AgentPaths {
  return {
    qlbHome: home, dbPath: config.dbPath, configPath: config.configPath,
    claudeConfigDir: claudeConfigHome({ home, env }), codexAuthPath: resolveCodexAuthPath(env, config),
  };
}

/** The fields whose resolved path differs from the expected one, in `AGENT_PATH_FLAGS` order. */
export function agentPathsMismatch(expected: AgentPaths, resolved: AgentPaths): Array<keyof AgentPaths> {
  return AGENT_PATH_FIELDS.filter((field) => expected[field] !== resolved[field]);
}

/** Splits off the `--expect-*` pairs: all of them or none, each once, each an absolute path. Null is a usage error. */
export function parseExpectedPaths(args: readonly string[]): { expected?: AgentPaths; rest: string[] } | null {
  const found: Partial<AgentPaths> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const field = EXPECT_FIELDS.get(args[i]!);
    if (field === undefined) {
      rest.push(args[i]!);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || !isAbsolute(value) || field in found) return null;
    found[field] = value;
    i += 1;
  }
  const count = Object.keys(found).length;
  if (count === 0) return { rest };
  return count === EXPECT_FIELDS.size ? { expected: found as AgentPaths, rest } : null;
}

/** The refusal line when this process resolves a path other than the expected one, else null. */
export function agentEnvRefusal(expected: AgentPaths, home: string, env: NodeJS.ProcessEnv, config: AgentPathConfig): string | null {
  const differs = agentPathsMismatch(expected, resolveAgentPaths(home, env, config));
  return differs.length === 0 ? null : `qlb auto: refused: agent-env-mismatch (${differs.join(', ')})`;
}

/**
 * The CLI-entry form: `qlb auto … --expect-*` (any `auto` form carrying the complete set) whose paths
 * do not hold. Malformed or partial sets pass here and get the command's usage error.
 */
export function autoEntryRefusal(words: readonly string[], home: () => string, env: NodeJS.ProcessEnv, config: AgentPathConfig): string | null {
  if (words[0] !== 'auto') return null;
  const expected = parseExpectedPaths(words.slice(1))?.expected;
  return expected === undefined ? null : agentEnvRefusal(expected, home(), env, config);
}
