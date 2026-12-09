/** A probe's answer about one surface: proven absent, proven present, or not proven either way. */
export type TraceState = 'absent' | 'present' | 'unknown';

export interface TraceFinding<S extends string> {
  surface: S;
  state: TraceState;
  /** Paths, counts and names only: never file contents or credential bytes. */
  evidence: string[];
}

/** Present outranks unknown, and unknown outranks absent: only proven absence passes. */
export function overallTraceState(findings: readonly { state: TraceState }[]): TraceState {
  if (findings.some((finding) => finding.state === 'present')) return 'present';
  if (findings.some((finding) => finding.state === 'unknown')) return 'unknown';
  return 'absent';
}
