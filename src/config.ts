import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { qlbHomeDir } from './home';

export type PiAuthJsonPathSource = 'flag' | 'env' | 'config-file' | 'default';

export interface QlbConfig {
  anthropicPoolPath: string;
  piAuthJsonPath: string;
  /** Winning spelling retained so migrate can validate it before normalization. */
  piAuthJsonPathRaw: string;
  piAuthJsonPathSource: PiAuthJsonPathSource;
  codexAuthJsonPath: string;
  kimiCredentialsFile: string;
  /** Always `pi-openrouter`; retained only to diagnose deprecated overrides. */
  openrouterKeychainService: string;
  dbPath: string;
  pluginsDir: string;
  proxyInfoPath: string;
  claudeCodeCredentialsPath: string;
  cswapSequencePath: string;
  cswapUsagePath: string;
  defaultStrategy: string;
  configPath: string;
}

type ConfigField = Exclude<keyof QlbConfig, 'configPath' | 'piAuthJsonPathRaw' | 'piAuthJsonPathSource'>;

/** Fixed native source: no arbitrary Keychain service is ever read for OpenRouter. */
export const OPENROUTER_KEYCHAIN_SERVICE = 'pi-openrouter';

const FIELD_META: Record<ConfigField, { env: string; flag: string }> = {
  anthropicPoolPath: { env: 'QLB_ANTHROPIC_POOL_PATH', flag: '--anthropic-pool-path' },
  piAuthJsonPath: { env: 'QLB_PI_AUTH_JSON_PATH', flag: '--pi-auth-json-path' },
  codexAuthJsonPath: { env: 'QLB_CODEX_AUTH_JSON_PATH', flag: '--codex-auth-json-path' },
  kimiCredentialsFile: { env: 'QLB_KIMI_CREDENTIALS_FILE', flag: '--kimi-credentials-file' },
  openrouterKeychainService: { env: 'QLB_OPENROUTER_KEYCHAIN_SERVICE', flag: '--openrouter-keychain-service' },
  dbPath: { env: 'QLB_DB_PATH', flag: '--db-path' },
  pluginsDir: { env: 'QLB_PLUGINS_DIR', flag: '--plugins-dir' },
  proxyInfoPath: { env: 'QLB_PROXY_INFO_PATH', flag: '--proxy-info-path' },
  claudeCodeCredentialsPath: { env: 'QLB_CLAUDE_CODE_CREDENTIALS_PATH', flag: '--claude-code-credentials-path' },
  cswapSequencePath: { env: 'QLB_CSWAP_SEQUENCE_PATH', flag: '--cswap-sequence-path' },
  cswapUsagePath: { env: 'QLB_CSWAP_USAGE_PATH', flag: '--cswap-usage-path' },
  defaultStrategy: { env: 'QLB_DEFAULT_STRATEGY', flag: '--default-strategy' },
};

export const CONFIG_ENV_VARS = Object.fromEntries(
  Object.entries(FIELD_META).map(([field, meta]) => [field, meta.env]),
) as Record<ConfigField, string>;

export function defaultConfig(home: string = qlbHomeDir()): QlbConfig {
  const qlbDir = join(home, '.qlb');
  // Keep this literal spelling: join() would erase a hostile segment in HOME.
  const piAuthJsonPathRaw = `${home.replace(/\/+$/, '')}/.pi/agent/auth.json`;
  return {
    anthropicPoolPath: join(home, '.pi', 'agent', 'anthropic-pool.json'),
    piAuthJsonPath: join(home, '.pi', 'agent', 'auth.json'),
    piAuthJsonPathRaw,
    piAuthJsonPathSource: 'default',
    codexAuthJsonPath: join(home, '.codex', 'auth.json'),
    kimiCredentialsFile: join(home, 'DEV_vault', '04-Security', 'kimi-code-credentials.md'),
    openrouterKeychainService: OPENROUTER_KEYCHAIN_SERVICE,
    dbPath: join(qlbDir, 'qlb.db'),
    pluginsDir: join(qlbDir, 'plugins'),
    proxyInfoPath: join(qlbDir, 'proxy.json'),
    claudeCodeCredentialsPath: join(home, '.claude', 'Claude Code-credentials'),
    cswapSequencePath: join(home, '.claude-swap-backup', 'sequence.json'),
    cswapUsagePath: join(home, '.claude-swap-backup', 'cache', 'usage.json'),
    defaultStrategy: 'headroom',
    configPath: join(qlbDir, 'config.json'),
  };
}

export function resolveCodexAuthPath(env: NodeJS.ProcessEnv, config: Pick<QlbConfig, 'codexAuthJsonPath'>): string {
  return env.CODEX_HOME ? join(env.CODEX_HOME, 'auth.json') : config.codexAuthJsonPath;
}

export function codexAuthPathSetting(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME ? 'CODEX_HOME' : CONFIG_ENV_VARS.codexAuthJsonPath;
}

function isPathField(field: ConfigField): boolean {
  return field.endsWith('Path') || field.endsWith('File') || field.endsWith('Dir');
}

const PATH_FLAGS = new Set(['--config', ...Object.entries(FIELD_META).filter(([field]) => isPathField(field as ConfigField)).map(([, meta]) => meta.flag)]);

function homeRelative(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}

function expandPath(value: string, home: string): string {
  if (value === '~') return home;
  if (homeRelative(value)) {
    return join(home, value.slice(2));
  }
  return isAbsolute(value) ? value : resolve(value);
}

function cliValue(argv: string[], flag: string): string | undefined {
  const index = argv.lastIndexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

export interface ResolveConfigOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  warn?: (message: string) => void;
}

export function resolveConfig(options: ResolveConfigOptions = {}): QlbConfig {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const home = options.home ?? qlbHomeDir(env);
  const warn = options.warn ?? ((message: string) => console.error(message));
  const defaults = defaultConfig(home);
  const configPathRaw = cliValue(argv, '--config') ?? env.QLB_CONFIG_PATH ?? defaults.configPath;
  if (configPathRaw !== '~' && !configPathRaw.startsWith('~/') && !configPathRaw.startsWith('~\\') && !isAbsolute(configPathRaw)) {
    warn(`qlb: QLB_CONFIG_PATH/--config '${configPathRaw}' is relative and resolves to ${resolve(configPathRaw)}; use an absolute path`);
  }
  const configPath = expandPath(configPathRaw, home);

  let fileConfig: Partial<Record<ConfigField, string>> = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('top level must be a JSON object');
      }
      fileConfig = parsed as Partial<Record<ConfigField, string>>;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      warn(`qlb: ignoring invalid config ${configPath}: ${reason}`);
    }
  }

  const result = { ...defaults, configPath };
  for (const [field, meta] of Object.entries(FIELD_META) as Array<[
    ConfigField,
    { env: string; flag: string },
  ]>) {
    const flagValue = cliValue(argv, meta.flag);
    const envValue = env[meta.env];
    const fileValue = fileConfig[field];
    const defaultRaw = field === 'piAuthJsonPath' ? defaults.piAuthJsonPathRaw : defaults[field];
    const raw = flagValue ?? envValue ?? fileValue ?? defaultRaw;
    if (typeof raw !== 'string' || raw.length === 0) continue;
    if (field === 'defaultStrategy') {
      const allowed = new Set(['headroom', 'spread', 'round-robin', 'failover']);
      if (!allowed.has(raw)) {
        warn(`qlb: ignoring invalid defaultStrategy '${raw}'; using 'headroom'`);
        result[field] = 'headroom';
        continue;
      }
      result[field] = raw;
      continue;
    }
    const isPath = isPathField(field);
    if (isPath && !homeRelative(raw) && !isAbsolute(raw)) {
      // Resolved against this process's cwd; qlb-pi and other launchers may sit elsewhere.
      warn(`qlb: ${meta.env}/${meta.flag}/${field} '${raw}' is relative and resolves to ${resolve(raw)}; use an absolute path`);
    }
    result[field] = isPath ? expandPath(raw, home) : raw;
    if (field === 'piAuthJsonPath') {
      result.piAuthJsonPathRaw = raw;
      result.piAuthJsonPathSource = flagValue !== undefined
        ? 'flag'
        : envValue !== undefined
          ? 'env'
          : fileValue !== undefined
            ? 'config-file'
            : 'default';
    }
  }
  return result;
}

function partitionConfigArgs(argv: string[]): { configFlags: string[]; rest: string[] } {
  const flags = new Set(['--config', ...Object.values(FIELD_META).map((meta) => meta.flag)]);
  const configFlags: string[] = [];
  const rest = argv.slice(0, 2);
  for (let i = 2; i < argv.length; i++) {
    if (flags.has(argv[i])) {
      configFlags.push(...argv.slice(i, i + 2));
      i += 1;
      continue;
    }
    rest.push(argv[i]);
  }
  return { configFlags, rest };
}

export function stripConfigArgs(argv: string[]): string[] {
  return partitionConfigArgs(argv).rest;
}

export function configArgs(argv: string[]): string[] {
  return partitionConfigArgs(argv).configFlags.map((word, i, flags) => (
    i % 2 === 1 && PATH_FLAGS.has(flags[i - 1]) && !homeRelative(word) ? resolve(word) : word
  ));
}

export const config = resolveConfig();
