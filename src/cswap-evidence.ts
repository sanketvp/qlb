// Linux evidence that claude-swap was ever installed or run on this host
// (Linux port plan r3, C-G step 4). Every probe only reads, and any surface it
// cannot inspect is `unknown`, which refuses like `present`.

import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CswapProcessCheckError, listCswapProcesses } from './cswap-processes';
import { overallTraceState, readOrAbsent, traceSurface, type TraceFinding, type TraceSink, type TraceState } from './trace-state';

export type CswapSurface =
  | 'data-dir' | 'executable' | 'python-module' | 'process'
  | 'user-units' | 'system-units' | 'user-cron' | 'system-cron';

export type CswapRunResult =
  | { kind: 'exited'; status: number; stdout: string; stderr: string }
  | { kind: 'not-found' }
  | { kind: 'failed'; reason: string };

export interface CswapEvidenceDeps {
  platform: NodeJS.Platform;
  /** The filesystem root every probed path lives under: `/`, or a test fixture. */
  root: string;
  home: string;
  /** The invoking shell's environment. */
  env: Readonly<Record<string, string | undefined>>;
  run: (file: string, args: readonly string[]) => CswapRunResult;
  /** The process table as `ps -ax -o pid=,args=` prints it; omitted, `ps` runs. */
  runPs?: () => string;
}

export type CswapEvidence =
  | { verdict: 'not-applicable' }
  | { verdict: TraceState; surfaces: TraceFinding<CswapSurface>[] };

const MENTIONS_CSWAP = /(^|[^A-Za-z0-9])(cswap|claude[-_]swap)([^A-Za-z0-9]|$)/i;
const EXECUTABLE_NAMES = ['cswap', 'claude-swap'];
const TEXT_LIMIT = 1024 * 1024;
// systemd resolves a bare ExecStart name through this fixed list (systemd.service(5), "Command lines").
const SYSTEMD_SEARCH_PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
const CRON_DEFAULT_PATH = ['/usr/bin', '/bin'];
const EXEC_KEY = /^Exec(Start|StartPre|StartPost|Condition|Reload|Stop|StopPost)$/;
const ENV_LINE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const FIND_SPEC = "import importlib.util; print('present' if importlib.util.find_spec('claude_swap') else 'absent')";

/** An XDG_DATA_HOME value and the home its `~` and default resolve against. */
interface DataHomeSetting {
  value: string;
  home: string | undefined;
  source: string;
}

type Scope = 'user' | 'system';

export function probeCswapEvidence(deps: Partial<CswapEvidenceDeps> = {}): CswapEvidence {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return { verdict: 'not-applicable' };
  return new Probe({
    platform,
    root: deps.root ?? '/',
    home: deps.home ?? homedir(),
    env: deps.env ?? process.env,
    run: deps.run ?? runCommand,
    runPs: deps.runPs,
  }).evidence();
}

function runCommand(file: string, args: readonly string[]): CswapRunResult {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return (result.error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'not-found' }
      : { kind: 'failed', reason: result.error.message };
  }
  if (result.status === null) return { kind: 'failed', reason: `killed by ${result.signal ?? 'a signal'}` };
  return { kind: 'exited', status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function describeRun(command: string, result: CswapRunResult): string {
  if (result.kind === 'not-found') return `${command}: not installed`;
  if (result.kind === 'failed') return `${command}: ${result.reason}`;
  return `${command}: exit ${result.status}`;
}

/** Splits systemd-style words: whitespace separates, quotes group, a backslash escapes one character. */
function splitWords(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      word += text[index + 1];
      index += 1;
      inWord = true;
    } else if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return /^["']/.test(trimmed) ? splitWords(trimmed)[0] ?? '' : trimmed;
}

/** `%%` and `%h` only; any other specifier is unresolved (undefined). */
function expandSpecifiers(text: string, specifierHome: string): string | undefined {
  let unresolved = false;
  const expanded = text.replace(/%(.)/g, (_match, letter: string) => {
    if (letter === '%') return '%';
    if (letter === 'h') return specifierHome;
    unresolved = true;
    return '';
  });
  return unresolved ? undefined : expanded;
}

class Probe {
  private readonly dataHomes: DataHomeSetting[] = [];
  /** Set by the data-dir surface, which runs before the executable surface reads it. */
  private dataHomeDirs: string[] = [];
  private managerPath: string[] = [];

  constructor(private readonly deps: CswapEvidenceDeps) {}

  evidence(): CswapEvidence {
    const { home, env } = this.deps;
    this.dataHomes.push({ value: env.XDG_DATA_HOME ?? '', home, source: 'the shell' });
    // Units and cron tables add the XDG_DATA_HOME values they set, so they are scanned before the data directories.
    const userUnits = traceSurface('user-units', (sink) => this.scanManager(sink, 'user'));
    const systemUnits = traceSurface('system-units', (sink) => this.scanManager(sink, 'system'));
    const userCron = traceSurface('user-cron', (sink) => this.scanUserCron(sink));
    const systemCron = traceSurface('system-cron', (sink) => this.scanSystemCron(sink));
    const dataDir = traceSurface('data-dir', (sink) => {
      this.readManagerEnvironment(sink);
      this.checkDataDirs(sink);
    });
    const surfaces = [
      dataDir,
      traceSurface('executable', (sink) => this.checkExecutables(sink)),
      traceSurface('python-module', (sink) => this.checkPythonModule(sink)),
      traceSurface('process', (sink) => this.checkProcesses(sink)),
      userUnits, systemUnits, userCron, systemCron,
    ];
    return { verdict: overallTraceState(surfaces), surfaces };
  }

  private real(path: string): string {
    return join(this.deps.root, path);
  }

  /**
   * The data home one XDG_DATA_HOME value gives claude-swap (paths.py get_backup_root): a leading `~`
   * is expanded first, and an empty or relative result falls back to `<home>/.local/share`.
   * `~name` and a home this probe cannot name are unknown.
   */
  private resolveDataHome(sink: TraceSink, { value, home, source }: DataHomeSetting): string | undefined {
    const tilde = /^~([^/]*)(.*)$/.exec(value);
    const expanded = tilde === null ? value : tilde[1] === '' && home !== undefined ? home.replace(/\/+$/, '') + tilde[2] : undefined;
    if (expanded !== undefined && isAbsolute(expanded)) return expanded;
    if (expanded === undefined || home === undefined) {
      sink.unknown(`XDG_DATA_HOME=${value} from ${source}: cannot resolve its home`);
      return undefined;
    }
    return join(home, '.local', 'share');
  }

  private exists(sink: TraceSink, path: string): boolean {
    return readOrAbsent(sink, path, () => lstatSync(this.real(path))) !== undefined;
  }

  private readHead(realPath: string): Buffer {
    const fd = openSync(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const size = Math.min(fstatSync(fd).size, TEXT_LIMIT) + 1;
      const buffer = Buffer.alloc(size);
      let length = 0;
      while (length < size) {
        const read = readSync(fd, buffer, length, size - length, null);
        if (read === 0) break;
        length += read;
      }
      return buffer.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  }

  /** A regular file's text; binaries (a NUL byte) and non-files give undefined, and text past the limit is unknown. */
  private readText(sink: TraceSink, path: string): string | undefined {
    const stats = readOrAbsent(sink, path, () => statSync(this.real(path)));
    if (!stats?.isFile()) return undefined;
    const bytes = readOrAbsent(sink, path, () => this.readHead(this.real(path)));
    if (bytes === undefined || bytes.includes(0)) return undefined;
    if (bytes.length > TEXT_LIMIT) {
      sink.unknown(`${path}: text larger than ${TEXT_LIMIT} bytes`);
      return undefined;
    }
    return bytes.toString('utf8');
  }

  /** One level: a script a unit or cron job runs is read for claude-swap; what that script runs is not. */
  private scanTarget(sink: TraceSink, path: string, via: string): void {
    const text = this.readText(sink, path);
    if (text !== undefined && MENTIONS_CSWAP.test(text)) sink.present(`${via} runs ${path}, which names claude-swap`);
  }

  private resolveBare(sink: TraceSink, name: string, searchPath: readonly string[]): string | undefined {
    for (const dir of searchPath) {
      const candidate = join(dir, name);
      const stats = readOrAbsent(sink, candidate, () => statSync(this.real(candidate)));
      if (stats?.isFile()) return candidate;
    }
    return undefined;
  }

  private readManagerEnvironment(sink: TraceSink): void {
    const command = 'systemctl --user show-environment';
    const result = this.deps.run('systemctl', ['--user', 'show-environment']);
    if (result.kind !== 'exited' || result.status !== 0) {
      sink.unknown(`user manager environment: ${describeRun(command, result)}`);
      return;
    }
    for (const line of result.stdout.split('\n')) {
      const match = ENV_LINE.exec(line);
      if (match?.[1] !== 'XDG_DATA_HOME' && match?.[1] !== 'PATH') continue;
      let value = match[2];
      // show-environment prints a value with special characters as $'...'.
      if (value.startsWith("$'")) {
        if (value.includes('\\')) {
          sink.unknown(`user manager environment: ${match[1]} has an escaped value`);
          continue;
        }
        value = value.slice(2, -1);
      }
      if (match[1] === 'XDG_DATA_HOME') this.dataHomes.push({ value, home: this.deps.home, source: 'the user manager' });
      if (match[1] === 'PATH') this.managerPath = value.split(':');
    }
  }

  private checkDataDirs(sink: TraceSink): void {
    const resolved = this.dataHomes.flatMap((setting) => this.resolveDataHome(sink, setting) ?? []);
    this.dataHomeDirs = [...new Set([join(this.deps.home, '.local', 'share'), ...resolved])];
    const dirs = [join(this.deps.home, '.claude-swap-backup'), ...this.dataHomeDirs.map((home) => join(home, 'claude-swap'))];
    for (const dir of dirs) {
      if (this.exists(sink, dir)) sink.present(`${dir} exists`);
    }
    sink.checked(`checked ${dirs.join(', ')}`);
  }

  private checkExecutables(sink: TraceSink): void {
    const { env, home } = this.deps;
    const binDirs = [...(env.PATH ?? '').split(':'), ...this.managerPath, join(home, '.local', 'bin')]
      .map((dir) => (dir.startsWith('~/') ? join(home, dir.slice(2)) : dir))
      .filter((dir) => isAbsolute(dir));
    const installs = [
      ...[...new Set(binDirs)].flatMap((dir) => EXECUTABLE_NAMES.map((name) => join(dir, name))),
      join(env.PIPX_HOME ?? join(home, '.local', 'pipx'), 'venvs', 'claude-swap'),
      ...(env.UV_TOOL_DIR ? [join(env.UV_TOOL_DIR, 'claude-swap')] : []),
      ...this.dataHomeDirs.flatMap((dataHome) => [
        join(dataHome, 'pipx', 'venvs', 'claude-swap'),
        join(dataHome, 'uv', 'tools', 'claude-swap'),
      ]),
    ];
    for (const path of installs) {
      if (this.exists(sink, path)) sink.present(`${path} exists`);
    }
    sink.checked(`checked ${installs.length} install paths`);
  }

  private checkPythonModule(sink: TraceSink): void {
    const result = this.deps.run('python3', ['-c', FIND_SPEC]);
    if (result.kind === 'not-found') {
      sink.checked('python3 is not installed');
      return;
    }
    const answer = result.kind === 'exited' && result.status === 0 ? result.stdout.trim() : '';
    if (answer === 'present') sink.present('python3 finds the claude_swap module');
    else if (answer === 'absent') sink.checked('python3 does not find claude_swap');
    else sink.unknown(result.kind === 'exited' && result.status === 0 ? 'python3 find_spec: unexpected output' : describeRun('python3 find_spec', result));
  }

  private checkProcesses(sink: TraceSink): void {
    try {
      const processes = listCswapProcesses({ platform: 'linux', runPs: this.deps.runPs });
      for (const { pid } of processes) sink.present(`claude-swap process pid ${pid}`);
      sink.checked('no claude-swap process');
    } catch (error) {
      if (!(error instanceof CswapProcessCheckError)) throw error;
      sink.unknown(`process table: ${error.message}`);
    }
  }

  private scanManager(sink: TraceSink, scope: Scope): void {
    const args = [...(scope === 'user' ? ['--user'] : []), 'show', '-p', 'UnitPath', '--value'];
    const result = this.deps.run('systemctl', args);
    const dirs = result.kind === 'exited' && result.status === 0 ? [...new Set(result.stdout.split(/\s+/).filter(Boolean))] : [];
    if (dirs.length === 0) {
      sink.unknown(result.kind === 'exited' && result.status === 0 ? `${scope} manager UnitPath is empty` : describeRun(`systemctl ${args.join(' ')}`, result));
      return;
    }
    const seen = new Set<string>();
    let files = 0;
    for (const dir of dirs) {
      if (!isAbsolute(dir)) {
        sink.unknown(`${scope} manager UnitPath entry ${dir} is not absolute`);
        continue;
      }
      for (const path of this.unitFiles(sink, dir)) {
        const real = readOrAbsent(sink, path, () => realpathSync(this.real(path)));
        if (real === undefined || seen.has(real)) continue;
        seen.add(real);
        files += 1;
        this.scanUnitFile(sink, path, scope);
      }
    }
    sink.checked(`scanned ${files} unit files in ${dirs.length} directories`);
  }

  /** The unit files in one UnitPath directory and in its drop-in and dependency subdirectories. */
  private unitFiles(sink: TraceSink, dir: string): string[] {
    const files: string[] = [];
    for (const entry of readOrAbsent(sink, dir, () => readdirSync(this.real(dir))) ?? []) {
      const path = join(dir, entry);
      const stats = readOrAbsent(sink, path, () => statSync(this.real(path)));
      if (stats?.isFile()) files.push(path);
      if (!stats?.isDirectory()) continue;
      for (const inner of readOrAbsent(sink, path, () => readdirSync(this.real(path))) ?? []) files.push(join(path, inner));
    }
    return files;
  }

  private scanUnitFile(sink: TraceSink, path: string, scope: Scope): void {
    const text = this.readText(sink, path);
    if (text === undefined) return;
    if (MENTIONS_CSWAP.test(text)) sink.present(`${path} names claude-swap`);
    const settings = new Map<string, string[]>();
    for (const line of text.replace(/\\\n/g, ' ').split('\n')) {
      const match = /^\s*([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
      if (match !== null) settings.set(match[1], [...(settings.get(match[1]) ?? []), match[2]]);
    }
    // %h is the manager's home: the user's for user units, /root for system units (systemd.unit(5)).
    const specifierHome = scope === 'user' ? this.deps.home : '/root';
    // A system service runs as root unless User= names someone, whose home this probe does not look up.
    const serviceHome = scope === 'user' ? this.deps.home : settings.has('User') ? undefined : '/root';
    const addDataHome = (value: string, source: string): void => {
      const expanded = expandSpecifiers(value, specifierHome);
      if (expanded === undefined) sink.unknown(`${source}: XDG_DATA_HOME=${value} has an unresolved specifier`);
      else this.dataHomes.push({ value: expanded, home: serviceHome, source });
    };

    for (const assignment of (settings.get('Environment') ?? []).flatMap(splitWords)) {
      if (assignment.startsWith('XDG_DATA_HOME=')) addDataHome(assignment.slice('XDG_DATA_HOME='.length), path);
    }
    for (const raw of settings.get('EnvironmentFile') ?? []) {
      const file = expandSpecifiers(raw.trim().replace(/^-/, ''), specifierHome);
      if (file === undefined) {
        sink.unknown(`${path}: EnvironmentFile=${raw} has an unresolved specifier`);
        continue;
      }
      const envText = this.readText(sink, file);
      if (envText === undefined) continue;
      if (MENTIONS_CSWAP.test(envText)) sink.present(`${path} reads ${file}, which names claude-swap`);
      for (const line of envText.split('\n')) {
        // Specifiers expand in unit settings, not in an environment file's contents.
        const match = ENV_LINE.exec(line.trim());
        if (match?.[1] === 'XDG_DATA_HOME') this.dataHomes.push({ value: unquote(match[2]), home: serviceHome, source: file });
      }
    }
    for (const [key, values] of settings) {
      if (!EXEC_KEY.test(key)) continue;
      for (const value of values) this.scanExecLine(sink, path, value, specifierHome);
    }
  }

  private scanExecLine(sink: TraceSink, unit: string, value: string, specifierHome: string): void {
    const prefix = /^[@\-:+!]*/.exec(value)?.[0] ?? '';
    const words = splitWords(value.slice(prefix.length));
    // With @, the second word is argv[0], not an argument.
    if (prefix.includes('@')) words.splice(1, 1);
    const [executable, ...args] = words;
    if (executable === undefined) return;
    const program = expandSpecifiers(executable, specifierHome);
    if (program === undefined) {
      sink.unknown(`${unit}: executable ${executable} has an unresolved specifier`);
      return;
    }
    const targets = args.flatMap((arg) => {
      const expanded = expandSpecifiers(arg, specifierHome);
      return expanded !== undefined && isAbsolute(expanded) ? [expanded] : [];
    });
    const resolved = program.includes('/') ? program : this.resolveBare(sink, program, SYSTEMD_SEARCH_PATH);
    if (resolved !== undefined && isAbsolute(resolved)) targets.unshift(resolved);
    for (const target of targets) this.scanTarget(sink, target, unit);
  }

  private scanUserCron(sink: TraceSink): void {
    const result = this.deps.run('crontab', ['-l']);
    if (result.kind === 'not-found') {
      sink.checked('crontab is not installed');
      return;
    }
    if (result.kind === 'exited' && result.status !== 0 && /no crontab for/i.test(result.stderr)) {
      sink.checked('no user crontab');
      return;
    }
    if (result.kind !== 'exited' || result.status !== 0) {
      sink.unknown(describeRun('crontab -l', result));
      return;
    }
    this.scanCronTable(sink, 'crontab -l', result.stdout, 'user');
  }

  private scanSystemCron(sink: TraceSink): void {
    const tables = ['/etc/crontab', ...(readOrAbsent(sink, '/etc/cron.d', () => readdirSync(this.real('/etc/cron.d'))) ?? []).map((name) => join('/etc/cron.d', name))];
    for (const table of tables) {
      const text = this.readText(sink, table);
      if (text !== undefined) this.scanCronTable(sink, table, text, 'system');
    }
    const anacrontab = this.readText(sink, '/etc/anacrontab');
    if (anacrontab !== undefined) this.scanCronTable(sink, '/etc/anacrontab', anacrontab, 'anacron');
    for (const period of ['hourly', 'daily', 'weekly', 'monthly']) {
      const dir = `/etc/cron.${period}`;
      for (const name of readOrAbsent(sink, dir, () => readdirSync(this.real(dir))) ?? []) {
        const script = join(dir, name);
        const text = this.readText(sink, script);
        if (text !== undefined && MENTIONS_CSWAP.test(text)) sink.present(`${script} names claude-swap`);
      }
    }
    sink.checked(`scanned ${tables.length + 1} cron tables and the periodic script directories`);
  }

  private scanCronTable(sink: TraceSink, label: string, text: string, table: 'user' | 'system' | 'anacron'): void {
    let searchPath = CRON_DEFAULT_PATH;
    for (const [index, raw] of text.split('\n').entries()) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) continue;
      const where = `${label} line ${index + 1}`;
      const assignment = ENV_LINE.exec(line);
      if (assignment !== null) {
        if (assignment[1] === 'XDG_DATA_HOME') this.dataHomes.push({ value: unquote(assignment[2]), home: this.deps.home, source: where });
        if (assignment[1] === 'PATH') searchPath = unquote(assignment[2]).split(':');
        continue;
      }
      if (MENTIONS_CSWAP.test(line)) sink.present(`${where} names claude-swap`);
      // anacron: period, delay, job id. cron: five time fields or one @keyword, then the user column in a system table.
      const leading = table === 'anacron' ? 3 : (line.startsWith('@') ? 1 : 5) + (table === 'system' ? 1 : 0);
      const words = splitWords(line.replace(/[;&|()<>`]/g, ' ')).slice(leading);
      const targets = words.map((word) => word.replace(/^(~|\$HOME|\$\{HOME\})\//, `${this.deps.home}/`)).filter((word) => isAbsolute(word));
      const command = words[0];
      if (command !== undefined && !command.includes('/')) {
        const resolved = this.resolveBare(sink, command, searchPath.filter((dir) => isAbsolute(dir)));
        if (resolved !== undefined) targets.push(resolved);
      }
      for (const target of targets) this.scanTarget(sink, target, where);
    }
  }
}
