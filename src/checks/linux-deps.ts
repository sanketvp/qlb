import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

import { parseUnitExecStart, SYSTEMCTL, UNIT_ENV, UNIT_SEARCH_PATH } from '../auto-agent-systemd';
import { FLOCK_HELPER_PYTHON } from '../cswap-agent';
import { CAT_PATHS } from '../pi-rpc-guard';
import { check } from './_check';
import { readInstalledUnit, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('linux:deps');

const NAME = 'linux:deps';

/** A binary QLB runs on Linux: any one of `paths` will do. */
interface Dependency { name: string; paths: readonly string[]; usedBy: string }

const DEPENDENCIES: readonly Dependency[] = [
  { name: 'env', paths: [UNIT_ENV], usedBy: "the agent unit's ExecStart" },
  { name: 'systemctl', paths: [SYSTEMCTL], usedBy: 'qlb auto install-agent and qlb auto ready' },
  { name: 'python3', paths: [FLOCK_HELPER_PYTHON], usedBy: "qlb auto's lock helper" },
  { name: 'cat', paths: CAT_PATHS, usedBy: "the gate's parent-process check" },
  // `src/cc-live-file.ts` runs git by name, so the agent finds it on the unit's PATH.
  { name: 'git', paths: UNIT_SEARCH_PATH.split(':').map((dir) => join(dir, 'git')), usedBy: "the Claude live login's git check" },
];

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The node the installed unit runs, or this process's when no unit names one. */
function nodeDependency(host: LinuxDoctorHost): Dependency {
  const unit = readInstalledUnit(host);
  const nodePath = unit.kind === 'present' ? parseUnitExecStart(unit.text)?.nodePath : undefined;
  return nodePath === undefined
    ? { name: 'node', paths: [host.execPath], usedBy: 'qlb (no installed unit names a node)' }
    : { name: 'node', paths: [nodePath], usedBy: "the agent unit's ExecStart" };
}

/** Every binary QLB runs on Linux is present under `host.root`, a regular file and executable. */
export function linuxDepsCheck(host: LinuxDoctorHost): HealthCheck {
  const found: Record<string, string> = {};
  const missing: string[] = [];
  for (const dependency of [nodeDependency(host), ...DEPENDENCIES]) {
    const path = dependency.paths.find((candidate) => executable(join(host.root, candidate)));
    if (path === undefined) missing.push(`${dependency.name} (${dependency.paths.join(' or ')}, for ${dependency.usedBy})`);
    else found[dependency.name] = path;
  }
  if (missing.length > 0) {
    return { name: NAME, level: 'FAIL', code: 'deps-missing', message: `missing or not executable: ${missing.join('; ')}`, detail: { found } };
  }
  return { name: NAME, level: 'PASS', message: `found ${Object.entries(found).map(([name, path]) => `${name} ${path}`).join(', ')}` };
}
