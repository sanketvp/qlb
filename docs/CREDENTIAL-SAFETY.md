# Credential safety

QLB can optionally take **ownership** of your provider credentials — holding OAuth grants itself, refreshing them, and injecting them per request. That is the most useful thing it does and the most sensitive, so its rules around credentials are deliberately strict. This document explains exactly what QLB will and will not do, and what happens if it crashes at the worst possible moment.

## Where QLB stores the secrets it owns

QLB-owned grants (the `qlb:<provider>:<accountId>` items written by `qlb migrate`) live in an OS-specific backend. The public API (`keychainSet` / `keychainGet` / `keychainDelete`) is the same on every platform; only the storage changes.

| Platform | Backend | What actually protects the secret |
|---|---|---|
| macOS | Keychain via the `security` CLI | The macOS Keychain, unlocked with your login keychain. Strongest of the three. |
| Windows | DPAPI via PowerShell (`ConvertTo-SecureString` / `ConvertFrom-SecureString`), blobs in `%USERPROFILE%\.qlb\credentials-windows.json` | Data Protection API, bound to the Windows user login. Comparable in intent to Keychain: another logged-in user on the same machine cannot decrypt the blobs. |
| Linux | AES-256-GCM file at `~/.qlb/credentials-linux.json`, key in `~/.qlb/.credkey` (both mode 0600), whether or not `secret-tool` is installed | **Encrypted at rest, not OS-keychain-protected.** The key is a random 32-byte file that `qlb lifecycle init-greenfield` creates. Anyone who can read both files — the same user, root, or a copied home directory — can decrypt the secrets. There is no passphrase, TPM, or login-session binding. |

The Linux file store runs on servers and distros without GNOME Keyring. Do not treat it as equivalent to Keychain or DPAPI. QLB does not use libsecret on Linux: `init-greenfield` cannot prove a keyring holds no QLB items it did not make. Native (non-QLB) OpenRouter keys are looked up in the same backend (macOS: Keychain service `pi-openrouter`; Linux/Windows: service `pi-openrouter`, account `qlb`). QLB never writes that native item.

### The Linux credential pin

`qlb lifecycle init-greenfield` pins the store to its credentials: config `credentials.backend` records the backend (`linux-file`), this host's machine id and the id of `.credkey` (an HMAC that does not reveal the key). Every Linux credential read, write and delete first checks that pin in every store the command opens, against `/etc/machine-id` (the D-Bus copy only when that file is missing or empty) and the `.credkey` on disk. Only that check hands out the file store, bound to the key it verified, so a refused call reads, writes and creates nothing. The stores a command opens: for the commands whose `--db <path>` replaces the configured store (`DB_OVERRIDE_COMMANDS` in `src/credential-backends.ts`: `migrate`, `policy`, `codex gate`, `proxy`, `consume`, `retire native`, `native-resync`, `override`, `accounts` and `audit`), each store named with `--db`; for any other command line, the configured store (moved by `--db-path` or `--config`) and every store named with `--db`. A refusal is never read as an absent or unreadable credential: every catch around a credential call rethrows it first (`rethrowPinRefusal`, `src/credential-pin.ts`), and the command exits `3` with the code, which `qlb gate` prints as its bare stderr line. Four kinds of catch leave the refusal to the next credential call instead, each saying so: a stash body whose Keychain write or presence check falls back to the file (an issued successor's only copy), a refresh whose successor must reach its slot or the stash first, a compensation or switch rollback that records the failure and keeps every preimage, and a lost lock whose journal handling runs first. On Linux, `qlb doctor` stopped by a refusal still prints the `linux:credential-pin` row, which names the fix, and a `doctor:credential-rows` FAIL row with the refusal, then exits `3`. The refusals:

| Refusal | Meaning |
|---|---|
| `credential-backend-unpinned` | A store has no pin (a new host before `init-greenfield`, or a store copied from a Mac), or its pin cannot be read. |
| `credential-backend-changed` | The pin names a backend other than the Linux file store, or does not parse. |
| `credential-host-changed` | The pin was written on another host, or this host's machine id cannot be read. |
| `credential-key-foreign` | `.credkey` is missing, cannot be read, or is not the key the pin names: a restored or copied credential file and key. |
| `credential-backend-unverified` | Code reached the file store without the check. Only a QLB bug can cause this. |

Do not copy a store, a credential file or a key between hosts: each host makes its own logins. The pin does not detect a full clone of a virtual machine, which copies the machine id with the files; the clone procedure in [LINUX-PORT-RUNBOOK.md](LINUX-PORT-RUNBOOK.md) covers that case.

## The default is read-only

Out of the box, QLB never modifies a credential. The provider adapters *discover* credential sources — a pool JSON file, an `auth.json` entry, a Keychain service — and read them to fetch usage numbers. They do not write, move, rename, or refresh anything. If a grant is expired, QLB reports the account as needing re-login rather than trying to refresh a grant it doesn't own.

Ownership only ever changes through the explicit `qlb migrate` flow, and every mutating step is gated.

## The gates

1. **Explicit confirmation for real cutovers.** Any `qlb migrate stage|rehearse|commit|rollback|resume` that resolves to your real credential files is refused with exit code 2 unless you also pass `--confirm-real-cutover`:

   ```console
   $ qlb migrate stage
   REFUSED: resolved native / owner path is inside ~/.pi/agent/.
   This would perform a REAL Pi credential cutover.
   Pass --pool-file / --auth-json and --owner-file pointing at a temp copy,
   or pass --confirm-real-cutover if you truly intend to cut over live Pi.
   ```

   Tests and dry runs point the same commands at temp copies via `--pool-file` / `--auth-json` / `--owner-file` (or `--target-dir`) — the flag is not needed and not honored implicitly.

2. **A rehearsal before any real cutover.** The sequence is `stage → rehearse → commit`. Staging copies credentials into QLB's Keychain *in addition to* your native store (nothing native is touched) and writes a staging owner file that no consumer reads. Rehearsal makes a live authenticated call per account through the new path — **without refreshing anything** — and aborts with the native store untouched if any account fails. Only after a passing rehearsal does `commit` flip the switch.

3. **One atomic commit point.** "Who owns the credentials?" is decided by the existence of a single small owner file. The commit is an atomic rename of `qlb-owner.json.staging → qlb-owner.json` — a POSIX operation that either fully happens or does not happen. Everything before it is reversible staging; everything after it is idempotent cleanup (renaming the native store to `.pre-qlb`, writing sidecar metadata) that can be safely re-run by `qlb migrate resume`.

4. **A documented rollback path.** `qlb migrate rollback` restores a working native setup from QLB's *current* grants (not from a stale backup — see below), verifies them, renames the native files back into place, and only then removes the owner file. `qlb migrate resume` converges from any interrupted state in either direction.

## The crash-safety guarantee

The migration state machine (`src/migration.ts`) enumerates eleven crash points — seven on the way in, four on the way back — and proves the same invariant at each one: **a crash at any point resolves to "the native store still works" or "QLB works," never neither.** The mechanism is ordering, not luck:

- The native store is renamed to `.pre-qlb` only *strictly after* the owner-file commit. So there is no crash point where the owner file is absent (native harness inactive) *and* the native store has been renamed away.
- Rollback restores the native store *strictly before* unlinking the owner file. Same invariant in reverse.
- A crash mid-rehearsal or mid-staging leaves only a `.staging` file, which consumers ignore; `resume` cleans it up and the native store was never touched.
- A crash right after the commit leaves the owner file present and the native store merely unused — QLB works; `resume` finishes the bookkeeping idempotently.
- Disabling Pi's `extensions/anthropic-pool` directory has two bounded windows. F5: the owner entry exists and the directory has not moved yet, so the owned gate refuses `anthropic-pool-present` until `resume` moves it. B6: rollback has restored the directory but has not yet removed the owner claim, so the gate refuses `anthropic-pool-present` until rollback is run again. Re-running the same command converges. If both the live and disabled directories exist, or the disabled directory was recorded and then disappeared, rollback or resume refuses and leaves the owner claim in place.

`qlb migrate status` reports this state honestly — `state`, `ownerFile` (`absent`/`staging`/`present`), `nativeStore` (`intact`/`pre-qlb`/`both`/`missing`), and `piAtNextLaunch` (`native works` / `QLB works`) — so you can always see where you are before doing anything. Status, including `qlb migrate status --json`, is diagnostic. It is not a receipt. It omits `completeSetCommitment`, `sourceWitness`, and `accounts[].label`. After a successful Anthropic rehearsal, diagnostic detail may also include `identityProof` aliases and `5h` / `7d` readings. That detail is still not a receipt and does not authorize publication.

`qlb migrate receipt --provider anthropic --phase stage|rehearse|commit|failure --json` is the only migration receipt. It is an allowlisted projection of phase, schema version, success or refusal, a fixed code, member count, cycle-local aliases such as `member-0001`, and, for a successful rehearse, the finite `5h` and `7d` readings. A stage receipt succeeds only when the private journal binding and the staging binding are readable and equal and the current pool still admits to them. It then says `membership: "complete"` plus that count and those aliases. A rehearse receipt succeeds only when that binding still matches and the journal has a complete current-cycle identity proof for every alias. It does not print source identifiers, credentials, the commitment, a provider display name, or a raw error. Invalid membership is the fixed code `source-membership-invalid`. A profile that does not match the admitted member is `identity-mismatch`. A failed restage keeps the previous mirrored or validated recovery files and cannot produce a success receipt. A commit receipt succeeds only when the private post-owner admission marker matches the current cycle. Otherwise commit and failure use `proof-unavailable`, `source-witness-unavailable`, or `proof-stale`. Direct commit and forward resume admit only a fresh witness-bearing cycle whose identity proof is at most 300000 ms old. A planted `poolV2PublicationStarted` marker or a bare Anthropic v2 owner is not admission evidence and cannot publish a staging set that lacks a matching witness and proof. Receipt writes no journal row, staging file, owner file, or Keychain item and makes no provider call.

## Shared files are shadow-retained, not moved

Providers differ in how their credentials are stored, and QLB adapts rather than forcing one shape:

- **Anthropic pool file** (a dedicated multi-account file): QLB-owned on commit, and the native file is renamed to `.pre-qlb` as cleanup.
- **Shared `auth.json` entries** (xai, kimi-coding, openai-codex live as keys in one file used by other providers too): QLB **never deletes or renames that shared file**. The native entry is shadow-retained on disk; ownership is recorded in a per-provider owner file and the migration journal, and QLB's consumers prefer the Keychain copy for that provider.
- **OpenRouter's static API key**: lives in your Keychain under its original service name. QLB reads it and never writes that service at all.

`qlb pi repair` replaces one `auth.json` entry: the placeholder of a provider QLB owns, after a login or a removal took its place. Before it replaces an entry it keeps a byte-for-byte copy of the whole `auth.json` in `~/.qlb/backups/pi-replaced/` (directory mode 0700, file mode 0600) and syncs the copy and its directories to disk; any sync error stops the repair with `auth.json` unchanged. Such a file can hold live logins in plain text, those of other providers included. QLB never reads it back and never deletes it, and `qlb retire cswap` leaves it, so delete it when you no longer need it. See [`qlb pi repair`](CLI.md#qlb-pi-repair).

## Native credential drift: the shadow-retain tradeoff

For the shadow-retain providers (**xai, kimi-coding, openai-codex, openrouter** — and for any provider whose migration is only partially rolled out), QLB's owned credential is a *copy* of a credential that still exists natively and may still be used by native tooling. If anything else on the machine refreshes the same underlying account independently — a native extension, another CLI, a scheduled job — the provider may rotate the access token on each refresh, and each rotation silently invalidates QLB's frozen copy. The symptom is an authentication error (for example, `401 ... token has been revoked` or `401 token expired`) on a QLB-owned account, with QLB's own refresh machinery showing no involvement.

This is a known, **structural property of sharing credentials with native tooling**, not a bug to be fully eliminated. QLB's refresh locks and pre-write checks coordinate QLB's own processes; they cannot coordinate with a refresher that doesn't know QLB exists. The risk is mitigated, not removed:

- **Detection and auto-resync (shipped).** When an authentication failure occurs on a QLB-owned credential (for example a `401` in the proxy path), QLB compares its owned copy against the provider's current native credential — a SHA-256 fingerprint of the access token, never the token material itself. If the fingerprints **differ**, the native store refreshed independently: QLB overwrites its Keychain copy with native's current credential and retries the request **exactly once**. If the fingerprints are **identical**, the credential was genuinely revoked externally: QLB does **not** retry and surfaces the real error, because a retry would fail identically — the fix is re-authenticating the account through the **native tool's own login flow**. Each resync attempt (recovered or genuine-revocation) is written to the audit trail so the two cases stay distinguishable after the fact. The same compare-and-resync can be triggered manually at any time with `qlb native-resync --provider <p> --account <id>` (see [CLI.md](CLI.md#qlb-native-resync)).
- **`qlb doctor` surfaces drift proactively (shipped).** Doctor compares owned vs. native fingerprints for every QLB-owned account before anything fails, so drift is visible as a warning rather than discovered as an auth error:

  ```console
  $ qlb doctor
  [WARN] native-sync:acct-kimi: QLB Keychain copy DIFFERS from native for acct-kimi (kimi-coding) — native may have refreshed independently; next 401 will auto-resync
  ```

  (Account id illustrative; the message text is exactly what the code emits. A matching fingerprint prints a `[PASS]` line instead, and for rename-strategy providers like Anthropic whose native store is intentionally gone, doctor reports that no comparison is possible rather than warning — once it has a readable QLB Keychain copy to compare.)

  **`native-sync` scope while `pi-pool` is `QLB_OWNED` (fix in progress).** Doctor loads every `accounts` row (`SELECT id, provider, label FROM accounts` in `src/diagnostics.ts`) and passes that list to `inspectOwnedNativeDrift` (`src/native-resync.ts`). The function keeps a row when `migrationStoreNameFor(provider)` names a store whose state is `QLB_OWNED` or `RETIRED`. For Anthropic that store is `pi-pool`, so an owned pool makes the check walk every Anthropic database row: owned pool members, Claude Code switching accounts kept for `cswap-anthropic`, and historical non-members. The doctor read goes through `readOwnedCredentialFromKeychain`, which is the non-strict Keychain read. Both an absent item (`isCredentialNotFound`: Keychain status 44, or a message that the item was not found) and a read that failed for any other reason come back as `null`. `inspectOwnedNativeDrift` then emits one warning for both:

  ```text
  QLB_OWNED account <id> (anthropic): QLB Keychain copy unreadable
  ```

  A separate change, still in progress, scopes `inspectOwnedNativeDrift` to the accounts that are actual owned `pi-pool` members and reports a missing label separately from an unreadable label. That change is read-only: it does not modify database rows or credentials. Until it lands, a `native-sync` warning on a Claude Code switching account or a historical non-member is this scoping miss. Check it against `qlb migrate status` before treating it as a drifted owned grant.

- **Immediate manual fallback**: re-authenticate the affected account through the **native tool's own login flow**, then bring QLB's ownership of that credential back to a clean state. The credential-safety design has always treated native re-auth as the ultimate fallback — QLB never blocks the native tool from re-authenticating its own accounts, which is exactly what makes recovery straightforward when drift bites.

If you run both QLB-owned and native consumers against the same accounts simultaneously, treat an unexpected auth error on the QLB side as a likely native drift event first, and a QLB-side refresh failure second — check `qlb status` / `qlb doctor`, and check whether a native tool refreshed the account recently.

## Concurrent refreshes: fenced, not hopeful

Once QLB owns a grant, several processes may need to refresh it at once. A refresh token is single-use under rotation, so only one refresher may spend it. Each refresh path takes a cross-process lock, and reads the credential again under it. Before the write, the paths differ:

- **Claude** (`src/cc-consume.ts`, `src/cc-resync.ts`). An inactive slot holds its consume lock across the POST and releases the switch lock for it. It then takes the switch lock again and compares the stored bytes with the spent bytes by fingerprint before it writes. The active login takes the consume, switch, and Claude Code credential locks (`src/cc-locks.ts`) before the read and keeps them until the write. Immediately before the POST, and before each of the live write's Keychain and file writes, it checks that it still holds the credential locks (`assertA1Held`), and stops with `claude-lock-lost` when another process took one over. An inactive slot's stash rescue, which spends under the same locks, makes the same check before its POST. It does not compare the stored credential after the POST.
- **xAI and Kimi Coding** (`src/single-consume.ts`). The consume lock is held across the POST, and the stored bytes are compared by fingerprint before the write. For an item owned through `qlb migrate`, a generation CAS inside the SQLite transaction that writes the Keychain rejects a stale result. A heartbeat lease (`src/refresh-lease.ts`, `src/store.ts`) prevents a second POST while it is live, and the same transaction rejects a result when the lease row no longer names the caller. An expired lease does not reject a write on its own.
- **Codex** (`src/codex-consume.ts`). The consume and switch locks are held, and a slot fingerprint CAS inside the SQLite transaction that writes the Keychain rejects a stale result.

When a check rejects a result that the provider already issued, QLB stashes that successor. A later consume adopts the stash while the stored credential still holds the spent refresh token.

One window remains: after the provider spent the token and before QLB stored or stashed the successor, roughly one HTTP round-trip. A hard kill, a power loss, or a response that never arrives in that window loses the grant, and so does a failure of both the write and the stash. The next refresh then reports a dead grant, and the account needs a new login. [ARCHITECTURE.md](ARCHITECTURE.md#credential-ownership-and-the-fenced-refresh) lists the crash points.

## One machine per login

Every lock, fence and journal above coordinates processes on one machine. QLB keeps its database, slots and stored credentials per machine, and machines coordinate nothing: each reads usage and switches on its own. A Claude or Codex refresh can rotate the refresh token, so when two machines hold and refresh the same login, one spends a token the other still holds, and that machine's copy dies. Neither machine sees the other's switches either.

So a login belongs to exactly one machine. Two machines may manage the same accounts only when each makes its own logins: a fresh `/login` in Claude Code or `codex login` on that machine, then `qlb claude add` or `qlb codex add` there. Each login is a separate grant with its own refresh token, so neither machine can spend the other's.

No QLB command moves a credential between machines, and none will be added. Never copy any of these from one machine to another:

- `~/.qlb`: the store, `credentials-linux.json`, `.credkey`, stashes and `backups/`;
- the live logins: `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.pi/agent/auth.json`;
- a Keychain item or Keychain export.

QLB cannot tell a copied login from a fresh one, so this rule is the main guard. On Linux, the credential pin also refuses a store or a credential file and key copied from another host (see "The Linux credential pin"), but not a full clone of the virtual machine. [LINUX-PORT-RUNBOOK.md](LINUX-PORT-RUNBOOK.md) has the onboarding (S5) and clone procedures.

## Proxies fail closed, too

The loopback proxy injects a credential per request — but only for providers whose migration journal says `QLB_OWNED` (or `RETIRED`). For anything else it returns a clear "not yet owned by QLB" error instead of silently falling back to reading native credential files. The proxy itself is loopback-only, token-authenticated, and its token is never written to the database.

**Consume Option B (Anthropic / Claude Code)** is a separate path, and production keeps it off. When the `cswap-anthropic` journal is `CONSUMED`, the proxy still returns unavailable before reading a Claude Code credential, because that cache is not a credential-attributable provider quota reading and no token is injected or refreshed. Pi is different: it reads the active Claude Code Keychain item and never writes or refreshes it. A missing or stale quota reading is unknown and the request is allowed; Pi refuses that read only when a fresh provider reading for `cswap-active` or the recorded anthropic active login shows the login is exhausted. An expired token is refused, and a 401 re-reads the item once. Other providers are unchanged and still require `QLB_OWNED`/`RETIRED`. The command and journal behavior are documented under [`qlb consume`](CLI.md#qlb-consume). Enabling that path while `pi-pool` is owned is refused; see [One Anthropic refresher](#one-anthropic-refresher).

## One Anthropic refresher

Anthropic OAuth rotates the access token on refresh. Two refreshers on the same grants — QLB's owned pool and Claude Code's native pool — invalidate each other's copies. That is the September 8 failure mode in [DESIGN-HISTORY.md](DESIGN-HISTORY.md). The R1b cutover keeps exactly one of them live: `pi-pool` is `QLB_OWNED` (`ownerFile: present`, journal detail `anthropicPoolExtension: disabled`) and `cswap-anthropic` stays `NATIVE`. Switching runs as `qlb auto` under LaunchAgent `com.modus.qlb-auto`. The native Claude pool refresh agent `com.modus.claude-pool-refresh` stays disabled. The procedure is [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md).

`DUAL_OWNERSHIP_REFUSED` in `src/app.ts` is the command-line half of that boundary. `qlb consume enable` exits 1 when `pi-pool` is `MIRRORED`, `VALIDATED`, `QLB_OWNED`, or `RETIRED`, or when `~/.pi/agent/qlb-owner.json` claims Anthropic. A malformed or unreadable owner file counts as a claim; an absent file does not. Forward `qlb migrate stage|rehearse|commit|resume --provider anthropic` exits 1 with the same code while `cswap-anthropic` is `CONSUMED`. `status` and `rollback` still run.

`decidePiMode` in `extensions/qlb-pi/consume.ts` is the in-process half. Pi chooses its Anthropic mode at startup. A malformed owner file is `conflict`. A valid owner file, or `QLB_PI_REHEARSAL=1`, is `owned` only when the consume journal is provably `NATIVE`; any other journal beside that claim is `conflict`. `conflict` registers a stub that returns an error and does not restore `anthropic-pool`. Restart Pi after `qlb consume enable` or `disable`; a session that is already running keeps the mode it chose at launch.

## Pi calls fail closed (S30)

`qlb gate` prints a live credential only for a verified Pi parent. `tokenCallAllowed` (`src/token-guard.ts`) is the predicate. `runPiGate` (`src/pi-gate.ts`) evaluates it before the store opens and before any grant is read.

An unauthorized call fails closed:

```console
$ QLB_PI_TOKEN_CALL=1 qlb gate anthropic --json --no-refresh
token-call-refused
```

The process exits `3`. Stdout is empty. The token, account id, and parent command line are absent from both streams. The stderr line is the fixed cause `token-call-refused`. `--json` does not turn the refusal into a JSON document, and `--no-refresh` is never applied because credential resolution does not start.

`extensions/qlb-pi/active-access.ts` allowlists `token-call-refused` in `FIXED_CAUSE_CODES`. When Pi surfaces the refusal, `qlbUnavailable` keeps that code:

```text
QLB unavailable for anthropic — run qlb doctor (token-call-refused)
```

A cause that is not on the allowlist would be rewritten to `unknown`. The allowlist exists so the operator sees the real refusal.

Each `ps` read in the guard's own parent check (`psParent`, `src/token-guard.ts`) has a deadline (`PS_DEADLINE_MS` in `src/process-sighting.ts`); the Pi RPC check keeps its own 2 s `EXEC_TIMEOUT_MS` and refuses as `token-call-refused`, as does every Linux `/proc` read, which both checks share. A `psParent` read that does not answer in time is killed, and the gate refuses with exit `3`, empty stdout and the fixed cause `token-call-ps-timeout`, also on the allowlist. An unverified parent never gets a credential, and a stalled `ps` never hangs the Pi request.

What counts as a verified parent, from `tokenCallAllowed` and `piRpcCallAllowed` (`src/pi-rpc-guard.ts`):

- `QLB_PI_TOKEN_CALL` is exactly `1`. Any other value, including an unset variable, is a refusal.
- stdin and stdout are not TTYs. An interactive shell is a refusal even with the marker set.
- Interactive Pi sets `process.title` to `pi`. On macOS, libuv overwrites the argv buffer `ps` prints, so `ps comm` and `ps command` are both `pi` while `ps ucomm` stays `node`. The guard accepts that parent only when `ucomm` (macOS `ps ucomm`, or the Linux `/proc/<pid>/exe` basename) is `node`, `nodejs`, or `node.exe`, and `locatePi` resolves `@earendil-works/pi-coding-agent`. A snapshot whose `ucomm` is the title, with Node attested only by a separate executable field, is refused. An argv that still looks like a command line is accepted only when it is Node running a script inside that package's `dist`, in the RPC guard's strict shape (`scriptFromNodeCommand`, `src/pi-rpc-guard.ts`): the script comes first or right after a leading `--`, no other Node option precedes it (a value-taking option such as `--diagnostic-dir` could name the script while Node runs the next word), and no code-injecting option follows it (`-e`, `-p`, `-r`, `-i`, `-`, `--require`, `--eval`, `--print`, `--import`, `--loader`, `--experimental-loader`, `--env-file`, `--env-file-if-exists`, `--experimental-config-file`, `--experimental-default-config-file`; Node reads the last four even after the script). This path does not read `NODE_OPTIONS`; only the RPC path does.
- Pi RPC sets `process.title` to `pi-rpc`. The title alone is a refusal. `piRpcCallAllowed` requires `comm` and `command` exactly `pi-rpc`, `ucomm` of `node` or `nodejs`, exactly one ELF or Mach-O Node text executable from `lsof -a -p <pid> -d txt -Fn`, `PI_CODING_AGENT=true`, `AI_AGENT=pi`, and `dist/rpc-entry.js` or `dist/bundle/rpc-entry.js` inside the package root. `tokenCallAllowed` calls that function after the marker and TTY checks. Production does not pass the interactive parent snapshot into it, because that snapshot has no `lsof` text executable and would refuse a real RPC parent. The RPC module reads no credentials and writes no logs.
- On Linux, `prctl` makes `comm` the title as well, so both checks read the parent from `/proc/<pid>` instead of `ps` and `lsof`, with the one reader `readPiRpcParent`, and only from Linux port stage `m2`; before it, the gate refuses every parent. The general check (`linuxParent`, `src/token-guard.ts`) keeps a parent only when `exe` is a Node binary (`isNodeExecutable`), so a non-Node program started through a symlink named `node` is refused. `exe` stands for both `ucomm` and the text executable. `cmdline` counts only when its NUL-separated fields join with single spaces into exactly the argv the checks split back: a field holding whitespace, a quote or a control character, an empty field before the last, or bytes that are not UTF-8 refuse. That read runs through `cat` under a 2 s deadline. The guard reads `/proc` only when its `/proc/self/status` `NSpid:` is one field equal to the gate's own pid (`procfsIsProven`, `src/process-sighting.ts`), so `/proc/<ppid>` is the gate's parent and not a process of another pid namespace.

`test/token-guard-process-title.test.ts` (PR #440) is the regression suite for the macOS overwrite. It sets `process.title` to `pi` and to `pi-rpc`, records that `ps` argv becomes the title while the text executable stays `node`, and on macOS records that `ps ucomm` stays `node`. A live `pi-rpc` title whose `ucomm` is the title and whose text executable is absent stays refused. The interactive acceptance is in `src/token-guard.ts` (PR #439), the RPC verifier is the standalone module `src/pi-rpc-guard.ts` (PR #442), and `tokenCallAllowed` calls `piRpcCallAllowed` (PR #443). PR #441 put `token-call-refused` on the extension allowlist so the gate's exit-3 cause survives into the Pi error event.

## Retiring a native store comes last

Even after QLB owns your credentials, the original native stores for harnesses like Claude Code or Codex CLI are left in place until a production soak gate passes: `qlb retire native status` checks for `QLB_OWNED` state, at least 7 days since commit, and at least 20 clean decisions with zero auth errors — and `qlb retire native execute` additionally demands `--confirm-real-retirement`. Until then, "turn QLB off" is just "stop pointing the harness at it," and the native credentials work exactly as before.

## Summary

| Concern | Mechanism |
|---|---|
| Accidental credential changes | Adapters are read-only by construction; ownership only via `qlb migrate` |
| Migration receipt | `qlb migrate receipt` is the only receipt and is allowlisted; `qlb migrate status --json` is diagnostic and is not a receipt |
| Real cutovers | Refused without `--confirm-real-cutover` (exit 2) |
| Trying before committing | `stage` (reversible) → `rehearse` (live proof, no refresh) → `commit` |
| Crash during cutover | Single atomic rename as commit point; 11 enumerated crash points each resolve to "native works" or "QLB works"; `resume` converges |
| Changing your mind | `rollback` restores native from current grants, verified, before the owner file is removed |
| Concurrent refreshes | One consume lock per account, then a check that the stored credential is the one that was spent or locks held to the write, and a stash for an issued successor that cannot be written. See [Concurrent refreshes](#concurrent-refreshes-fenced-not-hopeful) |
| Stale backups | Never trusted: rollback re-exports QLB's *current* grants; backups are used only with a fingerprint proving they were never rotated |
| Proxy credential access | Fails closed unless the journal says `QLB_OWNED`/`RETIRED` |
| Two Anthropic refreshers | `pi-pool` `QLB_OWNED` and `cswap-anthropic` `NATIVE` are mutually exclusive; `qlb consume enable` and forward `qlb migrate` exit 1 with `DUAL_OWNERSHIP_REFUSED`, and `decidePiMode` enters `conflict` if both are claimed. See [One Anthropic refresher](#one-anthropic-refresher) |
| `qlb gate` from an unverified parent | Exit `3`, stderr `token-call-refused` (or `token-call-ps-timeout` when `ps` stalls), empty stdout, no credential. See [Pi calls fail closed (S30)](#pi-calls-fail-closed-s30) |
| Native store removal | Last step, gated on a 7-day / 20-clean-decision soak plus an explicit flag |
| Native refresh invalidating QLB's copy (shadow-retain providers) | Structural risk of shared credentials, mitigated not eliminated; see [Native credential drift](#native-credential-drift-the-shadow-retain-tradeoff) — drift is fingerprint-detected and auto-resynced (one retry) on the next 401, surfaced proactively by `qlb doctor`, and manually triggerable via `qlb native-resync`; a fingerprint-identical (genuinely revoked) credential still requires native re-auth |
| `native-sync` on non-member Anthropic rows | Current doctor check walks every Anthropic `accounts` row once `pi-pool` is owned and reports a missing Keychain item as unreadable. A read-only follow-up scopes `inspectOwnedNativeDrift` to owned `pi-pool` members and separates "not found" from "unreadable". No database rows or credentials are modified |
