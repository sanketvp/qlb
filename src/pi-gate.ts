import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { ParentCheckTimeout, tokenCallAllowed } from './token-guard';
import { pinRefusalOf } from './credential-pin';
import { resolveCswapCheck } from './cc-resync';
import type { CswapProcess } from './cswap-processes';
import { errno } from './fsutil';
import { loadGate } from './gate';
import { assertAdmittedInConnection } from './lifecycle';
import { genericAuthJsonKey } from './migration';
import { replacedPiAuthDir } from './pi-auth-backup';
import { defaultPiMigratePaths } from './pi-migrate';
import { classifyPiPlaceholder, piOwnershipSettled, readPiAuthState, type PiPlaceholderFacts, type PiPlaceholderVerdict } from './pi-placeholder';
import {
  isPiQlbOwnerEntry,
  PI_GATE_PROVIDERS,
  type PiGateProvider,
  validatePiOwnerDocument as validateOwnerDocument,
} from './pi-owner-document';
import { openStore, openStoreConnection, type Store } from './store';
import { recordRelogin } from './relogin';

export { PI_GATE_PROVIDERS, type PiGateProvider } from './pi-owner-document';

export interface GateCredential {
  token: string;
  accountId: string;
  chatgptAccountId?: string;
  expiresAt?: number;
  source: string;
}

/** Durable transition callbacks supplied by each production refresh entry point. */
export interface GateRefreshContext {
  onLineage: (row: { provider: 'xai' | 'kimi-coding'; fromFp: string; toFp: string }) => void;
  onDead: (provider: 'xai' | 'kimi-coding') => void;
}

/** Shared, value-free context for gate modules that need configured paths. */
export interface GateContext {
  dbPath: string;
  env: NodeJS.ProcessEnv;
  piAgentDir?: string;
  /** Access-token fingerprint rejected by Pi's immediately preceding request. */
  retryAfter401Fp?: string;
  /** Bounded smoke: never refresh or retry. */
  noRefresh?: boolean;
  autoLog: (line: string) => void;
}

/** Provider slices own identity resolution and any synchronous refresh. */
export interface ProviderGate {
  context?: (context: GateContext) => void | Promise<void>;
  prerequisites?: () => void | Promise<void>;
  read(): GateCredential | Promise<GateCredential>;
  /** Optional in-process refresh. P13 waits for single-consume's winner here. */
  refresh?: (current?: GateCredential, context?: GateRefreshContext) => GateCredential | Promise<GateCredential>;
}

/** A stable, value-free failure cause surfaced by a provider gate module. */
export class GateFailure extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'GateFailure';
  }
}

/** A lifecycle refusal; never downgraded to an evidence gap. */
export class GateAdmissionRefused extends GateFailure {
  constructor(code: string) {
    super(code);
    this.name = 'GateAdmissionRefused';
  }
}

/** A safety refusal at the gate boundary; its exit status is always 3. */
export class GateRefused extends GateFailure {
  constructor(code: string) {
    super(code);
    this.name = 'GateRefused';
  }
}

export interface PiGateDeps {
  dbPath: string;
  env: NodeJS.ProcessEnv;
  deliver(value: string): void;
  /** Registers a bare credential before the JSON envelope reaches stdout. */
  registerSecret?(value: string): void;
  stderr?(message: string): void;
  guard?: (env: NodeJS.ProcessEnv) => boolean;
  /** Test seam; command dispatch performs production lifecycle admission. */
  admitted?: () => { ok: boolean; code?: string };
  provider?: ProviderGate;
  /** Test seam for module discovery; defaults to `loadGate`. */
  loadGate?: (provider: PiGateProvider) => unknown;
  prerequisites?: (provider: PiGateProvider, db: DatabaseSync) => void | Promise<void>;
  open?: (dbPath: string) => DatabaseSync;
  sqlTrace?: (sql: string) => void;
  evidenceGap?: (provider: PiGateProvider, error: unknown) => void;
  /** Injectable clock for the ≤60 s single-account gate boundary. */
  now?: () => number;
  /** Production defaults to a Store opened for this gate DB; tests may inject one. */
  store?: Pick<Store, 'recordLineage' | 'recordRelogin'>;
  /** Command dispatch supplies the configured Pi agent directory. */
  piAgentDir?: string;
  qlbHome?: string;
  /** Non-secret access fingerprint supplied by `gate --retry-after-401`. */
  retryAfter401Fp?: string;
  /** Bounded Anthropic smoke. Refuses refresh, unknown expiry, and 401 retry. */
  noRefresh?: boolean;
  /** Injectable S24 result for hermetic tests. */
  cswapProcesses?: () => CswapProcess[];
  /** Test seam for the process listing used when no S24 result is injected. */
  listCswap?: () => CswapProcess[];
}

function isProvider(value: string): value is PiGateProvider {
  return (PI_GATE_PROVIDERS as readonly string[]).includes(value);
}

function fingerprint(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function parsedObject(path: string, code: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
    return value as Record<string, unknown>;
  } catch {
    throw new Error(code);
  }
}

type OwnerFormat = 'v1' | 'v2';

/** Converts the extension's dependency-free schema refusal to a gate failure. */
export function validatePiOwnerDocument(document: unknown): Record<string, unknown> {
  try {
    return validateOwnerDocument(document);
  } catch {
    throw new GateFailure('owner-file-malformed');
  }
}

function legacyOwnerEntry(owner: Record<string, unknown>, provider: PiGateProvider): boolean {
  if (owner.owner !== 'qlb' || !Array.isArray(owner.accounts)) return false;
  return owner.accounts.some((account) => !!account && typeof account === 'object' && !Array.isArray(account)
    && (account as Record<string, unknown>).provider === provider);
}

/** Returns every writer format in this file that claims this provider. */
function ownerFormatsIn(path: string, provider: PiGateProvider): OwnerFormat[] {
  let owner: Record<string, unknown>;
  try {
    owner = validatePiOwnerDocument(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (errno(error) === 'ENOENT') return [];
    throw new GateFailure('owner-file-malformed');
  }
  const formats: OwnerFormat[] = [];
  if ('providers' in owner && isPiQlbOwnerEntry((owner.providers as Record<string, unknown>)[provider])) {
    formats.push('v2');
  }
  if (('owner' in owner || 'accounts' in owner) && legacyOwnerEntry(owner, provider)) formats.push('v1');
  return formats;
}

function piOwnerFormats(agentDir: string, provider: PiGateProvider): OwnerFormat[] {
  return ['qlb-owner.json', `qlb-owner-${provider}.json`]
    .flatMap((name) => ownerFormatsIn(join(agentDir, name), provider));
}

function piGateAuthKey(db: DatabaseSync, provider: PiGateProvider): string {
  let detailJson: string | undefined;
  try {
    const row = db.prepare('SELECT detail_json FROM migrations WHERE store = ?').get(`pi-${provider}`) as { detail_json?: unknown } | undefined;
    detailJson = typeof row?.detail_json === 'string' ? row.detail_json : undefined;
  } catch (error) {
    if (!/no such table/.test((error as Error).message)) throw error;
  }
  return genericAuthJsonKey(provider, detailJson);
}

function ownerClaim(agentDir: string, provider: PiGateProvider): PiPlaceholderFacts['owner'] {
  let formats: OwnerFormat[];
  try { formats = piOwnerFormats(agentDir, provider); } catch { return 'malformed'; }
  if (formats.includes('v1')) return 'v1';
  return formats.includes('v2') ? 'v2' : 'none';
}

export interface PiPlaceholderReading {
  owner: PiPlaceholderFacts['owner'];
  verdict: PiPlaceholderVerdict;
  key: string;
  auth: Record<string, unknown>;
  bytes: Buffer;
}

export function readPiPlaceholder(
  db: DatabaseSync, provider: PiGateProvider, agentDir: string, home: string, authPath = join(agentDir, 'auth.json'),
): PiPlaceholderReading {
  const key = piGateAuthKey(db, provider);
  const { fault, auth, bytes } = readPiAuthState(authPath, key, replacedPiAuthDir(home));
  const owner = ownerClaim(agentDir, provider);
  const settled = piOwnershipSettled(db, provider, defaultPiMigratePaths(home).journalPath);
  return { owner, verdict: classifyPiPlaceholder({ owner, settled, fault }), key, auth, bytes };
}

function holdsShadowLogin(authPath: string, provider: PiGateProvider): boolean {
  const entry = parsedObject(authPath, 'shadow-login-missing')[provider];
  return !!entry && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as Record<string, unknown>).access === 'string'
    && typeof (entry as Record<string, unknown>).refresh === 'string';
}

function defaultPrerequisites(
  provider: PiGateProvider, db: DatabaseSync, { dbPath, qlbHome = join(dirname(dbPath), '..'), piAgentDir }: PiGateDeps,
): void {
  const agentDir = piAgentDir ?? join(qlbHome, '.pi', 'agent');
  const formats = piOwnerFormats(agentDir, provider);
  const state = db.prepare('SELECT value FROM config WHERE key = ?').get(`pi.${provider}.state`) as { value?: unknown } | undefined;
  if (formats.length === 0) {
    if (state?.value === 'not-applicable') throw new GateFailure('provider-not-applicable');
    throw new GateFailure('owner-entry-missing');
  }

  if (provider === 'anthropic' && existsSync(join(agentDir, 'extensions', 'anthropic-pool'))) {
    throw new GateFailure('anthropic-pool-present');
  }
  // Migration's v1 Anthropic writer owns the pool only; it has no auth.json
  // entry to replace. Static-key OpenRouter has no auth.json entry either.
  if (provider === 'openrouter' || (provider === 'anthropic' && formats.includes('v1'))) return;

  if (!formats.includes('v1')) {
    const { verdict } = readPiPlaceholder(db, provider, agentDir, qlbHome);
    if (verdict.kind !== 'present') throw new GateFailure(verdict.code);
    return;
  }
  const authPath = join(agentDir, 'auth.json');
  if (formats.includes('v2') && readPiAuthState(authPath, piGateAuthKey(db, provider), replacedPiAuthDir(qlbHome)).fault === null) return;
  if (!holdsShadowLogin(authPath, provider)) throw new GateFailure('shadow-login-missing');
}

const SAFE_FAILURE_CODES = new Set([
  'owner-entry-missing', 'owner-file-malformed', 'shadow-login-missing', 'anthropic-pool-present',
  'provider-not-applicable', 'missing-provider-gate', 'credential-unavailable',
]);

function failureCode(error: unknown): string {
  if (error instanceof GateFailure && /^[a-z][a-z0-9-]*$/.test(error.code)) return error.code;
  const value = error instanceof Error ? error.message : '';
  return SAFE_FAILURE_CODES.has(value) || /^phase=(?:pre-cutover|undoing|rolled-back|aborted)$/.test(value)
    ? value
    : 'credential-unavailable';
}

function isLifecycleRefusal(code: string): boolean {
  return code === 'undo-in-progress' || code === 'cutover-begin-in-progress'
    || /^phase=(?:pre-cutover|undoing|rolled-back|aborted)$/.test(code);
}

function loadedProvider(provider: PiGateProvider, load: (provider: PiGateProvider) => unknown = loadGate): ProviderGate {
  let loaded: unknown;
  try {
    loaded = load(provider);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'MODULE_NOT_FOUND') {
      throw new GateFailure('missing-provider-gate');
    }
    throw error;
  }
  const gate = (loaded && typeof loaded === 'object' && 'default' in loaded ? loaded.default : loaded) as Partial<ProviderGate>;
  if (!gate || typeof gate.read !== 'function') throw new GateFailure('missing-provider-gate');
  return gate as ProviderGate;
}

function assertGateAdmitted(db: DatabaseSync): void {
  let admission;
  try {
    admission = assertAdmittedInConnection(db, 'gate');
  } catch {
    throw new GateAdmissionRefused('lifecycle-unreadable');
  }
  if (!admission.ok) throw new GateAdmissionRefused(admission.code ?? 'lifecycle-refused');
}

/**
 * Admission check, evidence write and delivery all happen under one write
 * lock, so no lifecycle transition can commit between the check and delivery.
 */
function recordEvidenceAndDeliver(
  db: DatabaseSync, provider: PiGateProvider, credential: GateCredential, deliver: () => void, trace?: (sql: string) => void,
): void {
  trace?.('BEGIN IMMEDIATE');
  db.exec('BEGIN IMMEDIATE');
  try {
    assertGateAdmitted(db);
    const now = String(Date.now());
    const write = db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    write.run(`pi.${provider}.lastServedFingerprint`, fingerprint(credential.token));
    write.run(`pi.${provider}.lastServedAt`, now);
    if (provider === 'anthropic') {
      write.run('pi.anthropic.lastServedBy', 'qlb-pi');
      write.run('pi.anthropic.lastServedAccountId', credential.accountId);
    }
    deliver();
    trace?.('COMMIT');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve evidence failure */ }
    throw error;
  }
}

/** Value-free persistent record for evidence writes that exhausted busy_timeout. */
export function appendEvidenceGap(dbPath: string, provider: PiGateProvider): void {
  try {
    const directory = dirname(dbPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(join(directory, 'auto.log'), `pi:evidence-gap provider=${provider} at=${Date.now()}\n`, { mode: 0o600 });
  } catch {
    // The credential still must not be withheld merely because its audit sink is unavailable.
  }
}

/** Best-effort, value-free diagnostic sink for provider context hooks. */
function appendGateAutoLog(dbPath: string, line: string): void {
  try {
    const directory = dirname(dbPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(join(directory, 'auto.log'), `${line}\n`, { mode: 0o600 });
  } catch {
    // Diagnostics must not interrupt credential handling.
  }
}

/** S30/S54 gate boundary. Credential resolution is deliberately outside the evidence transaction. */
export async function runPiGate(providerName: string, deps: PiGateDeps): Promise<number> {
  // Empty stderr becomes "(unknown)" in qlb-pi. These refusals are fixed and value-free:
  // never echo the provider argument, env, parent command, or paths.
  if (!isProvider(providerName)) {
    deps.stderr?.('unknown-provider');
    return 3;
  }
  let allowed: boolean;
  try {
    allowed = (deps.guard ?? tokenCallAllowed)(deps.env);
  } catch (error) {
    if (!(error instanceof ParentCheckTimeout)) throw error;
    deps.stderr?.('token-call-ps-timeout');
    return 3;
  }
  if (!allowed) {
    deps.stderr?.('token-call-refused');
    return 3;
  }

  let db: DatabaseSync;
  try {
    db = (deps.open ?? ((path) => openStoreConnection(path)))(deps.dbPath);
  } catch {
    deps.stderr?.('store-open-failed');
    return 1;
  }
  try {
    // runExecutingCommand has already admitted production calls. Keeping this
    // seam preserves direct-core tests without opening another Store.
    const admission = (deps.admitted ?? (() => ({ ok: true })))();
    if (!admission.ok) {
      deps.stderr?.(admission.code ?? 'lifecycle-refused');
      return 3;
    }

    try {
      if (resolveCswapCheck(deps.cswapProcesses, deps.env, deps.listCswap)().length > 0) {
        throw new GateRefused('cswap-process-alive');
      }
    } catch (error) {
      if (error instanceof GateRefused) throw error;
      throw new GateRefused('cswap-process-check-failed');
    }

    const gate = deps.provider ?? loadedProvider(providerName, deps.loadGate);
    await (deps.prerequisites ?? ((name, connection) => defaultPrerequisites(name, connection, deps)))(providerName, db);
    await gate.context?.({
      dbPath: deps.dbPath,
      env: deps.env,
      ...(deps.piAgentDir === undefined ? {} : { piAgentDir: deps.piAgentDir }),
      ...(deps.retryAfter401Fp === undefined ? {} : { retryAfter401Fp: deps.retryAfter401Fp }),
      ...(deps.noRefresh ? { noRefresh: true } : {}),
      autoLog: (line) => appendGateAutoLog(deps.dbPath, line),
    });
    await gate.prerequisites?.();
    let credential = await gate.read();
    // §4.5: Pi never receives a single-account token with ≤60 seconds left.
    // The provider refresh waits for the consume-lock winner, then re-reads it.
    // An unknown expiry is immediately due (D-B55), as in single-consume.
    if (gate.refresh && credential && (credential.expiresAt === undefined || credential.expiresAt - (deps.now ?? Date.now)() <= 60_000)) {
      const needsAudit = providerName === 'xai' || providerName === 'kimi-coding';
      const ownedStore = needsAudit && !deps.store ? openStore(deps.dbPath) : undefined;
      const store = deps.store ?? ownedStore;
      try {
        credential = await gate.refresh(credential, store ? {
          onLineage: (row) => store.recordLineage({
            provider: row.provider, accountId: 'default', fromFp: row.fromFp, toFp: row.toFp,
            cause: 'post', by: 'qlb-gate', evidence: 'post',
          }),
          onDead: (provider) => recordRelogin(store, { ts: (deps.now ?? Date.now)(), provider, accountId: 'default', kind: 'dead' }),
        } : undefined);
      } finally {
        ownedStore?.close();
      }
      // Never hand Pi a just-refreshed token that cannot survive the gate horizon.
      if (!credential || credential.expiresAt === undefined || credential.expiresAt - (deps.now ?? Date.now)() <= 60_000) {
        throw new GateFailure('credential-unavailable');
      }
    }
    if (!credential || typeof credential.token !== 'string' || !credential.token ||
        typeof credential.accountId !== 'string' || !credential.accountId ||
        typeof credential.source !== 'string' || !credential.source) {
      deps.stderr?.('credential-unavailable');
      return 1;
    }
    // This is the complete S30-authorized output shape. Provider modules may
    // retain grants or refresh metadata internally, but none crosses stdout.
    const delivered: GateCredential = {
      token: credential.token,
      accountId: credential.accountId,
      source: credential.source,
    };
    if (typeof credential.chatgptAccountId === 'string') delivered.chatgptAccountId = credential.chatgptAccountId;
    if (typeof credential.expiresAt === 'number' && Number.isFinite(credential.expiresAt)) delivered.expiresAt = credential.expiresAt;

    // The complete response shares the only unredacted channel. No ordinary
    // stdout/error path receives credential material.
    let sent = false;
    const deliverOnce = (): void => {
      if (sent) return;
      deps.registerSecret?.(delivered.token);
      deps.deliver(JSON.stringify(delivered));
      sent = true;
    };
    try {
      recordEvidenceAndDeliver(db, providerName, delivered, deliverOnce, deps.sqlTrace);
    } catch (error) {
      if (error instanceof GateAdmissionRefused) throw error;
      // Evidence is fail-open (S54); admission is not. Without the write lock,
      // re-check the phase with a plain read (WAL) before delivering.
      if (!sent) assertGateAdmitted(db);
      (deps.evidenceGap ?? ((name) => appendEvidenceGap(deps.dbPath, name)))(providerName, error);
      deps.stderr?.(`qlb gate ${providerName}: pi:evidence-gap`);
      deliverOnce();
    }
    return 0;
  } catch (error) {
    const refusal = pinRefusalOf(error);
    if (refusal !== null) {
      deps.stderr?.(refusal.code);
      return 3;
    }
    const code = failureCode(error);
    deps.stderr?.(code);
    return error instanceof GateAdmissionRefused || error instanceof GateRefused || code === 'missing-provider-gate' || isLifecycleRefusal(code) ? 3 : 1;
  } finally {
    db.close();
  }
}
