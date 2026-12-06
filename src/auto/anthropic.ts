// Scheduled Claude usage collection for the automatic-switch loop.

import {
  expiredClaudeLogin,
  extractAccessToken,
  isOAuthTokenExpired,
  parseCredentialBlob,
  parseUsageResponse,
  type ParsedUsageResponse,
} from '../anthropic-oauth';
import { isWipedOauthBlob } from '../cc-classify';
import { CLAUDE_LOGIN_EXPIRED_KEY, recordedExpiredClaudeLogins, type ExpiredClaudeLogin } from '../claude-login-expiry';
import { consumeClaudeSlotOrStash, type ConsumeGateDeps, type StashAdoption } from '../cc-consume';
import {
  cacheProfileVerdict,
  credentialLineage,
  fetchActiveUsage,
  resyncHook,
  type FetchActiveUsageDeps,
  type ResyncRotatedBackupDeps,
} from '../cc-resync';
import { looksLikeApiKey, readLiveClaudeCredentials } from '../cc-credentials';
import { withClaudeCredentialLocks } from '../cc-locks';
import { claudePaths } from '../cc-paths';
import { isCredentialNotFound } from '../credential-backends';
import { ClaudeSlots, claudeKeychainAhead, claudeSpendHold, type ConfigRow } from '../cc-slots';
import { decideAutoswitch, RECOVERY_HORIZON_MS, type AutoswitchAccount, type AutoswitchDecision, type AutoswitchInput } from '../autoswitch';
import { switchClaude, targetOauthAccount, type ClaudeSwitchDeps, type ClaudeSwitchResult } from '../cc-switch';
import { admitBreakerRowsWrite } from '../lifecycle';
import { dueCandidate, planAfterFetch, RECENT_429_WINDOW_S, type Usage } from '../poll-policy';
import { redactSecrets } from '../redact';
import { Store, type UsagePollRow } from '../store';
import { failedProviderAttemptAfterReadings, isProviderAuthoritativeReading } from '../routing-authority';
import type { BucketReading } from '../types';

const PROVIDER = 'anthropic';

export interface AnthropicPollDeps {
  store: Store;
  slots: ClaudeSlots;
  /** Epoch seconds, matching `usage_polls` and poll-policy. */
  now: () => number;
  /** Kept injectable because jitter must be deterministic in collector tests. */
  rng?: () => number;
  /** Scoped model names passed from the production live binding's configured scope. */
  models?: readonly string[];
  fetchActiveDeps: Omit<FetchActiveUsageDeps, 'slots' | 'store' | 'getUsage' | 'afterAcceptedUsage'>;
  /** The active-fetch memo is deliberately shared with this resync hook. */
  resyncDeps: Omit<ResyncRotatedBackupDeps, 'slots' | 'store' | 'verdicts'>;
  consumeDeps: Omit<ConsumeGateDeps, 'slots' | 'now'>;
  getUsage: FetchActiveUsageDeps['getUsage'];
  /** Fault-only active poll: records a synthetic 500 without reading credentials or using network. */
  injectUsage5xx?: boolean;
}

function statusFor(record: { error?: string; sentinel?: string }): string {
  return redactSecrets(record.error ?? record.sentinel ?? 'usage-unknown', []);
}

function readUsage(readings: Record<string, BucketReading>): Usage | null {
  const usage: Record<string, unknown> = {};
  const scoped: Array<Record<string, unknown>> = [];
  for (const [label, reading] of Object.entries(readings)) {
    if (typeof reading.usedPct !== 'number') continue;
    const resetsAt = typeof reading.resetAt === 'number' ? new Date(reading.resetAt).toISOString() : undefined;
    if (label === '5h') usage.five_hour = { pct: reading.usedPct, ...(resetsAt ? { resets_at: resetsAt } : {}) };
    else if (label === '7d') usage.seven_day = { pct: reading.usedPct, ...(resetsAt ? { resets_at: resetsAt } : {}) };
    else if (label.startsWith('7d:')) scoped.push({ name: label.slice(3), pct: reading.usedPct, ...(resetsAt ? { resets_at: resetsAt } : {}) });
  }
  if (scoped.length > 0) usage.scoped = scoped;
  return Object.keys(usage).length > 0 ? usage : null;
}

function parsedUsage(parsed: ParsedUsageResponse): Usage {
  const usage: Record<string, unknown> = {};
  const scoped: Array<Record<string, unknown>> = [];
  for (const [label, bucket] of Object.entries(parsed.buckets)) {
    const value = { pct: bucket.usedPct, ...(bucket.resetsAt ? { resets_at: bucket.resetsAt } : {}) };
    if (label === '5h') usage.five_hour = value;
    else if (label === '7d') usage.seven_day = value;
    else if (label.startsWith('7d:')) scoped.push({ name: label.slice(3), ...value });
  }
  if (scoped.length > 0) usage.scoped = scoped;
  return usage;
}

function readingsFrom(parsed: ParsedUsageResponse, nowS: number): Record<string, BucketReading> {
  const fetchedAt = nowS * 1000;
  return Object.fromEntries(Object.entries(parsed.buckets).map(([label, bucket]) => {
    const resetAt = bucket.resetsAt === undefined ? undefined : Date.parse(bucket.resetsAt);
    return [label, {
      usedPct: bucket.usedPct,
      ...(Number.isFinite(resetAt) ? { resetAt } : {}),
      fetchedAt,
      source: 'provider-poll' as const,
      confidence: 'authoritative' as const,
    }];
  }));
}

function due(accountId: string, polls: Record<string, UsagePollRow>, nowS: number): boolean {
  return dueCandidate([accountId], polls, nowS) === accountId;
}

function recent429(row: UsagePollRow | undefined, nowS: number): boolean {
  return row?.last429At !== null && row?.last429At !== undefined && nowS - row.last429At <= RECENT_429_WINDOW_S;
}

function isAutoAuthoritativeReading(reading: BucketReading | undefined, nowMs: number): boolean {
  if (reading === undefined || !isProviderAuthoritativeReading(reading, nowMs)) return false;
  return reading.resetAt === undefined || reading.resetAt > nowMs;
}

function autoBucketIncludes(models: readonly string[]): (label: string) => boolean {
  const configuredModels = new Set(models.map((model) => model.toLowerCase()));
  const scopedEnabled = configuredModels.size > 0;
  const allScoped = configuredModels.has('all');
  return (label) => !label.startsWith('7d:')
    || (scopedEnabled && (allScoped || configuredModels.has(label.slice(3).toLowerCase())));
}

function isTransientUsageFailure(status: string | null | undefined): boolean {
  return status === 'http-429' || status === 'usage-fetch-failed' || status === 'usage-unreadable'
    || status === 'usage-unknown' || /^http-5\d\d$/u.test(status ?? '');
}

function slotReadFailure(error: unknown): 'slot-removed' | 'slot-unreadable' {
  return isCredentialNotFound(error) ? 'slot-removed' : 'slot-unreadable';
}

function isHardUsageFailure(status: string | null | undefined): boolean {
  return status === 'foreign-credential' || status === 'live-unattributed' || status === 'no-credentials'
    || status === 'keychain-unavailable' || status === 'slot-unreadable' || status === 'slot-removed' || status === 'relogin-needed' || status === 'login-expired'
    || status === 'consume-held' || status === 'refresh-held'
    || status === 'http-401' || status === 'http-403';
}

function latestProviderReadingAt(readings: Record<string, BucketReading>, include: (label: string) => boolean): number | undefined {
  const values = Object.entries(readings).flatMap(([label, reading]) => include(label)
    && reading.confidence === 'authoritative' && (reading.source === 'provider-poll' || reading.source === 'provider-headers')
    && Number.isFinite(reading.fetchedAt) ? [reading.fetchedAt] : []);
  return values.length === 0 ? undefined : Math.max(...values);
}

function needsCandidateRefresh(input: AutoswitchInput): boolean {
  const decision = decideAutoswitch(input);
  return decision.kind === 'stay' && decision.reason === 'no-comparison';
}

function activeAuthorityLapsed(
  readings: Record<string, BucketReading>,
  poll: UsagePollRow | undefined,
  nowS: number,
  include: (label: string) => boolean,
): boolean {
  const nowMs = nowS * 1000;
  if (poll?.lastStatus !== 'ok') return false;
  const providerReadings = Object.entries(readings).flatMap(([label, reading]) => include(label) && reading.confidence === 'authoritative'
    && (reading.source === 'provider-poll' || reading.source === 'provider-headers')
    && Number.isFinite(reading.usedPct) && Number.isFinite(reading.fetchedAt)
    && reading.fetchedAt <= nowMs ? [reading] : []);
  return providerReadings.length > 0
    && providerReadings.every((reading) => !isAutoAuthoritativeReading(reading, nowMs));
}

function onDemandCandidate(ids: readonly string[], polls: Record<string, UsagePollRow>, nowS: number): string | null {
  const ready = Object.fromEntries(ids.map((id) => [id, { ...polls[id], nextDueAt: nowS }]));
  return dueCandidate(ids, ready, nowS);
}

/** The slot's live dead flag supersedes a legacy sticky poll status. */
function pollingState(slots: ReturnType<ClaudeSlots['listSlots']>, polls: Record<string, UsagePollRow>): Record<string, UsagePollRow> {
  const liveIds = new Set(slots.filter((slot) => !slot.dead).map((slot) => slot.accountId));
  return Object.fromEntries(Object.entries(polls).map(([accountId, row]) => [accountId,
    liveIds.has(accountId) && row.lastStatus === 'token_dead' ? { ...row, lastStatus: null } : row,
  ]));
}

function configRow(store: Store): (key: string) => ConfigRow {
  return (key) => store.hasConfig(key) ? { value: store.getConfig(key) } : undefined;
}

function spendHeld(store: Store, slot: ReturnType<ClaudeSlots['listSlots']>[number]): boolean {
  return claudeSpendHold(slot, configRow(store)) !== 'none';
}

export function freshAnthropicAccounts(slots: ReturnType<ClaudeSlots['listSlots']>, store: Store, polls: Record<string, UsagePollRow>, nowS: number, models: readonly string[]): AutoswitchAccount[] {
  const include = autoBucketIncludes(models);
  return slots.filter((slot) => slot.archivedAt == null).map((slot) => {
    const row = polls[slot.accountId];
    const snapshot = store.getAllSnapshots(slot.accountId);
    const failedAfterReadings = failedProviderAttemptAfterReadings(snapshot, row);
    const latestProviderReading = latestProviderReadingAt(snapshot, include);
    const hardFailureExpired = isHardUsageFailure(row?.lastStatus)
      && (latestProviderReading === undefined || nowS * 1000 - latestProviderReading > 180_000);
    const buckets = (failedAfterReadings && isTransientUsageFailure(row?.lastStatus)) || hardFailureExpired
      || spendHeld(store, slot)
      ? {}
      : Object.fromEntries(Object.entries(snapshot).flatMap(([label, reading]) => {
        if (include(label) && reading.usedPct == null) return [[label, { usedPct: null }]];
        if (include(label)
          && isAutoAuthoritativeReading(reading, nowS * 1000)) {
          return [[label, {
            usedPct: reading.usedPct,
            ...(reading.resetAt === undefined ? {} : { resetAt: reading.resetAt }),
          }]];
        }
        return [];
      }));
    return {
      accountId: slot.accountId, buckets, dead: slot.dead,
      ...(slot.threshold == null ? {} : { threshold: slot.threshold }),
      ...(slot.slotNum == null ? {} : { slotNum: slot.slotNum }),
      addedAtMs: slot.addedAt,
    };
  });
}

/**
 * Poll the scheduled active Claude slot and at most one scheduled inactive slot.
 * A due failure records unknown state and leaves the prior snapshot subject to
 * the resulting status's serving policy.
 */
export async function pollAnthropic(deps: AnthropicPollDeps): Promise<AutoswitchAccount[]> {
  const nowS = deps.now();
  const slots = deps.slots.listSlots().filter((slot) => slot.archivedAt == null);
  const activeId = deps.store.getActiveLogin(PROVIDER)?.accountId ?? null;
  const polls = pollingState(slots, deps.store.listUsagePolls(PROVIDER));
  const versionsBeforeFetch = new Map(slots.map((slot) => [slot.accountId, deps.store.usagePollVersion(PROVIDER, slot.accountId)]));
  const settings = deps.store.getAutoswitchSettings();
  const models = deps.models ?? [];

  const record = (accountId: string, previous: Usage | null, next: Usage | null, success: Record<string, BucketReading> | undefined, status: string, isActive: boolean, http429 = false, retryAfterS?: number): void => {
    const outcome = deps.store.recordUsagePollResult(PROVIDER, accountId, {
      attemptedAt: nowS, status: redactSecrets(status, []), readings: success, http429, retryAfterS,
      versionBeforeFetch: versionsBeforeFetch.get(accountId) ?? null,
    });
    if (outcome === 'superseded') return;
    const prior = polls[accountId];
    const threshold = slots.find((slot) => slot.accountId === accountId)?.threshold ?? settings.threshold;
    const [nextDueAt, pollIntervalS] = planAfterFetch({
      prevIntervalS: prior?.pollIntervalS, prevUsage: previous, newUsage: next,
      isActive, threshold, weeklyThreshold: settings.weeklyThreshold, models,
      recent429: http429 || recent429(prior, nowS), now: nowS, rng: deps.rng,
    });
    deps.store.writeUsagePollPlans(PROVIDER, { [accountId]: { nextDueAt, pollIntervalS } });
  };

  const liveOptions = { ...deps.fetchActiveDeps.live, env: deps.fetchActiveDeps.live.env ?? deps.fetchActiveDeps.env };

  /** Claude Code's login, or null when the active row is unset or this account, or the login is unreadable. */
  const otherActiveLogin = async (accountId: string): Promise<{ activeId: string; live: string | null } | null> => {
    const activeNow = deps.store.getActiveLogin(PROVIDER)?.accountId ?? null;
    if (activeNow === null || activeNow === accountId) return null;
    try {
      return { activeId: activeNow, live: await readLiveClaudeCredentials(liveOptions) };
    } catch (error) {
      return isCredentialNotFound(error) ? { activeId: activeNow, live: null } : null;
    }
  };

  /** Claude Code rotates its refresh token, so a login of another lineage can still be the stash's own grant. */
  const stashAdoption = async (accountId: string, stash: string): Promise<StashAdoption> => {
    const login = await otherActiveLogin(accountId);
    if (login === null) return { kind: 'later' };
    const { activeId: activeNow, live } = login;
    const now: StashAdoption = {
      kind: 'now',
      loginUnchanged: async () => {
        const current = await otherActiveLogin(accountId);
        return current !== null && current.live === live;
      },
    };
    if (live === null || looksLikeApiKey(live)) return now;
    const blob = parseCredentialBlob(live);
    if (blob !== null && !blob.oauth?.refreshToken) return now;
    const lineage = credentialLineage(live);
    if (lineage === null || lineage === credentialLineage(stash)) return { kind: 'later' };
    const slot = deps.slots.getSlot(accountId);
    const own = await cacheProfileVerdict(
      { getProfile: deps.resyncDeps.getProfile, verdicts: deps.fetchActiveDeps.verdicts },
      { accountId, email: slot?.email ?? '', orgUuid: slot?.orgUuid ?? '', creds: live },
    ).catch(() => null);
    if (own !== null) return own ? { kind: 'later' } : now;
    if (deps.slots.lineageProven(activeNow, lineage)) return now;
    return { kind: isOAuthTokenExpired(blob?.oauth?.expiresAt, nowS * 1000) ? 'needs-owner' : 'later' };
  };

  const active = activeId === null ? null : slots.find((slot) => slot.accountId === activeId) ?? null;
  if (active && !active.dead && (deps.injectUsage5xx === true || due(active.accountId, polls, nowS))) {
    const previous = readUsage(deps.store.getAllSnapshots(active.accountId));
    if (deps.injectUsage5xx === true) {
      // Deliberately do not read a slot, live credentials, or a token: this
      // fault models an active usage endpoint failure only.
      record(active.accountId, previous, null, undefined, 'http-500', true);
    } else {
      let current: Awaited<ReturnType<ClaudeSlots['readSlot']>> | null = null;
      let readFailure = 'slot-unreadable';
      try { current = await deps.slots.readSlot(active.accountId, { fresh: true }); } catch (error) { readFailure = slotReadFailure(error); }
      if (!current) record(active.accountId, previous, null, undefined, readFailure, true);
      else {
      let creds = current.credential;
      let degraded = false;
      try {
        creds = await readLiveClaudeCredentials(liveOptions);
      } catch {
        // The slot is only a degraded fallback; do not run the resync hook on it.
        degraded = true;
      }
      if (!degraded) {
        try {
          deps.store.recordClaudeWipeEpisode({ accountId: active.accountId, wiped: isWipedOauthBlob(creds), ts: nowS * 1000 });
        } catch {}
      }
      const result = await fetchActiveUsage({
        ...deps.fetchActiveDeps, slots: deps.slots, store: deps.store, getUsage: deps.getUsage,
        afterAcceptedUsage: resyncHook({ ...deps.resyncDeps, slots: deps.slots, store: deps.store, verdicts: deps.fetchActiveDeps.verdicts }),
      }, { accountId: active.accountId, email: active.email ?? '', orgUuid: active.orgUuid ?? '', creds, degraded });
      // A switch can commit while the usage request is in flight. The reading
      // has no safe owner then, so leave both accounts' poll rows untouched.
      if (deps.store.getActiveLogin(PROVIDER)?.accountId !== activeId) {
        return freshAnthropicAccounts(deps.slots.listSlots(), deps.store, pollingState(deps.slots.listSlots(), deps.store.listUsagePolls(PROVIDER)), nowS, models);
      }
      if (result.usage && typeof result.usage === 'object' && 'buckets' in result.usage) {
        const lineage = result.servedLineage ?? null;
        // The accepted-usage hook can adopt a same-account live rotation, so
        // read the slot after it returns and attribute the credential that
        // actually served usage rather than the pre-fetch live read.
        const activeAfterFetch = deps.slots.getSlot(active.accountId);
        const attributed = (lineage !== null && (lineage === activeAfterFetch?.fingerprint || lineage === activeAfterFetch?.prevFingerprint))
          || (lineage !== null && deps.fetchActiveDeps.verdicts.get(active.accountId, active.email ?? '', lineage, active.orgUuid ?? '')?.match === true);
        if (!attributed) {
          record(active.accountId, previous, null, undefined, 'live-unattributed', true);
        } else {
          const parsed = result.usage as ParsedUsageResponse;
          const readings = readingsFrom(parsed, nowS);
          record(active.accountId, previous, parsedUsage(parsed), readings, 'ok', true);
        }
      } else record(active.accountId, previous, null, undefined, statusFor(result), true, result.error === 'http-429', result.retryAfterS);
      }
    }
  }

  const latestPolls = pollingState(slots, deps.store.listUsagePolls(PROVIDER));
  const inactiveIds = slots.filter((slot) => !slot.dead && slot.accountId !== activeId).map((slot) => slot.accountId);
  const inactiveId = dueCandidate(inactiveIds, latestPolls, nowS)
    ?? (needsCandidateRefresh(decisionInput({ store: deps.store, slots: deps.slots, now: () => nowS * 1000, models }))
      ? onDemandCandidate(inactiveIds, latestPolls, nowS)
      : null);
  if (inactiveId) {
    const previous = readUsage(deps.store.getAllSnapshots(inactiveId));
    let credential: string | null = null;
    let readFailure = 'slot-unreadable';
    try { credential = (await deps.slots.readSlot(inactiveId, { fresh: true })).credential; } catch (error) { readFailure = slotReadFailure(error); }
    if (!credential) record(inactiveId, previous, null, undefined, readFailure, false);
    else {
      let skipped = false;
      const expiresAt = parseCredentialBlob(credential)?.oauth?.expiresAt;
      if (isOAuthTokenExpired(expiresAt, nowS * 1000)) {
        // The active row and Claude Code's live lineage can change between the
        // candidate selection above and a refresh POST. Re-check both at spend time.
        const login = await otherActiveLogin(inactiveId);
        if (login === null || (login.live !== null && credentialLineage(login.live) === credentialLineage(credential))) {
          // Yield this candidate so another inactive account can be polled.
          deps.store.writeUsagePollPlans(PROVIDER, { [inactiveId]: { nextDueAt: nowS + (polls[inactiveId]?.pollIntervalS ?? 300), pollIntervalS: polls[inactiveId]?.pollIntervalS ?? 300 } });
          skipped = true;
        } else {
          const consumed = await consumeClaudeSlotOrStash({
            ...deps.consumeDeps, slots: deps.slots, now: () => nowS * 1000,
            stashAdoption: (stash) => stashAdoption(inactiveId, stash),
            // Only Anthropic's answer strikes a login dead; a passed date only withholds the refresh.
            loginExpired: (spend) => expiredClaudeLogin(spend, nowS * 1000, () => deps.store.latestClaudeRefreshAt(inactiveId)) !== null,
            withCredentialLocks: deps.fetchActiveDeps.withCredentialLocks ?? ((fn) => withClaudeCredentialLocks({
              configDir: (liveOptions.paths ?? claudePaths(liveOptions)).configHome, env: liveOptions.env,
            }, fn)),
          }, { accountId: inactiveId, snapshot: credential });
          if (consumed.kind === 'dead') {
            record(inactiveId, previous, null, undefined, 'consume-dead', false);
            skipped = true;
          } else if (consumed.kind === 'consume-gate-unpersisted') {
            // Like cc-switch, the successor is lost; refuse durably and defer retrying its spent predecessor until the hold ends.
            deps.store.recordClaudeSwitchRefusal({ from: activeId, to: inactiveId, trigger: 'auto', reason: 'freshen-consume-gate-unpersisted', injected: false, attempt: `poll-freshen-${inactiveId}-${nowS}`, now: nowS * 1000 });
            try { deps.consumeDeps.warn?.('Claude refresh successor was not persisted; inactive poll stopped'); } catch { /* diagnostic only */ }
            record(inactiveId, previous, null, undefined, `consume-${consumed.kind}`, false, false, 3600);
            skipped = true;
          } else if (consumed.kind !== 'refreshed' && consumed.kind !== 'current') {
            const status = consumed.kind === 'systemic' ? 'invalid_client' : consumed.kind === 'login-expired' ? 'login-expired' : `consume-${consumed.kind}`;
            record(inactiveId, previous, null, undefined, status, false);
            skipped = true;
          } else {
            credential = consumed.credential ?? null;
            if (!credential) {
              record(inactiveId, previous, null, undefined, `consume-${consumed.kind}`, false);
              skipped = true;
            }
          }
        }
      }
      if (!skipped && credential) {
        const accessToken = extractAccessToken(credential);
        if (!accessToken) record(inactiveId, previous, null, undefined, 'no-credentials', false);
        else {
          let response: Awaited<ReturnType<AnthropicPollDeps['getUsage']>> | null = null;
          try { response = await deps.getUsage(accessToken); } catch { /* unknown below */ }
          if (!response) record(inactiveId, previous, null, undefined, 'usage-fetch-failed', false);
          else if (response.status < 200 || response.status >= 300) record(inactiveId, previous, null, undefined, `http-${response.status}`, false, response.status === 429, response.retryAfterS);
          else {
            try {
              const parsed = parseUsageResponse(JSON.parse(response.body));
              record(inactiveId, previous, parsedUsage(parsed), readingsFrom(parsed, nowS), 'ok', false);
            } catch { record(inactiveId, previous, null, undefined, 'usage-unreadable', false); }
          }
        }
      }
    }
  }
  return freshAnthropicAccounts(deps.slots.listSlots(), deps.store, pollingState(deps.slots.listSlots(), deps.store.listUsagePolls(PROVIDER)), nowS, models);
}

export interface AnthropicTickDeps {
  store: Store;
  slots: ClaudeSlots;
  /** Epoch milliseconds, matching the switch journal and autoswitch engine. */
  now: () => number;
  models?: readonly string[];
  /** A just-polled projection is accepted so a live loop does not re-read it. */
  accounts?: readonly AutoswitchAccount[];
  /** Dry runs are strictly decision-only and must not mutate or switch. */
  dryRun?: boolean;
  /** Credential-free callers apply the expired logins the last live tick recorded instead of reading slots. */
  recordedLoginExpiry?: boolean;
  /** Optional test override; production defaults to the Store projection. */
  breakerRows?: AutoswitchInput['breakerRows'];
  /** The active reading for this tick is explicitly unknown (fault-injection seam). */
  activeUsageUnknown?: boolean;
  /** Propagates the fault marker into the switch journal and commit row. */
  injected?: boolean;
  injectionDetail?: string;
  /** Called only for a switch, so every attempt gets fresh resources and ID. */
  makeSwitchDeps?: (by: 'qlb-auto') => Promise<{ deps: ClaudeSwitchDeps; close?: () => void } | ClaudeSwitchDeps>;
  switchClaude?: typeof switchClaude;
}

export interface AnthropicTickResult {
  decision: AutoswitchDecision;
  switchResult?: ClaudeSwitchResult;
  /** Inactive accounts this decision excluded because their stored login date passed. */
  loginExpired?: Array<Pick<ExpiredClaudeLogin, 'accountId' | 'expiresAt'>>;
}

export type BreakerRowsDrillResult = AnthropicTickResult & { drillChanged?: true };

/** The decision of the last of `unhealthyTicks` injected ticks in a row, persisting nothing. */
function lastInjectedDecision(input: AutoswitchInput, extraBreakerRows: AutoswitchInput['breakerRows'] = []): AutoswitchDecision {
  return decideAutoswitch({
    ...input,
    activeUsageUnknown: true,
    unhealthyTicks: (input.settings?.unhealthyTicks ?? 3) - 1,
    breakerRows: [...(input.breakerRows ?? []), ...extraBreakerRows],
  });
}

/** The breaker drill's decision: three seeded automatic failovers count only in this projection. */
function breakerDrillDecision(input: AutoswitchInput): AutoswitchDecision {
  return lastInjectedDecision(input, [1, 2, 3].map((offset) => ({
    ts: input.nowMs - offset, trigger: 'failover', outcome: 'ok', automatic: true, injected: false,
  })));
}

/** Peer readings count for 300 s; the drill's first steps must still see them 120 s after the forecast. */
const DRILL_FORECAST_MARGIN_MS = 120_000;

/** The usage status the injected tick records in place of a real poll. */
const INJECTED_STATUS = 'http-500';

export type DrillFailover = { from: string; to: string; injectionsMax: number };

export type DrillFailoverForecast =
  | { ready: true; failover: DrillFailover }
  | { ready: false; step: 'a' | 'b' | 'c'; reason: string };

function decisionReason(decision: AutoswitchDecision): string {
  return decision.kind === 'parked' ? 'parked' : decision.reason;
}

/**
 * The instants at which the decision can differ from its neighbours: both ends, every whole second (poll and
 * freshness terms use whole seconds), and either side of each stored bucket reset and its recovery-horizon edge.
 */
function forecastInstants(deps: Pick<AnthropicTickDeps, 'store' | 'slots'>, start: number, end: number): number[] {
  const instants = new Set([start, end]);
  for (let second = Math.ceil(start / 1000) * 1000; second < end; second += 1000) instants.add(second);
  for (const slot of deps.slots.listSlots()) {
    for (const reading of Object.values(deps.store.getAllSnapshots(slot.accountId))) {
      if (reading.resetAt === undefined || !Number.isFinite(reading.resetAt)) continue;
      for (const edge of [reading.resetAt, reading.resetAt - RECOVERY_HORIZON_MS]) {
        for (const at of [edge - 1, edge]) if (at > start && at < end) instants.add(at);
      }
    }
  }
  return [...instants].sort((left, right) => left - right);
}

/**
 * The inactive peers an injected tick at `deps.now()` may poll for real: every due one, as back-to-back ticks poll
 * them in turn, or else the one an on-demand refresh picks. Their answer is unknown until the tick runs.
 */
function injectedTickPolls(deps: Pick<AnthropicTickDeps, 'store' | 'slots' | 'now' | 'models'>, activeId: string): string[] {
  const nowS = Math.floor(deps.now() / 1000);
  const slots = deps.slots.listSlots().filter((slot) => slot.archivedAt == null);
  const polls = pollingState(slots, deps.store.listUsagePolls(PROVIDER));
  const inactiveIds = slots.filter((slot) => !slot.dead && slot.accountId !== activeId).map((slot) => slot.accountId);
  const due = inactiveIds.filter((id) => dueCandidate([id], polls, nowS) !== null);
  if (due.length > 0) return due;
  if (!needsCandidateRefresh(decisionInput(deps, new Set(), { [activeId]: INJECTED_STATUS }))) return [];
  const onDemand = onDemandCandidate(inactiveIds, polls, nowS);
  return onDemand === null ? [] : [onDemand];
}

/**
 * Forecast the fire drill's three switch steps on the stored state, with the agent's own decision code: (a) the
 * injected failover, (b) the switch back to the active account, (c) the breaker drill. Each must hold at every instant
 * of the next `DRILL_FORECAST_MARGIN_MS` where the decision can change, and (a) must pick one target throughout, both
 * on the stored readings and with every peer the injected tick would poll failing as the active one does. Expired
 * logins are the ones the last live tick recorded, as `qlb auto --dry-run` reads them, so no credential is read.
 * Persists nothing.
 */
export async function projectDrillFailover(deps: Pick<AnthropicTickDeps, 'store' | 'slots' | 'now' | 'models'>): Promise<DrillFailoverForecast> {
  const slots = deps.slots.listSlots();
  const from = deps.store.getActiveLogin(PROVIDER)?.accountId ?? null;
  const rollback = slots.find((slot) => slot.accountId === from);
  if (from === null || rollback === undefined || rollback.dead || rollback.archivedAt != null || targetOauthAccount(rollback.configJson, from) === null) {
    return { ready: false, step: 'b', reason: 'rollback-target-unusable' };
  }
  const expired = new Set((await inactiveExclusions({ ...deps, recordedLoginExpiry: true })).expired.map((login) => login.accountId));
  const nowMs = deps.now();
  const instants = forecastInstants(deps, nowMs, nowMs + DRILL_FORECAST_MARGIN_MS);
  let to: string | null = null;
  for (const at of instants) {
    const atDeps = { ...deps, now: () => at };
    const polled = injectedTickPolls(atDeps, from);
    const injected = { [from]: INJECTED_STATUS };
    const outcomes = polled.length === 0 ? [injected] : [injected, { ...injected, ...Object.fromEntries(polled.map((id) => [id, INJECTED_STATUS])) }];
    for (const statuses of outcomes) {
      const failover = lastInjectedDecision(decisionInput(atDeps, expired, statuses));
      if (failover.kind !== 'switch' || failover.reason !== 'failover') return { ready: false, step: 'a', reason: decisionReason(failover) };
      const target = slots.find((slot) => slot.accountId === failover.targetId);
      if (targetOauthAccount(target?.configJson, failover.targetId) === null) return { ready: false, step: 'a', reason: 'target-invalid' };
      if (to !== null && to !== failover.targetId) return { ready: false, step: 'a', reason: 'target-changes' };
      to = failover.targetId;
    }
  }
  for (const at of instants) {
    const breaker = breakerDrillDecision(decisionInput({ ...deps, now: () => at }));
    if (breaker.kind !== 'stay' || breaker.reason !== 'breaker') return { ready: false, step: 'c', reason: decisionReason(breaker) };
  }
  return { ready: true, failover: { from, to: to!, injectionsMax: deps.store.getAutoswitchSettings().unhealthyTicks } };
}

/**
 * A credential-free breaker drill: its rows affect this decision only. `drillAdmittedUnder` is the drill attempt the
 * run was admitted under (null outside a drill); when it changed before the write, nothing is written.
 */
export function anthropicBreakerRowsDrill(
  deps: Pick<AnthropicTickDeps, 'store' | 'slots' | 'now' | 'models'> & { drillAdmittedUnder: string | null },
): BreakerRowsDrillResult {
  const input = decisionInput(deps);
  const activeAccountId = input.activeAccountId;
  const decision = breakerDrillDecision(input);
  if (decision.kind !== 'stay' || decision.reason !== 'breaker' || activeAccountId === null || decision.suspendedUntilMs === undefined) {
    return { decision };
  }
  const suspendedUntil = decision.suspendedUntilMs;
  const written = deps.store.recordAnthropicBreakerRowsDrill(
    { now: input.nowMs, activeAccountId, suspendedUntil },
    () => admitBreakerRowsWrite(deps.store, deps.drillAdmittedUnder, suspendedUntil),
  );
  return written ? { decision } : { decision, drillChanged: true };
}

const AUTO_PREFIX = 'auto.anthropic.';

function configNumber(store: Store, key: string): number | undefined {
  const value = store.getConfig(key);
  if (value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function configString(store: Store, key: string): string | null {
  const value = store.getConfig(key);
  return value === '' ? null : value;
}

// Store deliberately exposes only an upsert config API. Empty values retain
// the same absence semantics for all numeric/string readers in this module.
function setOrDelete(store: Store, key: string, value: number | string | undefined): void {
  store.setConfig(key, value === undefined ? '' : String(value));
}

interface InactiveExclusions {
  /** Stored login date passed with no refresh after it. An unreadable slot is not proof. */
  expired: ExpiredClaudeLogin[];
  /** A crash left the Keychain item ahead of its row, and QLB holds that item's refresh token unsent. */
  heldAhead: string[];
}

/** Inactive live slots auto must not pick, from one read of each slot's Keychain item. */
async function inactiveExclusions(deps: Pick<AnthropicTickDeps, 'store' | 'slots' | 'now' | 'recordedLoginExpiry'>): Promise<InactiveExclusions> {
  const activeId = deps.store.getActiveLogin(PROVIDER)?.accountId ?? null;
  const candidates = deps.slots.listSlots().filter((slot) => !slot.dead && slot.archivedAt == null && slot.accountId !== activeId);
  if (deps.recordedLoginExpiry === true) {
    // A recorded verdict holds only for the credential it was made on.
    const recorded = recordedExpiredClaudeLogins(deps.store.getConfig(CLAUDE_LOGIN_EXPIRED_KEY));
    const expired = recorded.filter((entry) => candidates.some((slot) => slot.accountId === entry.accountId && slot.fingerprint === entry.fingerprint));
    return { expired, heldAhead: [] };
  }
  const exclusions: InactiveExclusions = { expired: [], heldAhead: [] };
  const readConfigRow = configRow(deps.store);
  for (const slot of candidates) {
    let credential: string;
    try { credential = (await deps.slots.readSlot(slot.accountId, { cached: true })).credential; } catch { continue; }
    const expiresAt = expiredClaudeLogin(credential, deps.now(), () => deps.store.latestClaudeRefreshAt(slot.accountId));
    if (expiresAt !== null) exclusions.expired.push({ accountId: slot.accountId, fingerprint: slot.fingerprint, expiresAt });
    const ahead = claudeKeychainAhead(deps.store, slot, credential, readConfigRow);
    if (ahead !== null && ahead !== 'none') exclusions.heldAhead.push(slot.accountId);
  }
  return exclusions;
}

/** `statuses` projects poll results the accounts have not recorded yet, as a tick that polls them would record them. */
function decisionInput(deps: AnthropicTickDeps, excluded: ReadonlySet<string> = new Set(), statuses: Readonly<Record<string, string>> = {}): AutoswitchInput {
  const nowMs = deps.now();
  const nowS = Math.floor(nowMs / 1000);
  const settings = deps.store.getAutoswitchSettings();
  const activeAccountId = deps.store.getActiveLogin(PROVIDER)?.accountId ?? null;
  const include = autoBucketIncludes(deps.models ?? []);
  const slots = deps.slots.listSlots();
  const stored = pollingState(slots, deps.store.listUsagePolls(PROVIDER));
  const polls = { ...stored };
  for (const [accountId, lastStatus] of Object.entries(statuses)) {
    polls[accountId] = {
      ...(stored[accountId] ?? {
        accountId, lastFetchAt: null, nextDueAt: null, pollIntervalS: null, consecutiveFailures: 0,
        backoffUntil: null, last429At: null, heldUntil: null,
      }),
      lastAttemptAt: nowS, lastStatus,
    };
  }
  const activeSlot = slots.find((slot) => slot.accountId === activeAccountId);
  const activeHeld = activeSlot !== undefined && spendHeld(deps.store, activeSlot);
  const healthTickAt = configNumber(deps.store, `${AUTO_PREFIX}healthTickAt`);
  const healthIsFresh = activeAccountId !== null
    && configString(deps.store, `${AUTO_PREFIX}healthAccount`) === activeAccountId
    && healthTickAt !== undefined
    && nowMs - healthTickAt >= 0
    && nowMs - healthTickAt <= 60 * 60_000;
  const accounts = (deps.accounts ?? freshAnthropicAccounts(slots, deps.store, polls, nowS, deps.models ?? []))
    .map((account) => excluded.has(account.accountId) ? { ...account, dead: true } : account);
  // The switch journal's committed row is authoritative. The config value is
  // retained only for legacy/test rows that predate this reader.
  const lastSwitchAtMs = deps.store.latestCommittedAnthropicAutoswitchAt()
    ?? configNumber(deps.store, `${AUTO_PREFIX}lastSwitchAt`);
  return {
    accounts,
    activeAccountId,
    nowMs,
    settings,
    lastSwitchAtMs,
    activeCredentialExpired: !activeHeld && polls[activeAccountId ?? '']?.lastStatus === 'token-expired',
    activeUsageUnknown: deps.activeUsageUnknown === true,
    activeMeasurementGap: activeAccountId !== null && !activeHeld && (
      isTransientUsageFailure(polls[activeAccountId]?.lastStatus)
      || activeAuthorityLapsed(deps.store.getAllSnapshots(activeAccountId), polls[activeAccountId], nowS, include)
    ),
    unhealthyTicks: healthIsFresh ? configNumber(deps.store, `${AUTO_PREFIX}unhealthyTicks`) : undefined,
    idleHoldSinceMs: healthIsFresh ? configNumber(deps.store, `${AUTO_PREFIX}idleHoldSince`) : undefined,
    parkedUntilMs: configNumber(deps.store, `${AUTO_PREFIX}parkedUntil`),
    lastSwitchFrom: configString(deps.store, `${AUTO_PREFIX}lastSwitchFrom`),
    lastSwitchTo: configString(deps.store, `${AUTO_PREFIX}lastSwitchTo`),
    leftHeadroom: configNumber(deps.store, `${AUTO_PREFIX}leftHeadroom`) ?? null,
    leftRecoveryAtMs: configNumber(deps.store, `${AUTO_PREFIX}leftRecoveryAt`) ?? null,
    leftTrigger: configString(deps.store, `${AUTO_PREFIX}leftTrigger`) as AutoswitchInput['leftTrigger'],
    suspendedUntilMs: configNumber(deps.store, `${AUTO_PREFIX}suspendedUntil`) ?? null,
    lastSuspensionEndMs: configNumber(deps.store, `${AUTO_PREFIX}lastSuspensionEnd`) ?? null,
    lastResumeAtMs: configNumber(deps.store, `${AUTO_PREFIX}lastResumeAt`) ?? null,
    breakerRows: deps.breakerRows ?? deps.store.listAnthropicAutoswitchBreakerRows(),
    provider: 'anthropic',
  };
}

function persistTickState(store: Store, input: AutoswitchInput, decision: AutoswitchDecision, switched: boolean, committedAtMs?: number): void {
  store.runImmediate(() => {
    // After the idle hold, the engine deliberately returns `unknown` without
    // repeating the start time. Keep that start while this same active
    // credential remains expired, then clear it on a known reading/account
    // change/switch.
    const idleHoldSince = decision.kind === 'stay'
      ? decision.idleHoldSinceMs ?? (input.activeCredentialExpired ? input.idleHoldSinceMs ?? undefined : undefined)
      : decision.kind === 'switch' && !switched
        ? input.idleHoldSinceMs ?? undefined
        : undefined;
    const health = decision.unhealthyTicks > 0 || idleHoldSince !== undefined;
    const { activeAccountId, nowMs } = input;
    if (health && activeAccountId !== null) {
      store.setConfig(`${AUTO_PREFIX}unhealthyTicks`, String(decision.unhealthyTicks));
      store.setConfig(`${AUTO_PREFIX}healthAccount`, activeAccountId);
      store.setConfig(`${AUTO_PREFIX}healthTickAt`, String(nowMs));
      setOrDelete(store, `${AUTO_PREFIX}idleHoldSince`, idleHoldSince);
    } else {
      for (const key of ['unhealthyTicks', 'idleHoldSince', 'healthAccount', 'healthTickAt']) setOrDelete(store, `${AUTO_PREFIX}${key}`, undefined);
    }

    if (decision.kind === 'parked') {
      setOrDelete(store, `${AUTO_PREFIX}parkedUntil`, decision.parkedUntilMs);
    } else if (decision.kind === 'switch' && decision.reason === 'parked' && !switched) {
      // A failed parked operation has not consumed this reset; retaining the
      // prior value makes the engine retry it on the next tick.
    } else {
      setOrDelete(store, `${AUTO_PREFIX}parkedUntil`, decision.kind === 'switch' && switched ? decision.parkedUntilMs : undefined);
    }
    const suspendedUntil = decision.kind === 'stay' ? decision.suspendedUntilMs : undefined;
    // A resume can commit after this tick derived a breaker decision. Re-read
    // both keys while holding the write transaction so this tick never puts
    // back a suspension that the operator has just cleared.
    const suspensionStateUnchanged = configNumber(store, `${AUTO_PREFIX}suspendedUntil`) === (input.suspendedUntilMs ?? undefined)
      && configNumber(store, `${AUTO_PREFIX}lastResumeAt`) === (input.lastResumeAtMs ?? undefined);
    if (suspendedUntil !== undefined && suspensionStateUnchanged) store.setConfig(`${AUTO_PREFIX}suspendedUntil`, String(suspendedUntil));
    else if (configNumber(store, `${AUTO_PREFIX}suspendedUntil`) !== undefined && configNumber(store, `${AUTO_PREFIX}suspendedUntil`)! <= nowMs) {
      setOrDelete(store, `${AUTO_PREFIX}suspendedUntil`, undefined);
      store.setConfig(`${AUTO_PREFIX}lastSuspensionEnd`, String(nowMs));
    }
    if (switched) store.setConfig(`${AUTO_PREFIX}lastSwitchAt`, String(committedAtMs ?? nowMs));
  });
}

/**
 * Make exactly one Claude auto-switch decision. Polling is deliberately owned
 * by G8/G11; this function consumes only its supplied or stored readings.
 */
export async function anthropicTick(deps: AnthropicTickDeps): Promise<AnthropicTickResult> {
  const { expired, heldAhead } = await inactiveExclusions(deps);
  const input = decisionInput(deps, new Set([...expired.map((item) => item.accountId), ...heldAhead]));
  const decision = decideAutoswitch(input);
  const explained = expired.length === 0 ? {} : { loginExpired: expired.map(({ accountId, expiresAt }) => ({ accountId, expiresAt })) };
  if (deps.dryRun) return { decision, ...explained };

  const persisted = expired.length === 0 ? '' : JSON.stringify(expired);
  if ((deps.store.getConfig(CLAUDE_LOGIN_EXPIRED_KEY) ?? '') !== persisted) deps.store.setConfig(CLAUDE_LOGIN_EXPIRED_KEY, persisted);
  if (decision.kind !== 'switch') {
    persistTickState(deps.store, input, decision, false);
    return { decision, ...explained };
  }

  if (!deps.makeSwitchDeps) throw new Error('anthropic tick requires a fresh switch-dependency factory to execute a switch');
  const built = await deps.makeSwitchDeps('qlb-auto');
  const resources = 'deps' in built ? built : { deps: built };
  const result = await (async (): Promise<ClaudeSwitchResult> => {
    try {
      return await (deps.switchClaude ?? switchClaude)(resources.deps, {
        to: decision.targetId,
        trigger: decision.reason,
        ...(deps.injected === true ? { injected: true } : {}),
        ...(deps.injectionDetail === undefined ? {} : { detail: deps.injectionDetail }),
        decision: {
          leftHeadroom: decision.leftHeadroom,
          leftRecoveryAt: decision.leftRecoveryAtMs,
          leftTrigger: decision.leftTrigger,
        },
      });
    } finally {
      resources.close?.();
    }
  })();
  // A refused/failed target is not tried again in this tick. Its durable switch
  // row is the retry authority for the following tick.
  const switched = result.outcome === 'ok';
  persistTickState(deps.store, input, decision, switched,
    switched && result.switchId !== undefined ? deps.store.committedAnthropicSwitchAt(result.switchId) : undefined);
  return { decision, switchResult: result, ...explained };
}
