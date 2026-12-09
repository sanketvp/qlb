# Architecture

## What QLB is

QLB (Quota Load Balancer) is a local command-line tool for people who use more than one AI coding account or provider. Each provider enforces several independent limits at once — a short rolling window (typically 5 hours), a weekly window, and sometimes per-model-family pools — and each account hits its own ceilings independently. Without a cross-provider view, a session can stall on "one model family exhausted" while the same account still has weekly headroom, or while another account of the same provider is barely touched.

QLB gives one answer to the question *"which account should serve this request?"* It reads real, live usage gauges from each provider, scores every eligible account by remaining headroom, and can additionally act as a loopback proxy that selects the account and injects the right credential per request. It is a single-machine tool: a TypeScript CLI plus library, backed by a local SQLite database. It ships with five provider adapters and can load additional providers as local JavaScript plugins (see [plugins.md](plugins.md)).

## The core pipeline

```
 provider adapters          SQLite store               selection
┌───────────────────┐   ┌────────────────────┐   ┌──────────────────────┐
│ anthropic  (poll) │   │ accounts           │   │ scoring (Rule S)     │
│ kimi-coding(poll) │──▶│ snapshots (cache)  │   │ fresh provider only  │
│                  │   │ display/cross-check │──▶│ headroom → all-in    │
│ xai      (headers)│   │ decisions (audit)  │   │  → fallback walk     │
│ openai-codex: both│   │ poll_claims        │   │  → EXHAUSTED         │
│ openrouter (poll) │   │ leases/migrations  │   └──────────┬───────────┘
│ + ~/.qlb/plugins  │   │ policies/overrides │              │
└───────────────────┘   └────────────────────┘   ┌──────────▼───────────┐
                                                 │ consumers:           │
         credentials ────────────────────────▶   │  qlb resolve (CLI)   │
         OS credential store (macOS Keychain /   │  qlb proxy (loopback │
         Linux file / DPAPI; CAS-fenced refresh) │   HTTP for harnesses)│
                                                 └──────────────────────┘
```

Every adapter implements one small interface (`src/types.ts`):

```ts
export interface Adapter {
  id: string;
  displayName: string;
  /** Read-only: fetch current usage for all accounts this adapter knows about.
      Must NEVER throw — catch internally and return an AccountSnapshot with
      `error` set instead. */
  fetchSnapshots(): Promise<AccountSnapshot[]>;
}
```

Adapters are strictly read-only with respect to credentials: Phase-0 adapters discover credential sources (a pool JSON file, an `auth.json`, a Keychain service) and never modify them. Credential *ownership* — where QLB holds and refreshes a grant itself — is a separate, explicitly confirmed migration flow (see [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md)).

**Live Anthropic path.** Production keeps the `pi-pool` journal at `QLB_OWNED` and the `cswap-anthropic` journal at `NATIVE`. Switching, the single-owner boundary, the S30 token guard, and extension deploy are described in [Live Anthropic ownership](#live-anthropic-ownership). The operational procedure is [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md).

**Consume Option B** is the alternate read-only Claude Code path, and it stays off while Pi's Anthropic accounts are QLB-owned. Anthropic *status* on that path is a cache-only projection of cswap `sequence.json` + `usage.json` (never `cswap list`, never the Anthropic usage URL). That cache cannot establish credential-attributable provider capacity, so a `cswap-anthropic=CONSUMED` request fails unavailable before the proxy reads a Claude Code credential. Pi consume does not use that admission gate: a missing or stale quota reading is unknown and Pi serves the active Claude Code Keychain item read-only, refusing only a fresh provider reading that shows that login is exhausted. The user-facing journal behavior is documented under [`qlb consume`](CLI.md#qlb-consume).

Each adapter returns `AccountSnapshot`s containing named **buckets** (`5h`, `7d`, `7d:Fable`, `weekly`, `primary`, `tokens`, `credits`, …). Every bucket reading carries a `confidence` level and a `fetchedAt` timestamp. Only a fresh direct provider reading drives routing; all other readings remain display and cross-check data.

## Live-query only: why QLB does not count your usage

QLB never meters usage locally. It holds no request counters, no cost estimates, and no reservations. The only capacity data it keeps is a **cache of the last real gauge reading per `(account, bucket)`** — from a usage endpoint (Anthropic, Kimi, OpenRouter, and explicitly authorized scoped Codex refresh), from response headers of a request that actually went through (Codex, xAI), and nothing else.

This was a deliberate simplification, made after an earlier design (local usage self-accounting plus a reservation/heartbeat system to handle request bursts) could not be made crash-safe across two review rounds. The details are in [DESIGN-HISTORY.md](DESIGN-HISTORY.md); the short version:

- **Providers already meter usage.** Duplicating that metering locally means guessing request costs, tracking in-flight work, and reconciling estimates against gauges — every one of those is a place where a crash or a lag produces silently wrong decisions.
- **Gauge lag is bounded and self-correcting.** A burst of simultaneous requests may briefly pile onto the currently-best account, because no decision's own effect shows up in a gauge until the provider reports it. The pile-on lasts exactly one round-trip of real data: the next poll (or the first response's headers) sees the consumption and scoring diverges again.
- **What's lost is bounded by the caller, not QLB.** QLB enforces no concurrency limit; the practical bound is the caller's own concurrency. This is stated rather than hidden.

The consequence in code: a `resolve` has no side effect on capacity data other than possibly *reading* a fresh gauge. The only thing it writes is an audit row in `decisions`.

## Confidence levels

Every bucket reading carries one of four confidence levels (`src/types.ts`). Confidence affects scoring only after the routing-admission gate has accepted a current direct provider reading:

| Level | Meaning | Role in scoring |
|---|---|---|
| `authoritative` | Value came from the provider's own gauge | Eligible only when direct (`provider-poll` / `provider-headers`) and no more than five minutes old; then scored at full weight |
| `stale` | An authoritative value that has aged past its freshness bound | Display-only for routing |
| `advisory` | Provider gauge exists but is unproven to be the billing meter (all xAI buckets today) | Display-only for routing |
| `unknown` | Never observed | Display-only for routing |

The xAI case is the concrete example of why `advisory` exists: xAI's rate-limit headers describe a refilling developer-API bucket with no reset timestamp, and there is no evidence it matches the in-app meter a user actually sees. QLB displays those numbers (`~NN%`), but they cannot establish capacity or exhaustion.

## Scoring: headroom-then-all-in

Selection is a min-of-headrooms rule ("Rule S" in the design spec), implemented in `src/scoring.ts`:

```
score = min over scored buckets b of ( discount_b × headroom_b × f_b )

headroom_b = ceiling − usedPct_b            ceiling defaults to 80; fresh provider values only
discount_b = 1.0 (5-hour-class buckets)
           = 0.6 (weekly-class buckets)     WEEKLY_SCARCITY
f_b        = 1.0 (fresh direct provider reading)
score      = -Infinity when no bucket is scored; unmeasured accounts are unavailable
```

The scarcity discount is the part that is easy to get backwards, and an earlier revision of the design *did* get it backwards. Weekly capacity recovers slowly (up to 7 days), 5-hour capacity recovers quickly, so a thin *weekly* margin should drive an account's score down faster than a thin 5-hour margin. That is achieved by multiplying the weekly headroom by a number **less than 1** (0.6), which makes the weekly term the first to hit the minimum — not by weighting it above 1.

**Worked example 1 — swapped headrooms** (ceiling 80, all buckets authoritative):

| Account | 5h used → headroom | weekly used → headroom | terms in `min()` | score |
|---|---|---|---|---|
| A | 70 → 10 | 20 → 60 | min(1.0×10, 0.6×60=36) | **10** |
| B | 40 → 40 | 65 → 15 | min(1.0×40, 0.6×15=9) | **9** |

A wins. B's raw headrooms (40 and 15) look fine, but its weekly margin of 15 is the scarcest resource in the system, and the 0.6 discount surfaces that.

**Worked example 2 — mixed confidence** (the case that motivated explicit confidence states):

| Account | 5h | 7d | per-model pool | terms in `min()` | score |
|---|---|---|---|---|---|
| G | authoritative, fresh direct, 50 used → 30 | authoritative, fresh direct, 40 used → 40 | unknown | min(30, 0.6×40=24) | **24** |
| H | authoritative, 60 → 20 | authoritative, 30 → 50 | authoritative, 45 → 35 | min(20, 30, 21) | **20** |
| I | unknown | unknown | advisory ~40% | no eligible direct reading | **UNAVAILABLE** |

G wins (24 > 20). Its unknown pool bucket neither helps nor hurts. I remains visible in status, but is unavailable until it receives a fresh direct provider reading.

Selection then proceeds in a fixed ladder (`src/resolve.ts`):

1. Admit only accounts with a fresh direct provider reading for every available relevant bucket. If a model admits none, continue down the fallback chain.
2. Score admitted candidates at ceiling 80. `headroom` keeps the first candidate in snapshot order when best scores are equal. `spread` treats scores within `SPREAD_MARGIN` as near-tied and hashes the session id across those candidates; neither advisory headroom nor least-recently-decided state affects selection.
3. None → **all-in mode**: recompute at ceiling 100, pick the max. Logged as `mode: "all-in"`.
4. Still none → walk the caller's fallback list (`--fallback m1,m2`), repeating per model. The served model is always reported (`servedModel` vs `requestedModel`); effort is never silently downgraded.
5. Still none → `UNAVAILABLE` if no model admitted an account or any pool was unadmitted; otherwise `EXHAUSTED` with the earliest known reset across all candidates and buckets.

Every decision is persisted to the `decisions` table with a per-bucket `snapshot_json` (value, confidence, source, `ageMs`) so any past decision can be audited after the fact. The dashboard's `100 - used` remaining value and its rounded LOW/EXHAUSTED labels are presentation-only; they are never selection inputs.

## Selection strategies

Rule-S scoring is the engine, not the whole policy. `src/strategies.ts` layers four selectable selection policies on top of it, chosen per resolve via `qlb resolve --strategy <headroom|spread|round-robin|failover>` (default `headroom`; `defaultStrategy` in the config sets a different default persistently):

- **`headroom`** (default) — the scoring section above verbatim: single best account by Rule-S score, headroom-then-all-in, then the fallback-model walk.
- **`spread`** — same scoring, but candidates within `SPREAD_MARGIN` (10 points) of the best score are treated as tied, and the tie is broken by a deterministic hash of the session id. Concurrent sessions with equal-quality options therefore land on different accounts instead of piling onto one; a resolve with no session id falls back to plain `headroom`.
- **`round-robin`** — scores are used only to exclude unavailable, exhausted, and errored accounts; selection cycles through the remaining accounts in account-id order using a persistent per-provider counter in the store.
- **`failover`** — stick with the current account while every relevant bucket with a known reading is under 100%; switch only when it is genuinely exhausted. Minimizes account churn at the cost of even spreading.

`headroom` is the default and the most-tested path. The other three exist because "pick the single best account" is not always the goal: `spread` and `round-robin` deliberately trade peak headroom for parallel multi-account coverage, and `failover` trades spreading for stability. All four share the same override layer (`src/overrides.ts`): a session pin beats any strategy, reserved accounts are removed before selection, and drain-first accounts are tried before the rest — so explicit operator intent always outranks the automatic policy. Every decision still records the strategy used, keeping the audit trail attributable regardless of policy.

## Single-flight poll coalescing

Without coordination, N processes that notice the same stale cache at the same instant would each fire their own usage GET. QLB coalesces them with a TTL-only claim (`poll_claims` table, `src/single-flight.ts`):

1. Read the cache. If a reading newer than the one you last saw is present, use it — no network call (the common path).
2. Otherwise, take a short claim row inside one `BEGIN IMMEDIATE` transaction. Losers of the race wait (bounded by the claim's TTL) for the winner's result to appear.
3. The winner fetches *outside* any transaction and writes results back only if its claim is still current at write time ("Rule W": a slow holder whose claim expired or was taken over has its late response silently discarded, so a takeover's fresher read always wins).
4. If a holder crashes, nothing is corrupted: the claim simply expires after its TTL and the next process takes over. A lost cache refresh costs one GET to redo — which is exactly why this mechanism deliberately uses a plain TTL claim rather than the heartbeat-and-generation fencing that credential refreshes need (see below).

Every fetch resolves to an explicit outcome (`FetchOutcome` in `src/types.ts`): `fetched` (a real provider call), `coalesced` (another caller's fresh result was reused), or `cached-after-failure` (the fetch failed inside the single-flight TTL, so the cached reading was kept). `cached-after-failure` is surfaced by `qlb refresh` (the account is classified `failed`); cached buckets remain visible to `resolve`/`status`, but cannot route until a later direct provider reading succeeds.

The same claim coalesces N concurrent callers *inside one process* as well: the holder id is per-operation (`processUuid:opId`), not per-process, so two async callers in one process cannot mistake each other's live claim for their own.

## Credential ownership and the fenced refresh

When a user opts in (always via an explicit migration flow), QLB takes ownership of OAuth grants: each grant lives as a JSON payload in the platform credential store (`service qlb:<provider>:<accountId>` — macOS Keychain, Linux libsecret or encrypted-file fallback, Windows DPAPI), and the journal in SQLite records a monotonically increasing `grant_generation` per account.

Claude has two refresh paths, one for inactive slots and one for the active login. Each other provider has one. Every path takes a lock before it spends a refresh token, and reads the credential again under that lock. Before the write, the paths differ:

| Provider | Code | Lock | Check before the write |
|---|---|---|---|
| Claude, inactive slot | `consumeClaudeSlot` in `src/cc-consume.ts` | per-account consume lock across the POST, switch lock only before and after it (`src/cc-locks.ts`) | reads the slot again under the switch lock and compares it with the bytes that were spent |
| Claude, active login | `refreshActiveLogin` in `src/cc-resync.ts` | consume, switch, and Claude Code credential locks across the POST | none after the POST. The write relies on the locks taken before the read |
| xAI and Kimi Coding | `consumeSingleCredential` in `src/single-consume.ts` | per-provider consume lock across the POST | SHA-256 of the stored bytes equals the bytes that were spent, plus the generation CAS below for a generic-owned item |
| Codex | `consumeCodexSlot` in `src/codex-consume.ts` | per-slot consume lock, then the switch lock | slot fingerprint CAS inside the `BEGIN IMMEDIATE` that writes the Keychain |

The two Claude paths protect the write in different ways:

- **Inactive slot.** `consumeClaudeSlot` takes the switch lock to adopt a stash, takes it again to read the slot, and releases it before the POST, so a switch can run during the POST. After a successful POST it takes the switch lock a third time and reads the slot again. If the bytes are unchanged, it writes the successor. If the bytes changed but still hold the spent refresh token, it puts the new tokens into the changed credential. If the slot holds another refresh token, it keeps that credential and stashes the successor. It also stashes the successor when it cannot take the lock, read the slot, or write the slot. `qlb auto` and the target refresh in `src/cc-switch.ts` call it.
- **Active login.** `refreshActiveLogin` takes the consume, switch, and Claude Code credential locks in that order. It releases them after it writes the slot and the live credential, so no switch runs during the POST. After a successful POST it does not check that either stored credential is still the one it spent. `writeSlot` in `src/cc-slots.ts` reads the slot again, but only to skip an identical write or to keep the old value as the previous credential. `refreshActiveLogin` stashes the successor only when both writes fail. `qlb gate` and `fetchActiveUsage` call it.

Each of these locks is a directory that its holder touches every 3 s, through a descriptor it keeps open on the directory it created, never by path. Another process may remove a lock that was not touched for 60 s, so a process that pauses for longer can lose its locks. Writes under the switch lock first pass its write fence. The active path and the stash rescue that spends under Claude Code's credential locks also check those locks (`assertA1Held` in `src/cc-locks.ts`) immediately before the POST, and the live write checks them before the Keychain write and again before the `.credentials.json` write; each refuses `claude-lock-lost` when another process took either one over. A pause between a check and the write it guards is not caught. The inactive path still compares the slot.

If a POST succeeds but its result cannot be written, QLB stashes the issued successor (`src/cc-slots.ts`, `src/single-stash.ts`, `src/codex-slots.ts`). A later consume adopts the stash while the stored credential still holds the spent refresh token. If another writer replaced that credential, its newer lineage stays and the stash is not adopted.

An xAI or Kimi item is generic-owned when its `qlb migrate` journal is `QLB_OWNED` and names the shared item. Two more mechanisms then apply:

- **The generation CAS and the lease holder check prevent a stale write.** `genericWrite` in `src/single-consume.ts` runs inside one `BEGIN IMMEDIATE`. It checks that the item is still generic-owned and that `grant_generation` and the Keychain bytes are unchanged since the read. For the result of a POST, it also checks that the lease row still names this caller. It writes the Keychain item with the next generation stamped in the payload, and then it increments `grant_generation`. A refresh computed from generation `g0` cannot land after another process committed `g1`.
- **The refresh lease prevents a second POST while it is live.** It is a row in `leases` that lasts 15 s and is renewed every 5 s (`acquireRefreshLease` and `heartbeatRefreshLease` in `src/store.ts`). A caller that finds another holder's live lease waits for it (`waitForRefreshLease` in `src/refresh-lease.ts`). The caller reads again when the generation advances, or when the lease is released or lapses. After 30 s with neither, it fails with `credential-unavailable`.

The lease deadline does not fence a write. `acquireRefreshLease`, `waitForRefreshLease`, and rollback in `src/migration.ts` compare it with the clock. `heartbeatRefreshLease` and `genericWrite` do not. A refresher that pauses past the deadline can renew the lease when it resumes. It can still write unless one of these events came first:

- Another caller took the lapsed lease. The row then names that caller, or is gone once that caller finishes.
- The generation moved, because another caller committed or rollback fenced it.
- The stored bytes changed.
- Rollback started. Its journaled intent makes `genericWrite` refuse the item before rollback fences the generation.

Rollback waits up to 30 s for a live lease to end and then refuses with `refresh-in-progress`. It does not wait for a lapsed lease.

`genericWrite` applies only while the item is generic-owned. If the item has stopped being generic-owned when the POST returns, `consumeSingleCredential` still refuses when the stored bytes changed or a heartbeat found the lease lost. Otherwise it writes the Keychain without the transaction, the generation check, or the lease row check.

`src/single-consume.ts` handles each crash point for a generic-owned item:

- Before the POST, nothing is lost. The lease lapses and the next caller takes over.
- After the Keychain write and before the commit, the Keychain generation is ahead of the journal. `genericBaseline` moves the journal forward on the next consume, without a network call.
- After the provider spent the token and before QLB stored or stashed the successor, the grant is lost. QLB defers `SIGTERM` and `SIGINT` through this window. A hard kill, a power loss, a response that never arrives, or a failure of both the write and the stash still reaches it. The next refresh then gets `invalid_grant`, fails with `refresh-dead`, and records a re-login (`src/relogin.ts`).

For xAI and Kimi Coding, reads take no refresh lock. `qlb gate` refreshes their tokens only when 60 s or less is left, or the expiry is unknown (`src/pi-gate.ts`). `qlb auto` does not refresh them: `AUTO_BINDINGS` in `src/auto.ts` lists only `anthropic` and `openai-codex`. The Codex tick starts after the Anthropic tick, in its own error boundary, and only while `CODEX_SWITCH_COMMAND_ENABLED` is on; it refreshes the active Codex login only after a Codex stage has started. It runs detached from the Anthropic interval: it starts only after the next Anthropic pass is armed and opens its store inside its own budget, so a busy store delays only the Codex tick, and SIGTERM stops it in time to release its locks before launchd kills the agent: once the exit cut is due it starts no further write. If the agent is killed while it holds them anyway, the next agent takes the Codex refresh locks at once, because each records its holder's pid and start time, and a lock whose holder is provably gone does not wait to go stale. Gone means signal 0 finds no such pid, or `ps` cleanly shows that pid held by a process that started later; a `ps` that fails, exits 1 or writes to stderr proves nothing, since `ps -p` also exits 1 when it is refused. The proxy never refreshes a grant. It reads the stored credential and handles a `401` as described next.

### Native credential drift and resync

These locks and checks coordinate QLB's processes against each other; they cannot coordinate with a *native* refresher that doesn't know QLB exists. For the shadow-retain providers (and during a partial Anthropic rollout where a native extension may still be live), native tooling can legitimately refresh the same underlying account and rotate its access token, silently invalidating QLB's frozen Keychain copy — surfacing as a `401` on an account QLB itself never refreshed. When that happens (`src/native-resync.ts`), QLB compares its owned credential to the provider's current native credential by SHA-256 fingerprint of the access token. Fingerprints **differ** → native refreshed independently: QLB overwrites its Keychain item with native's current credential (a single overwrite, preserving the owned grant's generation — no re-migration) and retries the request exactly once. Fingerprints are **identical** → the credential was genuinely revoked externally: QLB does not retry and surfaces the real error, since re-authentication through the native tool is the only fix. The same comparison runs read-only in `qlb doctor` (`native-sync:<accountId>` checks) so drift is visible before any request fails, and can be triggered manually via `qlb native-resync`. Every attempt lands in the audit trail, distinguishing "recovered via resync" from "genuine revocation." While `pi-pool` is `QLB_OWNED`, that doctor check still walks every Anthropic `accounts` row and reports a missing Keychain item with the same wording as an unreadable one. A follow-up scopes it to owned `pi-pool` members and separates those two outcomes; see [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md#native-credential-drift-the-shadow-retain-tradeoff).

## Live Anthropic ownership

The R1b cutover left Anthropic on one owner. `qlb migrate status` for `pi-pool` reports state `QLB_OWNED` and `ownerFile: present`. Commit's hygiene step (`disableAnthropicPoolExtension` in `src/migration.ts`) moves `~/.pi/agent/extensions/anthropic-pool` to `~/.pi/agent/extensions-disabled-by-qlb/anthropic-pool` and journals `anthropicPoolExtension: disabled`, so Pi's native pool extension is not refreshing the same grants. Automated switching is `qlb auto`, kept running by the per-user LaunchAgent `com.modus.qlb-auto` (`renderAutoLaunchAgent` in `src/commands/auto.ts`; plist at `~/Library/LaunchAgents/com.modus.qlb-auto.plist`). The agent invokes `~/.qlb/app/current/dist/cli.js auto` and does not inherit the installing shell's environment. On the cutover host the native Claude pool refresh agent `com.modus.claude-pool-refresh` stays disabled, so it cannot rotate those grants beside `qlb auto`. Doctor's in-tree check of the former C-swap agent is a different label, `com.cswap.auto` (`cswap:agent` in `src/checks/cswap-agent.ts`). The cutover procedure itself is [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md).

### One owner: `QLB_OWNED` and `NATIVE` stay apart

Two live OAuth refreshers on the same Anthropic grants rotate each other's access tokens. The September 8 cutover showed that failure, and the R1b boundary keeps it from recurring: `pi-pool` is `QLB_OWNED` and `cswap-anthropic` stays `NATIVE`. The code enforces that in both directions (`DUAL_OWNERSHIP_REFUSED` in `src/app.ts`):

- `qlb consume enable` returns exit 1 when the `pi-pool` journal is `MIRRORED`, `VALIDATED`, `QLB_OWNED`, or `RETIRED`, or when the Pi owner file claims Anthropic (`providers.anthropic.mode === "qlb"`, or a legacy owner entry). A malformed or unreadable owner file is treated as a claim; an absent file is not. The error names `qlb migrate rollback --provider anthropic` as the way back.
- `qlb migrate stage|rehearse|commit|resume --provider anthropic` returns exit 1 with the same code while the `cswap-anthropic` journal is `CONSUMED`. `status` and `rollback` still run. The error names `qlb consume disable --provider anthropic`.

`extensions/qlb-pi/consume.ts` `decidePiMode` applies the same rule when Pi loads. `QLB_PI_REHEARSAL=0` is `inert`. A malformed owner file is `conflict`. A valid owner file, or Anthropic rehearsal `QLB_PI_REHEARSAL=1`, is `owned` only when the consume journal is provably `NATIVE`; `CONSUMED` or an unreadable journal beside that claim is `conflict`. With no ownership claim, `CONSUMED` is `consume`, and a present consume marker beside any other journal is `conflict`. In `conflict`, `extensions/qlb-pi/index.ts` replaces Anthropic with a stub that returns an error (`conflictMessage`) and leaves the native pool extension out of the session.

### S30: who may call `qlb gate`

`qlb gate` prints a credential only for a verified Pi parent. `tokenCallAllowed` in `src/token-guard.ts` is the predicate. `runPiGate` in `src/pi-gate.ts` calls it before opening the store or reading a grant. A gate refusal writes the bare cause `token-call-refused` to stderr and returns exit 3. Stdout stays empty: `QLB_PI_TOKEN_CALL=1 qlb gate anthropic --json --no-refresh` from an unauthorized shell (a TTY, or any parent that is not verified Pi) produces that cause code and no token. `--json` and `--no-refresh` are parsed and then never reached, so the refusal is not a JSON body. `extensions/qlb-pi/active-access.ts` lists `token-call-refused` in `FIXED_CAUSE_CODES`. `qlbUnavailable` therefore shows `QLB unavailable for anthropic — run qlb doctor (token-call-refused)` instead of collapsing the cause to `unknown`.

`tokenCallAllowed` fails closed on any uncertainty:

- `QLB_PI_TOKEN_CALL` is exactly `1`.
- stdin and stdout are not TTYs.
- Interactive Pi sets `process.title` to `pi` (`INTERACTIVE_PI_PROCESS_TITLE`). On macOS, libuv's title overwrite replaces the argv `ps` prints, so `ps comm` and `ps command` are both `pi` while `ps ucomm` stays `node` (`psParent`). On Linux, `prctl` renames comm, so the executable name is the `/proc/<pid>/exe` basename (`linuxParent`). `linuxParent` reads the parent with the Pi RPC guard's `/proc` reader (`readPiRpcParent`): nothing before port stage `m2`, a lossless argv, `cmdline` under a 2 s deadline, and a proven procfs. It keeps the parent only when `exe` is a Node binary (`isNodeExecutable`), so argv0 and comm cannot stand in for it. The parent is accepted when comm and command are exactly `pi` and that executable name is `node`, `nodejs`, or `node.exe`, and `locatePi` resolves a package root. A snapshot whose `ucomm` is the title, with Node proved only by a separate executable field, is refused. An argv that was not overwritten is accepted only when it is Node running a script inside that package's `dist`, in the RPC guard's strict shape (`scriptFromNodeCommand`, `src/pi-rpc-guard.ts`): the script comes first or right after a leading `--`, no other Node option precedes it (a value-taking option such as `--diagnostic-dir` could name the script while Node runs the next word), and no code-injecting option follows it (`-e`, `-p`, `-r`, `-i`, `-`, `--require`, `--eval`, `--print`, `--import`, `--loader`, `--experimental-loader`, `--env-file`, `--env-file-if-exists`, `--experimental-config-file`, `--experimental-default-config-file`; Node reads the last four even after the script). This path does not read `NODE_OPTIONS`; only the RPC path does.

Pi RPC is a separate verifier. Pi v1.5.2 sets `process.title` to `pi-rpc` in `dist/rpc-entry.js` or `dist/bundle/rpc-entry.js`, and that title is never sufficient on its own. `piRpcCallAllowed` in `src/pi-rpc-guard.ts` requires all of the following for the overwritten path: `comm` and `command` exactly `pi-rpc`, `ucomm` of `node` or `nodejs` (the kernel name, which `process.title` does not change on macOS), exactly one ELF or Mach-O Node text executable from `lsof -a -p <pid> -d txt -Fn`, `PI_CODING_AGENT=true` and `AI_AGENT=pi`, and a regular `dist/rpc-entry.js` or `dist/bundle/rpc-entry.js` inside the realpath of `@earendil-works/pi-coding-agent`. An argv that was not overwritten is accepted only when its script is one of those two entries, no Node option other than `--` comes before it (Pi starts the entry under `#!/usr/bin/env node`, and a value-taking option such as `--diagnostic-dir` could name the entry while Node runs the next word), and no code-injecting option follows it. The module reads no credentials and writes no logs. `ucomm` equal to `pi-rpc` is refused even when a Node text executable is also present. On Linux, where `prctl` renames `comm` and `ps ucomm` too, `readPiRpcParent` reads `/proc/<pid>` from port stage `m2` (no parent before it): `exe` is both `ucomm` and the text executable, and `cmdline` is decoded into argv and refused unless every field joins with single spaces losslessly. It reads `/proc` only when `procfsIsProven` shows that procfs numbers pids as the gate does.

`tokenCallAllowed` calls `piRpcCallAllowed` after the marker and TTY checks and before the interactive `pi` checks. Production omits `parent`. `parentProcess()` has no `lsof` text executable, and feeding that incomplete snapshot in would fail closed on a real RPC parent. The RPC guard reads `process.ppid` itself. An injected parent is forwarded unchanged and still has to satisfy every RPC check.

`test/token-guard-process-title.test.ts` is the macOS overwrite regression suite. A live `process.title` of `pi` or `pi-rpc` makes `ps` argv the title, with `node` absent from that command line, while the text executable stays `node`. On macOS, `ps ucomm` stays `node`. A live `pi-rpc` title whose `ucomm` is the title and whose text executable is absent is refused.

### Release install and extension drift

`node dist/cli.js release install` (`qlb release install` in `src/commands/release.ts`) installs the compiled build into `~/.qlb/app/<sha>` and atomically swaps the relative symlink `~/.qlb/app/current` onto that sha (`installRelease` / `publishCurrent` in `src/release.ts`). `qlb pi deploy` (`src/pi-deploy.ts`) refuses to run until `current` names a release that contains `extensions/qlb-pi`, `src/redact.ts`, and `src/pi-owner-document.ts`. It then publishes those bytes to `~/.pi/agent/extensions/qlb-pi` (shared sources land beside the resolved extensions directory) and records `pi.deployedAt` and `pi.extensionHash`.

`qlb doctor` checks that the installed extension still matches what was published:

- `pi:extension` (`piIntegrationChecks` in `src/pi-integration.ts`), when a QLB checkout is on disk, compares `~/.pi/agent/extensions/qlb-pi` with that checkout's `extensions/qlb-pi` plus the two shared sources. A difference is `WARN` and the recorded fix is `qlb pi deploy`.
- `pi:extension-drift` (`src/checks/pi-extension-drift.ts`) hashes the installed extension and the two shared sources and compares that digest, and the recorded `pi.extensionHash`, with the extension inside `~/.qlb/app/current`. A mismatch is `FAIL` (`installed qlb-pi deployment hash differs from the current release`). No deployment record is `WARN` (`not deployed`).

## Codex go-live stages and the stop latch

Codex multi-account switching ships with manual switching on: `CODEX_SWITCH_COMMAND_ENABLED` (`src/codex-flag.ts`) is `true`. A dark build sets it `false`, and then the switch engine (`src/codex-switch.ts`) refuses every switch. It goes live in two stages, manual switches then automatic ones, each opened by an owner marker (`qlb codex stage start`) and judged from rows qlb already keeps: `switch_log`, `relogin_events` and the per-switch watch verdict.

The rules live in one pure module, `src/codex-stage.ts`: which rows are stops, what the latch admits, and whether a stage passed. The stop sweep (`src/codex-stop.ts`) runs those rules over the evidence and records each new stop once as a `latch-set` row. A recorded stop latches qlb: every new Codex switch and every refresh qlb starts of an owned Codex token is refused with `codex-stop-latched`, while the owner's recovery commands stay admitted. A latch log that cannot be read counts as set. Only the owner clears it, through the newest stop they reviewed (`qlb codex latch clear --through`). `qlb codex stage report` reads the same rules read-only. The Lean model in `proofs/codex-stop-latch/` states the latch properties, and its replayed cases run against `src/codex-stage.ts`.

Both stages need the L13 receipt (`codex.l13VerifiedAt`, read by `src/codex-l13-receipt.ts`), which only `qlb codex verify-l13 --complete` may write. That step is not built. Under decision D33 none, the receipt needs a record that Codex itself writes of one session refusing a stale refresh, and Codex CLI 0.174.0 writes none (`src/codex-session-refusal.ts`). So a flag-on build switches Codex by hand only: no stage can start, the stop sweep stays unarmed, and the Codex tick stays in maintenance (recovery and due watches, no usage read and no refresh, `codexPollGate` in `src/auto/openai-codex.ts`).

`qlb release install` swaps `~/.qlb/app/current`, but a running `qlb-auto` keeps the build it loaded. Every Codex install in `cutover` or `retired` therefore stops the agent with SIGTERM before the install and ends on doctor `auto:agent` PASS, which compares the agent's recorded build with the installed release. In `cutting-over` the lifecycle refuses the agent before its first tick (`switch:auto` is not admitted there), so the install ends when `qlb codex stage report` names the installed build and its flag.

The owner's steps, including "Install a build", manual switching and the return to dark, are in [CODEX-GO-LIVE-RUNBOOK.md](CODEX-GO-LIVE-RUNBOOK.md).

## Linux greenfield hosts

A Linux host never ran claude-swap, so it has no migration to make. It enters the `cutover` phase directly, through a marked row, and never leaves it. The plan calls this the greenfield path. The owner's steps are in [LINUX-PORT-RUNBOOK.md](LINUX-PORT-RUNBOOK.md).

- **The marked row.** A greenfield host's lifecycle row is an open `cutover` row with `note = 'greenfield'`, and window and drill fields that stay null. The readers report `greenfield: true` (`src/lifecycle-read.ts`), so `qlb lifecycle status` prints `cutover (greenfield)`, and doctor's `lifecycle:window`, `lifecycle:drill` and `cswap:agent` rows read N/A. Every other command is admitted exactly as `PHASE_RULES.cutover` says. A marked row was chosen over a new state, because a new state would change the schema on the Mac too.
- **The fence.** On a greenfield row, every claude-swap and trial-window command refuses `greenfield-no-cswap` (exit 3) in every form, dry runs and `--resume` included. The fence is checked in three places. Command entry (`greenfieldFencedCommand`, `src/app.ts`) reads the marker read-only before the command does any work. Admission (`greenfieldFenced`, first in `admissionRefusal`, `src/lifecycle.ts`) refuses before the `:dry-run` return. Every lifecycle `UPDATE` carries `NOT_GREENFIELD` in its `WHERE` clause, so no writer changes the row's state or marker, and `transition()` refuses `greenfield-no-transition`.
- **Init.** `qlb lifecycle init-greenfield --confirm-no-cswap-history` (`src/greenfield.ts`) is the only writer of the row and of the credential pin. Before it opens any store, it checks, in order: Linux, the stage, the owner's attestation, the `linux-file` backend and a readable machine id. Then it runs a read-only content check of the store and its backups (`src/store-content.ts`) and the claude-swap probes (`src/cswap-evidence.ts`). It opens the store, takes the Linux credential lock, creates or adopts `.credkey`, runs both checks again, and commits the row, the pin and the evidence record in one `BEGIN IMMEDIATE` transaction. A crash before the commit leaves no row and no pin, and the next init adopts the key. `greenfieldEntryDecision` is the pure entry rule, which the Lean model in `proofs/linux-greenfield/` replays.
- **The pin.** Config `credentials.backend` holds `{kind: 'linux-file', machineId, keyId}`, where `keyId` is a one-way HMAC of `.credkey` (`src/credential-pin.ts`). Every Linux credential read, write and delete checks it first, and refuses `credential-backend-unpinned`, `credential-backend-changed`, `credential-host-changed` or `credential-key-foreign` (exit 3). It catches a store copied from the Mac or from another Linux host, and a restored credential file and key. It does not catch a full clone of the virtual machine, which copies the machine id and the key with the files. [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md#the-linux-credential-pin) lists the refusals.
- **The stage constant.** `LINUX_PORT_STAGE` (`src/linux-stage.ts`) opens Linux in steps: `dark`, then `m1` (Claude Code auto-switching), then `m2` (everything else the Mac has). `src/cli.ts` checks its `LINUX_GATED` table before it loads `app`. Below `m1`, `init-greenfield` and every form of `qlb auto` refuse `linux-port-dark`. Below `m2`, the Codex credential commands, `qlb migrate` and the Pi migration commands refuse `linux-port-dark`, then `linux-m2-pending`. The stage is a source constant. No environment variable or config value opens it, so no intermediate build can start the agent before every M1 piece is in. macOS ignores it.
- **The agent.** On Linux, `qlb auto install-agent` writes the `qlb-auto.service` `systemd --user` unit (`src/auto-agent-systemd.ts`). Its `ExecStart` clears the user manager's environment with `/usr/bin/env`, sets an explicit list, and passes the agent the paths the install resolved (`--expect-*`). The agent compares them with its own resolution before it opens a store, and exits 78 on a difference. `RestartPreventExitStatus=78` keeps it stopped.

## Storage

`src/store.ts` uses Node's built-in `node:sqlite` (synchronous, so a `BEGIN IMMEDIATE` transaction is a straight-line code block with no awaits). The database (default `~/.qlb/qlb.db`) runs in WAL mode with `busy_timeout` and holds:

- `accounts` — accounts discovered by adapters (plus `grant_generation` for owned grants)
- `snapshots` — the gauge cache, one row per `(account, bucket)`; among non-provider readings it is upsert-guarded by `fetched_at`, while a direct provider reading replaces a non-provider reading regardless of order
- `usage_discrepancies` — retained provider-authority records for disagreeing provider and QLB-side percentages, plus malformed direct-provider percentages; `qlb doctor` reports their aggregate
- `config` — a generic `key`/`value` table; besides round-robin and failover state it holds one **persisted per-provider observation** under the key `observed:<provider>` (`observationConfigKey()` in `src/candidates.ts`), written by `qlb resolve`, `qlb refresh --allow-probe`, and `qlb status`. Each entry carries a monotonically increasing generation counter, the fetch outcome (`ok` / `failed`), and the normalized snapshots QLB saw — including per-account bucket readings — with a per-account `failed` flag set by refresh when a probe failed (`cached-after-failure` or an error snapshot). `qlb why` reproduces a pick from exactly this record.
- `decisions` — audit of every resolve (inputs, reason, mode, per-bucket ages), with the **additive** `strategy` and `provider` columns persisted on new rows (added by `ensureDecisionColumnsOn()` in `src/store.ts` via `ALTER TABLE`; the schema stays version-neutral so `user_version` remains 4, and legacy rows fall back to derived strategy/provider)
- `poll_claims` / `leases` — the two single-flight mechanisms above
- `migrations` — the credential-ownership journal
- `policies` — virtual-model → real-model mappings for the proxy
- `codex_stage_events` — the Codex go-live log: stage starts and closes, stops (`latch-set`, one per evidence pointer), clears and initializations; the stop latch is derived from it
- `codex_watch_verdicts` — one verdict per committed Codex switch (such as `confirmed`, `reverted` or `inconclusive`), written when its watch ends
- `overrides` — pin/reserve/drain-first rows, written and managed by `qlb override pin|reserve|drain-first|clear|list`; `qlb status` displays any active row, and `resolve` honors them (pin beats any strategy, reserved accounts are excluded, drain-first accounts are tried first)

Snapshot caching is *politeness*, not correctness: a caller reuses its last observation rather than re-fetching. Direct provider readings are authoritative over QLB-derived readings, so QLB keeps the provider value when the two disagree and records the conflict for `qlb doctor`; QLB-derived values remain display/cross-check data. Routing relies only on fresh direct provider readings; it never depends on data QLB generated itself.

The `qlb-pi` Pi extension's footer (`extensions/qlb-pi/footer.ts`) is a live, read-only view into this same store — the same `accounts`/`snapshots`/`decisions`/`migrations` rows described above, just rendered in Pi's status bar instead of `qlb status`. See [README · qlb-pi footer](../README.md#qlb-pi-footer) and [CLI.md · /qlb](CLI.md#qlb-pi-in-session-command) for what it shows and how to expand it.

## The proxy

`qlb proxy` starts a loopback-only HTTP helper (`src/proxy.ts`) that harnesses such as Claude Code or Codex CLI can be pointed at instead of their provider's endpoint:

- Binds `127.0.0.1` on an OS-assigned port; refuses any non-loopback bind.
- Generates a 32-byte random token per launch, persisted mode-0600 in `~/.qlb/proxy.json`; client tokens are compared constant-time; wrong `Host` headers and non-loopback peers are rejected; auth-failure rate limiting is local.
- Per request: resolves the harness's virtual model name against the `policies` table, runs the same selection path as `qlb resolve`, injects the selected account's credential, and forwards. Unmapped models fail closed with the exact remediation command in the error body — never a silent default.
- It is an on-demand helper, not a daemon: it exits after an idle timeout with zero in-flight requests, and never exits mid-stream.

Credentials for the proxy come from the Keychain **only** when that provider's migration journal says `QLB_OWNED` (or `RETIRED`); otherwise the proxy fails closed with a "not yet owned by QLB" error rather than silently falling back to reading native credential files.

## Design provenance

The design went through six rounds of adversarial review before implementation, including one mid-design pivot that replaced the local usage-tracking subsystem with the live-query model described above. That history, and what it fixed, is recorded in [DESIGN-HISTORY.md](DESIGN-HISTORY.md).
