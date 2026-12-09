/*
 * Claude Code's live login on Linux: `.credentials.json` in its config home.
 * Not wired to any caller yet; G9b moves every live reader and writer here at
 * once, so no build reads this file without also writing it.
 */

import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { claudeConfigHome, credentialsPath, globalConfigPath, type ClaudePathOptions } from './cc-paths';
import { atomicWriteText, errno, fsyncDirOrWarn, isAtomicTempOf, listStrayTemps } from './fsutil';

const CREDENTIALS_FILE = '.credentials.json';
const GIT_TIMEOUT_MS = 10_000;

type JsonObject = Record<string, unknown>;

/** `credentials` is the file's exact text, the same document the macOS Keychain item holds. */
export type LiveClaudeFileRead =
  | { kind: 'present'; credentials: string }
  | { kind: 'absent' }
  | { kind: 'unreadable'; reason: string };

export type LiveClaudeFileRefusal =
  | 'live-credentials-invalid'
  | 'live-credentials-unreadable'
  | 'live-credentials-symlink'
  | 'claude-config-missing'
  | 'claude-credentials-in-git';

/** Every message names a path or an errno code, never file or credential content. */
export class LiveClaudeFileRefused extends Error {
  constructor(readonly code: LiveClaudeFileRefusal, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'LiveClaudeFileRefused';
  }
}

export interface WriteLiveClaudeFileOptions extends ClaudePathOptions {
  /**
   * Runs once the new file is written and fsynced, immediately before the
   * rename publishes it (G9b passes `assertA1Held`). A throw leaves the live
   * file untouched and propagates unchanged.
   */
  assertLocksHeld: () => void;
}

type FileDocument =
  | { kind: 'absent' }
  | { kind: 'object'; text: string; document: JsonObject }
  | { kind: 'unreadable'; reason: string };

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    throw error;
  }
}

/** Two reads must agree, so a write landing between them reads as unreadable rather than as either copy. */
function readDocument(path: string): FileDocument {
  let first: string | null;
  let second: string | null;
  try {
    first = readOrNull(path);
    second = readOrNull(path);
  } catch (error) {
    return { kind: 'unreadable', reason: errno(error) ?? 'read failed' };
  }
  if (first !== second) return { kind: 'unreadable', reason: 'changed between two reads' };
  if (first === null) return { kind: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    // V8's SyntaxError quotes the source text, which holds tokens.
    return { kind: 'unreadable', reason: 'invalid JSON' };
  }
  const document = asObject(parsed);
  return document ? { kind: 'object', text: first, document } : { kind: 'unreadable', reason: 'top level is not a JSON object' };
}

export function readLiveClaudeFile(options: ClaudePathOptions = {}): LiveClaudeFileRead {
  const read = readDocument(credentialsPath(options));
  if (read.kind !== 'object') return read;
  return asObject(read.document.claudeAiOauth)
    ? { kind: 'present', credentials: read.text }
    : { kind: 'unreadable', reason: 'no claudeAiOauth object' };
}

function oauthToPublish(credentials: string): JsonObject {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(credentials);
  } catch {
    // Refused below without quoting the input.
  }
  const oauth = asObject(asObject(parsed)?.claudeAiOauth);
  if (!oauth) throw new LiveClaudeFileRefused('live-credentials-invalid', 'the credential to publish has no claudeAiOauth object');
  return oauth;
}

function realConfigDir(options: ClaudePathOptions): string {
  const configHome = claudeConfigHome(options);
  try {
    return realpathSync.native(configHome);
  } catch (error) {
    if (errno(error) === 'ENOENT') throw new LiveClaudeFileRefused('claude-config-missing', `Claude Code's config directory ${configHome} does not exist`);
    throw error;
  }
}

function requireGlobalConfig(options: ClaudePathOptions): void {
  const path = globalConfigPath(options);
  try {
    statSync(path);
  } catch (error) {
    if (errno(error) === 'ENOENT') throw new LiveClaudeFileRefused('claude-config-missing', `Claude Code's config file ${path} does not exist`);
    throw error;
  }
}

function refuseSymlink(target: string): void {
  try {
    if (!lstatSync(target).isSymbolicLink()) return;
  } catch (error) {
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
  throw new LiveClaudeFileRefused('live-credentials-symlink', `${target} is a symlink; QLB will not write through it or replace it`);
}

/** Whether `dir` or an ancestor holds a `.git` entry; one QLB cannot look for counts as present. */
function mayBeInGitWorkTree(dir: string): boolean {
  for (let current = dir; ; current = dirname(current)) {
    try {
      lstatSync(join(current, '.git'));
      return true;
    } catch (error) {
      if (errno(error) !== 'ENOENT') return true;
    }
    if (dirname(current) === current) return false;
  }
}

function gitStatus(dir: string, args: string[]): number | null {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return spawnSync('git', ['-C', dir, ...args], { env, stdio: 'ignore', timeout: GIT_TIMEOUT_MS }).status;
}

/** In a git work tree the file must be both ignored and untracked; a git that cannot say refuses too. */
function refuseIfCommittable(dir: string): void {
  if (!mayBeInGitWorkTree(dir)) return;
  const ignored = gitStatus(dir, ['check-ignore', '-q', '--', CREDENTIALS_FILE]);
  const tracked = gitStatus(dir, ['ls-files', '--error-unmatch', '--', CREDENTIALS_FILE]);
  if (ignored === 0 && tracked === 1) return;
  throw new LiveClaudeFileRefused('claude-credentials-in-git',
    `${join(dir, CREDENTIALS_FILE)} must be git-ignored and untracked (git check-ignore exit ${ignored}, ls-files exit ${tracked})`);
}

/** Remove temps a killed writer left beside the live file (owner dead, older than a minute). */
function sweepCrashedTemps(dir: string): void {
  for (const path of listStrayTemps(dir)) {
    if (!isAtomicTempOf(basename(path), CREDENTIALS_FILE)) continue;
    try {
      unlinkSync(path);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }
}

/**
 * Publish `credentials`' claudeAiOauth into the live file, keeping every other
 * top-level key already there. The temp and the rename both live in the config
 * home's real directory, so a symlinked `~/.claude` stays a symlink. An
 * existing file QLB cannot read is refused, never overwritten.
 */
export function writeLiveClaudeFile(credentials: string, options: WriteLiveClaudeFileOptions): void {
  const oauth = oauthToPublish(credentials);
  const dir = realConfigDir(options);
  requireGlobalConfig(options);
  const target = join(dir, CREDENTIALS_FILE);
  refuseSymlink(target);
  refuseIfCommittable(dir);
  const existing = readDocument(target);
  if (existing.kind === 'unreadable') {
    throw new LiveClaudeFileRefused('live-credentials-unreadable', `${target} is unreadable (${existing.reason}); it is left as it was`);
  }
  sweepCrashedTemps(dir);
  const document = existing.kind === 'object' ? existing.document : {};
  document.claudeAiOauth = oauth;
  // Claude Code writes JSON.stringify(document): no indent, no trailing newline.
  atomicWriteText(target, JSON.stringify(document), {
    mode: 0o600,
    followSymlinks: false,
    beforeRename: options.assertLocksHeld,
    reportEveryFailure: true,
    syncDirectory: fsyncDirOrWarn,
  });
}
