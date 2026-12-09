import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

import { locatePi } from './pi-integration';
import type { LinuxPortSite } from './linux-stage';
import { isNodeExecutable, piRpcCallAllowed, readPiRpcParent } from './pi-rpc-guard';
import { PS_DEADLINE_MS } from './process-sighting';

/**
 * Interactive Pi (`process.title = "pi"`) replaces argv. On macOS, `ps comm`
 * and `ps command` are then both `pi`, while `ps ucomm` stays `node`.
 * The RPC title is not included here; pass it via `retitledProcessTitles`.
 */
export const INTERACTIVE_PI_PROCESS_TITLE = 'pi';

const RETITLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const NODE_EXECUTABLE = /^node(?:js)?(?:\.exe)?$/i;

/** Direct parent of a `qlb gate` process. Never log `command`. */
export interface ParentProcess {
  /** `ps comm` / `/proc/pid/comm`. Pi's process title replaces this. */
  comm: string;
  /** Visible command line. Pi's process title replaces the whole argv on Unix. */
  command: string;
  /**
   * Original executable name when `comm` is a process title.
   * macOS `ps ucomm`, or the `/proc/pid/exe` basename on Linux.
   */
  ucomm?: string;
}

export interface TokenCallGuardDeps {
  parent?: () => ParentProcess | null;
  piPackageRoot?: (env: NodeJS.ProcessEnv) => string | null;
  isTty?: () => boolean;
  /**
   * Extra `process.title` values that replace argv, accepted only with the
   * same Node-executable and Pi-package-root checks as interactive `pi`.
   * The RPC guard passes `pi-rpc` here; it does not replace the interactive title.
   */
  retitledProcessTitles?: readonly string[];
}

/** A `ps` that outlived its deadline: the parent is unverified, so `qlb gate` refuses with `token-call-ps-timeout`. */
export class ParentCheckTimeout extends Error {
  constructor() {
    super('ps did not answer before its deadline');
  }
}

export interface PsBinary {
  binary: string;
  deadlineMs: number;
}

const PS: PsBinary = { binary: '/bin/ps', deadlineMs: PS_DEADLINE_MS };

function psField(pid: number, field: 'comm' | 'ucomm' | 'command', ps: PsBinary): string | null {
  const args = field === 'command'
    ? ['-ww', '-o', 'command=', '-p', String(pid)]
    : ['-o', `${field}=`, '-p', String(pid)];
  let output: string;
  try {
    output = execFileSync(ps.binary, args, { encoding: 'utf8', timeout: ps.deadlineMs, killSignal: 'SIGKILL' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new ParentCheckTimeout();
    throw error;
  }
  return output.trim() || null;
}

/**
 * The Linux parent, read by the Pi RPC guard's `/proc` reader: nothing before port stage `m2` or from a procfs that
 * numbers pids differently, `cmdline` under its deadline and only when its argv joins losslessly. Kept only when
 * `/proc/<pid>/exe`, which `prctl` and argv0 cannot rename, is a Node binary.
 */
export function linuxParent(pid: number, at: { site?: LinuxPortSite; procRoot?: string } = {}): ParentProcess | null {
  const parent = readPiRpcParent(pid, undefined, at);
  return parent?.textExecutable !== undefined && isNodeExecutable(parent.textExecutable) ? parent : null;
}

/** The parent as `ps` shows it. macOS keeps the exec name in `ucomm` after `uv_set_process_title` overwrites argv. */
export function psParent(pid: number, ps: PsBinary = PS): ParentProcess | null {
  const comm = psField(pid, 'comm', ps);
  const ucomm = psField(pid, 'ucomm', ps);
  const command = psField(pid, 'command', ps);
  if (!comm || !command) return null;
  if (ucomm) return { comm, command, ucomm };
  return process.platform === 'darwin' ? null : { comm, command };
}

function parentProcess(): ParentProcess | null {
  try {
    if (process.platform === 'linux') return linuxParent(process.ppid);
    return psParent(process.ppid);
  } catch (error) {
    if (error instanceof ParentCheckTimeout) throw error;
    return null;
  }
}

function packageRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  return locatePi(env).root;
}

function commandWords(command: string): string[] {
  return command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((word) => word.replace(/^(?:"|')|(?:"|')$/g, '')) ?? [];
}

const NODE_OPTIONS_WITH_SEPARATE_VALUE = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-e', '--eval',
  '-p', '--print', '--input-type', '--conditions', '-C',
]);
const CODE_INJECTING_LONG_OPTIONS = [
  '--require', '--eval', '--print', '--import', '--loader', '--experimental-loader',
];

function isCodeInjectingNodeOption(arg: string): boolean {
  return arg === '-i' || arg === '--interactive'
    || ['-r', '-e', '-p'].some((option) => arg === option || arg.startsWith(option))
    || CODE_INJECTING_LONG_OPTIONS.some((option) => arg === option || arg.startsWith(`${option}=`));
}

function scriptIsInsidePiDist(command: string, root: string): boolean {
  const [executable, ...args] = commandWords(command);
  if (!executable || !/^node(?:js)?$/i.test(basename(executable))) return false;

  let scriptWord: string | undefined;
  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (isCodeInjectingNodeOption(arg) || NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg)) return false;
      continue;
    }
    scriptWord = arg;
    break;
  }
  if (!scriptWord || !scriptWord.startsWith('/')) return false;

  let packageRoot: string;
  try {
    packageRoot = realpathSync(root);
    const script = realpathSync(scriptWord);
    const pathFromDist = relative(join(packageRoot, 'dist'), script);
    return Boolean(pathFromDist) && !pathFromDist.startsWith('..') && !pathFromDist.includes('../');
  } catch {
    return false;
  }
}

function isSafeRetitle(title: string): boolean {
  return RETITLE_PATTERN.test(title) && !NODE_EXECUTABLE.test(title);
}

/**
 * True when `title` is the entire visible command line and the executable is
 * still Node. Used for Pi's `process.title`, which overwrites argv, and for
 * extra titles such as `pi-rpc`.
 */
export function isNodeProcessTitle(parent: ParentProcess, title: string): boolean {
  if (!isSafeRetitle(title)) return false;
  if (parent.comm.trim() !== title || parent.command.trim() !== title) return false;
  return NODE_EXECUTABLE.test(basename(parent.ucomm?.trim() ?? ''));
}

function retitleNames(extra: readonly string[] | undefined): string[] {
  const names = [INTERACTIVE_PI_PROCESS_TITLE];
  for (const title of extra ?? []) {
    if (isSafeRetitle(title) && !names.includes(title)) names.push(title);
  }
  return names;
}

/**
 * S30's accidental-secret-disclosure guard. Any uncertainty is a refusal; a `ps` past its deadline throws
 * `ParentCheckTimeout` so the gate can name that cause.
 */
export function tokenCallAllowed(
  env: NodeJS.ProcessEnv = process.env,
  deps: TokenCallGuardDeps = {},
): boolean {
  if (env.QLB_PI_TOKEN_CALL !== '1') return false;
  if ((deps.isTty ?? (() => process.stdin.isTTY === true || process.stdout.isTTY === true))()) return false;
  // Pi RPC (`process.title = "pi-rpc"`) overwrites argv, so this runs before the
  // node-comm checks. Production omits `parent`: `parentProcess()` has no lsof
  // text executable, and that incomplete snapshot fails closed. An injected
  // parent is forwarded as-is and still has to satisfy the RPC guard.
  if (piRpcCallAllowed(env, {
    isTty: deps.isTty,
    piPackageRoot: deps.piPackageRoot,
    ...(deps.parent ? { parent: deps.parent } : {}),
  })) return true;
  const parent = (deps.parent ?? parentProcess)();
  if (!parent) return false;
  const root = deps.piPackageRoot ? deps.piPackageRoot(env) : packageRoot(env);
  if (typeof root !== 'string') return false;
  // Intact argv still has to be Node running a script inside this Pi dist,
  // with no code-injecting option. A retitle is accepted only when that argv
  // is gone and the executable name is still Node.
  if (scriptIsInsidePiDist(parent.command, root)) return true;
  return retitleNames(deps.retitledProcessTitles).some((title) => isNodeProcessTitle(parent, title));
}
