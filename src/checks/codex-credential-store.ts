import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { QlbConfig } from '../config';
import { check } from './_check';
import { linuxM2Refusal, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('codex:credential-store');

const NAME = 'codex:credential-store';
const KEY = 'cli_auth_credentials_store';
const ASSIGNMENT = new RegExp(`^\\s*${KEY}\\s*=\\s*(.*)$`);

type Setting = { kind: 'absent' } | { kind: 'value'; value: string } | { kind: 'unparseable' };

/**
 * The top-level `cli_auth_credentials_store` in Codex's `config.toml`. Any spelling this reader does not consume as one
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

/**
 * Whether Codex keeps its login in `auth.json`, the only file QLB reads and publishes. A Codex set to `keyring` keeps it
 * in the OS keyring instead. QLB's own Codex slots sit in the pinned file store that `linux:credential-pin` checks.
 */
export function codexCredentialStoreCheck(config: Pick<QlbConfig, 'codexAuthJsonPath'>, host: LinuxDoctorHost): HealthCheck {
  const refusal = linuxM2Refusal(host);
  if (refusal !== null) {
    return { name: NAME, level: 'N/A', code: refusal, message: 'Codex on Linux opens at stage m2; QLB runs no Codex credential operation here before then' };
  }
  const path = join(host.env.CODEX_HOME || join(host.home, '.codex'), 'config.toml');
  let setting: Setting;
  try {
    setting = readSetting(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return { name: NAME, level: 'WARN', code: 'config-unreadable', message: `cannot read ${path} (${code ?? String(error)})` };
    setting = { kind: 'absent' };
  }
  const fix = `set ${KEY} = "file" in ${path}, then log in to Codex again`;
  if (setting.kind === 'unparseable') {
    return { name: NAME, level: 'WARN', code: 'config-unparseable', message: `cannot tell where Codex keeps its login: ${path} sets ${KEY} in a form this check does not read; ${fix}` };
  }
  const value = setting.kind === 'absent' ? 'file' : setting.value;
  if (value === 'file') {
    return { name: NAME, level: 'PASS', message: `Codex keeps its login in auth.json (${KEY} is ${setting.kind === 'absent' ? 'unset; file is the default' : '"file"'})` };
  }
  if (value === 'keyring') {
    return { name: NAME, level: 'FAIL', code: 'codex-keyring', message: `Codex keeps its login in the OS keyring, so it never reads the auth.json QLB publishes; ${fix}` };
  }
  if (value === 'auto') {
    return { name: NAME, level: 'WARN', code: 'codex-store-auto', message: `Codex keeps its login in the OS keyring whenever one is reachable, and then never reads the auth.json QLB publishes; ${fix}` };
  }
  return { name: NAME, level: 'WARN', code: 'codex-store-unknown', message: `Codex ${KEY} is "${value}", which this check does not know; ${fix}` };
}
