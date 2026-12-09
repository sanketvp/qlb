import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { applyBackupPrune, formatBytes, planBackupPrune, totalBytes } from '../backups';
import { CodesignIncompleteError } from '../helper-signing';
import { redactError } from '../redact';
import { AUTO_AGENT_SERVICE, AUTO_AGENT_UNIT, autoAgentPlistPath } from '../auto-agent-control';
import { isLifecycleState } from '../checks/lifecycle-phase';
import { PHASE_RULES } from '../lifecycle';
import { lifecyclePhase, type LifecyclePhaseResult } from '../lifecycle-read';
import { installRelease, ReleaseIntegrityError, releaseAppDir, releaseSourceDir } from '../release';
import type { CommandContext, CommandDefinition } from '../registry';

const RUNBOOK = '"Install a build" in docs/CODEX-GO-LIVE-RUNBOOK.md';

/** Phases whose admission table lets `qlb-auto` tick; only there does an install need the agent reloaded. */
const AGENT_PHASES = Object.entries(PHASE_RULES).filter(([, operations]) => operations.has('auto')).map(([phase]) => phase);

/** The short forms of the runbook's "Install a build"; `test/codex-go-live-runbook.test.ts` holds them to that section per phase. */
function agentReload(sha: string): string[] {
  return [
    `  launchctl kill SIGTERM ${AUTO_AGENT_SERVICE}`,
    `  launchctl print ${AUTO_AGENT_SERVICE}    # repeat until it shows no pid = line`,
    `  launchctl bootout ${AUTO_AGENT_SERVICE}`,
    '  node dist/cli.js release install    # just ran; next time stop the agent first',
    `  launchctl print ${AUTO_AGENT_SERVICE}    # repeat until it fails`,
    `  launchctl bootstrap gui/$(id -u) ${autoAgentPlistPath({}, '~')}`,
    '  qlb auto ready',
    `  qlb codex stage report    # its first line names build ${sha}`,
    '  qlb doctor    # check auto:agent PASS',
  ];
}

function installCheck(sha: string): string[] {
  return [
    '  node dist/cli.js release install    # just ran',
    `  qlb codex stage report    # its first line names build ${sha}`,
    '  qlb doctor    # auto:agent shows N/A',
  ];
}

function installAdvice(phase: LifecyclePhaseResult, sha: string): string[] {
  if (!phase.available || !isLifecycleState(phase.phase)) {
    return [
      `lifecycle phase ${phase.available ? 'unknown' : 'unavailable'}; follow ${RUNBOOK} for the phase qlb codex stage report names.`,
      `In ${AGENT_PHASES.join(' or ')}, stop and reload qlb-auto:`, ...agentReload(sha),
      'In any other phase, no qlb-auto tick runs; check the install:', ...installCheck(sha),
    ];
  }
  if (AGENT_PHASES.includes(phase.phase)) {
    return [
      `phase=${phase.phase}: a running qlb-auto keeps the build it started with; stop and reload it as ${RUNBOOK} describes:`,
      ...agentReload(sha),
    ];
  }
  return [`phase=${phase.phase} admits no qlb-auto tick, so ${RUNBOOK} skips the agent steps; check the install:`, ...installCheck(sha)];
}

/** "Install a build later" in docs/LINUX-PORT-RUNBOOK.md: stop the unit and wait for it, never a forced restart (SAN-364). */
function linuxInstallAdvice(): string[] {
  const unit = AUTO_AGENT_UNIT.replace(/\.service$/, '');
  return [
    `If qlb auto install-agent installed ${AUTO_AGENT_UNIT}, the running agent keeps the build it started with; stop and restart it as "Install a build later" in docs/LINUX-PORT-RUNBOOK.md describes:`,
    `  systemctl --user stop ${unit}`,
    `  systemctl --user show -p MainPID --value ${unit}    # repeat until it prints 0`,
    '  node dist/cli.js release install    # just ran; next time stop the agent first',
    `  systemctl --user start ${unit}`,
    '  qlb auto ready    # must name a new pid',
    '  qlb doctor    # check auto:agent PASS; stale-build FAIL: the old build still runs, so stop it again',
  ];
}

export interface ReleaseCommandDeps {
  sourceDir: string;
  install: typeof installRelease;
  shaForSource: (sourceDir: string) => string;
  prune?: (dbPath: string, ctx: CommandContext) => void;
  /** Which service manager the advice names: systemd on Linux, launchd otherwise. Defaults to this process's platform. */
  platform?: NodeJS.Platform;
}

export function pruneBackupsAfterInstall(dbPath: string, ctx: CommandContext, now: number = Date.now()): void {
  const plan = planBackupPrune(dbPath, now);
  if (plan.state === 'refused') {
    ctx.stderr(`qlb release: installed, but backups were not pruned: ${plan.code}: ${plan.message}`);
    return;
  }
  const { pruned, failed } = applyBackupPrune(plan);
  if (pruned.length > 0) {
    ctx.stdout(`pruned ${pruned.length} old database backups (${formatBytes(totalBytes(pruned))}) from ${plan.dir}`);
  }
  for (const { group, reason } of failed) ctx.stderr(`qlb release: backup ${group.name} was not pruned: ${reason}`);
}

function defaultShaForSource(sourceDir: string): string {
  try {
    const dirty = execFileSync('git', ['status', '--porcelain'], {
      cwd: sourceDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (dirty.trim()) throw new Error('source tree is dirty');
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: sourceDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    if (err instanceof Error && err.message === 'source tree is dirty') throw err;
    throw new Error('cannot determine release SHA; pass --sha <sha>');
  }
}

function releaseDbPath(ctx: CommandContext): string {
  if (ctx.env.QLB_TEST_MODE === '1' && ctx.env.QLB_HOME) return join(ctx.env.QLB_HOME, 'qlb.db');
  return ctx.config.dbPath;
}

function parseInstallArgs(args: string[], defaultSha: () => string): string | null {
  if (args[0] !== 'install') return null;
  if (args.length === 1) return defaultSha();
  if (args.length === 3 && args[1] === '--sha' && args[2]) return args[2];
  return null;
}

/** Executing registry fragment for `qlb release install [--sha <sha>]`. */
export async function runReleaseCommand(
  args: string[],
  ctx: CommandContext,
  deps: ReleaseCommandDeps = {
    sourceDir: releaseSourceDir(),
    install: installRelease,
    shaForSource: defaultShaForSource,
  },
): Promise<number> {
  const sha = parseInstallArgs(args, () => deps.shaForSource(deps.sourceDir));
  if (!sha) {
    ctx.stderr('qlb release: expected install [--sha <sha>]');
    return 2;
  }
  const dbPath = releaseDbPath(ctx);
  try {
    const result = await deps.install({
      sourceDir: deps.sourceDir,
      appDir: releaseAppDir(ctx.env, ctx.home),
      sha,
      dbPath,
    });
    ctx.stdout(`installed ${sha} at ${result.releaseDir}`);
    const advice = (deps.platform ?? process.platform) === 'linux' ? linuxInstallAdvice() : installAdvice(lifecyclePhase(dbPath), sha);
    for (const line of advice) ctx.stdout(line);
  } catch (err) {
    if (err instanceof ReleaseIntegrityError || err instanceof CodesignIncompleteError) {
      ctx.stderr(`qlb release: ${err.message}`);
      return 3;
    }
    throw err;
  }
  try {
    (deps.prune ?? pruneBackupsAfterInstall)(dbPath, ctx);
  } catch (error) {
    ctx.stderr(`qlb release: installed, but backups were not pruned: ${redactError(error, [])}`);
  }
  return 0;
}

const command: CommandDefinition = {
  name: 'release',
  execute: runReleaseCommand,
};

export default command;
