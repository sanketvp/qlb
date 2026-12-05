import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * What decision point D33 must establish about one Codex CLI version before its own log can stand as the A
 * session's refusal to refresh A's expired grant (plan §3.3a). Each fact is established only by reading that
 * version's package, never by running it against live auth.
 */
export interface CodexSessionLogProfile {
  /** Codex logs the account-mismatch reload and the skipped refresh at its default log filter. */
  refusalRowsLogged: boolean;
  /** A row can be tied to one Codex process, so a row from another session is never pane 1's. */
  rowsTiedToProcess: boolean;
  /** Rows outlive one C9 rehearsal, about an hour from `--begin` to `--complete`. */
  retainedThroughRehearsal: boolean;
  /** A session that is idle until its one message still logs the refusal. */
  idleSessionLogsRefusal: boolean;
  /** QLB can read the rows without a token, from a path that does not change Codex's behaviour. */
  readableByQlb: boolean;
  /** A read can prove it holds every row Codex wrote before a cutoff (D39 `sessionCoveredTo`). */
  completeUpToCutoff: boolean;
}

export type CodexSessionEvidenceGap =
  | 'version-unpinned' | 'refusal-rows-unconfirmed' | 'rows-untied' | 'retention-unproven' | 'idle-refusal-unproven'
  | 'log-unreadable' | 'coverage-unproven';

/**
 * Session-refusal evidence for the installed Codex. Only `unavailable` exists: with every pinned version missing a
 * fact, `session-refusal-unobserved` can never clear, no receipt is written and automatic switching stays off (D33).
 */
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
  // its queue is full, so no read covers a cutoff; process tie, retention, idle behaviour and read access are unproven.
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

/**
 * The version in the `codex-package.json` beside an installed Codex binary (the Homebrew cask layout), read without
 * running Codex; null unless that file names this binary as its entrypoint.
 */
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
