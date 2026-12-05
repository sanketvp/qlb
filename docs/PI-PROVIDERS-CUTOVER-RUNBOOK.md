# Pi providers cutover runbook

Owner steps that move Pi's `xai`, `kimi-coding` and `openrouter` credentials from Pi to QLB with `qlb migrate`. Move one provider per sitting, in this order, with a working day of normal Pi use between sittings:

1. Sitting L1: `xai`.
2. Sitting L2: `kimi-coding`, with the P5-live probe.
3. Sitting L3: `openrouter`.
4. L4: one observation day.

A sitting takes about 45 minutes. Each one runs the same [sitting procedure](#sitting-procedure) with the provider set in a shell variable. The Anthropic cutover is in [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md). `test/pi-providers-runbook.test.ts` parses every command on this page with the production CLI parser and runs every `jq` check on the status objects the real migration code returns.

## How to read this page

- Run every command in a normal terminal, one line at a time, in the order shown.
- `qlb` is the installed release, `~/.qlb/app/current/dist/cli.js`.
- Keep one terminal open for the whole sitting. The commands read the shell variables `p` and `m`. A new terminal has neither, and an empty `--provider` makes `qlb migrate` exit 1 before it does anything.
- Pi's files are under `~/.pi/agent/`, so every `stage`, `rehearse`, `commit`, `rollback` and `resume` line carries `--confirm-real-cutover`. Without that flag the command exits 2 with `REFUSED: resolved native / owner path is inside ~/.pi/agent/.` and changes nothing.
- A `jq -e` check prints `true` and exits 0 when the state is right. It prints `false` and exits 1 when it is not.

`qlb migrate` exit codes:

| Exit | Meaning |
| --- | --- |
| 0 | Done. The command prints the new status. |
| 1 | Refused or failed. The message says why. |
| 2 | Path refusal: `--confirm-real-cutover` is missing, or a path is unsafe. Nothing was touched. |
| 3 | Guarded refusal. See the list below. |

What to do after a refusal depends on its cause. The message reads `qlb migrate <sub>: ` followed by the cause, for example `qlb migrate rollback: native-entry-missing`. Read the cause after that prefix:

- **`no-restore-source`, `native-entry-missing` or `native-entry-invalid`** from a rollback (exit 3): go to [A rollback refusal](#a-rollback-refusal).
- **`pi-auth-locked`:** a Pi process still holds Pi's auth lock. Stage and commit report it with exit 1, rollback and resume with exit 3. Drain Pi as in [Step 2: Drain](#step-2-drain), then run the same command again.
- **`pi-login-missing`** from stage, commit, rollback or resume (exit 3): Pi's `auth.json` has no usable login for the provider. Nothing was changed. Log in to Pi natively as the only Pi process: start `pi --no-extensions`, run `/login`, then quit Pi. Then run the same command once more. After commit or resume, run the rollback command the message names instead, and follow [Step 5: Commit](#step-5-commit). If it refuses again, stop and bring the message to the owner.
- **`destination-occupied`** from stage (exit 3): the item `qlb:<provider>:default` holds a credential this migration did not stage. Nothing was changed. Stop the sitting. Do not delete the item, because it can hold the only copy of a login. Reopen Pi sessions and bring the message to the owner, who finds out what wrote the item.
- **`kept-copy-stash-occupied`** from stage (exit 3): an earlier rollback kept QLB's copy in `qlb:<provider>:default`, and the item stage sets it aside in, `qlb:<provider>:kept:<time>`, already holds a different credential. Nothing was changed. Stop the sitting. Do not delete either item. Reopen Pi sessions and bring the message to the owner.
- **Any other cause**, such as `kept-copy-stash-unverified`, `keychain-unavailable` or `refresh-in-progress`: wait a minute, then run the same command once more. If it refuses again, stop and bring the message to the owner. Do not log in to Pi for these causes.

## Before the first sitting

Complete these once:

1. Install a release built from `main` at or after the commit that last changed this page. An older build lacks the stage guard this page relies on. The owner approves each `qlb release install`. [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md#prerequisites-and-release-install) has the steps. That page also has `qlb pi deploy`, which needs the owner's approval too. Run it only when doctor's `pi:extension-drift` is not PASS.
2. Ask other work threads to hold their release installs until sitting L3 ends. A new release mid-sequence changes the binary the sittings rely on.
3. Confirm that Pi's owner document is version 2:

   ```sh
   jq -e 'has("providers")' ~/.pi/agent/qlb-owner.json
   ```

   Expect `true`. `false` is a stop. OpenRouter stage and single-grant commit refuse a version 1 document, and converting it is a separate Anthropic operation. An error that the file is missing is also a stop, because the R1b cutover left this file in place.
4. For `xai` and `kimi-coding`, confirm the login in Pi is Pi's own and no other tool shares it. The owner answered yes for both on 2026-11-21 (DQ-4). A "no" skips that provider. See [Record a provider as skipped](#record-a-provider-as-skipped).

## What a sitting changes

Approve these effects before each sitting:

- **Stage** writes the migration journal and an account row, writes the staging owner file, and writes the QLB Keychain item `qlb:<provider>:default` (account `qlb`). When an earlier rollback kept QLB's copy in that item, stage first copies it to `qlb:<provider>:kept:<time>` and checks that the copy reads back. macOS may ask once for Keychain access. Answer **Always Allow**.
- **Rehearse** sends one request to the provider: a 1-token `grok-4.6` chat completion for `xai`, `GET /coding/v1/usages` for `kimi-coding`, and `GET /api/v1/credits` for `openrouter`.
- **Commit** writes the journal and the version 2 owner entry in `~/.pi/agent/qlb-owner.json`. For `xai` and `kimi-coding` it also writes a backup under `~/.qlb/backups/pi-auth/` and puts the placeholder `qlb-managed` into that provider's entry in `~/.pi/agent/auth.json`.
- **The smoke turn** writes the gate evidence keys `pi.<provider>.lastServedAt` and `pi.<provider>.lastServedFingerprint`. For `xai` and `kimi-coding` the gate may refresh the grant and record a lineage row.
- **`qlb migrate status`** can set a committed owner file to mode 0600 when the journal says `VALIDATED`.
- **Each `qlb doctor`** reads Keychain items, which can prompt, and appends a `health_log` row.
- **`qlb pi signals`** writes nothing to QLB's database. It opens the database QLB is configured with read-only and prints the gate evidence times and the `health_log` count. It never prints a fingerprint or a credential. Like other `qlb` commands, it first loads the plugins in `~/.qlb/plugins`, whose own code is outside that guarantee.
- **Pi** is down for that provider while you drain sessions and run the sitting.

## Sitting procedure

Run these sections in order. Start from the sitting section for your provider, which sets `p` and `m`.

### Pre-flight checks

1. Capture one doctor report and test it:

   ```sh
   d=$(mktemp)
   qlb doctor --json >"$d"
   jq -e '.overall != "FAIL" and ([.checks[] | select(.name == "lifecycle:phase" and .level == "PASS" and (.message == "phase=cutover" or .message == "phase=retired"))] | length == 1) and ([.checks[] | select(.name == "cswap:processes" and .level == "PASS")] | length == 1) and ([.checks[] | select(.name == "pi:extension-drift" and .level == "PASS")] | length == 1)' "$d"
   rm -f "$d"
   ```

   Expect `true`. The check needs the `cutover` or `retired` phase, because `cswap:processes` is `N/A` in every other phase. `qlb gate` refuses while a C-swap process runs. A FAIL in an unrelated check is still a stop. Bring it to the owner before you go on.
2. Check the migration journal:

   ```sh
   qlb migrate status --provider "$p" --json | jq -e '(.state == "NATIVE" and (.resumeAction == "nothing to roll back" or .resumeAction == "noop")) or (.state == "VALIDATED" and .detail.rolledBackFrom == "post-commit" and .resumeAction == "noop")'
   ```

   Expect `true`. The `VALIDATED` branch is `openrouter` after an earlier post-commit rollback. Stage accepts it.
3. Confirm that the smoke model is in Pi's catalog:

   ```sh
   pi --list-models "$p"
   ```

   Expect a line with the id in `m`.

### Step 1: Native turn

Run one Pi turn on the provider's own login, so a short-lived token is fresh before stage copies it:

```sh
pi -p --no-session --model "$p/$m" "reply with just the word ok"
```

Expect `ok`. In sitting L2, run the P5-live probe next.

Every retry in this procedure that leads back to stage starts here again.

### Step 2: Drain

1. Quit every Pi session, Pi sessions started by T3 included.
2. Check that no Pi process is left:

   ```sh
   pgrep -x pi; pgrep -x pi-rpc; pgrep -f pi-coding-agent
   ```

   Expect no output. Start nothing Pi-based until step 6.

### Step 3: Stage

```sh
qlb migrate stage --provider "$p" --confirm-real-cutover
qlb migrate status --provider "$p" --json | jq -e '.state == "MIRRORED" and .ownerFile == "staging"'
```

Expect exit 0, then `true`. Pi's `auth.json` is unchanged.

Stage reads `qlb:<provider>:default` before it writes it. An item an earlier rollback kept is first set aside at `qlb:<provider>:kept:<time>`, where `<time>` is that rollback's `cleanedAt` as an ISO time. Stage refuses with exit 3 and changes nothing when the item holds any other credential (`destination-occupied`), when that stash already holds a different credential (`kept-copy-stash-occupied`), when the stash does not read back (`kept-copy-stash-unverified`), when the Keychain cannot be read (`keychain-unavailable`), or when Pi's `auth.json` has no usable login to copy (`pi-login-missing`). Route each refusal as in [the refusal list](#how-to-read-this-page).

### Step 4: Rehearse

```sh
qlb migrate rehearse --provider "$p" --confirm-real-cutover
qlb migrate status --provider "$p" --json | jq -e '.state == "VALIDATED" and .detail.rehearse.ok == true and .resumeAction == "rehearsal succeeded; complete commit"'
```

Expect exit 0, then `true`.

If rehearse says `staged access token expired — use the native harness once so IT refreshes, then re-run`, roll back before commit. Step 2 already drained Pi, so the rollback needs no new drain:

```sh
qlb migrate rollback --provider "$p" --confirm-real-cutover
```

Run the [before-commit end-state check](#end-state-before-commit). When it prints `true`, repeat from [Step 1: Native turn](#step-1-native-turn). The rollback deleted only the copy this stage wrote, and rehearse never refreshes it, so Pi still holds the login.

If the `openrouter` rehearse fails because `/api/v1/credits` refuses the key, roll back the same way and record sitting L3 as blocked. A rehearse that uses an inference request instead is new code.

### Step 5: Commit

```sh
qlb migrate commit --provider "$p" --confirm-real-cutover
qlb migrate status --provider "$p" --json | jq -e '.state == "QLB_OWNED" and .ownerFile == "present" and .piAtNextLaunch == "QLB works"'
```

Expect exit 0, then `true`.

Commit refuses when Pi's entry for the provider differs from what stage copied: with exit 1 when Pi holds a different login, and with exit 3 when Pi holds none. The message names the case:

- **`native entry changed since stage; re-run stage`:** Pi refreshed its login after stage and still holds a usable login. Roll back as for an expired token in [Step 4: Rehearse](#step-4-rehearse), run the [before-commit end-state check](#end-state-before-commit), then repeat from [Step 1: Native turn](#step-1-native-turn).
- **`pi-login-missing`:** stop. Pi's `auth.json` has no usable login for the provider, so QLB's staged copy is the only copy of the grant. Pi was drained, so nothing should have removed the login. First log in to Pi natively as the only Pi process: start `pi --no-extensions`, run `/login`, then quit Pi. Only then roll back as in [Step 4: Rehearse](#step-4-rehearse), and run the [before-commit end-state check](#end-state-before-commit). A rollback before the login refuses `pi-login-missing` and changes nothing. Bring the commit message to the owner. The sitting ends here.

### Step 6: Smoke

Run one Pi turn as the only Pi process, and check that the QLB gate served it:

```sh
T1=$(node -p 'Date.now()')
pi -p --no-session --model "$p/$m" "reply with just the word ok"
qlb pi signals --provider "$p" --since "$T1" --json | jq -e '.providers[0].servedAfterSince == true'
```

Expect `ok`, then `true`. `true` means the gate recorded `pi.<provider>.lastServedAt` later than `T1`. `qlb pi signals` reads the database every `qlb` command uses: the one set by `QLB_DB_PATH`, `--db-path` or `dbPath` in `~/.qlb/config.json`, otherwise `~/.qlb/qlb.db`. For `xai` and `kimi-coding`, Pi's `auth.json` holds only the placeholder. For `openrouter`, the QLB stream drops the key Pi reads from its own Keychain item. So an answer plus the advance shows that `qlb gate` supplied the credential.

If the check prints `false` or nothing, check whether the gate served but could not write its evidence:

```sh
awk -v t="$T1" -v s="pi:evidence-gap provider=$p at=" 'index($0, s) == 1 && substr($0, length(s) + 1) + 0 > t' ~/.qlb/auto.log | wc -l
```

The command counts gap lines written for this provider after `T1`. A count above 0 means the turn was served and the evidence write failed. Record it and go on. Otherwise the smoke failed. Go to [Rollback](#rollback).

### Step 7: S30 negative check

A shell is not Pi, so the gate must refuse it even with the token-call variable set:

```sh
o=$(mktemp); e=$(mktemp)
QLB_PI_TOKEN_CALL=1 qlb gate "$p" --json </dev/null >"$o" 2>"$e"; echo "exit $?"
test ! -s "$o" && grep -qx token-call-refused "$e" && echo refused-ok
rm -f "$o" "$e"
```

Expect `exit 3`, then `refused-ok`. With no terminal on stdin, stdout or stderr, the gate refuses because the caller is not Pi. Stdout stays empty, and stderr holds only the fixed code `token-call-refused`. Any other result is a stop. Go to [Rollback](#rollback).

### Step 8: Finish

1. Run the doctor test again:

   ```sh
   d=$(mktemp)
   qlb doctor --json >"$d"
   jq -e --arg p "$p" '.overall != "FAIL" and ([.checks[] | select(.name == "lifecycle:phase" and .level == "PASS" and (.message == "phase=cutover" or .message == "phase=retired"))] | length == 1) and ([.checks[] | select(.name == "cswap:processes" and .level == "PASS")] | length == 1) and ([.checks[] | select(.name == "pi:extension-drift" and .level == "PASS")] | length == 1) and ($p == "openrouter" or ([.checks[] | select(.name == ("pi:placeholder:" + $p) and .level == "PASS")] | length == 1))' "$d"
   rm -f "$d"
   ```

   Expect `true`. For `xai` and `kimi-coding`, the row `pi:placeholder:<provider>` must be PASS. For `openrouter`, a broken OpenRouter block in Pi's `models.json` shows as the FAIL row `pi:models-json-openrouter`.
2. Reopen Pi sessions. Until L4 ends, open at most 3 interactive sessions.
3. Record the sitting result in the T-B plan: the time and each `true`, the smoke check included.

### Stop rule

Stop the sitting at the first check that does not give the expected result.

- **Before stage, or after a stage refusal:** nothing to roll back. Reopen Pi sessions.
- **After stage, before commit:** roll back. The provider stays on Pi's own login. When Pi no longer holds a login, log in to Pi natively first, as in [Step 5: Commit](#step-5-commit).
- **After commit:** roll back unless the failed check is the step 8 doctor test with an unrelated FAIL. In that case leave the provider owned and bring the FAIL to the owner.

Do not retry a failed step more than once in one sitting. The next attempt is a new sitting on another day.

## Rollback

### Run the rollback

1. Quit every Pi session, as in [Step 2: Drain](#step-2-drain).
2. Run the rollback:

   ```sh
   qlb migrate rollback --provider "$p" --confirm-real-cutover
   ```

3. Check the end state with the section that matches where you stopped.

### End state: xai or kimi-coding after commit

```sh
qlb migrate status --provider "$p" --json | jq -e '.state == "NATIVE" and .ownerFile == "absent" and (.detail.lastRollback.cleanedAt | type == "number") and .resumeAction == "nothing to roll back"'
```

Expect `true`. Pi's entry holds the newest valid login: QLB's current grant, or a newer login Pi wrote after commit. The QLB claim is gone. When Pi held a newer login, the rollback keeps the item `qlb:<provider>:default`, because it can hold the only copy of the grant QLB refreshed. Do not delete it. The next stage for this provider sets it aside at `qlb:<provider>:kept:<time>`, named for this rollback's `cleanedAt`, before it writes a new copy.

### End state: openrouter after commit

```sh
qlb migrate status --provider "$p" --json | jq -e '.state == "VALIDATED" and .ownerFile == "absent" and .detail.rolledBackFrom == "post-commit" and .resumeAction == "noop"'
```

Expect `true`. QLB's Keychain copies are deleted and the claim is gone. QLB never wrote Pi's own `pi-openrouter` item. A later sitting can stage again from this state.

### End state: before commit

```sh
qlb migrate status --provider "$p" --json | jq -e '.state == "NATIVE" and .ownerFile == "absent" and (.resumeAction == "nothing to roll back" or .resumeAction == "noop")'
```

Expect `true`. Pi's `auth.json` is untouched. If stage ran, the rollback deleted `qlb:<provider>:default` only when it held the copy stage wrote, and kept any `qlb:<provider>:kept:<time>` stash. When Pi had lost its login, the rollback refused `pi-login-missing` instead and deleted nothing.

### Check Pi after a rollback

Only after an end-state check prints `true`, run one native turn as the only Pi process, then reopen sessions:

```sh
pi -p --no-session --model "$p/$m" "reply with just the word ok"
```

If the turn fails with an authentication error, the restored login is no longer valid. Start `pi --no-extensions`, run `/login`, then run the turn again.

### A rollback refusal

`no-restore-source`, `native-entry-missing` and `native-entry-invalid` exit 3. The claim stays, but the rollback has already journaled its `intent`. All but `no-restore-source` also journal a `rollbackDecision`. These markers stop the gate from refreshing the grant. With `native-entry-invalid`, the gate refuses at once.

1. Keep Pi drained. Do not reopen sessions.
2. Record the refusal text and this output in the T-B plan:

   ```sh
   qlb migrate status --provider "$p" --json | jq '{state, resumeAction, intent: .detail.intent, rollbackDecision: .detail.rollbackDecision}'
   ```

3. Log in to the provider natively as the only Pi process. Start `pi --no-extensions` and run `/login`.
4. Finish the rollback with `resume`. The `no-restore-source` message ends with the exact `resume` command, `--confirm-real-cutover` and the resolved paths included, and you can run that command. For every refusal, this line does the same:

   ```sh
   qlb migrate resume --provider "$p" --confirm-real-cutover
   ```

5. Run the matching end-state check, then [check Pi after a rollback](#check-pi-after-a-rollback).
6. Bring the refusal to the owner.

### After a crash

If a rollback or a forward step was interrupted, finish it and read the state:

```sh
qlb migrate resume --provider "$p" --confirm-real-cutover
qlb migrate status --provider "$p" --json | jq -r .state
```

`resume` finishes what the journal records. From `MIRRORED` it rolls back, and the state reads `NATIVE`. From a staged `VALIDATED` journal it completes the commit, and the state reads `QLB_OWNED`. If the state reads `QLB_OWNED` and you wanted a rollback, run [the rollback](#run-the-rollback). Otherwise run the matching end-state check.

## Sitting L1: xai

Set the provider and the smoke model. Pi 1.8.0's catalog lists `grok-4.3` to `grok-4.7`, and QLB's rehearse uses `grok-4.6`:

```sh
p=xai
m=grok-4.6
```

Then run the [sitting procedure](#sitting-procedure).

## Sitting L2: kimi-coding

Start at least one working day after L1 ends. Set the provider and the smoke model. Pi 1.8.0's catalog lists `kimi-for-coding`:

```sh
p=kimi-coding
m=kimi-for-coding
```

Run the [sitting procedure](#sitting-procedure). After step 1, while Pi's entry still holds its own login, run the P5-live probe:

```sh
qlb usage probe kimi-coding --json --source pi-auth | jq -e '.status == 200 and .credentialSource == "pi-auth"'
```

Expect `true`. The probe reads Pi's `kimi-coding` entry read-only, sends one usage request, and prints only the status, the source, the credential source and key names. After commit the entry holds the placeholder, so the probe exits 1. Record the result in the T-B plan and in the L18 evidence note.

## Sitting L3: openrouter

Start at least one working day after L2 ends. List the OpenRouter models your `models.json` defines:

```sh
p=openrouter
pi --list-models openrouter
```

Set `m` to one listed id, without the `openrouter/` prefix. Pick a cheap model. Then run the [sitting procedure](#sitting-procedure). OpenRouter has no placeholder. Pi keeps running its `!security` command for the key on each request, and the QLB stream ignores that key.

## L4: observation day

After L3, use Pi for one working day with 3 interactive sessions and the footer visible. The footer runs `qlb doctor` about every 15 minutes and appends a `health_log` row.

1. At the start, record the time and the `securityd` process id:

   ```sh
   T0=$(node -p 'Date.now()')
   S0=$(date '+%Y-%m-%d %H:%M:%S')
   pgrep -x securityd
   ```

2. Once an hour, record the Pi process count:

   ```sh
   pgrep -x pi | wc -l
   ```

3. At the end, collect the evidence:

   ```sh
   pgrep -x securityd
   qlb pi signals --since "$T0" --json | jq '.healthLog.count'
   log show --start "$S0" --predicate 'process == "securityd"' | grep -c -i -E 'thread|abort|crash'
   find /Library/Logs/DiagnosticReports ~/Library/Logs/DiagnosticReports -name 'securityd*.ips' -newermt "$S0"
   ```

   The `qlb pi signals` line prints the number of `health_log` rows written after `T0`, from the database QLB is configured with. Without `--json | jq …` it also shows how many of those rows were PASS, WARN and FAIL. The other lines read macOS, not QLB. `pgrep` and the `securityd` process id show whether `securityd` restarted. `log show` counts the unified-log entries from `securityd` since `S0` that mention a thread, an abort or a crash, and `find` lists any `securityd` crash report written since `S0`. QLB keeps none of these in its own state, so `qlb pi signals` does not report them.

L4 passes when all of these hold:

- The `securityd` process id is the same at the start and the end.
- The `health_log` count is at least the number of hours observed.
- The `log show` count is `0`.
- `find` prints no file.

After L4 passes, reopen Pi sessions without a cap. If L4 fails, roll back each provider you cut over, newest first: `openrouter`, then `kimi-coding`, then `xai`. Skip a provider recorded as skipped. Before each rollback, set `p` and `m` again with the lines from that provider's sitting section. A `p` left from the previous provider rolls back the wrong one. Then run [the rollback](#rollback) with its end-state check and the Pi check. Bring the evidence to the owner.

## Record a provider as skipped

A provider stays on Pi's own login when the owner says so. For example, a "no" to DQ-4, or a sitting L3 blocked by the credits rehearse. Run nothing for that provider. In the T-B plan, set its sitting row to `skipped` with the date and the reason. The next sitting can start after a skipped one.

## After the cutover

- **Pi wrote a login over the placeholder.** A `/login` in Pi replaces the `xai` or `kimi-coding` placeholder, and the gate then refuses with `placeholder-replaced`. To keep QLB as the owner, put the placeholder back:

  ```sh
  qlb pi repair xai
  qlb pi repair kimi-coding
  ```

  Run only the line for the affected provider. The command keeps a whole copy of the `auth.json` it changed, every login in it included, under `~/.qlb/backups/pi-replaced/`, and prints the file's path. Set `p` and `m` for that provider and run [Step 6: Smoke](#step-6-smoke). When the smoke passes, delete that file with `rm` and the printed path. To go back to Pi's login instead, [roll back](#rollback). The rollback keeps the newer native login and also keeps QLB's grant in `qlb:<provider>:default`. A later stage for that provider sets that copy aside at `qlb:<provider>:kept:<time>` before it writes.
- **QLB's refresh of an xai or Kimi grant stops working.** Roll back. A new sitting for that provider runs the [sitting procedure](#sitting-procedure) like any other.
- **The OpenRouter key changes.** QLB keeps its own copy, so a new key in `pi-openrouter` does not reach Pi. Doctor shows it as a `native-sync` WARN. Roll back, rotate the key, then run a new sitting L3.

## Blast radius

- **Affected:** Pi turns on the one provider in the sitting. Pi is down for that provider from the drain to the smoke turn.
- **Untouched:** the other Pi providers, Pi Anthropic (`pi-pool`), Claude Code switching and `qlb auto`. Each provider has its own journal and owner entry. The rollback drill in `test/pi-cutover-drill-rollback.test.ts` asserts that the Anthropic entry stays byte-identical.
- **Shared dependency:** `qlb gate` serves only in the `cutting-over`, `cutover` and `retired` phases. A lifecycle undo, close or re-run stops every QLB-owned Pi provider.
- **No money path.**
