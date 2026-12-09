# Codex go-live runbook

Owner steps for turning on manual Codex account switching, installing each Codex build, and returning to dark. The page also keeps the two-stage go-live steps for automatic switching, which this build cannot start (see "What this build does"). Commands, flags and refusal codes match `src/` on `main`. `docs/CLI.md` has the full reference for each command. Paths use `~/`. This page contains no account identifiers or credentials.

Every `qlb` command below changes or reads the owner's live store (`~/.qlb/qlb.db`). Run them on the owner's machine only, never from an agent session. `test/codex-go-live-runbook.test.ts` runs them against latched and unlatched test homes and checks every answer this page documents.

## What this build does

This build switches Codex accounts by hand only. Manual switching is on: `CODEX_SWITCH_COMMAND_ENABLED` in `src/codex-flag.ts` is `true`. Automatic switching stays off, and no stage can start (decision D33 none).

Automatic switching needs the L13 receipt. The receipt proves that a Codex session that held account A refuses to refresh A's token after a switch to B. QLB may write it only from a record that Codex itself writes and that names that session's refusal. Codex CLI 0.174.0 writes no such record. `src/codex-session-refusal.ts` pins that finding for 0.174.0, and reads any other version as unpinned, so no receipt can pass. `qlb codex verify-l13 --watch` and `--complete` are not built. A later Codex CLI version that records the refusal reopens this work as a new plan row.

What that means for you:

- Use `qlb switch openai-codex <slot-id>` to switch. "Switching manually" lists what it answers.
- `qlb codex stage start` refuses every stage. A dark build answers `flag-off`, and a flag-on build answers `precondition-failing`. "Starting a stage" shows both refusals.
- No stage run means the stop sweep is not armed, so a failed or reverted manual switch records no stop and sets no latch. Read `qlb doctor` instead. On any `codex:*` FAIL, follow steps 1 to 4 of "Back to dark after a stop".
- With the flag on in `cutover`, `codex:first-switch` WARN `receipt-overdue` appears three days after cutover and stays, because no receipt can be written. It is expected in this build, and its message says so: `automatic Codex switching stays off: this build cannot record the C9 receipt (D33 none); manual switching needs no receipt — overdue`.
- These sections are not available in this build: "Before Stage 1: the C9 rehearsal", "Starting a stage", and "An L13 finding or proof-gap".

## How the stages work

- **Dark** is a build with `CODEX_SWITCH_COMMAND_ENABLED` in `src/codex-flag.ts` set to `false`: every Codex switch, manual or automatic, is refused. "Back to dark after a stop" returns to it.
- **Manual switching** is the shipped state: the flag is `true`, `qlb switch openai-codex` switches by hand, and no stage is started.
- **Stage 1** is manual switches only, judged as a stage run. It starts with a flag-on build installed and a `qlb codex stage start --stage 1`.
- **Stage 2** adds automatic switches by `qlb-auto`. It starts once the report shows Stage 1 as `PASS`.

The stage markers are admitted only in the `cutover` lifecycle phase. No stage can start in this build. Both stages need the `l13-receipt` and `codex-first-switch-pass` preconditions, and both of those need the L13 receipt, which no build writes (`l13-receipt-writer` is not built). Stage 2 also needs `decide-and-switch-tick`, which is not built. The Codex tick in `qlb auto` (`src/auto/openai-codex.ts`) never decides or switches. `qlb codex stage report` lists each precondition as `PASS` or `FAIL`.
- **Live** follows when the report shows Stage 2 as `PASS` and the owner closes the stage.

A stop during either stage sets the stop latch. While it is set, qlb refuses every new Codex switch and every refresh qlb starts of an owned Codex token. The answer to a stop is always the same: go back to dark with a working native login, fix the cause in an ordinary PR, then restart. The latch never clears itself, and only the owner clears it.

## One time: install this feature and initialize the stage log

The first build with the stage tables creates them on first open. On a home that already has Codex switch history, it also marks the latch state unknown (`initialize-required`). Every Codex switch and every qlb refresh of an owned Codex token treats an unknown latch as set, so initialize right after installing:

```bash
qlb codex latch clear --initialize --reason "first install of the stop latch"
```

`qlb doctor` shows `codex:stop-latch` as a WARN naming `--initialize` until this runs. The command is refused with `not-required` when the log is already readable, which is the normal case on a home with no Codex switch history.

## Install a build

Use these steps for every Codex build you install: the flag flip in "Turning on manual switching", the flag revert in "Back to dark after a stop", and each restart. `qlb release install` only swaps `~/.qlb/app/current`. A running `qlb-auto` keeps the build it loaded until it exits. These steps stop the agent first, and they end only when the installed build is the one that runs.

Run the steps from a clean checkout of `main`. The first line of `qlb codex stage report` names the lifecycle phase. In `cutover` and `retired`, run every step. In `cutting-over`, skip steps 2, 3, 4, 5, 7 and 8. The lifecycle admits the agent only in `cutover` and `retired`, so in `cutting-over` it exits before its first tick, whichever build it runs. It does no Codex work, `qlb auto ready` never reports it ready, and doctor shows `auto:agent` as N/A.

1. Build: `npm ci`, `npm run build` and `npm run build:helper`. On macOS, `release install` refuses a checkout without the signed Keychain helper.
2. Run `qlb auto ready`. It waits up to 180 seconds for a tick and prints `agent ready: pid <pid>, ticked at <time>`. Note the pid. If it prints `agent not ready: unloaded`, no agent is loaded. Go to step 6.
3. Stop the agent with `launchctl kill SIGTERM`. The agent finishes the tick in flight, starts no other tick, and exits 0. A Codex refresh still in flight is cut 45 seconds after the SIGTERM (`CODEX_EXIT_CUT_MS`), and its token stays held. launchd does not restart a clean exit, because the plist sets `KeepAlive` `SuccessfulExit` to `false`.
4. Wait until `launchctl print` shows no `pid =` line. Allow up to 10 minutes. Do not send SIGKILL: launchd restarts a killed job from the old build while the job is loaded. If the agent still runs after 10 minutes, go on to step 5. `bootout` unloads the job first, so nothing restarts it, and launchd kills it after `ExitTimeOut` (60 seconds).
5. Unload the job with `launchctl bootout`.
6. Install with `node dist/cli.js release install`. It prints `installed <sha> at <dir>`. Note the sha. It then lists the short form of these steps for the lifecycle phase it reads, or for both cases when it cannot read the phase. Step 7 starts the agent on the new build.
7. Wait until `launchctl print` fails, because `bootout` can return before the job is gone. Then load the job with `launchctl bootstrap`. The plist runs `~/.qlb/app/current`, so it needs no change.
8. Run `qlb auto ready` again. Check that it prints a pid other than the one from step 2.
9. Run `qlb codex stage report`. Check that its first line names the sha from step 6 and the flag this build sets, for example `codex stage report (build <sha>, flag on, phase cutting-over)`.
10. Run `qlb doctor` and check for `auto:agent` PASS. In `cutting-over`, doctor shows `[N/A] auto:agent: not applicable in phase=cutting-over` instead. Then read `codex:refresh-hold`. For each account it names, follow "A spend-held account".

```bash
npm ci
npm run build
npm run build:helper
qlb auto ready
launchctl kill SIGTERM gui/$(id -u)/com.modus.qlb-auto
launchctl print gui/$(id -u)/com.modus.qlb-auto
launchctl bootout gui/$(id -u)/com.modus.qlb-auto
node dist/cli.js release install
launchctl print gui/$(id -u)/com.modus.qlb-auto
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.modus.qlb-auto.plist
qlb auto ready
qlb codex stage report
qlb doctor
```

If `auto:agent` FAILs with code `stale-build`, an agent from another build is still running. Go back to step 3. Doctor prints it as:

`[FAIL] auto:agent: automatic agent pid <pid> runs build <sha> from <dist>, not installed release <release>; stop it with launchctl kill SIGTERM gui/$(id -u)/com.modus.qlb-auto, wait until launchctl print shows no pid, then bootout, bootstrap and qlb auto ready ("Install a build", docs/CODEX-GO-LIVE-RUNBOOK.md)`

If it FAILs with code `build-unknown` and says `the installed release has no dist directory`, the install is incomplete, and waiting does not fix it. Run the steps again from step 1. Any other `build-unknown` means no recent tick names a build. Run `qlb auto ready` again, then `qlb doctor`. If it repeats, go back to step 3.

## Turning on manual switching

1. Merge the PR that sets `CODEX_SWITCH_COMMAND_ENABLED = true` in `src/codex-flag.ts`. The PR attaches the `qlb codex stage report` of a seeded test home. In this build that report shows `codex-first-switch-pass`, `l13-receipt`, `l13-receipt-writer` and `decide-and-switch-tick` as `FAIL`.
2. Install that build with "Install a build".
3. Run `qlb doctor`. Check for `codex:slots` PASS. If `codex:stop-latch` names `--initialize`, follow "One time: install this feature and initialize the stage log".
4. Switch with `qlb switch openai-codex <slot-id>`, as "Switching manually" describes.

## Switching manually

`qlb switch openai-codex <slot-id>` makes `<slot-id>` the live Codex login. When the target's access token expires within 10 minutes, the switch refreshes it first. After a commit, the switch prints `QLB keeps checking until <time>`, and `qlb-auto` closes that watch when the time passes.

The table lists what each command prints in this build, and its exit code. `<from>` is the login that was live.

| Command | When | Prints | Exit |
|---|---|---|---|
| `qlb switch openai-codex <slot-id>` | The switch commits | `Codex switch <from> → <slot-id>: ok` | `0` |
| `qlb switch openai-codex <slot-id>` | The stop latch is set | `Codex switch <from> → <slot-id>: refused: codex-stop-latched` | `3` |
| `qlb switch openai-codex <slot-id>` | The target's refresh token is held and no successor is stashed | `Codex switch <from> → <slot-id>: refused: target-freshen-spend-held` | `3` |
| `qlb switch openai-codex <slot-id>` | A dark build is installed | `qlb switch openai-codex is not enabled yet: it turns on together with QLB's background checks (C8).` | `3` |
| `qlb codex refresh <slot-id> --force` | The slot is the live login | `codex refresh refused: active-slot` | `3` |
| `qlb codex refresh <slot-id> --force` | The stop latch is set and no successor is stashed | `codex refresh refused: codex-stop-latched; see qlb codex stage report` | `3` |
| `qlb codex refresh <slot-id> --force` | The refresh token is held and a successor is stashed | `<slot-id>: fresh` | `0` |
| `qlb codex refresh <slot-id> --force` | The refresh token is held, no successor is stashed and a Codex session that started while the slot was live is still open | `<slot-id>: held` | `1` |
| `qlb codex refresh <slot-id> --force` | The refresh token is held, no successor is stashed and no Codex session holds it | `<slot-id>: spend-held` | `1` |
| `qlb codex add --replace <slot-id>` | The new login is the same account | `replaced <slot-id>` | `0` |
| `qlb codex import-active` | The live login is a renewed login of the active slot | `adopt <slot-id>` | `0` |
| `qlb codex import-active` | The lifecycle phase is `retired` | `codex import-active refused: phase=retired` | `3` |

## A spend-held account

When QLB sends a refresh token and the answer is lost, for example after a timeout, QLB keeps a spend row for that token and never sends the token again. The account is then spend-held. `qlb doctor` names it in `codex:refresh-hold`. `codex:refresh-hold` can name the live login too, and the steps differ for it.

### Not the live login

A switch to the account refuses `target-freshen-spend-held` until one of these steps ends the hold.

1. Run `qlb codex refresh <slot-id> --force`. If a successor login is stashed, the command adopts it, prints `<slot-id>: fresh`, and sends no request. Then switch as usual.
2. If it prints `<slot-id>: held`, a Codex session that started while that account was live is still open, and it can renew the login itself. The command sent no request. Close every Codex session you started while that account was live, then run step 1 again.
3. If it prints `<slot-id>: spend-held`, no successor is stashed. The command sent no request. Log in to that account again with `qlb codex add --replace <slot-id>`. Then switch as usual.

A switch to a spend-held account adopts a stashed successor by itself, so step 1 matters only when you want to check the account before you switch.

```bash
qlb codex refresh <slot-id> --force
qlb codex add --replace <slot-id>
qlb switch openai-codex <slot-id>
```

### The live login

`qlb codex refresh` refuses the live login with `active-slot` before it looks for a stash, so it cannot end this hold.

1. Use Codex on that account, so that Codex renews its own login. If Codex says the token was already used, log in natively with `codex login`.
2. In `cutting-over` or `cutover`, run `qlb codex import-active`. It records the renewed login in the slot, which ends the hold. In `retired`, `qlb codex import-active` is refused: the next `qlb switch openai-codex <other-slot-id>` records the renewed login first, which ends the hold.
3. Run `qlb doctor` and check that `codex:refresh-hold` no longer names the account.

Do not use `qlb codex add --replace` for the live login. It logs in to a separate Codex home and never changes the live `auth.json`.

```bash
codex login
qlb codex import-active
qlb doctor
```

## What qlb-auto does once the flag is on

With the flag on, each `qlb-auto` pass runs the Codex tick after the Anthropic tick. Before the first stage start, the tick runs recovery and the due switch watches only. It reads no usage, sends no refresh, and makes no decision. In this build no stage can start, so the tick always stays in that mode. Each pass writes this line to `~/.qlb/auto.log`:

`auto: codex(maintenance,no-stage-start)`

While a C-swap process is alive, the tick also runs recovery and due watches only. With the flag off, `qlb-auto` does no Codex work.

## Before Stage 1: the C9 rehearsal

Not available in this build (D33 none). The rehearsal ends with `qlb codex verify-l13 --complete`, which writes the L13 receipt. That step refuses `not-implemented`, and so does the `--watch` observer it needs. Do not run `qlb codex verify-l13 --launch`, `--begin` or `--mark-message`: they start an attempt that nothing can finish. Manual switching needs no receipt, so nothing replaces the rehearsal.

| Command | When | Prints | Exit |
|---|---|---|---|
| `qlb codex verify-l13 --watch` | Any build without D33 evidence | `codex verify-l13 --watch refused: not-implemented` | `3` |
| `qlb codex verify-l13 --complete` | Any build without D33 evidence | `codex verify-l13 --complete refused: not-implemented` | `3` |

## Starting a stage

Not available in this build (D33 none). Every stage start refuses before it records anything:

| Command | When | Prints | Exit |
|---|---|---|---|
| `qlb codex stage start --stage 1` | A flag-on build with no L13 receipt | `codex stage start refused: precondition-failing: codex-first-switch-pass, l13-receipt` | `3` |
| `qlb codex stage start --stage 1` | A dark build is installed | `codex stage start refused: flag-off` | `3` |

The steps below apply once a build can write the receipt.

1. Install the flag-on build as "Turning on manual switching" describes.
2. Read `qlb doctor --json` and note every WARN code from `codex:slots` and `codex:first-switch` that you accept for this run. A FAIL is never accepted.
3. Start the stage, naming each accepted WARN as `<check>:<code>`:

```bash
qlb codex stage report
qlb codex stage start --stage 1 --allow <check>:<code>
```

Repeat `--allow` once per accepted warning, and drop it when you accept none. A current `codex:first-switch` WARN already fails the `codex-first-switch-pass` precondition at start, so the list matters mostly for warnings that appear during the run. A refused start records no stage-start row, though the stop sweep it runs first can record a stop. It is refused when the flag is off (`flag-off`), the phase is not `cutover`, the latch is set or unknown, a run is still open (`run-open`), a watch is open, a recovery fence is set, a precondition fails, a Codex check FAILs, a check WARNs with a code not on the list, or a Codex lock is held (`codex-lock-busy`). The refusal names the reason after `refused:`; `docs/CLI.md` lists every code.

When the report shows Stage 1 as `PASS`, promote to Stage 2. Stage 2 takes no `--allow`: it inherits Stage 1's list, and records Stage 1's frozen result:

```bash
qlb codex stage start --stage 2
```

When the report shows Stage 2 as `PASS`, close it. The close freezes the result; a stop recorded later does not change it, but it still sets the latch:

```bash
qlb codex stage close
```

## Reading the stage report

```bash
qlb codex stage report
```

The report opens the store read-only and never records anything, so it is safe to run at any time and to attach to a public PR. It prints the preconditions, the latch (`unarmed`, `armed`, `latched`, or `latch state unknown (<why>)`), each recorded stop with its evidence row, any stop the next sweep would record but has not yet, and each stage's result: `PASS`, `NOT YET`, `STOP`, `NOT STARTED`, or `UNKNOWN`.

Only a `confirmed` watch verdict counts toward the Stage 1 or Stage 2 bar. A `late` verdict, which closes a quiet watch after its overdue line, neither counts nor stops the run.

## How a stop reaches you

In this build no stage can start, so the sweep records no stop. The rest of this section applies once a stage runs.

A stop is recorded when the sweep finds a forced relogin (an `identity-replaced`, `wiped` or `dead` relogin row), a half-finished switch (one that ended neither committed nor cleanly rolled back), an unconfirmed switch (a watch verdict of `reverted` or `inconclusive`), an unexplained refusal (a persisted refusal outside qlb's named refusal set), or an evidence row it cannot read. While a stage run is open, every switch also runs the `codex:slots` and `codex:first-switch` doctor checks before it switches, and a FAIL or a WARN not on the run's `--allow` list records a `doctor-not-allowed` stop with evidence `doctor:<check>:<code>@<stage-start id>`; a check that cannot evaluate refuses the switch with `codex-doctor-gate-unavailable` and records no stop. The report and the stop's `auto.log` line name the rule. It reaches you three ways:

- `qlb switch openai-codex` exits `3` with `codex-stop-latched`, printing `latched by stop <id> (evidence <table>:<id>)`;
- `~/.qlb/auto.log` gains one `codex:stop-latched stop=<id> rule=<rule> evidence=<pointer> at=<ms>` line per recorded stop;
- `qlb doctor` shows `codex:stop-latch` as a WARN naming the stop and its evidence.

A request already on its way when the stop is recorded completes. The next switch or refresh is refused.

## An L13 finding or proof-gap

Not available in this build (D33 none). Only `qlb codex verify-l13 --complete` can record a finding or a proof-gap, and this build does not have it. No attempt can finish, so neither one can be recorded.

## Back to dark after a stop

Use this path in the `cutting-over` or `cutover` lifecycle phase. In the `retired` phase, use the next section instead. None of these steps is refused by the latch.

In this build no stop can be recorded. To turn manual switching off, for example after a `codex:*` FAIL in `qlb doctor`, follow steps 1 to 4. With no stop, there is nothing to clear.

1. **Revert the flag.** Open and merge a PR that sets `CODEX_SWITCH_COMMAND_ENABLED = false` in `src/codex-flag.ts`. Attach the `qlb codex stage report` output. This is a forward PR on `main`; never reinstall an older release, because a build without the stage tables ignores a set latch.
2. **Install that build** with "Install a build". In `cutover`, the agent is dark only once doctor shows `auto:agent` PASS for that build. In `cutting-over`, the install is complete once `qlb codex stage report` shows `flag off` and the sha `release install` printed, because the agent never ticks in that phase.
3. **Log in natively if the live login is not working.** Run `codex login` (the Codex CLI's own login) so Codex runs on a native login while you fix the cause. Codex refreshes its own login; qlb's refresh stays latched.
4. **Import the live login** so qlb records it as the active slot. The import sends no refresh request, so the latch admits it.
5. **Probe the latch** once without `--through`. It runs recovery and the due-watch runner, sweeps, and prints the latch state, the newest stop id and anything else that blocks a clear, as `blocked by: open-watch:<until>` or `fence-set:<reason>`. It records no clear. It can record what recovery, the watch runner or the sweep settle, including a newer stop, which is why you read the newest stop id from the probe rather than from the first refusal.
6. **Fix the cause in an ordinary PR.** Name the stop id and its evidence row in the PR.
7. **Read the report again** and confirm the stop you reviewed is the newest one.
8. **Clear through the newest stop**, with a one-line reason. The clear is refused with `newer-stop: <id>` when a newer stop exists, `open-watch` while a watch is open, and `fence-set` while a recovery fence is set.
9. **Restart** as described under "Restarting after the fix".

```bash
codex login
qlb codex import-active
qlb codex latch clear
qlb codex stage report
qlb codex latch clear --through <stop-id> --reason "<one line: what the stop was and what fixed it>"
```

`codex-lock-busy` from the probe or the clear means a Codex switch, refresh or `codex add` holds a lock. No clear was recorded; retry.

## Back to dark in the retired phase

The `retired` lifecycle phase does not admit `qlb codex import-active` (it is refused with `phase=retired`). It does admit `qlb codex add` and `qlb codex latch clear`, so the slot is re-added instead:

1. Revert the flag and install that build, as in steps 1 and 2 above.
2. Run `codex login` natively so Codex keeps working.
3. Re-add the slot with `qlb codex add`. It runs its own isolated `codex login`, so the native login is untouched. When a slot with the same identity already exists, use `qlb codex add --replace <slot-id>`. A replace records an `identity-replaced` relogin, which the sweep records as a new stop. When the replace refuses because the slot's Keychain item is missing or malformed, follow "A Codex slot's Keychain copy is missing or malformed" instead.
4. Probe the latch, read the report, fix the cause, and clear through the newest stop the probe names, as in steps 5 to 8 above.

The stages cannot restart in `retired`: `qlb codex stage start` and `qlb codex stage close` are admitted only in `cutover`, so they are refused with `phase=retired`. After the clear, Codex stays dark. Taking it live again from `retired` needs a lifecycle decision outside this runbook.

```bash
codex login
qlb codex add
qlb codex add --replace <slot-id>
qlb codex latch clear
qlb codex stage report
qlb doctor
qlb codex latch clear --through <stop-id> --reason "<one line: what the stop was and what fixed it>"
```

## A Codex slot's Keychain copy is missing or malformed

A `slot-split` fence, or a refusal that names `qlb codex repair`, means that QLB's Keychain copy of a Codex slot is missing or does not hold a login of that slot's account. These steps work in the `cutting-over`, `cutover` and `retired` phases.

1. Run `qlb codex repair --check`. It reads each slot's Keychain item and the native login, and changes nothing. It prints one line for each slot, with the slot's state and what to do.
2. For each slot that the check lists as `missing` or `malformed`, run `codex login` as that account if the check says so. Then run `qlb codex repair <slot-id>`. The repair restores the item from the native login of the same account and records the restore. If the native login is another account, or an older login of this account that QLB already replaced or sent (`live-superseded`), the repair refuses and changes nothing; run `codex login` as that account, then rerun the repair.
3. If the account you want Codex on is not the one you repaired last, run `codex login` as that account.
4. Run `qlb codex latch clear` with no flags. It checks the recovery again and prints anything that still blocks a clear.

A slot that the check lists as `diverged` holds a valid login of its account at another fingerprint. The repair does not overwrite it, and no other `qlb` command resolves it yet.

```bash
qlb codex repair --check
codex login
qlb codex repair <slot-id>
qlb codex latch clear
```

## Restarting after the fix

This section applies in the `cutover` phase, once a build can start a stage. A clear does not start a stage. Restarting needs the flag flip merged again, that build installed with "Install a build", and a new stage start, with the report attached to the flag-flip PR. The new run's evidence window opens at the new start.

Which stage restarts:

- A stop during Stage 1 restarts at Stage 1.
- A stop during Stage 2 restarts at Stage 2 only if the fix left the Codex switch, watch or refresh code alone. When the fix touches switch, watch or refresh code, the restart is at Stage 1, because the manual stage is what proves the switch path before `qlb-auto` acts on it.

```bash
qlb codex stage report
qlb codex stage start --stage 1 --allow <check>:<code>
qlb codex stage start --stage 2
```

A Stage 2 restart needs a passing Stage 1 run (`stage-1-not-passed` otherwise).

## What the latch refuses and admits

In a dark build, `qlb switch openai-codex` stops earlier with its not-enabled text and `qlb codex stage start` with `flag-off`; the rows below are what a build with the flag on does.

| Command | While latched |
|---|---|
| `qlb switch openai-codex`, and every automatic switch | Refused: `codex-stop-latched` |
| `qlb codex refresh --force`, the scheduled refresh of the active login, and the pre-switch refresh | Refused: `codex-stop-latched` |
| `qlb codex stage start` | Refused: `latched` (and `phase=<state>` outside `cutover`) |
| `qlb codex import-active` | Admitted in `cutting-over` and `cutover`; `retired` refuses it |
| `qlb codex add` | Admitted |
| Adopting a successor login already stashed, attribution mirroring and stash | Admitted: they send no request |
| `qlb codex stage report`, `qlb doctor` | Admitted: the report writes nothing; doctor writes only its usual `health_log` row |
| `qlb codex latch clear` (probe, `--through`, `--initialize`) | Admitted in `cutting-over`, `cutover` and `retired`, with the flag off or on |
| `qlb codex stage close` | Admitted in `cutover` |
