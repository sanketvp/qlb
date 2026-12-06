# R1b cutover runbook

Operator steps for the live QLB-owned Pi pool. Commands, flags, and exit codes below match `src/` on `main` after Gate 6 (PRs #439, #441, #442, #443, and #440). Paths use `~/` and `<uid>` (`id -u`). This page does not contain account identifiers, machine pids, or credentials.

The steady state after Gates 5, 6, and 7:

- Journal store `pi-pool` is `QLB_OWNED`, with `ownerFile` `present`, `detail.anthropicPoolExtension` `disabled`, and `piAtNextLaunch` `QLB works`.
- LaunchAgent `com.modus.qlb-auto` is bootstrapped and writes `~/.qlb/auto.log`.
- Journal store `cswap-anthropic` is `NATIVE`. LaunchAgent `com.modus.claude-pool-refresh` stays unloaded. This repository does not install that agent.

`pi-pool` ownership and cswap consume exclude each other. The rule is under Gate 7 below.

Pi's `xai`, `kimi-coding` and `openrouter` move to QLB through [PI-PROVIDERS-CUTOVER-RUNBOOK.md](PI-PROVIDERS-CUTOVER-RUNBOOK.md).

## Prerequisites and release install

- Node.js 22 or newer, on macOS for the LaunchAgent steps.
- A clean git checkout. `qlb release install` reads `HEAD` only when `git status --porcelain` is empty.
- Pi's agent directory at `~/.pi/agent/` (`anthropic-pool.json`, `auth.json`, `qlb-owner.json`).

`scripts/install.sh` builds the checkout and optionally `npm link`s it. The production binary is the release tree:

```bash
npm ci
npm run build
node dist/cli.js release install
qlb pi deploy
```

`node dist/cli.js release install` is `qlb release install [--sha <sha>]` (`src/commands/release.ts`). It copies the build to `~/.qlb/app/<sha>`, writes `release.json`, and points `~/.qlb/app/current` at that directory. A dirty worktree exits 1 with `qlb release: source tree is dirty`. A `--sha` that disagrees with the compiled build stamp exits 3.

`qlb pi deploy` (`src/commands/pi-deploy.ts`, optional `--dry-run` and `--json`) copies `extensions/qlb-pi`, `src/redact.ts`, and `src/pi-owner-document.ts` from `~/.qlb/app/current` into `~/.pi/agent/extensions/qlb-pi`. Shared sources are written beside the real extensions directory. It records `pi.deployedAt` and `pi.extensionHash`. When `qlb` is not on `PATH`, run `node ~/.qlb/app/current/dist/cli.js pi deploy`. A missing `current` tree exits 1 and tells you to run `qlb release install` first. After a deploy that matches the release, `qlb doctor` reports:

- `pi:extension` `PASS`
- `pi:extension-drift` `PASS` (`installed qlb-pi deployment hash matches the current release`)

Use the `qlb` on `PATH` when it is this release. The LaunchAgent always runs `~/.qlb/app/current/dist/cli.js`.

## Gate 5 (cutover)

Live paths under `~/.pi/agent/` require `--confirm-real-cutover`. Without it, `qlb migrate` exits 2 and prints `REFUSED: resolved native / owner path is inside ~/.pi/agent/.` Default `--provider` is `anthropic`. Default files are `~/.pi/agent/anthropic-pool.json`, `~/.pi/agent/auth.json`, and `~/.pi/agent/qlb-owner.json`.

Forward migrate exits 1 with `DUAL_OWNERSHIP_REFUSED` while `cswap-anthropic` is `CONSUMED`. `qlb consume status --provider anthropic` must print `cswap-anthropic: NATIVE` before stage.

```bash
qlb migrate stage --provider anthropic --confirm-real-cutover
qlb migrate receipt --provider anthropic --phase stage --json
qlb migrate rehearse --provider anthropic --initial-active <alias> --confirm-real-cutover
qlb migrate receipt --provider anthropic --phase rehearse --json
qlb migrate commit --provider anthropic --confirm-real-cutover
qlb migrate receipt --provider anthropic --phase commit --json
qlb migrate status --provider anthropic --json
```

`<alias>` is required on Anthropic rehearse. Aliases are `member-0001`, `member-0002`, and so on, in pool order (`memberAlias` in `src/anthropic-complete-set.ts`). The stage receipt lists them. Pass the alias whose member is the current Anthropic `active_login`. Omitting `--initial-active`, or passing any other alias, prints `qlb migrate rehearse: initial-active-invalid` and exits 3. The journal is rewritten to `MIRRORED` with `rehearseRefusal.code` `initial-active-invalid`. `--initial-active` is rejected on `stage`, `commit`, and any provider other than `anthropic`.

Each receipt exits 0 when `disposition` is `success` and exits 1 when it is `refused`. A successful rehearse receipt includes one `5h` and `7d` pair per member. Receipts print aliases. They do not print tokens or account ids.

Commit parks `~/.pi/agent/extensions/anthropic-pool` at `~/.pi/agent/extensions-disabled-by-qlb/anthropic-pool` and journals `anthropicPoolExtension: "disabled"` (`disableAnthropicPoolExtension` in `src/migration.ts`). Both directories present refuses with `anthropic-pool-dir-ambiguous` and moves nothing.

`qlb migrate status --provider anthropic` then includes these lines (it also prints `native` and `resume`):

```text
store:     pi-pool
state:     QLB_OWNED
owner:     present
pi next:   QLB works
```

The JSON fields are `store`, `state`, `ownerFile` (`present`), `piAtNextLaunch` (`QLB works`), and `detail.anthropicPoolExtension` (`disabled`).

## Gate 6 (live smoke and S30 guard)

Gate 6 is PRs [#439](https://github.com/sanketvp/qlb/pull/439), [#441](https://github.com/sanketvp/qlb/pull/441), [#442](https://github.com/sanketvp/qlb/pull/442), [#443](https://github.com/sanketvp/qlb/pull/443), and [#440](https://github.com/sanketvp/qlb/pull/440):

- #439 accepts interactive Pi after `process.title = "pi"` hides argv (`INTERACTIVE_PI_PROCESS_TITLE` in `src/token-guard.ts`). On macOS, `ps` `comm` and `command` become `pi` while `ucomm` stays `node`.
- #442 adds `src/pi-rpc-guard.ts`. `piRpcCallAllowed` accepts a parent titled `pi-rpc` only when `QLB_PI_TOKEN_CALL` is `1`, stdio is not a TTY, and the kernel comm, Node text executable, Pi env signals, and an RPC entry under the located Pi package agree.
- #443 calls `piRpcCallAllowed` from `tokenCallAllowed` before the interactive-title checks.
- #441 keeps `token-call-refused` on the fixed cause list in `extensions/qlb-pi/active-access.ts`, so the extension shows that cause instead of `unknown`.
- #440 is the macOS `process.title` regression suite, `test/token-guard-process-title.test.ts`.

`gate` is admitted in lifecycle phases `cutting-over`, `cutover`, and `retired` (`src/lifecycle.ts`). Another phase exits 3 first, with stderr `qlb gate: refused: …`, and never reaches the token guard.

### Live smoke

Start one Anthropic Pi turn with smoke mode set:

```bash
QLB_PI_OWNED_SMOKE=1 pi
```

The extension (`extensions/qlb-pi/index.ts`) then calls `qlb gate anthropic --json --no-refresh` with `QLB_PI_TOKEN_CALL=1`. `ownedSmokeResync` in `extensions/qlb-pi/auth-retry.ts` returns `owned-smoke-no-retry`, so a 401 does not open a second gate read.

Confirm the smoke receipt and the outcome log:

```bash
qlb migrate receipt --provider anthropic --phase smoke --json
```

Exit 0 when `disposition` is `success`. A success object has `phase` `smoke`, `servedAlias`, `matchesInitialActive`, and `servedAfterCommit: true` while the journal state is `QLB_OWNED`. Exit 1 when `disposition` is `refused`. The served account id is used for matching and is not printed.

`~/.qlb/outcomes.jsonl` (mode 0600) gains one JSON object per owned turn: `ts`, `accountId`, `model`, and `outcome`, plus `error` when the turn failed (`recordOutcome` in `extensions/qlb-pi/index.ts`). `after_provider_response` lines add `kind`, `provider`, and `status`. The file is an audit log. It does not store tokens.

### S30 negative shell check

A shell is not Pi, so the same env var must be refused. From a normal shell:

```bash
stdout=$(mktemp)
stderr=$(mktemp)
set +e
QLB_PI_TOKEN_CALL=1 qlb gate anthropic --json --no-refresh >"$stdout" 2>"$stderr"
code=$?
set -e
test "$code" -eq 3
test ! -s "$stdout"
grep -qx 'token-call-refused' "$stderr"
rm -f "$stdout" "$stderr"
```

`tokenCallAllowed` returns false when stdio is a TTY or the parent is not Pi (`src/token-guard.ts`). `runPiGate` (`src/pi-gate.ts`) writes `token-call-refused` to stderr and returns 3 before it opens the store or reads a credential. `--json` is accepted and does not change that refusal. `--no-refresh` is valid only for `anthropic`. Stdout stays empty because `deliverSecret` runs only after the guard passes. The stderr line is the fixed cause code, so the check prints no secret.

## Gate 7 (`com.modus.qlb-auto` activation)

Run this only after Gate 5 shows `pi-pool` `QLB_OWNED` and `cswap-anthropic` `NATIVE`.

```bash
qlb auto install-agent
launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/com.modus.qlb-auto.plist
```

`qlb auto install-agent` (`src/commands/auto.ts`) writes `~/Library/LaunchAgents/com.modus.qlb-auto.plist` (mode 0600). `ProgramArguments` are the current Node, `~/.qlb/app/current/dist/cli.js`, and `auto`. `StandardOutPath` and `StandardErrorPath` are both `~/.qlb/auto.log`. The label is `com.modus.qlb-auto`. `RunAtLoad` is true and `ThrottleInterval` is 60, matching the agent's 60-second loop (`INTERVAL_MS` in `src/auto.ts`).

Confirm the agent:

- `~/.qlb/auto.log` grows with lines `auto: stay(…)`, `auto: switch(…)`, or `auto: parked(…)`. An `auto: slot-dead(…)` line means that Claude account needs a new login: log in to Claude Code as that account, then run `qlb claude add --replace <id>`. Leave `qlb auto` running. If a tick switches accounts before the command runs, the command refuses and names `qlb claude restore-unclaimed <stash> <id>`, or tells you to run `qlb doctor`, whose `claude:unclaimed` row names it. See [Re-login while qlb auto runs](CLAUDE-SWITCHING.md#re-login-while-qlb-auto-runs).
- In lifecycle phase `cutover` or `retired`, `qlb doctor` includes `[PASS] auto:agent: automatic agent heartbeat is current`. The check reads config key `auto.heartbeatAt`. It fails when that value is missing, more than 60 seconds in the future, or older than 5 minutes (`src/checks/auto-agent.ts`). With a release installed under `~/.qlb/app/current`, it also reads the `build` in `auto.agentTick` and fails `stale-build` when the agent's compiled modules are not that release's `dist`, or `build-unknown` when the last tick records no build or is older than 5 minutes; both name the fix: stop the agent with `launchctl kill SIGTERM`, wait until `launchctl print` shows no pid, then `launchctl bootout`, `launchctl bootstrap` and `qlb auto ready`, as "Install a build" in [CODEX-GO-LIVE-RUNBOOK.md](CODEX-GO-LIVE-RUNBOOK.md) describes. A `current` link naming a release with no `dist` fails `build-unknown` and asks for `qlb release install`.
- `qlb consume status --provider anthropic` prints `cswap-anthropic: NATIVE`.
- `qlb doctor` exits 0. Exit 1 means overall is `FAIL` (`src/app.ts`). `WARN` still exits 0.

### `cswap-anthropic` stays `NATIVE`

`qlb consume enable --provider anthropic` while `pi-pool` is `MIRRORED`, `VALIDATED`, `QLB_OWNED`, or `RETIRED`, or while `~/.pi/agent/qlb-owner.json` claims Anthropic, exits 1. Stderr is:

```text
qlb consume enable: DUAL_OWNERSHIP_REFUSED — Pi's Anthropic accounts are QLB-owned (pi-pool QLB_OWNED). Roll back with `qlb migrate rollback --provider anthropic` first.
```

The journal is left unchanged. `decidePiMode` (`extensions/qlb-pi/consume.ts`) returns `owned` only when the owner file claims QLB and the consume journal is `NATIVE`. `CONSUMED`, or an unreadable journal, with that owner file returns `conflict`. Pi then registers an error-only Anthropic provider (`CONSUME_ERRORS.conflict`).

Leave `com.modus.claude-pool-refresh` unloaded for the same reason: cswap must not refresh Claude pool credentials beside a QLB-owned Pi pool.

`qlb consume` requires `--provider anthropic`. `status` with no row prints `cswap-anthropic: NATIVE`. `--json` prints `{"provider":"anthropic","store":"cswap-anthropic","state":"NATIVE"}`.

## Post-cutover `qlb doctor`

```bash
qlb doctor
```

Exit 0 when `Overall` is `PASS` or `WARN`. Exit 1 when `Overall` is `FAIL`. Default doctor does not call providers; `--live` opts into network reads.

Expect these after the steps above:

| Check | Expected |
|---|---|
| `pi:extension` | `PASS` when doctor can see this checkout and the deployed files match it |
| `pi:extension-drift` | `PASS` when the installed hash matches `~/.qlb/app/current` |
| `auto:agent` | `PASS` once `com.modus.qlb-auto` has written a fresh `auto.heartbeatAt` in phase `cutover` |
| `native-sync:<account>` | May be `WARN` until the follow-up below lands |

`native-sync` is `inspectOwnedNativeDrift` (`src/native-resync.ts`), called from `src/diagnostics.ts`. It selects every `accounts` row whose provider store is `QLB_OWNED` or `RETIRED`. Anthropic's store name is `pi-pool`, so an owned pool also compares Claude Code switching accounts and historical Anthropic rows. An unreadable owned copy is reported as `QLB Keychain copy unreadable`, and a missing shadow-retain native credential as `native credential not found`. A native store that exists but cannot be read or parsed is a `WARN` with `native store unreadable: <code>` for every provider, including the Anthropic pool. A separate change, still in progress, will limit that scan to owned `pi-pool` members and will report a missing Keychain label separately from an unreadable one. That change does not delete database rows or credentials. A `WARN` on `native-sync:*` does not by itself make `qlb doctor` exit 1.

## Re-run a failed window

Use this once, when the first cutover window (generation 0) has ended and `qlb report cutover` failed one of its window rows. [`qlb cutover remeasure`](CLI.md#qlb-cutover-remeasure---note-why---json) keeps that window in the history and starts a new seven-day window, generation 1. A lifecycle gets one replacement, and no command undoes it. The owner script, with its go/no-go gates, the fire-drill rehearsal that comes first and the run log, is step C4 in §8.4 of the cutover trial plan (rev 4.3). This section lists the commands and what each must show.

Before you start, confirm all of these:

- The window has ended: `qlb lifecycle status --json | jq .window.end` is earlier than now.
- No drill is active, and no `qlb retire cswap` or other drill command is running.
- The automatic agent runs: `qlb auto ready` exits `0`.

1. Run the report on the ended window and keep its output:

   ```bash
   mkdir -p ~/.qlb/reports
   qlb report cutover --json > ~/.qlb/reports/cutover-gen0.json; echo "exit $?"
   jq -r '.rows[]|select(.status=="FAIL" or .status=="EXTEND")|"\(.status) \(.group) \(.name)"' ~/.qlb/reports/cutover-gen0.json
   ```

   Continue only when it exits `1` and a window row, such as `AC18:relogins`, is `FAIL`. If it exits `3` with `window-changed`, run it again. A report that fails only receipt rows, such as the doctor row, is not a reason to remeasure: a new window does not change them, and remeasure refuses `last-outcome-receipt-only`.

2. Replace the window. Run `qlb auto ready` immediately before it:

   ```bash
   qlb auto ready --json; echo "exit $?"
   qlb cutover remeasure --note "<why the window failed>" --json; echo "exit $?"
   ```

   Expect `"generation":1` and exit `0`. The note is stored in the history; write the failing row and its cause, never a credential or an account address.

3. Confirm the new window:

   ```bash
   qlb lifecycle status --json | jq -c '{cutoverAt, windowEnd, window, extendedAt, drillBeganAt, drillDoneAt}'
   qlb report cutover; echo "exit $?"
   ```

   `cutoverAt` is unchanged, `window.generation` is `1`, `windowEnd` is seven days after the remeasure, and the extension and drill fields are `null`. The report refuses `window-not-ended` and exits `3` until the new window ends.

If remeasure exits `3`, it wrote nothing:

| Code | Next step |
|---|---|
| `agent-not-ready` | Read its `state`, get `qlb auto ready` to exit `0`, then run step 2 again. |
| `drill-busy`, `retirement-locked` | Wait for the other command to finish, then run step 2 again. |
| `last-outcome-missing` | Run step 1 again: the latest report does not belong to this window. |
| any other code | Stop and report. The [CLI reference](CLI.md#qlb-cutover-remeasure---note-why---json) names each cause. |

Exit `1` means an error stopped the command. Run `qlb lifecycle status --json`: `window.generation` `1` means the replacement committed, and `0` means nothing was written. Either way, stop and report the error.

Run the fire drill and the final report in the new window as the plan's §8.6 and §8.7 describe. Each report then also lists the replaced window as an `INFO` row `history:window-0`.

## Rollback

Stop the switching agent before hand-back so a tick cannot run during restore. `<uid>` is `id -u`:

```bash
launchctl bootout gui/<uid>/com.modus.qlb-auto
qlb migrate rollback --provider anthropic --confirm-real-cutover
```

`launchctl bootout gui/<uid>/com.modus.qlb-auto` is the command in `src/auto-agent-control.ts` and `src/commands/undo-cswap.ts`. A job that is already gone makes `launchctl` exit 3; `qlb auto drill-begin` treats that status as stopped.

`qlb migrate rollback` on the live `~/.pi/agent/` files needs `--confirm-real-cutover` (exit 2 without it). `status` and `rollback` still run while consume is enabled. `stage`, `rehearse`, `commit`, and `resume` do not.

Post-commit rollback (`continueRollback` in `src/migration.ts`):

1. Restores `~/.pi/agent/anthropic-pool.json` from `anthropic-pool.json.pre-qlb` when the native file is absent and the `.pre-qlb` file exists.
2. Moves `extensions-disabled-by-qlb/anthropic-pool` back to `extensions/anthropic-pool` when commit had parked it there (`restoreAnthropicPoolExtension`). Both directories present refuses with `anthropic-pool-dir-ambiguous`.
3. Removes the Anthropic owner claim, then journals `VALIDATED` with `rolledBackFrom` `post-commit`.
4. With the owner file absent and the native pool file present, `piAtNextLaunch` is `native works`.

A crash after rollback intent is journaled resumes with:

```bash
qlb migrate resume --provider anthropic --confirm-real-cutover
```

`resume` continues a rollback that already has `intent` `rollback`. It does not start one.

Pre-commit rollback (journal still `MIRRORED`, owner file only at `qlb-owner.json.staging`) deletes the staging Keychain copies and the staging file, journals `NATIVE` with `rolledBackFrom` `pre-commit`, and leaves the native pool file in place.

Confirm:

```bash
qlb migrate status --provider anthropic
qlb consume status --provider anthropic
```

Expect `owner` `absent`, `pi next` `native works`, and `cswap-anthropic: NATIVE`.
