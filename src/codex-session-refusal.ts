import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface CodexSessionLogProfile {
  refusalRowsLogged: boolean;
  rowsTiedToProcess: boolean;
  retainedThroughRehearsal: boolean;
  idleSessionLogsRefusal: boolean;
  readableByQlb: boolean;
  completeUpToCutoff: boolean;
}

export type CodexSessionEvidenceGap =
  | 'version-unpinned' | 'refusal-rows-unconfirmed' | 'rows-untied' | 'retention-unproven' | 'idle-refusal-unproven'
  | 'log-unreadable' | 'coverage-unproven';

export type CodexSessionEvidence = { status: 'unavailable'; gaps: CodexSessionEvidenceGap[] };

const FACT_GAPS: ReadonlyArray<readonly [keyof CodexSessionLogProfile, CodexSessionEvidenceGap]> = [
  ['refusalRowsLogged', 'refusal-rows-unconfirmed'],
  ['rowsTiedToProcess', 'rows-untied'],
  ['retainedThroughRehearsal', 'retention-unproven'],
  ['idleSessionLogsRefusal', 'idle-refusal-unproven'],
  ['readableByQlb', 'log-unreadable'],
  ['completeUpToCutoff', 'coverage-unproven'],
];

/** D33's findings per Codex CLI version, from its package read on disk (`2026-12-05-codex-session-refusal-evidence.md`). */
export const CODEX_SESSION_LOG_PROFILES: Readonly<Record<string, CodexSessionLogProfile>> = {
  // `codex_login::auth::manager` logs the skipped refresh at INFO into `logs_2.sqlite`, but its writer drops rows when
  // its queue is full, so no read covers a cutoff.
  '0.174.0': {
    refusalRowsLogged: true,
    rowsTiedToProcess: false,
    retainedThroughRehearsal: false,
    idleSessionLogsRefusal: false,
    readableByQlb: false,
    completeUpToCutoff: false,
  },
};

export function codexSessionEvidence(version: string | null): CodexSessionEvidence {
  const profile = version === null ? undefined : CODEX_SESSION_LOG_PROFILES[version];
  if (profile === undefined) return { status: 'unavailable', gaps: ['version-unpinned'] };
  return { status: 'unavailable', gaps: FACT_GAPS.filter(([fact]) => !profile[fact]).map(([, gap]) => gap) };
}

/** The Homebrew cask keeps `codex-package.json` beside `bin/`, naming `bin/codex` as its entrypoint. */
export function installedCodexVersion(codexBinary: string | null): string | null {
  if (codexBinary === null) return null;
  const root = dirname(dirname(codexBinary));
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'codex-package.json'), 'utf8')) as { version?: unknown; entrypoint?: unknown };
    const ownsBinary = typeof manifest.entrypoint === 'string' && resolve(root, manifest.entrypoint) === codexBinary;
    return ownsBinary && typeof manifest.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version) ? manifest.version : null;
  } catch {
    return null;
  }
}
