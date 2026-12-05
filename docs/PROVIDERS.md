# Providers

QLB ships with five built-in provider adapters (`src/adapters/`). Each one is read-only with respect to credentials and returns `AccountSnapshot`s — named buckets with a `usedPct`, a `confidence` level, a `source`, and a `fetchedAt` timestamp. Two usage-signal shapes exist:

- **Polled** — the provider exposes a usage endpoint, so QLB can refresh a reading through an authorized probe (coalesced through the single-flight claim; see [ARCHITECTURE.md](ARCHITECTURE.md)).
- **Header-observed** — the provider only reports usage on real requests, so readings come from response headers of traffic that actually went through QLB's proxy/transport.

The [routing-admission rule](ARCHITECTURE.md#confidence-levels) governs which readings can select an account. Cached, imported, plugin, advisory, unknown, or stale readings remain available for display and cross-checking.

An adapter must never throw: failures become an error snapshot on the account (visible in `qlb status`), so one unavailable provider never breaks the overall status command.

Two optional `Adapter` fields (`src/types.ts`) tailor refresh behavior; absent means `true`:

- **`probes?: boolean`** — `false` when the provider has no probe, so `qlb refresh --allow-probe` reports it as `no-probe` instead of calling `fetchSnapshots()`. The normal built-in Codex adapter is an example: its unscoped refresh only reads the local auth file, so its readings come from proxy header parsing.
- **`persistsSnapshots?: boolean`** — `false` when the adapter does not persist snapshots; `qlb why` then labels that provider's accounts `observation: unavailable` because a pick cannot be reproduced from a persisted observation.

---

## Anthropic / Claude (`anthropic`)

- **Credential source:** a multi-account pool JSON file (default `~/.pi/agent/anthropic-pool.json`, configurable via `QLB_ANTHROPIC_POOL_PATH`). Each account entry carries OAuth `access`/`refresh`/`expires`.
- **Usage signal:** real GET — `https://api.anthropic.com/api/oauth/usage` per account, with `Authorization: Bearer <access>` and the `anthropic-beta: oauth-2025-04-20` header. 10-second timeout, no retries.
- **Buckets:** `5h` (`five_hour.utilization`), `7d` (`seven_day.utilization`), and per-model-family weekly buckets `7d:Fable` / `7d:Opus` / `7d:Sonnet` / `7d:Haiku` parsed from `limits[]` entries of `kind: "weekly_scoped"` (with a fallback parser for the older `seven_day_<model>` response shape). Dollar figures (`used_dollars` etc.) are attached when the endpoint provides them.
- **Confidence:** `authoritative` — this is the provider's own gauge, fetched fresh at decision time.
- **Caveats:** an expired or invalid access token surfaces as `auth expired or invalid — needs re-login` on that account only. Phase-0 adapters never refresh tokens themselves; expired accounts need the native harness to log in once.

### Pi pool and Claude Code switching

Anthropic is two stores, and the verified Gates 5, 6, and 7 state keeps them apart.

`pi-pool` is `QLB_OWNED`. `qlb migrate status --provider anthropic` reports `ownerFile: "present"`, `piAtNextLaunch: "QLB works"`, and `detail.anthropicPoolExtension: "disabled"`. Pi's next launch uses QLB. Auto-switching for that pool runs as `qlb auto` under LaunchAgent `com.modus.qlb-auto`. The S30 guard in `qlb-pi` is what serves those credentials: Pi calls `qlb gate anthropic --json` with `QLB_PI_TOKEN_CALL=1`, and any other parent gets exit `3`, stderr `token-call-refused`, and empty stdout. See the [CLI reference](CLI.md#qlb-gate).

`cswap-anthropic` stays `NATIVE`. That is the Claude Code switching journal, not the Pi pool. `qlb consume enable --provider anthropic` is refused with `DUAL_OWNERSHIP_REFUSED` while `pi-pool` is `QLB_OWNED`, so consume cannot take the same accounts. `com.modus.claude-pool-refresh` stays disabled; Claude Code switching does not run through that agent or through `qlb-pi`. How the two owners coexist is written up in [CLAUDE-SWITCHING.md](CLAUDE-SWITCHING.md).

### Claude login expiry (L41)

`loginExpiryField()` names the field used by `loginExpiresAtIso`: `refreshTokenExpiresAt`, an epoch-millisecond timestamp rendered as UTC ISO-8601. **L41: verified for a claude-swap/QLB refresh only** — its in-place OAuth update never writes this field (`test/oracle/claude-swap-v0.28.0/src/claude_swap/oauth.py:188-196`). No upstream test exercises the field across a refresh: the refresh fixture omits it (`test/oracle/claude-swap-v0.28.0/tests/test_oauth.py:424-434`), so the refresh test only asserts access- and refresh-token rotation (`test_oauth.py:474-492`). Claude Code's native refresh is not established by the oracle and remains to be confirmed from the X1/X2 field recordings before `login-expiry-jump` rows are treated as hard. The login-expiry test identifies and renders `refreshTokenExpiresAt` (`test_oauth.py:1507-1524`).

Because a QLB or claude-swap refresh never updates it, the field records the sign-in, not the current login. The token-endpoint response that `classifyRefreshResponse` parses carries no refresh-token expiry, so QLB has no truthful value to store on refresh. The provider does enforce the date: one slot's usage poll succeeded an hour after its date passed, and its next refresh got `invalid_grant`. A usage poll proves only the short-lived access token, so `qlb doctor`'s `claude:login-expiry` fails a passed date unless a successful refresh is recorded after it, and then it only warns. The evidence is a lineage row with cause `post`, which QLB writes only after Anthropic accepts a refresh it sent for that account (`src/cc-consume.ts`, `src/cc-resync.ts`); its timestamp follows the response. Other lineage causes (`adopt`, `stash-adopt`, `add`, `replace`, `import`, `resync`) do not count: their timestamps record when QLB stored a token, not when the provider accepted a refresh. A refresh that keeps the same refresh token writes no lineage row and so reads as no evidence. A slot struck dead (Anthropic answered `invalid_grant`, or the credential has no refresh token) fails `claude:slots` in the `cutting-over`, `cutover` and `retired` phases.

## OpenAI Codex (`openai-codex`)

- **Credential source:** Codex CLI's own `~/.codex/auth.json` (`tokens.access_token`; account id and label parsed from the `id_token` JWT claims). Configurable via `QLB_CODEX_AUTH_JSON_PATH`. A non-empty `CODEX_HOME` overrides both and selects `$CODEX_HOME/auth.json`, as the Codex CLI does.
- **Usage signal:** `qlb refresh --provider openai-codex --allow-probe` calls Codex's supported usage endpoint with the locally stored authorization and persists its provider-reported `primary` and `secondary` windows. Its limited redacted diagnostic is documented in the [CLI reference](CLI.md#qlb-codex-usage-diagnostic). Response headers on real requests remain a second source: `x-codex-primary-used-percent` (5-hour), `x-codex-secondary-used-percent` (weekly), and related reset/pool headers populate the same snapshot cache through `qlb proxy`. An unscoped refresh only reports the authenticated account with **no buckets**.
- **Buckets:** `primary` (5-hour), `secondary` (weekly).
- **Confidence:** scoped usage probes and proxy header readings are `authoritative` direct provider readings. An account without one is unavailable for routing, rather than a cold-start candidate.
- **Caveats:** the explicit scoped probe makes a real authorized request; unscoped refresh does not call it. Otherwise Codex data is as fresh as the last request that went through the proxy. QLB never exposes credentials, request headers, or usage response bodies in this path.

### Pi OAuth source compatibility (P3)

Pi's `pi-ai/auth/oauth/openai-codex.js` was not present in this repository's `node_modules` while P3 was built, so this slice does not substitute a copy from a global Pi installation. The local P7a migration contract documents the Pi OAuth field set used for compatibility: `src/pi-migrate.ts:43` emits the `{type, access, refresh, expires}` placeholder shape and `src/pi-migrate.ts:56` validates non-empty `access` and `refresh` strings plus a finite numeric `expires`. P3 receives the ephemeral access token only from `qlb gate openai-codex --json`; it sends `Authorization: Bearer <token>` and uses the gate's bare `chatgptAccountId` (not the composite QLB `accountId`) for `ChatGPT-Account-Id`.

## xAI / Grok (`xai`)

- **Credential source:** the `xai` entry (OAuth `access`/`expires`) in Pi's `auth.json` (configurable via `QLB_PI_AUTH_JSON_PATH`). Read-only: if the grant is expired, the adapter reports `xai grant expired — run pi once to refresh it` rather than refreshing it itself.
- **Usage signal:** response headers of a minimal real request — a single 1-token `POST https://api.x.ai/v1/chat/completions` (hard 15-second timeout, no retries), with `x-ratelimit-limit-tokens` / `x-ratelimit-remaining-tokens` and the request-counter equivalents parsed into percentages. There is no free gauge endpoint.
- **Buckets:** `tokens`, `requests`.
- **Confidence:** always `advisory`. This is a deliberate, documented choice: xAI's headers describe a *refilling* developer-API bucket with no reset timestamp, and it is not proven that the numbers match the SuperGrok in-app meter a user actually sees. Advisory buckets are displayed (as `~NN%`) but cannot admit, select, or exclude an account; with its current signals, xAI is unavailable for routing.
- **Caveats:** each refresh of the reading consumes a (tiny) real request. Concurrent callers share one probe through the single-flight claim, and readings are cached so repeated `status`/`resolve` calls do not re-probe.

## Kimi Coding (`kimi-coding`)

- **Credential source:** a file containing a static `sk-kimi-…` API key (default path configurable via `QLB_KIMI_CREDENTIALS_FILE`). A static key is used because the OAuth token variant was observed to be rejected by this endpoint. The key is matched out of the file by pattern; the file is never modified.
- **Usage signal:** real GET — `https://api.kimi.com/coding/v1/usages` with `Authorization: Bearer <key>`. 10-second timeout.
- **Buckets:** `weekly` (the top-level `usage` block: `limit`/`used`/`remaining`/`resetTime`), plus one bucket per rolling window in `limits[]` — a 300-minute window maps to `5h`; other durations become `window:<minutes>min`. The account id and membership level come from the response's `user` block.
- **Confidence:** `authoritative` — provider's own gauge, fetched fresh.
- **Caveats:** the endpoint requires the static key (not the OAuth grant). Kimi documents the *shape* of its limits but publishes no numeric plan allowances.

## OpenRouter (`openrouter`)

- **Credential source:** a static API key in the platform credential store at the fixed service `pi-openrouter`. QLB refuses overrides so it never reads an arbitrary native credential service. On macOS this is a Keychain item read via `security find-generic-password`; on Linux, `secret-tool` or the encrypted-file fallback; on Windows, a DPAPI blob. QLB never writes or rotates that native item.
- **Usage signal:** real GET — `https://openrouter.ai/api/v1/credits` with `Authorization: Bearer <key>`.
- **Buckets:** a single `credits` bucket: `total_usage` / `total_credits` as used percentage, with absolute `used`/`limit`/`remaining` attached.
- **Confidence:** `authoritative` for what it measures — but the reading carries an explicit `detail` note: it is an **account-wide credit balance, not a rolling rate-limit window**. There is no reset time (`resets` shows `-`), and the bucket is classified as a balance rather than a window for scoring purposes.
- **Caveats:** OpenRouter's per-model routing means QLB selects *that you use OpenRouter*; model availability and per-model pricing remain OpenRouter-side concerns.

---

## Custom providers

Additional providers can be added as local JavaScript plugins in `~/.qlb/plugins/` — see [plugins.md](plugins.md) for the exact adapter shape and a complete minimal example. Plugins are loaded alongside the built-ins, and a crashing plugin is contained: it produces a warning and an error snapshot rather than affecting other providers.

## Adding a new provider: what to get right

The design doc's provider matrix (verified against live endpoints before implementation) is the template for onboarding a provider:

1. Identify a **real gauge**: a free usage GET (best), or response headers on real requests (acceptable — but the reading is then only as fresh as the traffic), or nothing (then the account can only be managed reactively, via 429s).
2. Decide the **confidence** honestly: if the gauge cannot be proven to be the billing meter, mark it `advisory`; only direct provider readings labelled `provider-poll` or `provider-headers` can admit an account for routing.
3. Map buckets to **window classes** (5-hour vs weekly) so the scarcity discount weights them correctly.
4. Never write credentials; report errors as snapshots, never as throws.
