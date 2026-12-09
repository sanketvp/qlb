/** A probe's answer about one surface: proven absent, proven present, or not proven either way. */
export type TraceState = 'absent' | 'present' | 'unknown';

export interface TraceFinding<S extends string> {
  surface: S;
  state: TraceState;
  /** Paths, counts and names only: never file contents or credential bytes. */
  evidence: string[];
}

export interface TraceSink {
  present(evidence: string): void;
  unknown(evidence: string): void;
  /** What an absent surface covered; dropped once anything is present or unknown. */
  checked(note: string): void;
}

/** Present outranks unknown, and unknown outranks absent: only proven absence passes. */
export function overallTraceState(findings: readonly { state: TraceState }[]): TraceState {
  if (findings.some((finding) => finding.state === 'present')) return 'present';
  if (findings.some((finding) => finding.state === 'unknown')) return 'unknown';
  return 'absent';
}

/** Runs one surface's probe. A probe that throws has proven nothing, so it is unknown. */
export function traceSurface<S extends string>(surface: S, probe: (sink: TraceSink) => void): TraceFinding<S> {
  const present: string[] = [];
  const unknown: string[] = [];
  const checked: string[] = [];
  try {
    probe({
      present: (evidence) => present.push(evidence),
      unknown: (evidence) => unknown.push(evidence),
      checked: (note) => checked.push(note),
    });
  } catch (error) {
    unknown.push(`probe failed: ${errorText(error)}`);
  }
  const state = present.length > 0 ? 'present' : unknown.length > 0 ? 'unknown' : 'absent';
  return { surface, state, evidence: state === 'absent' ? checked : [...present, ...unknown] };
}

export function errorText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs one filesystem read. Only ENOENT and ENOTDIR prove absence (undefined);
 * any other error is recorded as unknown under `label` and also gives undefined.
 */
export function readOrAbsent<T>(sink: TraceSink, label: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') sink.unknown(`${label}: ${errorText(error)}`);
    return undefined;
  }
}
