import { join } from 'node:path';

import { addClaudeLogin, ClaudeReplaceIdentityMismatch, type ClaudeAddInput, type ClaudeAddResult } from '../cc-add';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../cc-slots';
import { claudePaths } from '../cc-paths';
import { withClaudeConfigLock, withClaudeCredentialLocks } from '../cc-locks';
import { readClaudeConfig, readLiveClaudeCredentials } from '../cc-credentials';
import { CLAUDE_RELOGIN_FALLBACK } from '../claude-login-expiry';
import { qlbHomeDir } from '../home';
import { platformKeychain } from '../keychain';
import { assertAdmitted } from '../lifecycle';
import type { CommandContext, CommandDefinition } from '../registry';
import { openStore } from '../store';

export interface ClaudeAddCommandDeps {
  readLive(): Promise<Pick<ClaudeAddInput, 'credential' | 'config'>>;
  add(input: Omit<ClaudeAddInput, 'credential' | 'config' | 'replace' | 'alias' | 'slots'> & {
    credential: string;
    config: unknown;
    replace?: string;
    alias?: string;
  }): Promise<ClaudeAddResult>;
}

type ParsedArgs = { replace?: string; alias?: string };

export class ClaudeLiveStateInconsistent extends Error {
  constructor() {
    super('live-state-inconsistent');
    this.name = 'ClaudeLiveStateInconsistent';
  }
}

/**
 * Snapshot credential and config identity while holding the same nested locks
 * as Claude switching. A second read makes an uncooperative concurrent writer
 * fail closed instead of pairing credential bytes with a different identity.
 */
function oauthIdentity(config: unknown): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  return (config as Record<string, unknown>).oauthAccount;
}

export async function readClaudeLiveStateAtomically(input: {
  configHome: string;
  globalConfigPath: string;
  readCredential: () => Promise<string>;
  readConfig: () => unknown;
}): Promise<Pick<ClaudeAddInput, 'credential' | 'config'>> {
  return withClaudeCredentialLocks({ configDir: input.configHome, env: {} }, () =>
    withClaudeConfigLock({ configDir: input.configHome, configPath: input.globalConfigPath, env: {} }, async () => {
      const credential = await input.readCredential();
      const config = input.readConfig();
      const verifiedCredential = await input.readCredential();
      const verifiedConfig = input.readConfig();
      if (credential !== verifiedCredential || JSON.stringify(oauthIdentity(config)) !== JSON.stringify(oauthIdentity(verifiedConfig))) {
        throw new ClaudeLiveStateInconsistent();
      }
      return { credential, config };
    }));
}

function parse(args: string[]): ParsedArgs | null {
  const result: ParsedArgs = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if ((flag !== '--replace' && flag !== '--alias') || i + 1 >= args.length) return null;
    const value = args[++i];
    if (!value || value.startsWith('--') || (flag === '--replace' && /[\p{Cc}/\\:]/u.test(value))) return null;
    if (flag === '--replace') {
      if (result.replace != null) return null;
      result.replace = value;
    } else {
      if (result.alias != null) return null;
      result.alias = value;
    }
  }
  return result;
}

function defaultDeps(ctx: CommandContext): ClaudeAddCommandDeps {
  const paths = claudePaths({ home: ctx.home, env: ctx.env });
  return {
    async readLive() {
      return readClaudeLiveStateAtomically({
        configHome: paths.configHome,
        globalConfigPath: paths.globalConfigPath,
        readCredential: () => readLiveClaudeCredentials({ backend: platformKeychain, paths }),
        readConfig: () => readClaudeConfig(paths.globalConfigPath),
      });
    },
    async add(input) {
      // Open this only after the live read succeeds, so a read failure cannot
      // retain a database handle. Store owns migrations before the slot adapter.
      const store = openStore(ctx.config.dbPath);
      store.close();
      const repository = SqliteClaudeSlotRepository.open(ctx.config.dbPath);
      const slots = new ClaudeSlots({
        backend: platformKeychain,
        repository,
        stashDir: join(qlbHomeDir(ctx.env), '.qlb', 'unclaimed'),
      });
      try {
        return await addClaudeLogin({ ...input, slots });
      } finally {
        repository.close();
      }
    },
  };
}

/** `qlb claude add [--replace <id>] [--alias <a>]` (§4.13 / AC32). */
export async function runClaudeAddCommand(
  args: string[],
  ctx: CommandContext,
  dependencies?: ClaudeAddCommandDeps,
): Promise<number> {
  const parsed = parse(args);
  if (!parsed) {
    ctx.stderr('usage: qlb claude add [--replace <id>] [--alias <a>]');
    return 2;
  }

  const store = openStore(ctx.config.dbPath);
  try {
    const admission = assertAdmitted(store, 'claude-add');
    if (!admission.ok) {
      ctx.stderr(`qlb claude add: refused: ${admission.code}`);
      return 3;
    }
  } finally {
    store.close();
  }

  const deps = dependencies ?? defaultDeps(ctx);
  try {
    const live = await deps.readLive();
    // Register before add() can throw, so the normal registry boundary can redact
    // any unexpected backend error without ever rendering the credential.
    ctx.registerSecret(live.credential);
    const result = await deps.add({ ...live, replace: parsed.replace, alias: parsed.alias });
    const action = result.kind === 'added' ? 'added' : result.kind === 'already-current' ? 'already current' : 'replaced';
    ctx.stdout(`${action} Claude account ${result.accountId}`);
    return 0;
  } catch (error) {
    // Errors emitted by cc-add are deliberately payload-free. Do not pass through
    // backend/file errors, which could contain credential or path fragments.
    const message = error instanceof ClaudeLiveStateInconsistent
      ? error.message
      : error instanceof Error && /^(active Claude login is an API key|Claude config has no |invalid |Claude slot (already exists|credential already exists)|Claude credential already belongs to slot |replace target belongs|Claude replace slot not found|undo-in-progress|cutover-begin-in-progress|phase=)/.test(error.message)
        ? error.message
        : 'could not add active Claude login';
    ctx.stderr(`qlb claude add: refused: ${message}`);
    if (error instanceof ClaudeReplaceIdentityMismatch) {
      ctx.stderr(error.restorableStashId === null
        ? `qlb claude add: Claude Code is logged in as another account; ${CLAUDE_RELOGIN_FALLBACK}`
        : `qlb claude add: qlb auto switched accounts after you signed in; your new login was saved. Restore it with: qlb claude restore-unclaimed ${error.restorableStashId} ${parsed.replace}`);
    }
    return 3;
  }
}

const command: CommandDefinition = { name: 'claude add', execute: runClaudeAddCommand };
export default command;
