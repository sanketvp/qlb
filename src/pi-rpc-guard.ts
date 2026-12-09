/**
 * S30 parent-process verifier for Pi RPC mode.
 *
 * Pi (1.4.0 on) sets `process.title` to `pi-rpc` before starting RPC mode. On
 * macOS that title overwrites the argv `ps` prints, so the parent no longer
 * looks like `node .../dist/rpc-entry.js`. A title is never sufficient on
 * its own. The kernel comm, the Node text executable, Pi's env signals, and
 * an RPC entry under the located Pi package must all agree.
 *
 * An argv that was not overwritten is accepted only when its script is that
 * package's `dist/rpc-entry.js` or `dist/bundle/rpc-entry.js`, no Node option
 * other than `--` comes before it, and no code-injecting option follows it.
 * Only Linux can show such an argv exactly (`psCommandReadsExactly`).
 *
 * macOS reads the parent with `ps` and `lsof`. Linux reads `/proc/<pid>` from
 * port stage `m2` and reads no parent before it. There libuv's `prctl` makes
 * `comm` the title too, so the kernel's `exe` link stands for both `ucomm`
 * and the text executable.
 *
 * Any uncertainty returns false. This module does not read credentials and
 * does not log.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

import { linuxPortRefusal, linuxPortSite, type LinuxPortSite } from './linux-stage';
import { locatePi } from './pi-integration';
import { procfsIsProven } from './process-sighting';

const PI_PACKAGE_NAME = '@earendil-works/pi-coding-agent';
const PI_RPC_TITLE = 'pi-rpc';
const RPC_ENTRY_FROM_DIST = ['rpc-entry.js', join('bundle', 'rpc-entry.js')];
const NODE_BASENAME = /^node(?:js)?$/i;
const NODE_OPTIONS_WITH_SEPARATE_VALUE = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-e', '--eval',
  '-p', '--print', '--input-type', '--conditions', '-C',
]);
const CODE_INJECTING_LONG_OPTIONS = [
  '--require', '--eval', '--print', '--import', '--loader', '--experimental-loader',
];
/**
 * Node reads these even after the script, and the file they name can set `NODE_OPTIONS` or `nodeOptions.require`.
 * Node refuses them in `NODE_OPTIONS`.
 */
const CONFIG_FILE_OPTIONS = [
  '--env-file', '--env-file-if-exists', '--experimental-config-file', '--experimental-default-config-file',
];
const EXEC_TIMEOUT_MS = 2_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const PACKAGE_JSON_MAX_BYTES = 1024 * 1024;
const MAX_FIELD_CHARS = 4_096;
const MAX_COMMAND_CHARS = 64 * 1024;
const LSOF_PATHS = ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof'];
export const CAT_PATHS = ['/bin/cat', '/usr/bin/cat'];
/** Strict, and keeps a leading byte-order mark, so every decoded field is exactly the bytes the kernel holds. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** What `commandWords` splits or unquotes on (`\s` and quotes), plus control characters. */
const UNJOINABLE = /[\s"'\p{Cc}]/u;

/** Parent snapshot. `ucomm` and `textExecutable` are required for the title path. */
export interface PiRpcParent {
  /** `ps -o comm=` or Linux `/proc/<pid>/comm`. `pi-rpc` after the title overwrite, otherwise `node`. */
  comm: string;
  /** `ps -o ucomm=`, or the basename of Linux `/proc/<pid>/exe`. Kernel binary name; `process.title` does not change it. */
  ucomm?: string;
  /** `ps -o command=` when it is one word, or the Linux `/proc/<pid>/cmdline` argv joined with single spaces. */
  command: string;
  /** Absolute Node text executable from `lsof -a -p <pid> -d txt -Fn`, or Linux `/proc/<pid>/exe`. */
  textExecutable?: string;
}

export interface PiRpcGuardDeps {
  /** Injected snapshot. When set, the live process table is not read. */
  parent?: () => PiRpcParent | null;
  /** Package root of `@earendil-works/pi-coding-agent`. Defaults to `locatePi`. */
  piPackageRoot?: (env: NodeJS.ProcessEnv) => string | null;
  /** Defaults to stdin or stdout being a TTY. */
  isTty?: () => boolean;
}

function commandWords(command: string): string[] {
  return command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((word) => word.replace(/^(?:"|')|(?:"|')$/g, '')) ?? [];
}

function tidy(value: unknown, max = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return undefined;
  return trimmed;
}

function isNodeBasename(value: string): boolean {
  return NODE_BASENAME.test(basename(value));
}

function isCodeInjectingNodeOption(arg: string): boolean {
  return arg === '-' || arg === '-i' || arg === '--interactive'
    || ['-r', '-e', '-p'].some((option) => arg === option || arg.startsWith(option))
    || CODE_INJECTING_LONG_OPTIONS.some((option) => arg === option || arg.startsWith(`${option}=`));
}

function loadsConfigFile(arg: string): boolean {
  return CONFIG_FILE_OPTIONS.some((option) => arg === option || arg.startsWith(`${option}=`));
}

function takesSeparateValue(arg: string): boolean {
  if (NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg)) return true;
  for (const option of NODE_OPTIONS_WITH_SEPARATE_VALUE) {
    if (arg.startsWith(`${option}=`)) return true;
  }
  return false;
}

function nodeOptionsInjectCode(env: NodeJS.ProcessEnv): boolean {
  const raw = env.NODE_OPTIONS;
  if (typeof raw !== 'string' || raw.trim() === '') return false;
  if (raw.includes('\0') || raw.length > MAX_COMMAND_CHARS) return true;
  const words = commandWords(raw);
  if (words.length === 0) return true;
  return words.some((word) => isCodeInjectingNodeOption(word) || takesSeparateValue(word));
}

function hasExecutableMagic(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(4);
    if (readSync(fd, buf, 0, 4, 0) !== 4) return false;
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    const magic = buf.readUInt32BE(0);
    return magic === 0xfeedface
      || magic === 0xfeedfacf
      || magic === 0xcafebabe
      || magic === 0xcefaedfe
      || magic === 0xcffaedfe
      || magic === 0xbebafeca;
  } finally {
    closeSync(fd);
  }
}

/** A regular, executable ELF or Mach-O file whose realpath is named `node` or `nodejs`. */
export function isNodeExecutable(candidate: string): boolean {
  if (!candidate.startsWith('/')) return false;
  try {
    const resolved = realpathSync(candidate);
    if (!isNodeBasename(resolved)) return false;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size < 4 || (stat.mode & 0o111) === 0) return false;
    return hasExecutableMagic(resolved);
  } catch {
    return false;
  }
}

function verifiedPiRoot(root: string): string | null {
  try {
    const packageRoot = realpathSync(root);
    const manifest = join(packageRoot, 'package.json');
    const stat = statSync(manifest);
    if (!stat.isFile() || stat.size <= 0 || stat.size > PACKAGE_JSON_MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return (parsed as { name?: unknown }).name === PI_PACKAGE_NAME ? packageRoot : null;
  } catch {
    return null;
  }
}

function isRpcEntryFile(packageRoot: string, scriptPath: string): boolean {
  try {
    const resolved = realpathSync(scriptPath);
    if (!statSync(resolved).isFile()) return false;
    const fromDist = relative(join(packageRoot, 'dist'), resolved);
    return RPC_ENTRY_FROM_DIST.some((candidate) => fromDist === candidate);
  } catch {
    return false;
  }
}

function packageHasRpcEntry(packageRoot: string): boolean {
  return RPC_ENTRY_FROM_DIST.some((candidate) => isRpcEntryFile(packageRoot, join(packageRoot, 'dist', candidate)));
}

function hasPiRpcEnv(env: NodeJS.ProcessEnv): boolean {
  return env.PI_CODING_AGENT === 'true' && env.AI_AGENT === 'pi';
}

function textExecutableAgrees(textExecutable: string | undefined, executable: string): boolean {
  if (textExecutable === undefined) return true;
  if (!isNodeExecutable(textExecutable)) return false;
  if (!executable.startsWith('/')) return true;
  try {
    return realpathSync(textExecutable) === realpathSync(executable);
  } catch {
    return false;
  }
}

/**
 * Pi starts its scripts with no Node option (its `pi` bin's `#!/usr/bin/env node`, its RPC client's
 * `spawn("node", [cliPath, ...args])`), so any option before the script refuses: a value-taking option such as
 * `--diagnostic-dir <script> <decoy>` names the script while Node runs the decoy.
 */
export function scriptFromNodeCommand(command: string): string | null {
  const [executable, ...args] = commandWords(command);
  if (!executable || !isNodeBasename(executable)) return null;
  if (executable !== basename(executable) && !executable.startsWith('/')) return null;
  if (executable.startsWith('/') && !isNodeExecutable(executable)) return null;

  const scriptIndex = args[0] === '--' ? 1 : 0;
  const script = args[scriptIndex];
  if (!script?.startsWith('/')) return null;
  if (args.slice(scriptIndex + 1).some((arg) => isCodeInjectingNodeOption(arg) || loadsConfigFile(arg))) return null;
  return script;
}

/**
 * Node text executable named by `lsof -a -p <pid> -d txt -Fn`.
 * `p` (pid) is always emitted. macOS `txt` can also name mapped libraries;
 * exactly one resolved Node executable must remain.
 */
export function nodeExecutableFromLsof(output: string): string | null {
  if (output.includes('\0') || output.length > EXEC_MAX_BUFFER) return null;
  const paths: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line === '') continue;
    const kind = line[0];
    if (kind === 'p' || kind === 'f') continue;
    if (kind !== 'n') return null;
    const name = line.slice(1).trim();
    if (!name.startsWith('/')) return null;
    paths.push(name);
  }
  if (paths.length === 0) return null;
  const nodePaths = new Set<string>();
  for (const path of paths) {
    if (!isNodeExecutable(path)) continue;
    try {
      nodePaths.add(realpathSync(path));
    } catch {
      return null;
    }
  }
  if (nodePaths.size !== 1) return null;
  return nodePaths.values().next().value ?? null;
}

/** True when `parent` is a Pi RPC host for `root`. Does not apply the call-marker or TTY checks. */
export function isPiRpcParent(
  parent: PiRpcParent | null,
  root: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (!parent || typeof root !== 'string' || root.length === 0) return false;
    const comm = tidy(parent.comm);
    const command = tidy(parent.command, MAX_COMMAND_CHARS);
    const ucomm = tidy(parent.ucomm);
    const textExecutable = tidy(parent.textExecutable);
    if (!comm || !command) return false;
    if (nodeOptionsInjectCode(env)) return false;

    const packageRoot = verifiedPiRoot(root);
    if (!packageRoot) return false;

    if (basename(comm) === PI_RPC_TITLE && command === PI_RPC_TITLE) {
      if (!hasPiRpcEnv(env)) return false;
      if (!ucomm || !isNodeBasename(ucomm)) return false;
      if (!textExecutable || !isNodeExecutable(textExecutable)) return false;
      return packageHasRpcEntry(packageRoot);
    }

    if (!isNodeBasename(comm)) return false;
    if (ucomm !== undefined && !isNodeBasename(ucomm)) return false;
    const executable = commandWords(command)[0];
    if (!executable || !textExecutableAgrees(textExecutable, executable)) return false;
    const script = scriptFromNodeCommand(command);
    return script !== null && isRpcEntryFile(packageRoot, script);
  } catch {
    return false;
  }
}

function defaultIsTty(): boolean {
  return process.stdin.isTTY === true || process.stdout.isTTY === true;
}

function psField(pid: number, field: 'comm=' | 'ucomm=' | 'command=', timeoutMs: number): string | null {
  try {
    const output = execFileSync('/bin/ps', ['-o', field, '-p', String(pid)], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: EXEC_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/bin:/usr/bin' },
      windowsHide: true,
    });
    const value = String(output).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * `ps` joins argv with spaces, and argv0 or any argument may itself hold a space or a quote. A command with whitespace
 * therefore has more than one reading, and Node may run a script other than the one it seems to name. Only a one-word
 * command, such as Pi's process title, reads exactly; every Pi from 1.4.0 sets its title before it loads extensions.
 */
export function psCommandReadsExactly(command: string): boolean {
  return !/\s/.test(command);
}

function systemBinary(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return candidate;
    } catch {
      // Try the next absolute path. A PATH lookup could select a planted binary.
    }
  }
  return null;
}

function readTextExecutable(pid: number, timeoutMs: number): string | null | undefined {
  const binary = systemBinary(LSOF_PATHS);
  if (!binary) return undefined;
  try {
    const output = execFileSync(binary, ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: EXEC_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/bin:/usr/bin' },
      windowsHide: true,
    });
    return nodeExecutableFromLsof(String(output));
  } catch {
    return null;
  }
}

/**
 * argv from `/proc/<pid>/cmdline`, without the trailing empty fields a title's NUL padding leaves. Null unless joining
 * it with single spaces gives a command that `commandWords` splits back into exactly this argv, which an empty field
 * or one holding whitespace, a quote or a control character would break. Throws on bytes that are not UTF-8.
 */
function argvFromCmdline(raw: Buffer): string[] | null {
  const fields = UTF8.decode(raw).split('\0');
  while (fields.at(-1) === '') fields.pop();
  if (fields.length === 0 || fields.some((field) => field === '' || UNJOINABLE.test(field))) return null;
  return fields;
}

/**
 * Read through `cat` with the deadline: the kernel takes the process's memory lock to produce `cmdline`, which can
 * stall, and an in-process read can't be cut off. `comm` and `exe` don't take that lock.
 */
function readCmdline(path: string, timeoutMs: number): Buffer {
  const cat = systemBinary(CAT_PATHS);
  if (!cat) throw new Error('no cat');
  return execFileSync(cat, [path], {
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: EXEC_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/bin:/usr/bin' },
    windowsHide: true,
  });
}

/** The process in `procDir` (a `/proc/<pid>`), or null when a file is unreadable, undecodable or past `timeoutMs`. */
export function readProcParent(procDir: string, timeoutMs = EXEC_TIMEOUT_MS): PiRpcParent | null {
  try {
    const comm = UTF8.decode(readFileSync(join(procDir, 'comm'))).replace(/\n$/, '');
    const exe = UTF8.decode(readlinkSync(join(procDir, 'exe'), { encoding: 'buffer' }));
    const argv = argvFromCmdline(readCmdline(join(procDir, 'cmdline'), timeoutMs));
    if (argv === null) return null;
    return { comm, ucomm: basename(exe), command: argv.join(' '), textExecutable: exe };
  } catch {
    return null;
  }
}

/**
 * The parent as `ps` and `lsof` show it, or on Linux as `procRoot` does from port stage `m2` (null before it, and null
 * when that procfs doesn't number pids as this process does). Null when any lookup fails or runs past `timeoutMs`.
 */
export function readPiRpcParent(
  pid: number,
  timeoutMs = EXEC_TIMEOUT_MS,
  { site = linuxPortSite(), procRoot = '/proc' }: { site?: LinuxPortSite; procRoot?: string } = {},
): PiRpcParent | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (site.platform === 'linux') {
    if (linuxPortRefusal(site, 'm2') !== null || !procfsIsProven(procRoot)) return null;
    return readProcParent(join(procRoot, String(pid)), timeoutMs);
  }
  const comm = psField(pid, 'comm=', timeoutMs);
  const ucomm = psField(pid, 'ucomm=', timeoutMs);
  const command = psField(pid, 'command=', timeoutMs);
  if (!comm || !ucomm || !command || !psCommandReadsExactly(command)) return null;
  const textExecutable = readTextExecutable(pid, timeoutMs);
  if (textExecutable === null) return null;
  return textExecutable === undefined
    ? { comm, ucomm, command }
    : { comm, ucomm, command, textExecutable };
}

/** S30 call gate for a Pi RPC parent. Any uncertainty is a refusal. */
export function piRpcCallAllowed(
  env: NodeJS.ProcessEnv = process.env,
  deps: PiRpcGuardDeps = {},
): boolean {
  try {
    if (env.QLB_PI_TOKEN_CALL !== '1') return false;
    if ((deps.isTty ?? defaultIsTty)()) return false;
    const parent = deps.parent ? deps.parent() : readPiRpcParent(process.ppid);
    const located = deps.piPackageRoot ? deps.piPackageRoot(env) : locatePi(env).root;
    const root = typeof located === 'string' ? located : null;
    return isPiRpcParent(parent, root, env);
  } catch {
    return false;
  }
}
