import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { applyBackupPrune, formatBytes, planBackupPrune, totalBytes } from '../backups';
import { CodesignIncompleteError } from '../helper-signing';
import { redactError } from '../redact';
import { installRelease, ReleaseIntegrityError, releaseSourceDir } from '../release';
import type { CommandContext, CommandDefinition } from '../registry';

export interface ReleaseCommandDeps {
  sourceDir: string;
  install: typeof installRelease;
  shaForSource: (sourceDir: string) => string;
  prune?: (dbPath: string, ctx: CommandContext) => void;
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

function releaseAppDir(ctx: CommandContext): string {
  // Test mode deliberately redirects the release tree into the disposable QLB root.
  if (ctx.env.QLB_TEST_MODE === '1' && ctx.env.QLB_HOME) return join(ctx.env.QLB_HOME, 'app');
  return join(ctx.home, '.qlb', 'app');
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
      appDir: releaseAppDir(ctx),
      sha,
      dbPath,
    });
    ctx.stdout(`installed ${sha} at ${result.releaseDir}`);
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
