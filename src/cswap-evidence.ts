import type { TraceFinding, TraceState } from './trace-state';

export type CswapSurface =
  | 'data-dir' | 'executable' | 'python-module' | 'process'
  | 'user-units' | 'system-units' | 'user-cron' | 'system-cron';

export type CswapRunResult =
  | { kind: 'exited'; status: number; stdout: string; stderr: string }
  | { kind: 'not-found' }
  | { kind: 'failed'; reason: string };

export interface CswapEvidenceDeps {
  platform: NodeJS.Platform;
  root: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  run: (file: string, args: readonly string[]) => CswapRunResult;
  runPs: () => string;
}

export type CswapEvidence =
  | { verdict: 'not-applicable' }
  | { verdict: TraceState; surfaces: TraceFinding<CswapSurface>[] };

export function probeCswapEvidence(_deps: Partial<CswapEvidenceDeps> = {}): CswapEvidence {
  throw new Error('not implemented');
}
