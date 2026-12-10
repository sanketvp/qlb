import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { QlbConfig } from '../config';
import { check } from './_check';
import { linuxM2Refusal, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('codex:credential-store');

const NAME = 'codex:credential-store';
const KEY = 'cli_auth_credentials_store';
const ASSIGNMENT = new RegExp(`^\\s*${KEY}\\s*=\\s*(.*)$`);
/** A `codex --profile <name>` overlay (`resolve_profile_v2_config_path`, codex-rs/core/src/config/mod.rs, rust-v0.174.0). */
const PROFILE_OVERLAY = /^.+\.config\.toml$/;

type Setting = { kind: 'absent' } | { kind: 'value'; value: string } | { kind: 'unparseable' } | { kind: 'unreadable'; reason: string };

/**
 * The top-level `cli_auth_credentials_store` in one TOML file. Any spelling this reader does not consume as one
 * top-level quoted string (a bare value, a quoted key, a repeat, a table entry) is unparseable, never absent.
 */
function readSetting(text: string): Setting {
  const values: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const assignment = ASSIGNMENT.exec(line);
    if (assignment === null) continue;
    const value = /^(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(assignment[1]);
    if (value === null) return { kind: 'unparseable' };
    values.push(value[1] ?? value[2]);
  }
  if (values.length > 1 || values.length !== text.split(KEY).length - 1) return { kind: 'unparseable' };
  return values.length === 0 ? { kind: 'absent' } : { kind: 'value', value: values[0] };
}

function readFileSetting(path: string): Setting {
  try {
    return readSetting(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable', reason: code ?? String(error) };
  }
}

/**
 * Every file Codex 0.174.0 takes the store from on Linux that is not scoped to a working directory
 * (`load_config_layers_state`, codex-rs/config/src/loader/mod.rs): the requirements it enforces
 * (`/etc/codex/requirements.toml`, and the legacy `/etc/codex/managed_config.toml` read as requirements), the system
 * config, the user config and each `--profile` overlay beside it. An unreadable `CODEX_HOME` is one unreadable entry.
 */
function storeSettings(host: LinuxDoctorHost): Array<{ path: string; setting: Setting }> {
  const etc = join(host.root, 'etc', 'codex');
  const home = host.env.CODEX_HOME || join(host.home, '.codex');
  const paths = [join(etc, 'requirements.toml'), join(etc, 'managed_config.toml'), join(etc, 'config.toml'), join(home, 'config.toml')];
  const settings = paths.map((path) => ({ path, setting: readFileSetting(path) }));
  let entries: string[];
  try {
    entries = readdirSync(home);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') settings.push({ path: home, setting: { kind: 'unreadable', reason: code ?? String(error) } });
    entries = [];
  }
  for (const entry of entries.filter((name) => PROFILE_OVERLAY.test(name)).sort()) {
    const path = join(home, entry);
    settings.push({ path, setting: readFileSetting(path) });
  }
  return settings;
}

/**
 * Codex 0.174.0 also takes the store from a trusted project's config (cwd `config.toml`, `.codex/config.toml` in each
 * parent and at the git top level; not on `PROJECT_LOCAL_CONFIG_DENYLIST`) and from the enterprise cloud bundle, whose
 * `$CODEX_HOME/cloud-config-bundle-cache.json` is HMAC-signed, account-scoped and expires, so it is not what Codex
 * applies next. Doctor has no session working directory, so a PASS names both instead of reading them.
 */
const UNREAD = "not read: a project's config.toml and .codex/config.toml, and the cloud-managed config, either of which can still set keyring for a Codex session";

type Finding = { code: string; message: string };

function finding(path: string, setting: Setting): Finding | null {
  switch (setting.kind) {
    case 'absent':
      return null;
    case 'unreadable':
      return { code: 'config-unreadable', message: `cannot read ${path} (${setting.reason})` };
    case 'unparseable':
      return { code: 'config-unparseable', message: `${path} sets ${KEY} in a form this check does not read` };
  }
  switch (setting.value) {
    case 'file':
      return null;
    case 'auto':
      return { code: 'codex-store-auto', message: `${path} sets ${KEY} to "auto", so Codex keeps its login in the OS keyring whenever one is reachable` };
    default:
      return { code: 'codex-store-unknown', message: `${path} sets ${KEY} to "${setting.value}", which this check does not know` };
  }
}

/**
 * Whether Codex keeps its login in `auth.json`, the only file QLB reads and publishes. A Codex set to `keyring` in any
 * file it reads keeps it in the OS keyring instead. QLB's own Codex slots sit in the pinned file store that
 * `linux:credential-pin` checks.
 */
export function codexCredentialStoreCheck(config: Pick<QlbConfig, 'codexAuthJsonPath'>, host: LinuxDoctorHost): HealthCheck {
  const refusal = linuxM2Refusal(host);
  if (refusal !== null) {
    return { name: NAME, level: 'N/A', code: refusal, message: 'Codex on Linux opens at stage m2; QLB runs no Codex credential operation here before then' };
  }
  const settings = storeSettings(host);
  const fix = (paths: string[]): string => `set ${KEY} = "file" in ${paths.join(' and ')}, then log in to Codex again`;
  const keyring = settings.filter(({ setting }) => setting.kind === 'value' && setting.value === 'keyring').map(({ path }) => path);
  if (keyring.length > 0) {
    return { name: NAME, level: 'FAIL', code: 'codex-keyring', message: `Codex keeps its login in the OS keyring (${keyring.join(', ')}), so it never reads the auth.json QLB publishes; ${fix(keyring)}` };
  }
  const warnings = settings.flatMap(({ path, setting }) => {
    const found = finding(path, setting);
    return found === null ? [] : [{ path, ...found }];
  });
  if (warnings.length > 0) {
    return {
      name: NAME, level: 'WARN', code: warnings[0].code,
      message: `cannot tell that Codex keeps its login in auth.json: ${warnings.map(({ message }) => message).join('; ')}; ${fix(warnings.map(({ path }) => path))}`,
    };
  }
  const set = settings.filter(({ setting }) => setting.kind === 'value').map(({ path }) => path);
  const where = set.length === 0 ? 'unset in every file this check reads; file is the default' : `"file" in ${set.join(', ')} and unset elsewhere`;
  return { name: NAME, level: 'PASS', message: `Codex keeps its login in auth.json (${KEY} is ${where}); ${UNREAD}` };
}
