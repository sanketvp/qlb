// Consume Option B for Pi: serve cswap's currently-active Claude Code access as
// the unattributed `cswap-active` identity. Read-only Keychain GET only — never
// refreshes, never writes, never binds a QLB account slot.
//
// A missing or stale quota reading is unknown and the request proceeds. Pi
// refuses before the Keychain read only when a fresh provider reading for
// `cswap-active` or the recorded anthropic active login is exhausted.
// Other slot rows are not the active login and are ignored.
//
// The reader duplicates the allowlisted argv and expiry rules previously in
// src/cswap-native-read.ts so the extension has no dependency on QLB's runtime
// modules. Its sole shared local dependency is src/redact.ts, which pi:extension
// verifies and copies for the standalone extension layout.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isPiProvider, type PiProvider } from "./active-access.js";

export const CSWAP_ACTIVE_ID = "cswap-active";
export const ACTIVE_CC_SERVICE = "Claude Code-credentials";
export const SECURITY_BIN = "/usr/bin/security";
const FALLBACK_ACCOUNT = "claude-code-user";
/** Same window as src/usage-freshness.ts PROVIDER_READING_MAX_AGE_MS. */
export const CONSUME_QUOTA_MAX_AGE_MS = 5 * 60 * 1000;

// Shared redaction is intentionally imported from src/: in a package install it
// resolves within QLB, and in a copied install pi:extension supplies agent/src/redact.ts.
// The closure test pins this as the extension's sole src dependency.
export { redactEvent, redactSecrets } from "../../src/redact.js";

// Stable, value-free messages for every consume failure sink (audit, Pi error
// event, console). Raw diagnostics never cross these boundaries.
export const CONSUME_ERRORS = {
  unreadable: "cswap-active credential unavailable (Claude Code login unreadable)",
  expired: "cswap-active credential expired; switch or re-login in Claude Code/cswap",
  disabled:
    "QLB cswap consume is no longer enabled; restart Pi to return to its own Anthropic provider",
  quotaExhausted:
    "QLB Anthropic consume unavailable: the active login's fresh provider quota reading is exhausted",
  conflict:
    "QLB ownership conflict: Pi's Anthropic accounts are QLB-owned (or unknown) while cswap consume is enabled. " +
    "Run `qlb consume disable --provider anthropic` or `qlb migrate rollback --provider anthropic`, then restart Pi.",
  stateUnknown:
    "QLB could not read its consume state (`qlb consume status` failed or timed out); Anthropic is disabled " +
    "rather than risk the wrong account. Check that `qlb` runs from Pi's environment, then restart Pi.",
  stateInconsistent:
    "QLB consume state is mid-change or inconsistent (consume marker present but consume not enabled). " +
    "Re-run `qlb consume enable --provider anthropic` or `qlb consume disable --provider anthropic`, then restart Pi.",
} as const;

export type SecurityRunner = (executable: string, args: readonly string[]) => string;

export interface CswapActiveAccess {
  access: string;
  fingerprint: string;
}

export interface ConsumeQuotaReading {
  usedPct: number | null;
  source: string;
  confidence: string;
  fetchedAt: number;
}

/** `unknown` and `fresh` allow the request. `exhausted` refuses before a credential read. */
export type ConsumeQuotaVerdict = "unknown" | "fresh" | "exhausted";

export function fingerprintAccess(access: string): string {
  return createHash("sha256").update(access, "utf8").digest("hex");
}

export function activeKeychainAccount(env: NodeJS.ProcessEnv = process.env): string {
  if (typeof env.USER === "string" && env.USER.length > 0) return env.USER;
  try {
    const name = userInfo().username;
    if (typeof name === "string" && name.length > 0) return name;
  } catch {
    // fall through
  }
  return FALLBACK_ACCOUNT;
}

export function activeCcSecurityArgs(account: string): string[] {
  return ["find-generic-password", "-a", account, "-w", "-s", ACTIVE_CC_SERVICE];
}

function defaultRunner(executable: string, args: readonly string[]): string {
  return execFileSync(executable, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Read-only GET of the active Claude Code login; returns only the access token. */
export function readActiveClaudeAccess(opts: {
  runner?: SecurityRunner;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
} = {}): CswapActiveAccess {
  const runner = opts.runner ?? defaultRunner;
  let raw: string;
  try {
    raw = String(runner(SECURITY_BIN, activeCcSecurityArgs(activeKeychainAccount(opts.env))));
  } catch {
    throw new Error(CONSUME_ERRORS.unreadable);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/\n$/, ""));
  } catch {
    throw new Error(CONSUME_ERRORS.unreadable);
  }
  const oauth = asRecord(asRecord(parsed)?.claudeAiOauth);
  const access = oauth?.accessToken;
  const expiresAt = oauth?.expiresAt;
  if (typeof access !== "string" || access.length === 0) {
    throw new Error(CONSUME_ERRORS.unreadable);
  }
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    throw new Error(CONSUME_ERRORS.unreadable);
  }
  if (expiresAt < (opts.nowMs ?? Date.now())) {
    throw new Error(CONSUME_ERRORS.expired);
  }
  return { access, fingerprint: fingerprintAccess(access) };
}

function isFreshProviderReading(reading: ConsumeQuotaReading, nowMs: number): boolean {
  if (reading.confidence !== "authoritative") return false;
  if (reading.source !== "provider-poll" && reading.source !== "provider-headers") return false;
  if (typeof reading.usedPct !== "number" || !Number.isFinite(reading.usedPct) || reading.usedPct < 0) {
    return false;
  }
  if (!Number.isFinite(reading.fetchedAt) || reading.fetchedAt > nowMs) return false;
  return nowMs - reading.fetchedAt <= CONSUME_QUOTA_MAX_AGE_MS;
}

/**
 * Missing, stale, cached, imported, or otherwise non-authoritative rows are
 * `unknown` (allow). A fresh provider percentage below 100 is `fresh` (allow).
 * Any fresh provider percentage at or above 100 is `exhausted` (refuse).
 */
export function classifyConsumeQuota(
  readings: readonly ConsumeQuotaReading[] | null | undefined,
  nowMs = Date.now(),
): ConsumeQuotaVerdict {
  if (!readings || readings.length === 0) return "unknown";
  let fresh = false;
  for (const reading of readings) {
    if (!isFreshProviderReading(reading, nowMs)) continue;
    if (reading.usedPct !== null && reading.usedPct >= 100) return "exhausted";
    fresh = true;
  }
  return fresh ? "fresh" : "unknown";
}

function quotaReading(row: Record<string, unknown>): ConsumeQuotaReading | null {
  const source = row.source;
  const confidence = row.confidence;
  const fetchedAt = row.fetchedAt;
  if (typeof source !== "string" || typeof confidence !== "string") return null;
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return null;
  const usedPct = row.usedPct;
  return {
    usedPct: typeof usedPct === "number" && Number.isFinite(usedPct) ? usedPct : null,
    source,
    confidence,
    fetchedAt,
  };
}

function readingsForAccount(db: DatabaseSync, accountId: string): ConsumeQuotaReading[] {
  const rows = db.prepare(
    `SELECT used_pct AS usedPct, fetched_at AS fetchedAt, source, confidence
     FROM snapshots WHERE account_id = ?`,
  ).all(accountId) as Array<Record<string, unknown>>;
  const readings: ConsumeQuotaReading[] = [];
  for (const row of rows) {
    const reading = quotaReading(row);
    if (reading) readings.push(reading);
  }
  return readings;
}

/**
 * Read-only snapshots attributable to the login Pi is about to serve: the
 * synthetic `cswap-active` row, and the account named by anthropic `active_login`
 * when QLB has recorded one. Any other slot is ignored. A missing database,
 * schema, or row is an empty list (`unknown`), never an error.
 */
export function readConsumeQuotaReadings(dbPath: string): ConsumeQuotaReading[] {
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    let readings: ConsumeQuotaReading[] = [];
    try {
      readings = readingsForAccount(db, CSWAP_ACTIVE_ID);
    } catch {
      readings = [];
    }
    try {
      const active = db.prepare(
        `SELECT account_id AS accountId FROM active_login
         WHERE provider = 'anthropic' AND account_id IS NOT NULL`,
      ).get() as { accountId?: unknown } | undefined;
      const accountId = active?.accountId;
      if (typeof accountId === "string" && accountId.length > 0 && accountId !== CSWAP_ACTIVE_ID) {
        readings = readings.concat(readingsForAccount(db, accountId));
      }
    } catch {
      // No active-login table is not a quota signal.
    }
    return readings;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // already unusable
    }
  }
}

/**
 * Where `qlb consume enable` writes its marker: beside the QLB database, resolved
 * exactly as src/config.ts resolveConfig does from the environment and config
 * file (QLB_DB_PATH, then config.json `dbPath`, then ~/.qlb/qlb.db). Pi cannot
 * see per-invocation CLI flags; test/qlb-pi-consume.test.ts pins the parity.
 */
export function qlbDbPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const expand = (value: string): string => {
    if (value === "~") return home;
    if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
    return isAbsolute(value) ? value : resolve(value);
  };
  const defaultDb = join(home, ".qlb", "qlb.db");
  const configPath = expand(env.QLB_CONFIG_PATH ?? join(home, ".qlb", "config.json"));
  let fileDb: unknown;
  if (existsSync(configPath)) {
    try {
      fileDb = asRecord(JSON.parse(readFileSync(configPath, "utf8")))?.dbPath;
    } catch {
      fileDb = undefined; // the CLI ignores an invalid config file too
    }
  }
  const raw = env.QLB_DB_PATH ?? fileDb ?? defaultDb;
  return typeof raw === "string" && raw.length > 0 ? expand(raw) : defaultDb;
}

/** Marker beside the QLB database (see qlbDbPath). */
export function consumeMarkerPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(dirname(qlbDbPath(env, home)), "consume-anthropic.json");
}

export type OwnerFileState = "absent" | "valid" | "malformed";
export type ConsumeJournal = "CONSUMED" | "NATIVE" | "unknown";
export type PiMode = "inert" | "owned" | "consume" | "conflict";

export interface PiOwnerProvider {
  mode: "qlb";
  since: number;
}

/**
 * v1 was a single Anthropic owner document. v2 scopes ownership to named
 * providers so an unmigrated Pi provider always remains untouched.
 */
export type PiOwnerFile =
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "v1" }
  | { kind: "v2"; providers: Partial<Record<PiProvider, PiOwnerProvider>> };

function parsePiOwnerRecord(value: unknown): PiOwnerFile {
  const record = asRecord(value);
  if (!record) return { kind: "malformed" };
  if (!("providers" in record)) return { kind: "v1" };
  const rawProviders = asRecord(record.providers);
  if (!rawProviders) return { kind: "malformed" };
  const providers: Partial<Record<PiProvider, PiOwnerProvider>> = {};
  for (const [name, entry] of Object.entries(rawProviders)) {
    if (!isPiProvider(name)) return { kind: "malformed" };
    const config = asRecord(entry);
    if (
      !config ||
      config.mode !== "qlb" ||
      typeof config.since !== "number" ||
      !Number.isFinite(config.since) ||
      config.since < 0
    ) {
      return { kind: "malformed" };
    }
    providers[name] = { mode: "qlb", since: config.since };
  }
  return { kind: "v2", providers };
}

/** Parse a v1/v2 owner document without exposing its raw contents to callers. */
export function parsePiOwnerFile(text: string): PiOwnerFile {
  try {
    return parsePiOwnerRecord(JSON.parse(text));
  } catch {
    return { kind: "malformed" };
  }
}

/** Read an owner document; ENOENT is the sole non-error absence state. */
export function readPiOwnerFile(path: string): PiOwnerFile {
  try {
    return parsePiOwnerFile(readFileSync(path, "utf8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "malformed" };
  }
}

/** Return the ownership state for exactly one provider. */
export function ownerStateForProvider(owner: PiOwnerFile, provider: PiProvider): OwnerFileState {
  if (owner.kind === "absent") return "absent";
  if (owner.kind === "malformed") return "malformed";
  if (owner.kind === "v1") return provider === "anthropic" ? "valid" : "absent";
  return owner.providers[provider] ? "valid" : "absent";
}

/** Legacy Anthropic helper retained for the existing consume path. */
export function readOwnerFileState(path: string): OwnerFileState {
  return ownerStateForProvider(readPiOwnerFile(path), "anthropic");
}

/** Parse `qlb consume status --provider anthropic --json`. Anything unexpected is `unknown`. */
export function parseConsumeStatus(code: number, stdout: string): ConsumeJournal {
  if (code !== 0) return "unknown";
  try {
    const state = asRecord(JSON.parse(stdout))?.state;
    if (state === "CONSUMED") return "CONSUMED";
    if (state === "NATIVE") return "NATIVE";
  } catch {
    // fall through
  }
  return "unknown";
}

export interface PiModeInput {
  rehearsal: string | undefined;
  owner: OwnerFileState;
  /** Only Anthropic's legacy cswap consume mode needs this journal. */
  journal?: ConsumeJournal;
  /** The consume marker (consumeMarkerPath) exists — written by `qlb consume enable`. */
  marker?: boolean;
}

/**
 * Choose how qlb-pi registers Anthropic at load. Fail-closed rules:
 * - QLB_PI_REHEARSAL=0 always inert (rollback verification).
 * - Any claim of QLB ownership (owner file, even malformed, or Anthropic rehearsal=1)
 *   is `owned` only when the consume journal is provably NATIVE; CONSUMED or an
 *   unreadable journal alongside ownership is `conflict`.
 * - No ownership claim: CONSUMED → `consume`; the consume marker present with
 *   any other journal (unreadable, or NATIVE mid-enable/disable) → `conflict`
 *   (never hand Anthropic back to a pool that refreshes its own copies);
 *   otherwise inert (nothing taken over).
 */
export function decidePiMode(input: PiModeInput): PiMode;
export function decidePiMode(provider: PiProvider, input: PiModeInput): PiMode;
export function decidePiMode(
  providerOrInput: PiProvider | PiModeInput,
  maybeInput?: PiModeInput,
): PiMode {
  // The one-argument form preserves the original Anthropic consume boundary.
  const provider = typeof providerOrInput === "string" ? providerOrInput : "anthropic";
  const input = typeof providerOrInput === "string" ? maybeInput! : providerOrInput;
  if (input.rehearsal === "0") return "inert";
  if (input.owner === "malformed") return "conflict";
  // Rehearsal is Anthropic-only until later provider slices opt in.
  const claimsOwnership = input.owner === "valid" || (provider === "anthropic" && input.rehearsal === "1");

  // v2 providers have no cswap consume fallback. A provider omitted from the
  // owner document must leave Pi's own login completely untouched.
  if (provider !== "anthropic") return claimsOwnership ? "owned" : "inert";

  const journal = input.journal ?? "unknown";
  if (claimsOwnership) return journal === "NATIVE" ? "owned" : "conflict";
  if (journal === "CONSUMED") return "consume";
  return input.marker ? "conflict" : "inert";
}

/**
 * Startup fast path for machines where QLB was never used: with no rehearsal, no
 * owner file, no consume marker AND no QLB database, the journal cannot be CONSUMED
 * (that state lives in the database), so the `qlb consume status` spawn is skipped.
 * Whenever the database exists the journal is always consulted, so a missing marker
 * can never hide a CONSUMED journal.
 */
export function canSkipJournal(input: Omit<PiModeInput, "journal"> & { dbExists: boolean }): boolean {
  return input.rehearsal !== "0" && input.rehearsal !== "1" && input.owner === "absent"
    && !input.marker && !input.dbExists;
}

/**
 * User-facing reason for Anthropic's `conflict` decision. Other providers reach
 * `conflict` only through a malformed owner file and report it with their own
 * provider-named text.
 */
export function conflictMessage(input: PiModeInput): string {
  if (input.owner === "malformed") return CONSUME_ERRORS.conflict; // the owner file is the problem
  if ((input.journal ?? "unknown") === "unknown") return CONSUME_ERRORS.stateUnknown;
  const claimsOwnership = input.rehearsal === "1" || input.owner !== "absent";
  return claimsOwnership ? CONSUME_ERRORS.conflict : CONSUME_ERRORS.stateInconsistent;
}

/**
 * Adapter for streamWithAuthRetry: at most two reads per request. The first
 * stream uses read #1; a 401 triggers exactly one reread, and the retry sends
 * exactly that reread value — only if its fingerprint changed.
 */
export function consumeAccessSource(read: () => CswapActiveAccess): {
  readAccess: () => string;
  resync: () => Promise<{ resynced: boolean; reason: string }>;
  sent: () => string[];
} {
  let current: CswapActiveAccess | undefined;
  const sent: string[] = [];
  return {
    readAccess: () => {
      current ??= read();
      sent.push(current.access);
      return current.access;
    },
    resync: async () => {
      let next: CswapActiveAccess;
      try {
        next = read();
      } catch {
        return { resynced: false, reason: "cswap-active reread failed" };
      }
      if (current && next.fingerprint === current.fingerprint) {
        return { resynced: false, reason: "cswap-active access fingerprint unchanged" };
      }
      current = next;
      return { resynced: true, reason: "cswap-active access fingerprint changed" };
    },
    sent: () => [...sent],
  };
}
