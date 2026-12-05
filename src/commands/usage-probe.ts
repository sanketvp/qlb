import type { UsageRoot, UsageWindowMatch } from '../codex-oauth';
import type { CommandDefinition } from '../registry';
import { probeCodexUsage, type CodexUsageProbeResult } from '../usage/openai-codex';
import { safeKeys } from '../usage/codex-usage-evidence';
import {
  probeKimiCodingUsage,
  type KimiCodingUsageProbeDeps,
  type KimiCodingUsageProbeResult,
} from '../usage/kimi-coding';

export interface UsageProbeCommandDeps {
  probe?: (options?: { evidence?: boolean }) => Promise<CodexUsageProbeResult>;
  kimiProbe?: (options?: KimiCodingUsageProbeDeps) => Promise<KimiCodingUsageProbeResult>;
  piAuthJsonPath?: string;
  write?: (line: string) => void;
  error?: (line: string) => void;
}

const USAGE = 'qlb usage probe: expected openai-codex|kimi-coding --json [--source pi-auth (kimi-coding only)], or openai-codex [--json] --evidence';

type ProbeArgs =
  | { provider: 'openai-codex' | 'kimi-coding'; piAuth: boolean; evidence?: undefined }
  | { provider: 'openai-codex'; piAuth: false; evidence: 'json' | 'text' };

/** `--source pi-auth` (P5-live) is accepted for kimi-coding only, after `--json`; `--evidence` for openai-codex only. */
function parseArgs(args: string[]): ProbeArgs | undefined {
  if (args.length === 2 && args[0] === 'openai-codex' && args[1] === '--evidence') {
    return { provider: 'openai-codex', piAuth: false, evidence: 'text' };
  }
  if (args.length === 3 && args[0] === 'openai-codex' && args[1] === '--json' && args[2] === '--evidence') {
    return { provider: 'openai-codex', piAuth: false, evidence: 'json' };
  }
  const [provider, json, ...rest] = args;
  if (json !== '--json' || (provider !== 'openai-codex' && provider !== 'kimi-coding')) return undefined;
  if (rest.length === 0) return { provider, piAuth: false };
  if (provider === 'kimi-coding' && rest.length === 2 && rest[0] === '--source' && rest[1] === 'pi-auth') {
    return { provider, piAuth: true };
  }
  return undefined;
}

const BUCKETS = ['primary', 'secondary'] as const;
const NOT_PARSED = 'not parsed';
/** One year: a longer window is not a usage window, and printing it could echo an arbitrary number. */
const MAX_WINDOW_MIN = 525_600;

type Bucket = (typeof BUCKETS)[number];
type BucketEvidence =
  | typeof NOT_PARSED
  | { root: UsageRoot; usedPct: number; clamped: boolean; resetAtPresent: boolean; windowMin: number | 'out-of-range' | null };

function boundedWindowMin(windowMin: number | undefined): number | 'out-of-range' | null {
  if (windowMin === undefined) return null;
  return Number.isInteger(windowMin) && windowMin >= 1 && windowMin <= MAX_WINDOW_MIN ? windowMin : 'out-of-range';
}

/** Gauge numbers are rounded or range-checked so they cannot carry an arbitrary response number. */
function bucketEvidence(matches: UsageWindowMatch[], bucket: Bucket): BucketEvidence {
  const match = matches.find((candidate) => candidate.window.bucket === bucket);
  if (!match) return NOT_PARSED;
  return {
    root: match.root,
    usedPct: Math.round(match.window.usedPct),
    clamped: match.window.clamped === true,
    resetAtPresent: match.window.resetAt !== undefined,
    windowMin: boundedWindowMin(match.window.windowMin),
  };
}

/**
 * CX5 evidence: what the last HTTP response parsed to, and the value-free shape of each response.
 * Every field is a status, an enum, a gauge reading or an allowlisted key, never a response value.
 */
function evidenceReport(result: CodexUsageProbeResult | undefined) {
  const attempts = result?.evidence ?? [];
  const matches = attempts.at(-1)?.matches ?? [];
  const diagnostic = result?.diagnostic;
  const buckets: Record<Bucket, BucketEvidence> = {
    primary: bucketEvidence(matches, 'primary'),
    secondary: bucketEvidence(matches, 'secondary'),
  };
  const parsed = { primary: buckets.primary !== NOT_PARSED, secondary: buckets.secondary !== NOT_PARSED };
  const source = result?.source ?? 'unknown';
  return {
    report: {
      status: result?.status ?? null,
      source,
      keys: safeKeys(result?.keys ?? []),
      endpoint: diagnostic?.endpoint ?? 'none',
      httpStatus: diagnostic?.httpStatus ?? null,
      classification: diagnostic?.classification ?? null,
      fallbackAttempted: diagnostic?.fallbackAttempted ?? false,
      parsed,
      buckets,
      attempts: attempts.map(({ endpoint, httpStatus, shape }) => ({ endpoint, httpStatus, shape })),
    },
    proven: (source === 'wham' || source === 'codex-api') && parsed.primary,
  };
}

function evidenceText({ report, proven }: ReturnType<typeof evidenceReport>): string[] {
  const bucketLine = (bucket: Bucket): string => {
    const value = report.buckets[bucket];
    return value === NOT_PARSED
      ? `${bucket}: ${NOT_PARSED}`
      : `${bucket}: parsed from ${value.root} (usedPct ${value.usedPct}, clamped ${value.clamped}, resetAtPresent ${value.resetAtPresent}, windowMin ${value.windowMin})`;
  };
  return [
    `status: ${report.status}`,
    `source: ${report.source}`,
    `keys: ${report.keys.join(', ')}`,
    `endpoint: ${report.endpoint}`,
    `httpStatus: ${report.httpStatus}`,
    `classification: ${report.classification}`,
    `fallbackAttempted: ${report.fallbackAttempted}`,
    ...BUCKETS.map(bucketLine),
    ...report.attempts.map((attempt, index) => `attempt ${index + 1}: ${attempt.endpoint} HTTP ${attempt.httpStatus} shape ${JSON.stringify(attempt.shape)}`),
    proven
      ? `verdict: PASS (primary parsed from the ${report.source} response)`
      : 'verdict: FAIL (needs source wham or codex-api with primary parsed)',
  ];
}

async function runEvidence(mode: 'json' | 'text', deps: UsageProbeCommandDeps, write: (line: string) => void): Promise<number> {
  let result: CodexUsageProbeResult | undefined;
  try {
    result = await (deps.probe ?? probeCodexUsage)({ evidence: true });
  } catch {
    // Never serialize an exception: it may include transport request details.
    result = undefined;
  }
  const evidence = evidenceReport(result);
  if (mode === 'json') write(JSON.stringify(evidence.report));
  else for (const line of evidenceText(evidence)) write(line);
  return evidence.proven ? 0 : 1;
}

/** S52 read-only usage probe. Its output deliberately excludes bodies and credentials. */
export async function runUsageProbe(args: string[], deps: UsageProbeCommandDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const parsed = parseArgs(args);
  if (!parsed) {
    error(USAGE);
    return 1;
  }
  if (parsed.evidence) return runEvidence(parsed.evidence, deps, write);
  // The probe option doubles as the output label: `credentialSource` appears only for pi-auth.
  const options = parsed.piAuth ? { credentialSource: 'pi-auth' as const } : undefined;
  const kimiOptions = parsed.piAuth ? { ...options, authJsonPath: deps.piAuthJsonPath } : undefined;

  try {
    const result = parsed.provider === 'kimi-coding'
      ? await (deps.kimiProbe ?? probeKimiCodingUsage)(kimiOptions)
      : await (deps.probe ?? probeCodexUsage)();
    write(JSON.stringify({ status: result.status, source: result.source, ...options, keys: result.keys }));
    // The default probe keeps its historical exit 0; P5-live fails when no request was answered.
    return parsed.piAuth && result.status === null ? 1 : 0;
  } catch {
    // Never serialize an exception: it may include transport request details.
    write(JSON.stringify({ status: null, source: 'unknown', ...options, keys: [] }));
    return 1;
  }
}

const usageProbeCommand: CommandDefinition = {
  name: 'usage probe',
  execute: (args, ctx) => runUsageProbe(args, {
    write: ctx.stdout,
    error: ctx.stderr,
    piAuthJsonPath: ctx.config.piAuthJsonPath,
  }),
};

export default usageProbeCommand;
