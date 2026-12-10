import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { pinRefusalOf, rethrowPinRefusal } from './credential-pin';
import {
  CodesignIncompleteError,
  inspectHelperSigning as inspectHelperSigningAt,
  verifyHelperIdentity,
  type CodesignSpawn,
  type HelperIdentityVerification,
  type HelperSigningState,
} from './helper-signing';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { consumeMarkerPathFor, CSWAP_ANTHROPIC_STORE } from './cswap-consume';
import { builtInAdapters } from './adapters';
import { CONFIG_ENV_VARS, OPENROUTER_KEYCHAIN_SERVICE, codexAuthPathSetting, resolveCodexAuthPath, type QlbConfig } from './config';
import { cswapCachePresent } from './cswap-usage';
import { qlbOwnsAnthropicUsage, readAnthropicUsagePollFreshness } from './anthropic-usage-view';
import {
  execFileUtf8,
  isSecurityTimeout,
  MACOS_SECURITY_TIMEOUT_MS,
  securityTimeoutError,
  type ExecFileSyncFn,
} from './credential-backends';
import { isKeychainClientNotStarted, isKeychainStillWaiting, KeychainClientDisabledInTests } from './keychain-client';
import {
  defaultKeychainHelperPath,
  listKeptKeychainServices,
  MACOS_SECURITY_BIN,
  platformKeychain,
  readNativeOpenRouterKey,
  type KeychainBackend,
} from './keychain';
import {
  decodeJournalEvidence,
  isStuckMigration,
  untrustedAdvisoryMessage,
  validatedAdvisoryMessage,
} from './migration-health';
import {
  createNativeCredentialReader,
  inspectOwnedNativeDrift,
  parseResyncCredential,
  readOwnedCredentialFromKeychain,
  type ResyncCredential,
} from './native-resync';
import type { AccountSnapshot, Adapter } from './types';
import { hermesIntegrationChecks, type HermesIntegrationOptions } from './hermes-integration';
import { piIntegrationChecks, type PiIntegrationOptions } from './pi-integration';
import { piExtensionDriftCheck } from './checks/pi-extension-drift';
import { piStaleSessionsCheck } from './checks/pi-stale-sessions';
import {
  JournalKeychainInvalidError,
  resolveSingleGrantKeychain,
  type SingleGrantKeychainCoords,
  type SingleGrantKeychainProvider,
} from './single-grant-ownership';
import { ADAPTER_ACCOUNT_IDS, PI_POOL_STORE, projectMigrationStatusDetail } from './migration';
import { piEvidenceGapCheck } from './checks/pi-evidence-gap';
import { piPlaceholderChecks } from './checks/pi-placeholder';
import { piRepairPaths } from './pi-repair';
import { qlbHomeDir } from './home';
import { piReleaseAppDir } from './pi-deploy';
import { probeHostEnvironment, type HostCommandRunner } from './checks/hosts-env';
import { autoAgentCheck } from './checks/auto-agent';
import { autoBreakerCheck } from './checks/auto-breaker';
import { autoParkedCheck } from './checks/auto-parked';
import { usageProviderDiscrepanciesCheck } from './checks/usage-provider-discrepancies';
import { cswapAgentCheck } from './checks/cswap-agent';
import { cswapProcessesCheck } from './checks/cswap-processes';
import type { CswapAgentStatus } from './cswap-agent';
import type { CswapProcess } from './cswap-processes';
import { claudeActiveCheck } from './checks/claude-active';
import { claudeKeychainAheadCheck } from './checks/claude-keychain-ahead';
import { claudeLoginExpiryCheck } from './checks/claude-login-expiry';
import { claudeOauthClientCheck } from './checks/claude-oauth-client';
import { claudeSlotHeads, claudeSlotsCheck, deadClaudeSlots } from './checks/claude-slots';
import { claudeSwitchJournalCheck } from './checks/claude-switch-journal';
import { journalInProgressCheck } from './checks/journal-in-progress';
import { journalOrphanedCheck } from './checks/journal-orphaned';
import { claudeUnclaimedCheck } from './checks/claude-unclaimed';
import { claudeRefreshHoldCheck } from './checks/claude-refresh-hold';
import { claudeOutgoingBackupCheck } from './checks/claude-outgoing-backup';
import { claudeOutgoingIdentityCheck } from './checks/claude-outgoing-identity';
import { claudeOutgoingLineageCheck } from './checks/claude-outgoing-lineage';
import { claudeUnpersistedTokenCheck } from './checks/claude-unpersisted-token';
import { claudeVersionDriftCheck } from './checks/version-drift';
import type { ClaudeVersionRunner } from './claude-version';
import { codexSlotsCheck } from './checks/codex-slots';
import { codexRefreshHoldCheck } from './checks/codex-refresh-hold';
import { codexFirstSwitchDoctorCheck } from './checks/codex-first-switch';
import { CODEX_SWITCH_COMMAND_ENABLED } from './codex-flag';
import { codexStopLatchCheck } from './checks/codex-stop-latch';
import { undoIncompleteCheck } from './checks/undo-incomplete';
import { undoLineageMatchCheck } from './checks/undo-lineage-match';
import { guardCheck } from './checks/_check';
import { lifecyclePhase, lifecyclePhaseCheck, type LifecyclePhaseResult } from './checks/lifecycle-phase';
import { relogin7dCheck } from './checks/relogin-7d';
import { openStoreConnection, usageDiscrepancyAggregate } from './store';
import { discoverChecks, type CheckDefinition } from './registry';
import { lifecycleWindowCheck } from './checks/lifecycle-window';
import { lifecycleDrillCheck } from './checks/lifecycle-drill';
import { claudeConfigPathCheck } from './checks/claude-config-path';
import { claudeConfigFileCheck } from './checks/claude-config-file';
import { claudeLocksCheck } from './checks/claude-locks';
import { strayTempDirectories, strayTempsCheck } from './checks/fs-stray-temps';
import { backupsCheck } from './checks/fs-backups';
import { libsecretStashChecks } from './checks/stash-libsecret';
import { linuxDoctorHost, linuxM2Refusal, type LinuxDoctorHost } from './checks/_linux-host';
import { linuxAgentEnvCheck } from './checks/linux-agent-env';
import { linuxCredentialPinCheck } from './checks/linux-credential-pin';
import { linuxDepsCheck } from './checks/linux-deps';
import { linuxServiceCheck } from './checks/linux-service';
import { codexCredentialStoreCheck } from './checks/codex-credential-store';
import { piRpcGuardCheck, piStageRefusalRows } from './checks/pi-rpc-guard';
import { stashRootFor } from './single-stash';
import { appendHealthLog } from './health-log';
import { redactJson, redactSecrets } from './redact';
import { readUserVersion, SCHEMA_VERSION } from './schema-version';

export type CheckLevel = 'PASS' | 'WARN' | 'FAIL' | 'INFO' | 'N/A';

export interface ProviderDiagnostic {
  provider: string;
  level: CheckLevel;
  source: string;
  message: string;
  envVar: string;
  example: string;
  live?: { ok: boolean; message: string };
}

export interface InitReport {
  command: 'init';
  overall: 'PASS' | 'WARN';
  configPath: string;
  configWritten: boolean;
  configured: Partial<QlbConfig>;
  providers: ProviderDiagnostic[];
}

export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  message: string;
  detail?: unknown;
}

export interface DoctorReport {
  command: 'doctor';
  overall: CheckLevel;
  checks: DoctorCheck[];
  providers: ProviderDiagnostic[];
  s64: { overall: 'PASS' | 'FAIL'; autoAgent: 'PASS' | 'FAIL' };
  healthLogId?: number;
  /** Health history append failure, redacted and separate from registered check rows. */
  healthLogError?: string;
  /** The credential pin refusal that stopped the rows (Linux only); the CLI exits 3 on it. */
  pinRefusal?: string;
}

/** WARN rows that block S64; every other WARN and every INFO is advisory. */
export const S64_BLOCKING_WARN = [
  'auto:agent',
  'keychain:helper',
  'keychain:live-items-authorized',
  'sqlite',
  'migrations',
  'claude:slots',
  'codex:slots',
  'relogin:7d',
  'recovery',
] as const;

function isS64BlockingRow(row: Pick<DoctorCheck, 'name' | 'level'> | ProviderDiagnostic): boolean {
  // Credential expiry is advisory: a user needs time to re-login before it
  // becomes operationally relevant, so it must never block an S64 lifecycle gate.
  if ('name' in row && row.name === 'claude:login-expiry') return false;
  if (row.level === 'FAIL') return true;
  return 'name' in row && row.level === 'WARN' && (S64_BLOCKING_WARN as readonly string[]).includes(row.name);
}

/** S64 maps the complete production report, not its already-WARN aggregate. */
export function s64DoctorVerdict(report: Pick<DoctorReport, 'checks' | 'providers'>): { overall: 'PASS' | 'FAIL'; autoAgent: 'PASS' | 'FAIL' } {
  const overall = [...report.checks, ...report.providers].some(isS64BlockingRow) ? 'FAIL' : 'PASS';
  const autoAgent = report.checks.find((check) => check.name === 'auto:agent')?.level === 'PASS' ? 'PASS' : 'FAIL';
  return { overall, autoAgent };
}

type CommandRunner = (command: string, args: string[]) => string;

const HELPER_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

export {
  verifyHelperIdentity,
  type CodesignSpawn,
  type HelperIdentityVerification,
  type HelperSigningState,
} from './helper-signing';

/** Validates the code signature and reads its metadata; defaults to the installed helper path. */
export function inspectHelperSigning(
  path = defaultKeychainHelperPath(),
  spawn: CodesignSpawn = spawnSync,
): HelperSigningState | null {
  return inspectHelperSigningAt(path, spawn);
}

/** The diagnostic registry is separate from the runtime report so checks can be added independently. */
export function listCheckNames(): string[] {
  return discoverChecks().map((check) => check.name);
}

/**
 * Reconcile runtime output with the registry without ever turning diagnostics
 * into an exception path. Dynamic prefix checks remain individual report rows;
 * registry mistakes stay visible through doctor:registry. A registry that loads
 * but is empty or lacks doctor:registry fails closed: the runtime rows are kept
 * and one doctor:registry FAIL is appended last.
 */
export function registeredDoctorChecks(
  checks: DoctorCheck[],
  loadChecks: () => CheckDefinition[] = discoverChecks,
): DoctorCheck[] {
  let definitions: CheckDefinition[];
  try {
    definitions = loadChecks();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return [
      ...checks,
      { name: 'doctor:registry', level: 'FAIL', message: `registry load failed: ${reason}` },
    ];
  }
  const emitted = new Map<string, DoctorCheck[]>();
  const unregistered: DoctorCheck[] = [];
  const seen = new Set<string>();
  const mismatches: string[] = [];

  for (const check of checks) {
    const duplicate = seen.has(check.name);
    seen.add(check.name);
    const definition = definitions.find((candidate) =>
      candidate.name === check.name ||
      (candidate.prefix != null && check.name.startsWith(`${candidate.prefix}:`)),
    );
    if (!definition) {
      unregistered.push(check);
      mismatches.push(`unregistered ${check.name}`);
      if (duplicate) mismatches.push(`duplicate ${check.name}`);
      continue;
    }
    if (duplicate) mismatches.push(`duplicate ${check.name}`);
    const rows = emitted.get(definition.name) ?? [];
    rows.push(check);
    emitted.set(definition.name, rows);
  }

  const report: DoctorCheck[] = [];
  for (const definition of definitions) {
    if (definition.name === 'doctor:registry') {
      report.push(mismatches.length > 0
        ? { name: definition.name, level: 'WARN', message: `registry mismatch: ${mismatches.join('; ')}` }
        : { name: definition.name, level: 'PASS', message: 'all emitted checks match the registry' });
      continue;
    }
    const rows = emitted.get(definition.name);
    if (rows && rows.length > 0) {
      report.push(...rows);
    } else {
      report.push({ name: definition.name, level: 'PASS', message: 'not applicable on this host' });
    }
  }
  const rows = [...report, ...unregistered];
  if (definitions.some((definition) => definition.name === 'doctor:registry')) return rows;
  const missing = definitions.length === 0 ? 'no check definitions loaded, including doctor:registry' : 'no doctor:registry definition';
  return [
    ...rows,
    { name: 'doctor:registry', level: 'FAIL', message: `registry incomplete: ${[missing, ...mismatches].join('; ')}` },
  ];
}

export function createCommandRunner(exec: ExecFileSyncFn = execFileUtf8): CommandRunner {
  return (command, args) => exec(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: MACOS_SECURITY_TIMEOUT_MS,
  });
}

const runCommand = createCommandRunner();

/** A bounded runner for host probes; never return login-shell environment output. */
// detached: hosts:env runs `<shell> -lic env`. An interactive shell attached to the caller's
// terminal makes itself the terminal's foreground group and never hands it back, so a Pi session
// that ran doctor could no longer restore its terminal and exited 129 on quit. Node's sync spawn
// honours `detached` (src/spawn_sync.cc) but its typings omit it; the hosts-env test pins it.
export const runHostCommand: HostCommandRunner = (command, args, options) => {
  const spawnOptions: ExecFileSyncOptionsWithStringEncoding & { detached: boolean } = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    // SIGKILL: an interactive login shell stuck in its rc file ignores SIGTERM, which would hold
    // doctor past the bound. Only the direct child is killed (no process-group kill).
    killSignal: 'SIGKILL',
    env: options?.env,
    detached: true,
  };
  return execFileSync(command, args, spawnOptions);
};

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function found(
  provider: string,
  source: string,
  envVar: string,
  example: string,
): ProviderDiagnostic {
  return { provider, level: 'PASS', source, envVar, example, message: `credential source found: ${source}` };
}

function missing(
  provider: string,
  source: string,
  envVar: string,
  example: string,
): ProviderDiagnostic {
  return {
    provider,
    level: 'WARN',
    source,
    envVar,
    example,
    message: `credential source not found; set ${envVar}. Example: ${example}`,
  };
}

function anthropicPollFreshness(dbPath: string): { hasPolls: boolean; fresh: boolean } | null {
  if (!existsSync(dbPath)) return null;
  return readAnthropicUsagePollFreshness(dbPath, Math.floor(Date.now() / 1000));
}

function staleAnthropicUsage(source: string, unavailable = false): ProviderDiagnostic {
  return {
    provider: 'anthropic',
    level: 'WARN',
    source,
    envVar: CONFIG_ENV_VARS.dbPath,
    example: 'qlb auto refreshes QLB usage readings',
    message: unavailable
      ? 'QLB usage store unavailable; cannot read QLB usage readings'
      : 'QLB usage readings are stale; qlb auto refreshes them',
  };
}

export function inspectProviders(
  config: QlbConfig,
  command: CommandRunner = runCommand,
): ProviderDiagnostic[] {
  // Use the same read-only lifecycle gate as status: QLB polling owns usage
  // only through cutover/retirement; rollback and closed states return to C-swap.
  const claudeLifecycle = lifecyclePhase(config.dbPath);
  // An existing store whose lifecycle cannot be read may still own Claude;
  // fail closed rather than reporting the C-swap cache as current.
  const qlbLifecycleUnavailable = !claudeLifecycle.available && existsSync(config.dbPath);
  const qlbOwnsAnthropic = claudeLifecycle.available && !claudeLifecycle.restorePending
    && qlbOwnsAnthropicUsage(claudeLifecycle.phase);
  const anthropicPolls = qlbOwnsAnthropic ? anthropicPollFreshness(config.dbPath) : null;
  const anthropicOk = qlbLifecycleUnavailable
    ? false
    : qlbOwnsAnthropic
      ? anthropicPolls?.fresh === true
      : cswapCachePresent({ sequencePath: config.cswapSequencePath, usagePath: config.cswapUsagePath });

  const piAuth = readJson(config.piAuthJsonPath);
  const xai = piAuth?.xai;
  const xaiOk = !!xai && typeof xai === 'object' &&
    typeof (xai as { access?: unknown }).access === 'string';

  const codexAuthPath = resolveCodexAuthPath(process.env, config);
  const codexSetting = codexAuthPathSetting(process.env);
  const codexExamplePath = codexSetting === 'CODEX_HOME' ? { found: '~/.codex', missing: '~/path/to/codex-home' }
    : { found: '~/.codex/auth.json', missing: '~/path/to/codex-auth.json' };
  const codex = readJson(codexAuthPath);
  const tokens = codex?.tokens;
  const codexOk = !!tokens && typeof tokens === 'object' &&
    typeof (tokens as { access_token?: unknown }).access_token === 'string';

  let kimiOk = false;
  try {
    kimiOk = /sk-kimi-[A-Za-z0-9]+/.test(readFileSync(config.kimiCredentialsFile, 'utf8'));
  } catch {
    kimiOk = false;
  }

  const openrouterSupported = config.openrouterKeychainService === OPENROUTER_KEYCHAIN_SERVICE;
  let openrouterOk = false;
  let openrouterTimedOut = false;
  let openrouterKeychainError: unknown;
  if (openrouterSupported) {
    try {
      if (command === runCommand) {
        openrouterOk = readNativeOpenRouterKey(config.openrouterKeychainService).trim().length > 0;
      } else {
        openrouterOk = command(MACOS_SECURITY_BIN, [
          'find-generic-password', '-s', config.openrouterKeychainService, '-w',
        ]).trim().length > 0;
      }
    } catch (err) {
      rethrowPinRefusal(err);
      openrouterKeychainError = err;
      openrouterTimedOut = isSecurityTimeout(err);
    }
  }

  const openrouterSource = openRouterSourceLabel(config.openrouterKeychainService);
  const openrouterExample = openRouterSetupExample();

  return [
    anthropicOk
      ? found('anthropic', qlbOwnsAnthropic ? config.dbPath : `${config.cswapSequencePath} + ${config.cswapUsagePath}`, qlbOwnsAnthropic ? CONFIG_ENV_VARS.dbPath : CONFIG_ENV_VARS.cswapSequencePath, qlbOwnsAnthropic ? `export ${CONFIG_ENV_VARS.dbPath}=~/.qlb/qlb.db` : `export ${CONFIG_ENV_VARS.cswapSequencePath}=~/.claude-swap-backup/sequence.json`)
      : qlbLifecycleUnavailable
        ? staleAnthropicUsage(config.dbPath, true)
        : qlbOwnsAnthropic
          ? staleAnthropicUsage(config.dbPath, anthropicPolls === null)
          : missing('anthropic', `${config.cswapSequencePath} + ${config.cswapUsagePath}`, CONFIG_ENV_VARS.cswapSequencePath, `export ${CONFIG_ENV_VARS.cswapSequencePath}=~/.claude-swap-backup/sequence.json`),
    xaiOk
      ? found('xai', `${config.piAuthJsonPath} (xai entry)`, CONFIG_ENV_VARS.piAuthJsonPath, `export ${CONFIG_ENV_VARS.piAuthJsonPath}=~/.pi/agent/auth.json`)
      : missing('xai', `${config.piAuthJsonPath} (xai entry)`, CONFIG_ENV_VARS.piAuthJsonPath, `export ${CONFIG_ENV_VARS.piAuthJsonPath}=~/path/to/pi-auth.json`),
    codexOk
      ? found('openai-codex', codexAuthPath, codexSetting, `export ${codexSetting}=${codexExamplePath.found}`)
      : missing('openai-codex', codexAuthPath, codexSetting, `export ${codexSetting}=${codexExamplePath.missing}`),
    kimiOk
      ? found('kimi-coding', config.kimiCredentialsFile, CONFIG_ENV_VARS.kimiCredentialsFile, `export ${CONFIG_ENV_VARS.kimiCredentialsFile}=~/path/to/kimi-credentials.md`)
      : missing('kimi-coding', config.kimiCredentialsFile, CONFIG_ENV_VARS.kimiCredentialsFile, `export ${CONFIG_ENV_VARS.kimiCredentialsFile}=~/path/to/file-containing-sk-kimi-key`),
    !openrouterSupported
      ? unsupportedOpenRouterService(config.openrouterKeychainService)
      : openrouterOk
        ? found('openrouter', openrouterSource, CONFIG_ENV_VARS.openrouterKeychainService, `export ${CONFIG_ENV_VARS.openrouterKeychainService}=pi-openrouter`)
        : isKeychainStillWaiting(openrouterKeychainError) || isKeychainClientNotStarted(openrouterKeychainError) || openrouterKeychainError instanceof KeychainClientDisabledInTests
          ? failedFixedOpenRouter(openrouterSource, openrouterKeychainError)
          : openrouterTimedOut
            ? timedOutFixedOpenRouter(openrouterSource)
            : missingFixedOpenRouter(openrouterSource, openrouterExample),
  ];
}

function openRouterSourceLabel(service: string): string {
  if (process.platform === 'darwin') return `macOS Keychain service ${service}`;
  if (process.platform === 'win32') return `DPAPI credential store service ${service}`;
  return `encrypted credential file service ${service}`;
}

function failedFixedOpenRouter(source: string, error: unknown): ProviderDiagnostic {
  return {
    provider: 'openrouter',
    level: 'WARN',
    source,
    envVar: CONFIG_ENV_VARS.openrouterKeychainService,
    example: '',
    message: error instanceof Error ? error.message : String(error),
  };
}

function timedOutFixedOpenRouter(source: string): ProviderDiagnostic {
  return {
    provider: 'openrouter',
    level: 'WARN',
    source,
    envVar: CONFIG_ENV_VARS.openrouterKeychainService,
    example: '',
    message: securityTimeoutError('find-generic-password').message,
  };
}

function missingFixedOpenRouter(source: string, example: string): ProviderDiagnostic {
  return {
    provider: 'openrouter',
    level: 'WARN',
    source,
    envVar: CONFIG_ENV_VARS.openrouterKeychainService,
    example,
    message: `credential source not found in fixed pi-openrouter service. Example: ${example}`,
  };
}

function unsupportedOpenRouterService(service: string): ProviderDiagnostic {
  return {
    provider: 'openrouter',
    level: 'WARN',
    source: openRouterSourceLabel(service),
    envVar: CONFIG_ENV_VARS.openrouterKeychainService,
    example: `remove the override or set ${CONFIG_ENV_VARS.openrouterKeychainService}=pi-openrouter`,
    message: `unsupported OpenRouter Keychain service '${service}'; only pi-openrouter is supported`,
  };
}

function openRouterSetupExample(): string {
  const service = OPENROUTER_KEYCHAIN_SERVICE;
  if (process.platform === 'darwin') {
    return `store the key in Keychain Access as service ${service} account qlb`;
  }
  if (process.platform === 'win32') {
    return `store the key in the DPAPI credential file (~/.qlb/credentials-windows.json) as service ${service} account qlb`;
  }
  return `store the key in ~/.qlb/credentials-linux.json as service ${service} account qlb`;
}

export function initializeQlb(
  config: QlbConfig,
  command?: CommandRunner,
): InitReport {
  const providers = inspectProviders(config, command);
  const configured: Partial<QlbConfig> = {};
  const byProvider = new Map(providers.map((provider) => [provider.provider, provider]));
  if (byProvider.get('anthropic')?.level === 'PASS') {
    configured.cswapSequencePath = config.cswapSequencePath;
    configured.cswapUsagePath = config.cswapUsagePath;
  }
  if (byProvider.get('xai')?.level === 'PASS') configured.piAuthJsonPath = config.piAuthJsonPath;
  const codex = byProvider.get('openai-codex');
  if (codex?.level === 'PASS' && codex.envVar === CONFIG_ENV_VARS.codexAuthJsonPath) configured.codexAuthJsonPath = config.codexAuthJsonPath;
  if (byProvider.get('kimi-coding')?.level === 'PASS') configured.kimiCredentialsFile = config.kimiCredentialsFile;
  if (byProvider.get('openrouter')?.level === 'PASS') configured.openrouterKeychainService = config.openrouterKeychainService;
  configured.dbPath = config.dbPath;
  configured.pluginsDir = config.pluginsDir;

  let configWritten = false;
  if (!existsSync(config.configPath)) {
    mkdirSync(dirname(config.configPath), { recursive: true, mode: 0o700 });
    writeFileSync(config.configPath, `${JSON.stringify(configured, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    try { chmodSync(config.configPath, 0o600); } catch { /* best effort */ }
    configWritten = true;
  }

  return {
    command: 'init',
    overall: providers.every((provider) => provider.level === 'PASS') ? 'PASS' : 'WARN',
    configPath: config.configPath,
    configWritten,
    configured,
    providers,
  };
}

async function safeLiveFetch(adapter: Adapter): Promise<AccountSnapshot[]> {
  try {
    return await adapter.fetchSnapshots();
  } catch (err) {
    return [{
      accountId: adapter.id,
      provider: adapter.id,
      label: adapter.displayName,
      buckets: {},
      error: err instanceof Error ? err.message : String(err),
    }];
  }
}

function combineOverall(checks: Array<{ level: CheckLevel }>): CheckLevel {
  if (checks.some((check) => check.level === 'FAIL')) return 'FAIL';
  if (checks.some((check) => check.level === 'WARN')) return 'WARN';
  return 'PASS';
}

function probeCredentialStore(command?: CommandRunner): DoctorCheck {
  // Tests inject a command runner and still speak the macOS `security` CLI.
  if (command) {
    try {
      command(MACOS_SECURITY_BIN, ['list-keychains', '-d', 'user']);
      return { name: 'keychain', level: 'PASS', message: 'macOS Keychain command is reachable' };
    } catch (err) {
      return isSecurityTimeout(err)
        ? { name: 'keychain', level: 'WARN', message: securityTimeoutError('list-keychains').message }
        : { name: 'keychain', level: 'WARN', message: 'macOS Keychain command is unavailable or unreachable' };
    }
  }
  if (process.platform === 'darwin') {
    try {
      runCommand(MACOS_SECURITY_BIN, ['list-keychains', '-d', 'user']);
      return { name: 'keychain', level: 'PASS', message: 'macOS Keychain command is reachable' };
    } catch (err) {
      return isSecurityTimeout(err)
        ? { name: 'keychain', level: 'WARN', message: securityTimeoutError('list-keychains').message }
        : { name: 'keychain', level: 'WARN', message: 'macOS Keychain command is unavailable or unreachable' };
    }
  }
  if (process.platform === 'win32') {
    return {
      name: 'keychain',
      level: 'PASS',
      message: 'Windows DPAPI credential backend is available',
    };
  }
  return {
    name: 'keychain',
    level: 'PASS',
    message: 'Linux encrypted-file credential backend is available (see CREDENTIAL-SAFETY.md)',
  };
}

/**
 * Resolves the Keychain item doctor compares for a single-grant provider.
 * Fails closed, as the proxy does: only the adapter account, and only a
 * generic journal that records exactly one account.
 */
function resolveDoctorOwnedKeychain(
  provider: SingleGrantKeychainProvider,
  accountId: string,
  detailJson: string | undefined,
): SingleGrantKeychainCoords {
  if (accountId !== ADAPTER_ACCOUNT_IDS[provider]) throw new JournalKeychainInvalidError();
  const detail: unknown = JSON.parse(detailJson ?? '');
  const accounts = detail != null && typeof detail === 'object' && !Array.isArray(detail)
    ? (detail as { accounts?: unknown }).accounts
    : undefined;
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new JournalKeychainInvalidError();
  return resolveSingleGrantKeychain(provider, accounts[0]);
}

function redactStuckMigrationDetail(row: { store: string; state: string; detail_json?: string }): {
  store: string;
  state: string;
  detail_json?: string;
} {
  if (typeof row.detail_json !== 'string') return row;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.detail_json);
  } catch {
    return row;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return row;
  return {
    ...row,
    detail_json: JSON.stringify(projectMigrationStatusDetail(
      parsed as Record<string, unknown>,
      row.store === PI_POOL_STORE,
    )),
  };
}

/** A Keychain read can prompt, so checks that read the same item share one read per doctor run. */
function readEachItemOnce(keychain: Pick<KeychainBackend, 'getSync'>): Pick<KeychainBackend, 'getSync'> {
  const reads = new Map<string, { value: string } | { error: unknown }>();
  return {
    getSync(service, account) {
      const key = `${service}\0${account}`;
      let read = reads.get(key);
      if (!read) {
        try {
          read = { value: keychain.getSync(service, account) };
        } catch (error) {
          rethrowPinRefusal(error);
          read = { error };
        }
        reads.set(key, read);
      }
      if ('error' in read) throw read.error;
      return read.value;
    },
  };
}

interface DoctorOptions {
  live?: boolean;
  command?: CommandRunner;
  /** Tests inject MockKeychain. Production defaults to platformKeychain. */
  keychain?: KeychainBackend;
  /** Tests inject a fake. Production reads native files / OpenRouter Keychain. */
  readNativeCredential?: (
    provider: string,
    accountId: string,
  ) => Promise<ResyncCredential | null>;
  /** Tests inject this bounded host command runner. */
  hostCommand?: HostCommandRunner;
  /** Tests inject host process properties without mutating the real process. */
  hostPlatform?: NodeJS.Platform;
  hostShell?: string;
  hostShellExists?: (path: string) => boolean;
  /** Tests inject a fixture launchctl; under QLB_TEST_MODE without it, launchctl is not probed. */
  hostLaunchctl?: string;
  /** Tests may inject recorded Keychain matrix/authorization state without a real store. */
  configReader?: (key: string) => string | null;
  /** Tests inject signing metadata rather than requiring a locally built helper. */
  helperSigning?: () => HelperSigningState | null;
  /** Tests inject the pinned-identity verifier rather than invoking codesign. */
  helperIdentityVerifier?: (path: string, pin: string) => HelperIdentityVerification;
  /** Tests control matrix receipt age without changing the system clock. */
  now?: () => number;
  /** Test-only fixture for `ps -axo pid=,lstart=,command=`. */
  piProcessList?: () => string;
  /** Injectable seam for the non-credential Claude Code version probe. */
  claudeVersionRunner?: ClaudeVersionRunner;
  /** Tests inject a stable read; production reads lifecycle once per report. */
  readLifecyclePhase?: (dbPath: string) => LifecyclePhaseResult;
  /** Test seam for the non-secret Claude unclaimed-stash index root. */
  claudeUnclaimedStashDir?: string;
  /** H2 process-table seam; production uses the shared S24 resolver. */
  cswapProcesses?: () => CswapProcess[];
  /** H2 LaunchAgent seam; production runs `launchctl print` only outside test mode. */
  cswapAgentStatus?: () => CswapAgentStatus;
  /** The CLI enables the append-only v5 health history; library callers default read-only. */
  appendHealthLog?: boolean;
  /** Tests inject Hermes paths and runner; production resolves them per call from the environment. */
  hermes?: HermesIntegrationOptions;
  /** Tests inject the Pi agent dir, extension dir and location; production resolves them per call. */
  pi?: Pick<PiIntegrationOptions, 'agentDir' | 'extensionDir' | 'pi'>;
  /** Tests inject the Linux host; under QLB_TEST_MODE without it, the Linux rows are not emitted. */
  linuxHost?: LinuxDoctorHost;
}

/**
 * `qlb doctor`'s report. On Linux a credential pin refusal stops the remaining rows, so the report then holds the
 * `linux:credential-pin` row, which names the fix, and `pinRefusal`, on which the CLI exits 3. Elsewhere it propagates.
 */
export async function doctorQlb(config: QlbConfig, options: DoctorOptions = {}): Promise<DoctorReport> {
  try {
    return await doctorRows(config, options);
  } catch (error) {
    const refusal = pinRefusalOf(error);
    const linuxHost = linuxDoctorHost(options.hostPlatform ?? process.platform, options.linuxHost);
    if (refusal === null || linuxHost === undefined) throw error;
    const lifecycle = (options.readLifecyclePhase ?? lifecyclePhase)(config.dbPath);
    const rows: DoctorCheck[] = [
      guardCheck('linux:credential-pin', () => linuxCredentialPinCheck(config.dbPath, lifecycle, linuxHost)),
      { name: 'doctor:credential-rows', level: 'FAIL', message: `${refusal.message}; the remaining rows were not evaluated` },
    ];
    const checks = rows.map((check) => ({ ...check, message: redactSecrets(check.message, []) }));
    return { command: 'doctor', overall: 'FAIL', checks, providers: [], s64: { overall: 'FAIL', autoAgent: 'FAIL' }, pinRefusal: refusal.code };
  }
}

async function doctorRows(config: QlbConfig, options: DoctorOptions): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const keychain = options.keychain ?? platformKeychain;
  let migrations: Array<{ store: string; state: string; detail_json?: string }> = [];
  let accounts: Array<{ id: string; provider: string; label: string }> = [];
  let recoveryPending = false;
  let usageCounts: { discrepancies: number; anomalies: number } | null | undefined;
  const recordedConfig = new Map<string, string>();

  if (!existsSync(config.dbPath)) {
    checks.push({ name: 'sqlite', level: 'WARN', message: `database does not exist yet: ${config.dbPath}; run qlb status` });
  } else {
    usageCounts = null;
    let db: ReturnType<typeof openStoreConnection> | undefined;
    let sqliteCheck: DoctorCheck | undefined;
    try {
      db = openStoreConnection(config.dbPath, true);
      const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
      sqliteCheck = integrity?.integrity_check !== 'ok'
        ? { name: 'sqlite', level: 'FAIL', message: 'PRAGMA integrity_check failed', detail: integrity }
        : { name: 'sqlite', level: 'PASS', message: `database opens and integrity_check passes: ${config.dbPath}` };
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'").get();
      if (table) {
        migrations = db.prepare('SELECT store, state, detail_json FROM migrations').all() as Array<{
          store: string;
          state: string;
          detail_json?: string;
        }>;
      }
      const acctTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'").get();
      if (acctTable) {
        accounts = db.prepare('SELECT id, provider, label FROM accounts').all() as Array<{
          id: string;
          provider: string;
          label: string;
        }>;
      }
      const cfgTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config'").get();
      if (cfgTable) {
        const rows = db.prepare('SELECT key, value FROM config WHERE key IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').all(
          'migrations.recovery_pending',
          'keychain.helperCheckResult',
          'keychain.helperCheckPrompted',
          'keychain.helperCheckAt',
          'keychain.helperCheckBinaryHash',
          'keychain.helperCheckIdentityHash',
          'keychain.liveItemsReadAuthorizedAt',
          'keychain.liveItemsReadAuthorizedIdentityHash',
          'keychain.liveItemsAuthorizedAt',
          'keychain.liveItemsAuthorizedIdentityHash',
          'sentinel.claudeCodeVersion',
        ) as Array<{ key: string; value: string }>;
        for (const row of rows) recordedConfig.set(row.key, row.value);
        recoveryPending = recordedConfig.has('migrations.recovery_pending');
      }
      usageCounts = usageDiscrepancyAggregate(db);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (sqliteCheck?.level === 'FAIL') {
        sqliteCheck = {
          ...sqliteCheck,
          message: `${sqliteCheck.message}; database query failed: ${reason}`,
          detail: { integrity: sqliteCheck.detail, queryError: reason },
        };
      } else {
        sqliteCheck = { name: 'sqlite', level: 'FAIL', message: `database check failed: ${reason}` };
      }
    } finally {
      try { db?.close(); } catch { /* already unusable */ }
    }
    checks.push(sqliteCheck);
  }

  const stuck = migrations.filter((migration) => isStuckMigration(migration));
  if (stuck.length > 0) {
    const parts = stuck.map((migration) => {
      const ev = decodeJournalEvidence(migration);
      if (!ev.trusted) {
        return untrustedAdvisoryMessage(migration.store, migration.state, ev.reason);
      }
      if (ev.state === 'VALIDATED') {
        return validatedAdvisoryMessage(migration.store, ev.participants.size);
      }
      return `${migration.store}=${migration.state} — advisory: in-flight staging; accounts are prune-protected; see qlb migrate status`;
    });
    checks.push({
      name: 'migrations',
      level: 'WARN',
      message: `MIGRATION NEEDS ATTENTION: ${parts.join('; ')}`,
      detail: stuck.map(redactStuckMigrationDetail),
    });
  } else {
    checks.push({ name: 'migrations', level: 'PASS', message: 'no incomplete migrations detected' });
  }

  checks.push(usageProviderDiscrepanciesCheck(usageCounts));

  if (recoveryPending) {
    checks.push({
      name: 'recovery',
      level: 'WARN',
      message: 'recovery marker present — destructive maintenance refused until reconciled',
    });
  }

  const keychainCheck = probeCredentialStore(options.command);
  const hostPlatform = options.hostPlatform ?? process.platform;
  const testKeychain = options.keychain?.kind === 'test-memory';
  // Kept copies exist only in the macOS Keychain; elsewhere the listing is skipped
  // so it never lowers the row.
  if (testKeychain || hostPlatform === 'darwin') {
    try {
      const command = options.command;
      const keptCopies = listKeptKeychainServices({
        keychain: options.keychain,
        ...(testKeychain || !command ? {} : {
          platform: hostPlatform,
          exec: (file: string, args: readonly string[]) => command(file, [...args]),
        }),
      });
      keychainCheck.message += keptCopies.length === 0
        ? '; no generic hand-back kept copies found'
        : `; ${keptCopies.length} generic hand-back kept ${keptCopies.length === 1 ? 'copy' : 'copies'} found: ${keptCopies.join(', ')}`;
      keychainCheck.detail = { keptCopies };
    } catch {
      // The enumerator redacts dump output; doctor likewise reports only the
      // operational failure, never attributes or credential bytes.
      keychainCheck.level = 'WARN';
      keychainCheck.message += '; generic hand-back kept-copy enumeration is unavailable';
    }
  }
  checks.push(keychainCheck);
  checks.push(...await libsecretStashChecks(
    options.keychain ?? platformKeychain,
    // Doctor only reads; it uses the same home production consume resolves.
    stashRootFor(qlbHomeDir()),
  ));
  if (hostPlatform === 'darwin') {
    const configValue = options.configReader ?? ((key: string) => recordedConfig.get(key) ?? null);
    const helperResult = configValue('keychain.helperCheckResult');
    const helperPrompted = configValue('keychain.helperCheckPrompted') === 'true';
    const helperAt = Number(configValue('keychain.helperCheckAt'));
    const helperHash = configValue('keychain.helperCheckBinaryHash');
    const helperIdentityHash = configValue('keychain.helperCheckIdentityHash');
    let signing: HelperSigningState | null = null;
    let identityVerification: HelperIdentityVerification | null = null;
    let incomplete: CodesignIncompleteError | undefined;
    try {
      signing = (options.helperSigning ?? inspectHelperSigning)();
      identityVerification = helperIdentityHash === null
        ? null
        : (options.helperIdentityVerifier ?? verifyHelperIdentity)(defaultKeychainHelperPath(), helperIdentityHash);
    } catch (error) {
      if (!(error instanceof CodesignIncompleteError)) throw error;
      incomplete = error;
    }
    const recent = Number.isFinite(helperAt) && helperAt > 0 && (options.now ?? Date.now)() - helperAt <= HELPER_CHECK_MAX_AGE_MS;
    if (incomplete) {
      checks.push({ name: 'keychain:helper', level: 'FAIL', message: incomplete.message });
    } else if (helperIdentityHash !== null && !identityVerification!.trusted) {
      checks.push({ name: 'keychain:helper', level: 'FAIL', message: `pinned helper identity does not verify: ${identityVerification!.reason}` });
    } else if (helperIdentityHash === null && (!signing || signing.authority !== 'QLB Keychain Helper')) {
      checks.push({ name: 'keychain:helper', level: 'FAIL', message: 'signed QLB Keychain Helper binary is missing or its identity does not match' });
    } else if (!signing) {
      checks.push({ name: 'keychain:helper', level: 'FAIL', message: 'signed helper metadata is unavailable' });
    } else if (helperResult === null || !Number.isFinite(helperAt)) {
      checks.push({ name: 'keychain:helper', level: 'WARN', message: 'helper matrix has not been evaluated; run qlb keychain check-launchd' });
    } else if (helperResult !== 'ok' || helperPrompted || helperHash !== signing.binaryHash) {
      checks.push({ name: 'keychain:helper', level: 'FAIL', message: helperPrompted ? 'helper matrix recorded a Keychain prompt' : 'helper matrix does not match the current signed helper' });
    } else if (!recent) {
      checks.push({ name: 'keychain:helper', level: 'WARN', message: 'helper matrix result is stale; run qlb keychain check-launchd' });
    } else {
      checks.push({ name: 'keychain:helper', level: 'PASS', message: 'current signed helper matrix passed without a prompt' });
    }

    const readAuthorizedAt = configValue('keychain.liveItemsReadAuthorizedAt');
    const readHash = configValue('keychain.liveItemsReadAuthorizedIdentityHash');
    const liveAuthorizedAt = configValue('keychain.liveItemsAuthorizedAt');
    const liveHash = configValue('keychain.liveItemsAuthorizedIdentityHash');
    if (readAuthorizedAt === null || readHash === null) {
      checks.push({ name: 'keychain:live-items-authorized', level: 'WARN', message: 'unknown: live Keychain item authorization has not been evaluated' });
    } else if (incomplete && !signing) {
      checks.push({ name: 'keychain:live-items-authorized', level: 'FAIL', message: incomplete.message });
    } else if (!signing || readHash !== signing.identityHash || (liveAuthorizedAt !== null && liveHash !== signing.identityHash)) {
      checks.push({ name: 'keychain:live-items-authorized', level: 'FAIL', message: 'live Keychain authorization was recorded for a different helper identity' });
    } else {
      checks.push({ name: 'keychain:live-items-authorized', level: 'PASS', message: 'recorded live Keychain authorization matches the signed helper' });
    }
  }
  checks.push(probeHostEnvironment(options.hostCommand ?? runHostCommand, {
    platform: hostPlatform,
    // An explicit hostShell key (even undefined) overrides the real SHELL, so tests are host-independent.
    shell: 'hostShell' in options ? options.hostShell : process.env.SHELL,
    shellExists: options.hostShellExists ?? existsSync,
    launchctl: options.hostLaunchctl ?? (process.env.QLB_TEST_MODE === '1' ? null : '/bin/launchctl'),
  }));

  // A7 checks are real doctor rows, never registry reconciliation placeholders.
  // An unavailable lifecycle phase deliberately makes phase-aware checks WARN.
  const lifecycle = (options.readLifecyclePhase ?? lifecyclePhase)(config.dbPath);

  // Doctor never migrates or scrubs: the window/drill rows read the lifecycle table
  // directly by path instead of constructing a Store (whose open path writes).
  if (lifecycle.available) {
    const lifecycleDb = { dbPath: config.dbPath };
    for (const [name, run] of [
      ['lifecycle:window', () => lifecycleWindowCheck(lifecycleDb)],
      ['lifecycle:drill', () => lifecycleDrillCheck(lifecycleDb)],
    ] as const) {
      checks.push(guardCheck(name, run));
    }
  } else {
    for (const name of ['lifecycle:window', 'lifecycle:drill']) {
      checks.push({ name, level: 'WARN', message: 'store not initialised / not yet v5; lifecycle cannot be evaluated' });
    }
  }

  const phase = lifecycle.phase;
  const claudeSlotItems = readEachItemOnce(keychain);
  checks.push(await claudeSwitchJournalCheck(config.dbPath, phase));
  checks.push(await journalInProgressCheck(config.dbPath, phase));
  checks.push(journalOrphanedCheck(config.dbPath, phase));
  let deadSlots: ReturnType<typeof deadClaudeSlots> = [];
  let slotHeads: Map<string, string | null> | null = null;
  try {
    deadSlots = deadClaudeSlots(config.dbPath);
    slotHeads = claudeSlotHeads(config.dbPath);
  } catch {}
  checks.push(await claudeUnclaimedCheck(
    options.claudeUnclaimedStashDir ?? stashRootFor(qlbHomeDir()),
    phase,
    options.now?.() ?? Date.now(),
    new Map(deadSlots.map((slot) => [slot.accountId, slot.fingerprint])),
    slotHeads,
  ));
  checks.push(claudeUnpersistedTokenCheck(config.dbPath, phase));
  checks.push(claudeRefreshHoldCheck(config.dbPath, phase));
  checks.push(claudeOutgoingLineageCheck(config.dbPath, phase));
  checks.push(claudeOutgoingIdentityCheck(config.dbPath, phase));
  checks.push(claudeOutgoingBackupCheck(config.dbPath, phase));
  checks.push(claudeVersionDriftCheck(
    recordedConfig.get('sentinel.claudeCodeVersion') ?? null,
    options.claudeVersionRunner,
  ));
  checks.push(
    claudeConfigPathCheck(),
    claudeConfigFileCheck(),
    claudeLocksCheck(),
    strayTempsCheck({
      directories: [
        ...strayTempDirectories(),
        dirname(resolveCodexAuthPath(process.env, config)),
        dirname(config.piAuthJsonPath),
        dirname(config.anthropicPoolPath),
      ],
      stashRoot: stashRootFor(qlbHomeDir()),
    }),
    backupsCheck({
      home: qlbHomeDir(), dbPath: config.dbPath, piAuthJsonPath: config.piAuthJsonPath, anthropicPoolPath: config.anthropicPoolPath,
    }, options.now?.() ?? Date.now()),
    autoBreakerCheck(config.dbPath, 'anthropic', lifecycle),
    autoParkedCheck(config.dbPath, lifecycle, options.now?.() ?? Date.now()),
    autoAgentCheck(config.dbPath, lifecycle, options.now?.() ?? Date.now()),
    cswapAgentCheck(lifecycle, { status: options.cswapAgentStatus }),
    cswapProcessesCheck(lifecycle, { list: options.cswapProcesses, env: process.env }),
    claudeOauthClientCheck(config.dbPath, lifecycle),
    claudeActiveCheck(config.dbPath, phase),
    claudeLoginExpiryCheck(
      config.dbPath,
      claudeSlotItems,
      options.now?.() ?? Date.now(),
    ),
    claudeKeychainAheadCheck(config.dbPath, claudeSlotItems),
    claudeSlotsCheck(config.dbPath, phase),
    codexSlotsCheck(config.dbPath, phase),
    codexRefreshHoldCheck(config.dbPath, phase),
    codexFirstSwitchDoctorCheck(config.dbPath, lifecycle, options.now?.() ?? Date.now(), CODEX_SWITCH_COMMAND_ENABLED),
    codexStopLatchCheck(config.dbPath),
    undoIncompleteCheck(config.dbPath, lifecycle),
    await undoLineageMatchCheck(config.dbPath, lifecycle, options.keychain ?? platformKeychain, config.cswapSequencePath),
    lifecyclePhaseCheck(lifecycle),
    relogin7dCheck(config.dbPath, phase),
  );
  // Elsewhere the registry fills each with its "not applicable on this host" row.
  const linuxHost = linuxDoctorHost(hostPlatform, options.linuxHost);
  if (linuxHost !== undefined) {
    checks.push(
      guardCheck('linux:credential-pin', () => linuxCredentialPinCheck(config.dbPath, lifecycle, linuxHost)),
      guardCheck('linux:service', () => linuxServiceCheck(linuxHost)),
      guardCheck('linux:agent-env', () => linuxAgentEnvCheck(config, linuxHost)),
      guardCheck('linux:deps', () => linuxDepsCheck(linuxHost)),
      guardCheck('codex:credential-store', () => codexCredentialStoreCheck(config, linuxHost)),
      guardCheck('pi:rpc-guard', () => piRpcGuardCheck(linuxHost)),
    );
  }

  const owned = migrations.filter((m) => m.state === 'QLB_OWNED' || m.state === 'RETIRED');
  if (owned.length > 0 && accounts.length > 0) {
    const readNative =
      options.readNativeCredential ??
      createNativeCredentialReader({
        poolFilePath: config.anthropicPoolPath,
        authJsonPath: config.piAuthJsonPath,
        readOpenRouterKey: () => readNativeOpenRouterKey(config.openrouterKeychainService),
      });
    const drift = await inspectOwnedNativeDrift({
      accounts,
      migrations,
      readNativeCredential: readNative,
      readOwnedCredential: async (provider, accountId, label) => {
        if (provider === 'xai' || provider === 'kimi-coding') {
          const migration = migrations.find((row) => row.store === `pi-${provider}`);
          const coords = resolveDoctorOwnedKeychain(provider, accountId, migration?.detail_json);
          return parseResyncCredential(keychain.getSync(coords.service, coords.account));
        }
        return readOwnedCredentialFromKeychain(keychain, provider, accountId, label);
      },
    });
    for (const row of drift) {
      checks.push({
        name: `native-sync:${row.accountId}`,
        level: row.level,
        message: row.message,
        detail: { provider: row.provider, matches: row.matches },
      });
    }
  }

  // Hermes integration (external to the Hermes checkout): config, plugin, local fix, supervisor,
  // and — with --live — the exact Hermes symbols the plugin patches. Never throws.
  try {
    checks.push(...hermesIntegrationChecks({ probeSeams: options.live === true, ...options.hermes }));
  } catch (err) {
    checks.push({ name: 'hermes', level: 'WARN', message: `hermes checks failed: ${err instanceof Error ? err.message : String(err)}` });
  }
  // qlb-pi decides its startup mode from the consume marker without spawning the
  // CLI when no marker/owner file exists, so CONSUMED without a marker must surface.
  {
    const consumed = migrations.find((m) => m.store === CSWAP_ANTHROPIC_STORE)?.state === 'CONSUMED';
    const marker = consumeMarkerPathFor(config.dbPath);
    const markerExists = existsSync(marker);
    if (consumed && !markerExists) {
      checks.push({
        name: 'consume:marker', level: 'FAIL',
        message: `cswap-anthropic is CONSUMED but ${marker} is missing; new Pi sessions will not use cswap`,
        detail: { fix: 'qlb consume enable --provider anthropic   # rewrites the marker; then restart Pi' },
      });
    } else if (!consumed && markerExists) {
      checks.push({
        name: 'consume:marker', level: 'WARN',
        message: `${marker} exists but cswap-anthropic is not CONSUMED; Pi refuses Anthropic until this is reconciled`,
        detail: { fix: 'qlb consume enable --provider anthropic  OR  qlb consume disable --provider anthropic; then restart Pi' },
      });
    } else if (consumed) {
      checks.push({ name: 'consume:marker', level: 'PASS', message: `cswap consume enabled; marker present (${marker})` });
    }
  }
  const piRefusal = linuxHost === undefined ? null : linuxM2Refusal(linuxHost);
  if (piRefusal !== null) {
    checks.push(...piStageRefusalRows(piRefusal, listCheckNames()));
  } else {
    try {
      checks.push(...piIntegrationChecks({ ...options.pi, typecheck: options.live === true }));
    } catch (err) {
      checks.push({ name: 'pi', level: 'WARN', message: `pi checks failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    const piHome = qlbHomeDir();
    checks.push(piExtensionDriftCheck({
      home: piHome,
      appDir: piReleaseAppDir(piHome),
      dbPath: config.dbPath,
    }));
    checks.push(piStaleSessionsCheck({
      dbPath: config.dbPath, home: piHome, list: options.piProcessList, procRoot: linuxHost === undefined ? undefined : join(linuxHost.root, 'proc'),
    }));
    checks.push(piEvidenceGapCheck(config.dbPath));
    checks.push(...piPlaceholderChecks(config.dbPath, phase, piRepairPaths(config.piAuthJsonPath, piHome)));
  }

  const providers = inspectProviders(config, options.command);
  if (options.live) {
    const adapterById = new Map(builtInAdapters.map((adapter) => [adapter.id, adapter]));
    await Promise.all(providers.map(async (provider) => {
      const adapter = adapterById.get(provider.provider);
      if (!adapter || provider.level !== 'PASS') return;
      const snapshots = await safeLiveFetch(adapter);
      const errors = snapshots.map((snapshot) => snapshot.error).filter(Boolean);
      provider.live = errors.length === 0
        ? { ok: true, message: 'live check succeeded' }
        : { ok: false, message: errors.join('; ') };
      if (errors.length > 0) provider.level = 'WARN';
    }));
  }

  let registeredChecks = registeredDoctorChecks(checks);
  const redactCheck = (check: DoctorCheck): DoctorCheck => {
    const detail = check.detail === undefined ? undefined : JSON.parse(redactJson(check.detail, []));
    return {
      ...check,
      name: redactSecrets(check.name, []),
      message: redactSecrets(check.message, []),
      ...(detail === undefined ? {} : { detail }),
    };
  };
  registeredChecks = registeredChecks.map(redactCheck);
  const redactedProviders = providers.map((provider) => ({
    ...provider,
    source: redactSecrets(provider.source, []),
    message: redactSecrets(provider.message, []),
    envVar: redactSecrets(provider.envVar, []),
    example: redactSecrets(provider.example, []),
    ...(provider.live ? { live: { ...provider.live, message: redactSecrets(provider.live.message, []) } } : {}),
  }));
  const report: DoctorReport = {
    command: 'doctor',
    overall: combineOverall([...registeredChecks, ...redactedProviders]),
    checks: registeredChecks,
    providers: redactedProviders,
    s64: s64DoctorVerdict({ checks: registeredChecks, providers: redactedProviders }),
  };

  // Health history is available only to initialized v5 stores. Missing and older
  // stores are expected during setup, so they are deliberately silent no-ops.
  if (options.appendHealthLog && existsSync(config.dbPath)) {
    let db: ReturnType<typeof openStoreConnection> | undefined;
    try {
      db = openStoreConnection(config.dbPath, true);
      if (readUserVersion(db) !== SCHEMA_VERSION) {
        db.close();
        db = undefined;
      } else {
        const deadSlots = (db.prepare('SELECT account_id AS accountId FROM claude_slots WHERE dead = 1 AND archived_at IS NULL')
          .all() as Array<{ accountId: string }>).map((row) => row.accountId);
        const releaseRow = db.prepare('SELECT release_sha AS releaseSha FROM lifecycle WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1')
          .get() as { releaseSha?: string | null } | undefined;
        db.close();
        db = undefined;
        const failing = [...report.checks, ...report.providers].filter(isS64BlockingRow);
        report.healthLogId = appendHealthLog(config.dbPath, {
          ts: options.now?.() ?? Date.now(),
          phase: lifecycle.phase,
          overall: report.s64.overall,
          failing,
          deadSlots,
          releaseSha: releaseRow?.releaseSha ?? null,
        });
      }
    } catch (error) {
      try { db?.close(); } catch { /* preserve the doctor report */ }
      report.healthLogError = error instanceof Error ? redactSecrets(error.message, []) : 'unknown store error';
    }
  }

  return report;
}
