import { type ClaudePathOptions } from './cc-paths';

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

export class LiveClaudeFileRefused extends Error {
  constructor(readonly code: LiveClaudeFileRefusal, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'LiveClaudeFileRefused';
  }
}

export interface WriteLiveClaudeFileOptions extends ClaudePathOptions {
  assertLocksHeld: () => void;
}

export function readLiveClaudeFile(_options: ClaudePathOptions = {}): LiveClaudeFileRead {
  throw new Error('not implemented');
}

export function writeLiveClaudeFile(_credentials: string, _options: WriteLiveClaudeFileOptions): void {
  throw new Error('not implemented');
}
