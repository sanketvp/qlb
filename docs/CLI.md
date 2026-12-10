# CLI reference

Every subcommand of `qlb`. All examples below were captured from real runs of the built CLI; outputs that would depend on real credentials are shown from a sandboxed environment (`QLB_CONFIG_PATH` pointing at a temp config with no live accounts), so account labels are generic and the shapes are exactly what the tool prints.

Global behavior:

- Configuration resolves in this order: CLI flag → environment variable → `~/.qlb/config.json` → built-in default. `--config` or `QLB_CONFIG_PATH` selects a different config file. See the [README](../README.md#configuration) for the full field/env/flag table.
- `qlb <command> --json` always exists where output is structured, and `--json` output is additive (fields are kept, not renamed).
- Exit codes: `0` on success, `1` on an unclassified command error, on "ran but nothing available" (e.g. `EXHAUSTED`, doctor `FAIL`) and on `DUAL_OWNERSHIP_REFUSED`, `2` on a usage error or a refused destructive operation, `3` on a fail-closed refusal that must not print a credential (the S30 gate's `token-call-refused`, and lifecycle refusals such as `qlb gate: refused: <code>`).
- Linux port stage: on Linux, a command that the port has not opened yet prints `qlb <command>: refused: <code>` to stderr and exits `3` before QLB loads an adapter or plugin, opens a store or reads a credential. `linux-port-dark` means this build's `LINUX_PORT_STAGE` (`src/linux-stage.ts`) is still `dark`. `linux-m2-pending` means it is `m1`, and the command opens only at `m2`. `qlb auto` (every form, including `install-agent`) and `qlb lifecycle init-greenfield` open at `m1`. `qlb migrate` (every provider and subcommand), `qlb gate` (every form, `--codex` included: typed after `gate` it reaches the Pi gate, whose usage refuses it; the legacy Codex gate runs only as `qlb codex gate`, which is not gated), `qlb pi migrate`, `qlb pi rollback`, `qlb pi repair`, `qlb pi pool-inventory --record`, `qlb codex add`, `qlb codex import-active`, `qlb codex repair`, `qlb codex refresh`, `qlb codex verify-l13` (every form but `--status [--json]`), `qlb codex stage start|close`, `qlb codex latch clear`, `qlb switch openai-codex`, `qlb retire native execute --harness codex-cli` and `qlb native-resync` for every provider but `anthropic` open at `m2`, whatever options sit between their words. `qlb auto` at `m1` runs no Codex tick and logs `auto: codex refused: linux-m2-pending`. Below `m2`, `qlb proxy` resyncs only Claude after an upstream 401 and records any other provider's attempt as `linux-m2-pending`. Pi stays native until `m2` (Q94): the Pi extension shows `linux-port-dark` or `linux-m2-pending` as the gate's cause, and the parent check behind `qlb gate` reads no Linux parent before `m2` either. Below `m2`, `qlb codex verify-l13 --status` reads no Codex process: with or without a live Codex login it prints `process list: unreadable (<code>: Codex processes are not read on Linux before stage m2)` and adds `"processList": "unreadable"` to its JSON, and a launched pane 1 shows `pane binding: unknown (pane 1 pid <pid> is not read: <code>: …)` with steps that say to check again once the stage opens. A `next-cycle` that a read process list could have made `blackout` (the pane deadline has passed, so only a fresh Codex session on A decides) names the stage in its steps the same way; the other `next-cycle` steps, `unreachable` and `spend-held` do not depend on the process list and are unchanged. The store refusals come first: with no database, `--status` refuses `no-store` (`{"ok":false,"reason":"no-store"}` with `--json`) before it decides the process list, so that refusal has no `processList` field and no process-list line. macOS ignores the stage.

## `qlb init`

Detect existing credential sources, report what's missing, and write a reviewable starter config at `~/.qlb/config.json` (kept if one already exists). Never prompts — safe in scripts and CI.

```console
$ qlb init --json
{
  "command": "init",
  "overall": "WARN",
  "configPath": "/tmp/qlb-docs-demo/config.json",
  "configWritten": false,
  "configured": {
    "anthropicPoolPath": "/tmp/qlb-docs-demo/anthropic-pool.json",
    "dbPath": "/tmp/qlb-docs-demo/qlb.db",
    "pluginsDir": "/tmp/qlb-docs-demo/plugins"
  },
  "providers": [
    {
      "provider": "anthropic",
      "level": "PASS",
      "source": "/tmp/qlb-docs-demo/anthropic-pool.json",
      "envVar": "QLB_ANTHROPIC_POOL_PATH",
      "example": "export QLB_ANTHROPIC_POOL_PATH=~/.pi/agent/anthropic-pool.json",
      "message": "credential source found: /tmp/qlb-docs-demo/anthropic-pool.json"
    },
    {
      "provider": "xai",
      "level": "WARN",
      "source": "/tmp/qlb-docs-demo/auth.json (xai entry)",
      "envVar": "QLB_PI_AUTH_JSON_PATH",
      "example": "export QLB_PI_AUTH_JSON_PATH=~/path/to/pi-auth.json",
      "message": "credential source not found; set QLB_PI_AUTH_JSON_PATH. Example: export QLB_PI_AUTH_JSON_PATH=~/path/to/pi-auth.json"
    }
    // … openai-codex, kimi-coding, openrouter follow the same shape
  ]
}
```

Flags: `[--json]`.

## `qlb doctor`

Local checks only by default: SQLite open + `integrity_check`, incomplete migrations, Keychain reachability, then one line per provider credential source. Add `--live` to opt into provider network calls.

```console
$ qlb doctor
[PASS] sqlite: database opens and integrity_check passes: /tmp/qlb-docs-demo/qlb.db
[PASS] migrations: no incomplete migrations detected
[PASS] keychain: macOS Keychain command is reachable
[PASS] anthropic: credential source found: /tmp/qlb-docs-demo/anthropic-pool.json
[WARN] xai: credential source not found; set QLB_PI_AUTH_JSON_PATH. Example: export QLB_PI_AUTH_JSON_PATH=~/path/to/pi-auth.json
[WARN] openai-codex: credential source not found; set QLB_CODEX_AUTH_JSON_PATH. Example: export QLB_CODEX_AUTH_JSON_PATH=~/path/to/codex-auth.json
[WARN] kimi-coding: credential source not found; set QLB_KIMI_CREDENTIALS_FILE. Example: export QLB_KIMI_CREDENTIALS_FILE=~/path/to/file-containing-sk-kimi-key
[WARN] openrouter: credential source not found in fixed pi-openrouter service. Example: security add-generic-password -s pi-openrouter -a qlb -w '<key>'
Overall: WARN
```

Flags: `[--json] [--live]`. Exit `1` when overall is `FAIL`. `qlb doctor --list-checks --json` lists the exact registered check names emitted by `qlb doctor --json`; checks not applicable on this host report as passing skips.

Beyond the core and per-provider lines, doctor also reports provider-usage comparisons and adds integration checks when the thing they inspect is present. QLB reads the Hermes config with the `yaml` package and never writes it:

| Check | Reported when | What it tells you |
| --- | --- | --- |
| `usage:provider-discrepancies` | always; `N/A` when the QLB database does not exist yet | Reads the last 30 days of provider-authority records without changing them. `WARN` reports provider/QLB disagreements or malformed direct-provider percentages; when values disagree, the direct-provider value remains canonical. `PASS` means no such records are retained. |
| `fs:backups` | always | Counts the regular files below `~/.qlb/backups` (the `backups` directory beside `qlb.db`) and their total size, without following symlinks, and says what `qlb backups prune` would remove. `WARN` (`backups-reclaimable`) when that is 64 MiB or more, about ten snapshots of a typical `qlb.db`, and names `qlb backups prune`. `INFO` when the prune cannot run, for example because `qlb.db` is missing. |
| `fs:stray-temps` | always | Lists QLB atomic-write temporary files that are over 60 seconds old and whose owner PID is no longer running. It never reads their contents, modifies, or deletes them; `WARN` includes their paths, and also identifies any configured directory it could not inspect. It also lists, under `~/.qlb/unclaimed`, each Codex stash body over 60 seconds old that QLB wrote but did not publish. Each may be the only copy of a login, and no command reads it back, so do not delete one until that login works again. |
| `claude:active` | always; `N/A` in recognized non-cutover phases and when no Claude slots exist, and `WARN` when lifecycle state is unavailable or unknown | During `cutting-over`, `cutover`, or `retired`, verifies without reading credentials that the active Claude login is set and names a live, unarchived slot. `FAIL` means it is unset, missing, dead, or archived; `WARN` means the active slot requires re-login; `PASS` identifies the active account and when it was set. |
| `relogin:7d` | `cutting-over`, `cutover`, or `retired`; `N/A` in other recognized lifecycle phases and `WARN` when lifecycle state is unavailable or unknown | Checks every provider's preceding seven days of relogin events using the [S65 eligibility rule](#qlb-report-cutover). Any counted event is `FAIL`; a passing row identifies any excused event by ID and timestamp. This row's `WARN` or `FAIL` blocks S64. |
| `lifecycle:window` | always; `PASS` `not applicable` outside `cutover`, and `WARN` when the store is not initialised | In `cutover`, `WARN` once the current [cutover window](#cutover-window) has ended (run `qlb report cutover`), and `WARN` `cutover window is unknown: window-state-invalid` when the window history is invalid. Its `WARN` does not block S64. |
| `lifecycle:drill` | always; `PASS` `not applicable` outside `cutover`, and `WARN` when the store is not initialised | In `cutover`, `PASS` only when the drill attempt done inside the current [cutover window](#cutover-window) holds all four fire-drill facts, as `qlb report cutover` counts them. Otherwise `WARN`: the drill is not recorded in this window, it is missing named facts, or the window history is invalid. Its `WARN` does not block S64. |
| `codex:stop-latch` | always; `N/A` when the QLB database does not exist yet, or when no `qlb codex stage start` has been recorded and the latch is not set | Reads the Codex stage log without changing it; it does not run the stop sweep, so a stop not yet recorded by a switch, refresh, watch runner or `qlb codex stage`/`latch` command is not shown. `WARN` while the latch is set, naming the newest stop, its evidence (`<table>:<id>`, or a doctor-gate stop's `doctor:<check>:<code>@<stage-start id>`, or `unrecognized` when the stored pointer has another shape) and the `qlb codex latch clear --through <id>` command to run after reviewing it with `qlb codex stage report`. `WARN` also when the latch state is unknown (the stage tables are missing, which is also how a database no current writer has opened yet reads; a row is unreadable; a restored database needs `qlb codex latch clear --initialize`; or the database cannot be opened or read), since every Codex switch and refresh treats that as set. `INFO` when the latch is clear. It is never a `FAIL` and never blocks S64, so a stopped Codex stage does not hold up the Anthropic cutover receipt. |
| `codex:first-switch` | always | While Codex switching ships dark (`CODEX_SWITCH_COMMAND_ENABLED` is `false`), `INFO` that no first-switch receipt is needed yet, in every lifecycle phase. Once the flag is on, `N/A` outside `cutting-over`, `cutover` and `retired`; in `cutover`, `PASS` when the `codex.l13VerifiedAt` receipt is recorded, `INFO` for three days after `cutover_at` without it, then `WARN` `receipt-overdue`; `WARN` also for an invalid receipt, a missing `cutover_at` or an unavailable lifecycle phase. It never blocks S64. `qlb codex stage report`, `qlb codex stage start` and the switch's doctor gate always run the flag-on rules. |
| `claude:login-expiry` | always | Reads each live Claude slot through QLB's read-only managed Keychain entry and the slot's `lineage_log` rows; it never refreshes credentials or writes Keychain state. It grades the stored sign-in date (`refreshTokenExpiresAt`), which Claude Code writes at sign-in and a QLB or claude-swap refresh never updates. `FAIL` means the date has passed and no successful QLB refresh of that slot is recorded after it (`stored Claude login expired: <id> (<date>)`, with the fix: log in to Claude Code as that account and run `qlb claude add --replace <id>`). A usage poll is not evidence: it proves only the short-lived access token. `WARN` means the date has passed but a refresh succeeded after it (a lineage `post` row; the provider may still enforce the date later), the date is within seven days (with the same fix), the slot credential cannot be read or parsed, or the credential is gone (`Claude credential removed for slot <id>`, with the same fix). `PASS` means there are no live slots or no reported date has passed or is within seven days. A slot struck dead (Anthropic answered `invalid_grant`, or the credential has no refresh token) is named as `struck dead (see claude:slots)` and never graded valid; `claude:slots` fails it in every lifecycle phase, naming the slot and the same fix. A `FAIL` here makes `qlb doctor` report `Overall: FAIL` and exit 1, but this row never blocks S64. |
| `claude:keychain-ahead` | always | Compares each live Claude slot's managed Keychain item with its database row, using the item `claude:login-expiry` already read (doctor reads each item once), the slot's `lineage_log` rows and its refresh spend record; it never refreshes credentials or writes Keychain state, and prints no token. A slot write stores the Keychain item before its row commits, so an item whose refresh-token lineage is neither the row's nor a recorded ancestor of it was left by a crash before the row was saved. QLB then sends the item's token but can store no dead mark for the slot. `FAIL` names such a slot whose refresh token Anthropic rejected: the account is dead but not marked, and `qlb auto` no longer chooses it. `WARN` names one whose token was sent with no known answer (`qlb auto` no longer chooses it either) or not yet sent, and a slot whose item cannot be read or is empty. The fix in each case: log in to Claude Code as that account and run `qlb claude add --replace <id>`. An item that holds the row's lineage, holds an older recorded one, or is gone (see `claude:login-expiry`) passes, and dead and archived slots are not read. A `FAIL` here blocks S64 and makes `qlb doctor` exit 1, as a dead slot under `claude:slots` does. |
| `claude:version-drift` | always | Compares the non-secret Claude Code version recorded by `qlb lifecycle sentinels record` with a read-only `claude --version` result. It reports `INFO` when no version is recorded, `PASS` when the installed version equals the recorded sentinel, `WARN` when the values differ or Claude Code cannot run, and never blocks S64. |
| `claude:unclaimed` | always; `N/A` before `cutover` and `WARN` when lifecycle state is unavailable or unknown | During `cutover` or `retired`, reads only non-secret Anthropic successor-stash index metadata; it never opens a Keychain item or fallback body. `WARN` identifies stashes of any age for a dead slot that the index does not rule out, and stashes older than 30 days that restore may fit: a stash issued from its slot's current login, or one whose slot it cannot read. It prints `qlb claude restore-unclaimed <stash> <slot>` for each. Every other stash older than 30 days is listed under `INFO` as kept, with no action needed: the index holds no fingerprint of a stash's own token, so doctor cannot tell whether [`qlb claude discard-unclaimed`](#qlb-claude-discard-unclaimed) can prove it obsolete, and that command refuses and keeps the stash when it cannot. `INFO` also counts younger stashes. Restore a dead slot's stash only while Claude Code is not logged in as that account: QLB refreshes the restored token, which can log Claude Code out. `FAIL` means the index is unavailable or contains malformed metadata, and blocks S64 retirement until repaired. |
| `claude:unpersisted-token` | always; `N/A` before `cutover` and `WARN` when lifecycle state is unavailable or unknown | During `cutover` or `retired`, reads `switch_log` refusals, durable `usage_polls` evidence, and `auto.log` lines without opening credentials. `FAIL` names live slots whose refresh successor was lost and blocks S64 until the slot is re-logged in or its credential lineage otherwise changes; dead and archived slots are ignored. If `auto.log` cannot be read and database evidence is clean, it reports `WARN`. |
| `claude:refresh-hold` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable or unknown | During `cutting-over`, `cutover`, or `retired`, reads each live slot's refresh spend record without opening credentials. `WARN` names accounts whose stored refresh token was sent with no known answer, or was rejected while QLB could not mark the slot dead: QLB will not send it again until a login or a stored successor replaces it. `FAIL` names accounts whose spend record cannot be read or is not in the exact shape QLB writes: QLB sends none of their refresh tokens until each is logged in again and the new login is stored, by `qlb claude add --replace <id>` or by QLB adopting it. A token QLB already holds for the account (in its slot row, its current or previous Keychain item, the lineage log, a Pi export record, or any stash) does not release it, and neither does any token while a stash cannot be read. Dead and archived slots are ignored. |
| `claude:outgoing-lineage` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable or unknown | During `cutting-over`, `cutover`, or `retired`, reads `switch_log`, `lineage_log` and slot rows without opening credentials. `WARN` names live accounts whose switch away was refused `outgoing-lineage-unknown` and prints `qlb claude add --replace <id>` for each. Use Claude Code once as that account so it renews its login, logging in again if it asks, then switch again or run the command. A later recorded lineage change, a later successful switch away, or a later `qlb claude add --replace` clears the account. Dead and archived slots are ignored. |
| `claude:outgoing-identity` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable or unknown | During `cutting-over`, `cutover`, or `retired`, reads `switch_log`, `lineage_log` and slot rows without opening credentials. `WARN` names live accounts whose switch away was refused `outgoing-identity-unknown` and prints `qlb claude add --replace <id>` for each. Wait until the Claude profile lookup works, then switch again, or log in to Claude Code as that account and run the command. A later recorded lineage change, a later successful switch away, or a later `qlb claude add --replace` clears the account. Dead and archived slots are ignored. |
| `claude:outgoing-backup` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable or unknown | During `cutting-over`, `cutover`, or `retired`, reads `switch_log`, `lineage_log` and slot rows without opening credentials. `WARN` names live accounts whose switch away failed `outgoing-backup-failed`: QLB could not save the outgoing login, kept it active and switched nothing. Fix any keychain or sqlite failure the same doctor run shows, then switch again. A later recorded lineage change, a later successful switch away, or a later `qlb claude add --replace` clears the account. Dead and archived slots are ignored. |
| `claude:switch-journal` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable | During `cutting-over`, `cutover`, or `retired`, checks the Claude switch journal without changing it. `FAIL` means the journal is malformed or its owner is provably gone before the switch finished; use `qlb claude journal resolve --forward` or `--back` to reconcile it. An invalid journal identity is also a `FAIL`; resolve refuses it. An unfinished journal whose owner `ps` can show neither running nor gone is a `FAIL` too, but its message says QLB leaves it alone instead of naming resolve (resolve refuses it with `owner-liveness-unknown`). |
| `journal:in-progress` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable | During `cutting-over`, `cutover`, or `retired`, reports `INFO` for a live, unfinished Claude switch journal or a fresh C-swap import lock, and `WARN` for an unfinished Claude switch journal whose owner `ps` can show neither running nor gone; `PASS` means none of these. |
| `journal:orphaned` | always; `N/A` outside recognized Claude cutover phases and `WARN` when lifecycle state is unavailable | During `cutting-over`, `cutover`, or `retired`, reports `FAIL` for a C-swap import journal that requires recovery. In `cutting-over` or `cutover`, reconcile classifiable journals with `qlb import cswap --reconcile`; inspect unclassifiable journals manually. Reconciliation is unavailable in `retired`. `PASS` means no reconciliation is needed. |
| `consume:marker` | cswap consume is enabled, or a consume marker file exists | `PASS` when the journal says `CONSUMED` and the marker is present. `FAIL` when `CONSUMED` but the marker is missing (new Pi sessions will not use cswap). `WARN` when the marker exists without `CONSUMED` (Pi refuses Anthropic until reconciled). |
| `undo:incomplete` | always | `FAIL` while the lifecycle is `undoing`, or when a rolled-back or aborted lifecycle retains the `cswap-restore-pending` fence; resume recovery with `qlb undo cswap --resume`. `PASS` when no incomplete undo remains, and `N/A` outside undo-related lifecycle phases. |
| `undo:lineage-match` | always; `N/A` outside terminal undo phases and `WARN` when lifecycle state is unavailable | Reads QLB and C-swap Keychain credentials without changing either. `PASS` when every lineage matches and no encrypted fallback remains. `WARN` when a readable C-swap credential rotated after a completed hand-back. `FAIL` for malformed hand-back structure, missing or malformed C-swap credentials, a missing C-swap config file or sequence member for a `qlb-add` slot, required-state/refusal failures, unavailable credential reads, or a leftover encrypted fallback. `N/A` when the lifecycle was not produced by undo or is outside terminal undo phases. |
| `pi:extension` | always, except when Pi and the extension are installed but the QLB repo root cannot be located | `PASS` when the installed `~/.pi/agent/extensions/qlb-pi` tree and its shared sources match this repo, or when Pi / the extension is not installed. Shared sources are `redact.ts` and `pi-owner-document.ts` beside the resolved extensions directory (`~/.pi/agent/src/` when `extensions` is a real directory). `WARN` when the installed copy has drifted (the fix is `qlb pi deploy`, which publishes the current release rather than a hand copy) or the Pi package behind the launcher on `PATH` cannot be located (set `QLB_PI_PACKAGE_ROOT`). |
| `pi:extension-drift` | always | Compares that same install with the extension inside `~/.qlb/app/current`, not with the git checkout. `PASS` when `pi.deployedAt` is recorded and the installed hash, the recorded `pi.extensionHash`, and the current-release hash are the same (`installed qlb-pi deployment hash matches the current release`). `WARN` when nothing has been deployed (`not deployed`), the deployment record cannot be read, or the current release cannot be planned. `FAIL` when the hash differs (`installed qlb-pi deployment hash differs from the current release`), a legacy `.qlb-pi-` staging directory is still under `extensions`, or the installed tree is unavailable. `qlb release install` followed by `qlb pi deploy` makes this row pass. `pi:extension` passes with it when this repo's `extensions/qlb-pi` matches those same bytes. |
| `pi:placeholder:<provider>` | `cutting-over`, `cutover`, or `retired`, for each of Anthropic, OpenAI Codex, xAI and Kimi that a v2 owner entry claims; one `pi:placeholder` row otherwise, `N/A` or, when lifecycle state is unavailable, `WARN` | `PASS` when Pi's `auth.json` holds the QLB placeholder. `FAIL` names why it does not, with the same code `qlb gate` refuses with, and the message and `detail.fix` name the next step: [`qlb pi repair <provider>`](#qlb-pi-repair), or what has to be finished or restored first. `WARN` when a Pi owner file is malformed. Reads only. `FAIL` blocks S64. |
| `pi:seam:<name>` | Pi and the extension are installed | One line per Pi API the extension depends on (`anthropicMessagesApi`, `registerProvider`, `model_select`, `after_provider_response`); flags a Pi upgrade that removed one. |
| `pi:typecheck` | `--live` only | Typechecks the extension against the Pi you actually run. |
| `hermes:checkout` | no Hermes checkout at `$HERMES_HOME/hermes-agent` (default: `~/.hermes/hermes-agent`) | `PASS`; all other Hermes checks are skipped. |
| `hermes:integration` | Hermes is installed but there is no trace of QLB in it | `WARN`; the other Hermes checks are skipped. This is the "off" state: the config is absent or, when parsed as YAML, has no `qlb-anthropic` / `qlb-codex` key and no `provider: custom:qlb-anthropic` / `custom:qlb-codex` value (including block, flow, and quoted YAML; comments and strings do not count); no QLB plugin directory or `qlb-proxy-token`, `qlb-hermes-watch`, or `qlb-hermes-models` script; and no proxy (`com.sanket.qlb-proxy` / `QLB_LAUNCHD_LABEL`) or watch (`com.sanket.qlb-hermes-watch` / `QLB_WATCH_LABEL`) plist. An unreadable or invalid config is not off. |
| `hermes:config` | there is some trace of QLB in Hermes | `FAIL` when the config cannot be read or parsed as YAML; `providers` is not a mapping; either QLB provider entry is absent or is not a mapping; either is missing `api`, `transport`, `key_cmd`, or `session_affinity_header`; or `qlb-codex.api` is not a URL ending in `/v1`. Repeated keys keep the last value and `<<` merge keys are resolved, as in Hermes' own YAML reader. `WARN` when the entries are intact but `model.provider` is not `custom:qlb-anthropic`. |
| `hermes:plugin` | same | `FAIL` when the QLB Hermes plugin is missing or its last load could not patch Hermes. `WARN` when it has not reported a load yet. |
| `hermes:codex-fix`, `hermes:branch` | same | The local Hermes patch for named custom Codex providers is present, and the checkout is not on `main`. |
| `hermes:proxy-supervisor` | same, macOS | `WARN` when the launchd proxy agent plist (`com.sanket.qlb-proxy`, or the label in `QLB_LAUNCHD_LABEL`) is missing. `qlb setup hermes` passes `QLB_LAUNCHD_LABEL` and `QLB_WATCH_LABEL` to the scheduled watch job, so custom labels are checked there too. `FAIL` when its port differs from the Hermes config. |
| `hermes:models`, `hermes:version` | same | The Hermes `/model` picker lists what QLB policies serve; the Hermes version marker. |
| `hermes:seam:<name>` | same, `--live` only | The Hermes symbols the plugin patches still exist with the expected signature. |

For QLB-owned accounts, doctor also runs the `native-sync` credential-drift check. `qlb doctor --list-checks --json` names the registered check `native-sync`; a live report emits one `native-sync:<accountId>` row per compared account (level and message on that row, with `provider` and `matches` in `detail`). The comparison is `inspectOwnedNativeDrift` in `src/native-resync.ts`. It is read-only: it does not write Keychain items, delete database rows, or otherwise touch credentials. See [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md#native-credential-drift-the-shadow-retain-tradeoff) for the resync that runs later, on a real 401.

That check is broader than the owned Pi pool today. If `pi-pool` is `QLB_OWNED` or `RETIRED`, every Anthropic row in `accounts` is compared, including valid Claude Code switching accounts and historical rows that are not owned `pi-pool` members. Other providers are included the same way when their own `pi-<provider>` store is `QLB_OWNED` or `RETIRED`. A missing owned Keychain item and an unreadable one are the same WARN: `QLB Keychain copy unreadable`. A follow-up change is in progress so `inspectOwnedNativeDrift` scopes strictly to owned `pi-pool` members and distinguishes a missing Keychain item from an unreadable one. That follow-up still must not delete database rows or touch credentials. Until it lands, treat a `native-sync:<accountId>` WARN on a Claude Code switching account or a historical row as this scoping gap, not as a signal to prune the row or rewrite the Keychain item.

## `qlb report cutover`

Reports the completed Stage-1 cutover window. It lists correctness, coverage, fire-drill, injected-switch, final-24-hour health-history, doctor S64/automatic-agent, and migrated-Pi recent-service evidence; Pi and Codex rows marked `DEFERRED` are deliberate Stage-1 deferrals and do not prevent an otherwise complete Stage-1 report.

`drill:four-facts` passes only when `drill_done_at` lies inside the window and the four facts belong to that done attempt, dated inside the window no later than `drill_done_at` (see [`qlb auto`](#qlb-auto)). A drill that is not done, or was done outside the window, fails with `drill-not-recorded`; missing facts fail with `drill-rows-missing`. A row dated after `drill_done_at` or after `window_end`, such as a late injected switch that the row floor dates past the window, never counts.

S65 treats a relogin as counted unless it is a user-denied `unattributed-rotation` event; user denial does not excuse hard or other evidence. AC18 applies that rule only to Anthropic and Codex events in the cutover window. When AC18 passes with excused events, its message identifies them by ID and timestamp.

When doctor runs, the command appends its health-log row and atomically writes or clears the Stage-1 receipt (`report.receiptAt`, `report.receiptHealthLogId`, and its deferred marker). A failed health-log append adds a failing report row and emits `no receipt (...)` on stderr. A receipt with deliberate deferrals completes Stage 1 but cannot authorize C-swap retirement; retirement requires a later all-PASS receipt. For that deferred lifecycle only, a real Codex switch recorded after `window_end` can satisfy the deferred Codex coverage on the later report. The command may also perform its one-time S55 coverage extension: when fewer than ten qualifying Anthropic automatic switches are recorded and every correctness row passes, the first report after the initial seven-day window extends `window_end` to 14 days after the current window's start. The report prints `EXTEND`; collect the remaining coverage and run it again after the extended window ends.

After doctor returns, one transaction rechecks the lifecycle's admission, its rollback and the window measured before doctor ran, including its generation and start, reads the window rows, and writes the extension, the receipt, `report.lastOutcome` (the outcome, the measured window and the names of its failing window and receipt rows) and `cutover.rowFloor` (raised to the later of the report time and `window_end + 1`). If the window changed while doctor ran, the report refuses `window-changed` and writes none of them. Every `relogin_events`, `switch_log` and `health_log` row committed after that is stored no earlier than `cutover.rowFloor`, even when its writer read the clock before the report, so a rerun over the same ended window gives the same window verdict. A floor that is not a plain non-negative integer of at most 2^53 − 1 is ignored, and the next report replaces it.

Exit `0` only when every row is `PASS`, `DEFERRED` or `INFO`; exit `1` for `FAIL` or `EXTEND`; exit `3` when the report is refused (for example, with an invalid window history, before `window_end`, after a rollback, or when the window changed while doctor ran). Flags: `[--json]`.

### Cutover window

Every reader measures the current window: the report, `qlb status --switches|--relogins --window`, `qlb lifecycle status --json`, the drill commands, `qlb retire cswap`'s drill check and the doctor's `lifecycle:*` rows. Generation 0 runs from `cutover_at` to `window_end`. After a remeasure replaces it, generation 1 starts at the replacement time recorded in the config list `cutover.remeasures` and ends at `window_end`. A row or drill fact counts in a window when `start <= ts <= end`, both ends included. In generation 1 it must also have been committed after the replacement: its `id` must be above the replaced entry's `lastRowIds` for its table (`switchLog`, `healthLog` or `reloginEvents`), the highest ids the remeasure transaction read. The report's `health:final-24h` row skips the same health rows. A replacement is always recorded after the end of the window it replaces, so no timestamp is in two generations and rows and drill facts of the replaced window never count. A row committed before the replacement never counts in generation 1, even when its `ts` is at or after the replacement time, as when it was written in the same millisecond or before the clock stepped back. The list is unreadable, whichever lifecycle the bad entry belongs to, when any entry is not an object with integer `lifecycleId`, `generation`, `start`, `end` and `replacedAt`, a list of `windowFailing` names, and a `lastRowIds` object whose `switchLog`, `healthLog` and `reloginEvents` are non-negative integers, or when any entry's `end` is not 7 or 14 days after its `start`, or its `replacedAt` is not after its `end`. Entries of other lifecycles that pass these checks are then ignored. The window is also invalid when this lifecycle has more than one replacement, a generation out of order, a replaced window that does not start where the one before it was replaced (at `cutover_at` for generation 0), or a current window that is not 7 days long, or 14 days once extended. On an invalid window the report refuses with `window-state-invalid` and exits `3`, before `window-not-ended`; `qlb status --switches|--relogins --window` prints `qlb status: window-state-invalid` and exits `3`; `qlb lifecycle status --json` shows `"window": "unknown"`; the doctor's `lifecycle:*` rows WARN `cutover window is unknown: window-state-invalid`; `qlb auto drill-begin` (with or without `--check`, before any `launchctl` call), `qlb lifecycle drill-done` and the window extension refuse with `window-state-invalid`; `qlb retire cswap` finds no recorded drill (`drill-rows-missing`). `qlb auto drill-abort` still ends an active drill, so the owner can recover, and records that attempt with `generation` null. Each replaced window adds an `INFO` row `history:window-<g>` (group `history`) naming its bounds and failing rows; `INFO` rows never change the outcome. The JSON `lifecycle` object and the text header name the `generation` and its `start`.

### Greenfield hosts

A greenfield host's lifecycle row is an open `cutover` row whose note is `greenfield`, with no `cutover_at`, window or drill fields. `qlb lifecycle status` prints `lifecycle: cutover (greenfield)`, and `--json` adds `"greenfield": true`. The host never ran claude-swap and has no trial window, so every form of these commands prints `qlb <command>: refused: greenfield-no-cswap` and exits `3`: `qlb import cswap`, `qlb undo cswap` (`--resume`, `--dry-run` and `--record-drill` included), `qlb retire cswap`, `qlb report cutover`, `qlb cutover begin|commit|abort|remeasure` (`--dry-run` included), `qlb auto drill-begin` (`--check` included), `qlb auto drill-abort`, `qlb lifecycle drill-done`, `qlb keychain authorize cswap`, `qlb keychain check-launchd --live` and `qlb pi pool-inventory` with `--against cswap` (the default). The check runs before the command reads its arguments, so it comes before every other refusal in these sections, usage errors and `exec-seam-required` included. `qlb consume enable|disable` and `qlb status --switches|--relogins --window` refuse the same way once their arguments parse, before any other refusal or write. `qlb consume status`, `qlb pi pool-inventory --against slots` and history without `--window` still answer. It reads the store read-only and never creates it. No lifecycle write changes the row's state or note. In `qlb doctor`, `lifecycle:window`, `lifecycle:drill` and `cswap:agent` report `N/A` (with no `launchctl` probe), `codex:first-switch` reports `N/A` until Linux Codex support, whether or not Codex switching is on, and `lifecycle:phase` prints `phase=cutover (greenfield)`.

### `qlb lifecycle init-greenfield --confirm-no-cswap-history [--json]`

Makes a fresh Linux host a greenfield host: one transaction writes the greenfield row (`began_at` now), the credential pin (config `credentials.backend` = `{"kind":"linux-file","machineId":"<id>","keyId":"<id>"}`) and the evidence record (config `lifecycle.greenfieldEvidence`: the attestation and both claude-swap probe passes, each with its time, the content verdict and every surface's verdict). `keyId` is an HMAC of `~/.qlb/.credkey` that does not reveal the key. The flag is the owner's statement that this host never ran claude-swap; the probes are the backstop. The command opens no store until the host passes its checks, which run in this order, each refusing with exit `3` (text on stderr, `{"ok":false,"code","findings"}` with `--json`) unless noted:

| Refusal | Meaning |
|---|---|
| `greenfield-linux-only` | Not Linux. No file is read or written. |
| `linux-port-dark` | This build's `LINUX_PORT_STAGE` is `dark` (the CLI refuses this first). |
| usage, exit `2` | The flag is missing. Any other argument is a usage error before every check. |
| `greenfield-backend-unsupported` | The credential backend would not be the Linux file store. On Linux it always is, whether or not `secret-tool` is installed. |
| `greenfield-machine-id-unknown` | Neither `/etc/machine-id` nor `/var/lib/dbus/machine-id` holds a 32-hex-digit id. A missing or empty file falls through to the next; any other read error or content refuses. |
| `credential-host-changed`, `credential-key-foreign`, `credential-backend-changed` | The host is already greenfield, but its pin names another machine id, a key other than the `.credkey` present (or none), or another backend. |
| `store-not-empty`, `store-state-unknown` | `qlb.db`, a backup, the credential file, a stash or journal, or the Pi owner file holds state, or cannot be read (the content rule of `src/store-content.ts`). A `.credkey` alone is allowed. |
| `cswap-trace-present`, `cswap-trace-unknown` | A claude-swap probe found a trace, or could not inspect a surface. The findings name each surface; fix an unknown surface and run it again. |
| `credential-key-foreign` | A credential file appeared after the first check. No key is read or created. |

After the first pass it opens the store (creating it and its empty backup if needed), takes the Linux credential lock, adopts `.credkey` or creates it, then runs the content rule and the probes again and refuses on any finding. The transaction re-checks the rows before it writes. A crash leaves no row, pin or evidence; the next run adopts any key the crashed run made. When the host is already greenfield and its pin matches, it prints `lifecycle init-greenfield: already-initialised` (`{"ok":true,"outcome":"already-initialised"}`), writes nothing and exits `0`. Success prints `lifecycle: cutover (greenfield); credentials pinned to linux-file` (`{"ok":true,"outcome":"initialised","row","pin"}`) and exits `0`.

### `qlb cutover remeasure --note "<why>" [--json]`

Replaces a cutover window that failed with a new seven-day window, once per lifecycle. The lifecycle stays in `cutover`; `cutover_at`, `release_sha` and the Pi deferral are unchanged. Run it right after `qlb report cutover` fails the ended window (the owner steps are in [R1B-CUTOVER-RUNBOOK.md](R1B-CUTOVER-RUNBOOK.md#re-run-a-failed-window)).

`--note` is required and must not be empty. Without it, or with any other argument, the command prints `usage: qlb cutover remeasure --note "<why>" [--json]` and exits `2` before it opens the store. With `QLB_TEST_MODE=1` and no injected `launchctl`, it exits `3` with `exec-seam-required` and does not open or create the store.

The command takes the retirement mutation lock, then `~/.qlb/locks/drill.lock`, and holds both until its transaction ends, up to about 3 minutes with the readiness wait. Neither lock waits. While it holds `drill.lock`, a drill command refuses `drill-busy`, so no `drill-begin` can stop the agent between the readiness this command observes and its commit. While it holds the retirement lock, `qlb retire cswap` and `qlb pi rollback` refuse `retirement-in-progress` although no retirement runs; run them again after the remeasure ends. It refuses with exit `3`, writes nothing and calls no `launchctl` before the readiness wait. The first refusal that applies wins:

| Code | Cause |
|---|---|
| `retirement-locked` | Another command holds the retirement mutation lock, or its state cannot be read. |
| `drill-busy` | A drill command holds `drill.lock`. |
| `phase=<state>`, `undo-in-progress`, `cutover-begin-in-progress`, `retirement-in-progress` | The lifecycle is not in `cutover`, or the retirement fence is up. |
| `window-state-invalid` | The [cutover window](#cutover-window) history is invalid. |
| `drill-active` | A drill has begun and has not ended. |
| `retirement-journal-present` | `~/.qlb/journal/retire-cswap.json` exists, even as a broken link. |
| `window-not-ended` | The clock is at or before `window_end`. A replacement must be recorded after the window it replaces. |
| `replacement-used` | The current window is already generation 1, and it has ended. While it is open, a second remeasure gets `window-not-ended`. |
| `last-outcome-missing` | `report.lastOutcome` does not name this lifecycle, the current generation and its `window_end`. Run `qlb report cutover` after the window ends. |
| `last-outcome-not-fail` | The last report of this window did not end `FAIL`. |
| `last-outcome-receipt-only` | That report failed only receipt rows, such as the doctor row. A new window would not change them. |
| `agent-not-ready` | See below. JSON adds `"state"`. |

After those checks the command waits up to 180 seconds for the running agent to tick, as [`qlb auto ready`](#qlb-auto-ready) does, but it does not bootstrap the agent. A state other than `ready` refuses `agent-not-ready` with that state. It then runs `launchctl print` once more: `unloaded` or `probe-failed` refuses with that state, and a pid other than the ready one refuses with state `pid-changed`. Last, one transaction re-reads every check above. It also reads `auto.agentTick` again and requires the pid that made the agent ready and a `seq` no lower than the one it confirmed; otherwise it refuses `agent-not-ready` with state `tick-changed`. A tick's date is not compared, so a clock step cannot fail or pass this check. The same transaction:

- appends the replaced window to `cutover.remeasures` as `{"lifecycleId","generation","start","end","extendedAt","drillBeganAt","drillDoneAt","outcome":"FAIL","windowFailing","replacedAt","note","lastRowIds"}`, with the note redacted and `lastRowIds` holding the highest `switch_log`, `health_log` and `relogin_events` id in the store, so no row committed before the replacement counts in the new window;
- sets `window_end` to the replacement time plus 7 days and clears `extended_at`, `drill_began_at` and `drill_done_at`;
- clears the receipt (`report.receiptAt`, `report.receiptHealthLogId`, `report.receiptDeferred`);
- raises `cutover.rowFloor` to the replacement time, so no row a writer dated earlier lands in the new window.

Any error exits `1` and prints the error. The replacement then either committed in full or not at all: `qlb lifecycle status --json` shows `window.generation` `1` or `0`. A failed write rolls the whole transaction back. On success it prints `{"ok":true,"generation":1,"window":{"generation","start","end","extendedAt"},"replaced":{…},"agent":{…}}` (`--json`) or `cutover remeasured: generation 1 from <ISO time> to <ISO time>; window 0 replaced`, and exits `0`. There is no command that undoes a remeasure. Until the new window ends, `qlb report cutover` refuses `window-not-ended`.

## `qlb auto`

Run QLB's Anthropic autoswitch loop. `--once` performs one live tick; `--dry-run` makes a decision without mutating state or switching credentials. The normal loop refuses to run while an active lifecycle drill is in progress.

On Linux, while this build's port stage is `dark`, every form, including `qlb auto install-agent`, prints `qlb auto: refused: linux-port-dark` to stderr and exits `3` before it parses its arguments, loads a plugin or opens a store.

It switches proactively when the active account reaches its switch line, 90% by default. See and set the lines with [`qlb claude threshold`](#qlb-claude-threshold).

If QLB recognizes an admission refusal but cannot read its reason as text, it prints `qlb auto: refused: [unreadable]` to stderr and exits `3`. If a live tick throws an unrecognized error that QLB cannot describe, it logs `auto: tick error: [unreadable]`. The continuous loop then waits for its next tick.

A dry run never creates a store. When the resolved store path (`QLB_DB_PATH`, `--db-path`, `config.json`, or the default `~/.qlb/qlb.db`) does not exist, `qlb auto --dry-run` prints `qlb auto: refused: no-store` to stderr, prints nothing to stdout (with or without `--json`), and exits `3` without opening SQLite or making a usage request. A store path that exists but cannot be read, or a file that is not a valid store, still exits `1`.

A dry run reads the store through a read-only SQLite connection. It sees every committed change, including changes still in `qlb.db-wal`, as the live loop would. It never changes the database's rows, schema or file mode, and never discards a committed WAL frame. Like any SQLite reader, it may create `qlb.db-shm`, and an empty `qlb.db-wal`, beside the database. `qlb claude threshold` reads the store the same way.

On the verified Gate 5 host, `pi-pool` is `QLB_OWNED` and this loop is the automatic Claude switcher. It switches through the same path as `qlb switch anthropic`, so each switch moves both Claude Code's live login and the account `qlb gate anthropic` serves to Pi. It runs under the per-user LaunchAgent `com.modus.qlb-auto` (`~/Library/LaunchAgents/com.modus.qlb-auto.plist`). `qlb auto install-agent` writes that plist (mode `0600`) and does not call `launchctl`. The plist runs the release CLI:

```text
<node> ~/.qlb/app/current/dist/cli.js auto
```

`RunAtLoad` is true. `KeepAlive` restarts the loop unless it exited successfully (`SuccessfulExit` false), with `ThrottleInterval` 60. Stdout and stderr both append to `~/.qlb/auto.log`, which gains one `auto: slot-dead(<account id>,<reason>)` line when a Claude slot dies. Install `qlb release install` before `install-agent`, because the plist points at `~/.qlb/app/current`. A second live loop exits `3` with `qlb auto: auto-already-running`. `install-agent` prints `installed <plist path>` and exits `0`; a usage error exits `2` (`usage: qlb auto install-agent`) and a write failure exits `1`.

On Linux the loop runs under the `systemd --user` unit `qlb-auto.service`, which `qlb auto install-agent` writes to `~/.config/systemd/user/qlb-auto.service` (mode `0600`). The unit starts the release CLI under `env -i`, so it inherits nothing from the user manager:

```text
/usr/bin/env -i HOME=<home> PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 XDG_RUNTIME_DIR=%t DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus [CLAUDE_CONFIG_DIR=<dir>] [CODEX_HOME=<dir>] <node> <home>/.qlb/app/current/dist/cli.js auto --expect-qlb-home <home> --expect-db <db> --expect-config <config.json> --expect-claude-config <dir> --expect-codex-auth <auth.json>
```

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` appear only when they were set in the shell that ran `install-agent`. The unit has `Restart=on-failure`, `RestartSec=60`, `RestartPreventExitStatus=78`, `StartLimitIntervalSec=0`, `KillSignal=SIGTERM`, `KillMode=mixed`, `TimeoutStopSec=60`, `UMask=0077`, stdout and stderr appended to `~/.qlb/auto.log`, and `[Install] WantedBy=default.target`.

The `--expect-*` flags hold the five paths the agent must resolve for itself: QLB's home, the store, `config.json`, Claude Code's config directory and Codex's `auth.json`. They are accepted by any loop form, all five or none, each an absolute path. Before it loads any adapter or plugin, opens a store, takes a lock or polls, `qlb auto` compares them with its own resolution. On any difference it prints `qlb auto: refused: agent-env-mismatch (<field>, ...)` to stderr and exits `78`, and systemd does not restart it. A `dbPath` changed in `config.json` after the install is such a difference. Run `install-agent` again to adopt it.

On Linux `install-agent` runs these steps:

1. It refuses, exit `3` with nothing written, when a path in this shell resolves differently from the unit's environment (`install-env-mismatch (<field>)`, for example a `QLB_DB_PATH` set in the shell), when a path has a character systemd would split or expand (`unit-path-unsafe`), or when `systemctl --user show` fails (`service-manager-unavailable`) or prints a state it cannot read (`service-probe-failed`).
2. It secures `auto.log`. When the unit's bytes changed and the old agent is loaded, it runs `systemctl --user stop qlb-auto.service` before it writes anything else. If the unit still has a main pid afterwards, it exits `1` with `agent-still-running` and leaves the old unit file in place.
3. It writes the unit only when its bytes changed, and runs `systemctl --user daemon-reload`.
4. It runs `systemctl --user enable --now qlb-auto.service`, prints `installed <unit path>` and a line naming `qlb auto ready`, and exits `0`.

An identical reinstall leaves a running agent alone. A failed `daemon-reload` or `enable` exits `1`.

`qlb auto` skips an inactive Claude account whose stored login date (`refreshTokenExpiresAt`) has passed when no refresh for that account succeeded after the date (a refresh succeeded when QLB wrote a `post` row in `lineage_log`). That login has probably expired. A date within seven days, a missing date, or a slot it cannot read does not exclude the account. When the tick skips one or more accounts, its `auto.log` line adds `; login expired: <id> (<date>), ...; log in to Claude Code as that account, then qlb claude add --replace <id>; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command`, and the loop stays put when no other account qualifies. A live tick also stores the list in `auto.anthropic.loginExpired`. Until that account's stored refresh token changes, `qlb status` and `qlb why` show the account with the error `login expired <date>; log in to Claude Code as that account, then qlb claude add --replace <id>; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command`. A new login, or a refresh that issues a new refresh token, clears the error. `qlb auto --dry-run` reads no credential: it skips the accounts the last live tick recorded, again only while their refresh token is unchanged. The active account is not checked, and auto never switches away from it because of its date.

Automatic switching and parking use only fresh, direct provider quota readings. Cached, imported, stale, or advisory rows remain available for display but cannot create a quota verdict; when the active provider measurement is unavailable or a transient usage poll fails, the loop holds rather than switching on a synthetic exhaustion result.

When a Claude slot's stored login is gone, the usage poll records `slot-removed` for that account; any other failure to read the slot records `slot-unreadable`. Both are hard failures for switching: the loop stops using the slot's last reading 180 seconds after it was fetched, and polls the slot again at the normal interval. `qlb status` keeps showing that reading until it is more than an hour old, then shows the status as `usageError`. The `qlb doctor` row `claude:login-expiry` names a removed slot with the fix: log in to Claude Code as that account and run `qlb claude add --replace <id>`.

For an authorized fault-injection drill, set `QLB_FAULT_INJECTION=1` and run:

```bash
qlb auto --once --inject usage-5xx anthropic
```

This synthetic active-usage failure records `http-500`, retains the prior usage snapshot, and makes the active reading unknown for that tick so the normal unknown-grace/failover policy is exercised. It does not read a Claude slot or live credentials, and does not make a usage request. The injection is accepted only with live `--once`; it is rejected for `--dry-run`, the continuous loop, and other `qlb auto` subcommands.

The credential-free breaker drill is `qlb auto --once --inject breaker-rows anthropic`. It does not poll, and refuses when a Claude switch journal exists or C-swap is alive. It leaves `auto.anthropic.suspendedUntil` set for one hour; run `qlb auto resume anthropic` to resume normal switching sooner. Its write checks, in the same transaction, that the fire drill it was admitted under (or the absence of one) has not changed. If a drill began, ended or was replaced in between, it writes nothing and exits `3` with `qlb auto: refused: drill-changed`. Inside a drill, a suspension it writes is recorded as the drill's own, and the drill's end removes it. A suspension already in force, which it only repeats, is not the drill's.

`qlb lifecycle status [--json]` prints the lifecycle phase. With `--json` it prints the lifecycle row plus `window`: `{"generation","start","end","extendedAt"}` for the current [cutover window](#cutover-window), `"unknown"` when its history is invalid, or `null` before a cutover window exists.

`qlb lifecycle sentinels record [--json]` records the redacted, non-secret output of `claude --version` and its timestamp in QLB's store. It never reads credentials and is available in every lifecycle phase.

An active fire drill can finish with `qlb lifecycle drill-done` only after all four facts were recorded for this drill attempt: an injected `usage-5xx` failover, a rolled-back `qlb switch anthropic <account_id> --inject fail-step 8` whose rollback reversed the credential write (step 7) and had no restore failure, the injected `breaker-rows` refusal, and an undo hand-back plan. A fact counts only when it was committed after this attempt's `drill-begin` and is dated inside the cutover window. A row with the same timestamp as the begin, but written before it, belongs to the earlier attempt. A drill begun by a release that did not record `drill.attempt` has no facts; abort it with `qlb auto drill-abort` and begin it again. Record the last fact without changing credentials with `QLB_FAULT_INJECTION=1 qlb undo cswap --dry-run --record-drill`; `--record-drill` is accepted only with `--dry-run`. If any fact is missing, `drill-done` exits 3 and names the missing facts. `qlb report cutover` and `qlb retire cswap` count the facts of the done attempt only, up to its `drill_done_at`. [Fire drill commands](#fire-drill-commands) covers how the drill starts and ends.

Loop flags: `[--once] [--dry-run] [--json]`, plus the five `--expect-*` flags described under Linux above. Fault injection additionally requires `QLB_FAULT_INJECTION=1` and exactly `--once --inject <usage-5xx|breaker-rows> anthropic`. `install-agent` takes no flags. The full usage line is `qlb auto [--once] [--dry-run] [--json] [--expect-qlb-home <path> --expect-db <path> --expect-config <path> --expect-claude-config <path> --expect-codex-auth <path>] | qlb auto --once [--json] --inject <usage-5xx|breaker-rows> anthropic | qlb auto install-agent | qlb auto resume anthropic [--json] | qlb auto scope anthropic [all|<model>] [--json] | qlb auto drill-begin [--check] [--json] | qlb auto drill-abort --note "<why>" [--json] | qlb auto ready [--json]`.

## `qlb auto ready`

Reports whether the automatic agent runs. The agent is ready when launchd's registered process for `com.modus.qlb-auto` has ticked since the command started. On Linux the process is the `MainPID` that `systemctl --user show qlb-auto.service` reports while the unit is active and running. A unit that is starting, waiting out `RestartSec` or stopping is `loaded-unconfirmed`. A stopped unit is `unloaded`, and a failed one adds its exit status: `{"state":"unloaded","exitStatus":78}` (`--json`) or `agent not ready: unloaded (exit status 78)`. A `qlb auto --once` run, a `qlb auto` loop started from a terminal, or a release older than this command never makes it ready.

The command reads `launchctl print gui/<uid>/com.modus.qlb-auto` and the `auto.agentTick` config key. Only the agent loop writes that key, after each tick, as `{"pid": <process id>, "seq": <n>, "at": <ms>, "build": {"sha": <stamp sha or null>, "dist": <real path of its compiled modules>}}`, where `seq` counts that process's ticks from 1 and `build` is what the process loaded when it started; later releases may add fields, and this command ignores `build`. The command reads the record once when it starts. A record proves a tick after the start only when it differs from that one: it comes from another pid, or from the same pid with a higher `seq`. Dates never prove a tick, so a clock step cannot make a stuck agent ready. A new record dated more than 60 seconds ahead of the clock, which a backward clock step leaves behind, still does not count until the agent ticks again. `auto --once` and `--dry-run` never write the key, and `auto.heartbeatAt` is unchanged, so `qlb doctor`'s `auto:agent` row reads what it read before. The command opens the store read-only, never creates it or changes its rows or journal mode, and needs no lifecycle admission. Like any SQLite reader, it may create `qlb.db-shm`, and an empty `qlb.db-wal`, beside the database. It polls every 2 seconds for up to 180 seconds, which covers launchd's 60-second restart throttle plus one 60-second tick.

| State | Meaning | Exit |
|---|---|---|
| `ready` | launchd reports pid P, and P wrote a tick after the command started (the record read at start came from another pid or had a lower `seq`), dated no more than 60 seconds ahead of the clock | `0` |
| `loaded-unconfirmed` | the service is loaded, but no tick from its pid arrived in time: its ticks fail, it is between restarts, or an older release is running | `1` |
| `unloaded` | launchd has no `com.modus.qlb-auto` service (`launchctl print` exit 113) | `1` |
| `probe-failed` | `launchctl print` timed out, failed another way, printed more than one top-level pid, or ran as root; or, with `reason`, the record read at start was unreadable (`start-record-unreadable`) or malformed (`start-record-malformed`), so this run cannot tell a new tick from an old one | `1` |

When the 180 seconds run out, the command reports the last state it observed. With `--json` it prints that state as one object, `{"state":"ready","pid":<P>,"tickAt":<ms>}` or `{"state":"loaded-unconfirmed","pid":<P or null>}`, `{"state":"unloaded"}` or `{"state":"probe-failed"}`, the last with `"reason"` when the start record failed. Without it, it prints `agent ready: pid <P>, ticked at <ISO time>`, `agent not ready: loaded-unconfirmed (pid <P>)` when launchd reports a pid, `agent not ready: probe-failed (<reason>)` when the start record failed, or `agent not ready: <state>`. The record read at start counts as missing only when the store file or the row is proven absent. If that read fails another way (for example `EACCES`) or the row is malformed, the command does not wait: it prints the reason and error to stderr, reports `probe-failed` with that reason, and exits `1`; run it again once the store is readable. A store that becomes unreadable during the wait stops it: the command prints the error to stderr, prints no state, and exits `1`. With `QLB_TEST_MODE=1` the command never calls `launchctl`: it prints `qlb auto ready: refused: exec-seam-required` to stderr and exits `3`. A usage error exits `2` (`usage: qlb auto ready [--json]`).

## Fire drill commands

`qlb auto drill-begin`, `qlb auto drill-abort` and `qlb lifecycle drill-done` start and end the cutover fire drill. Each holds `~/.qlb/locks/drill.lock` while it runs. The lock is the `flock` on that file, not the file's existence, so the file stays after a command ends, including after a refusal. When another drill command or a [`qlb cutover remeasure`](#qlb-cutover-remeasure---note-why---json) holds that lock, the command exits `3` with `drill-busy` at once, without calling `launchctl` or writing anything. Under the retirement fence each exits `3` with `retirement-in-progress`, also without calling `launchctl`. With `QLB_TEST_MODE=1` and no injected `launchctl`, each exits `3` with `exec-seam-required` and writes nothing.

Each command ends by reporting the automatic agent's state, with the states and readiness rule of [`qlb auto ready`](#qlb-auto-ready). The command reads the start record just before its own `launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/com.modus.qlb-auto.plist`, so a tick the old agent wrote earlier never counts. The exit status of `launchctl bootstrap` is ignored; only the agent's state decides. `agent-not-ready` means the agent did not become `ready` within 180 seconds; the JSON `agent` object names the state it reached: `loaded-unconfirmed`, `unloaded` or `probe-failed`.

### `qlb auto drill-begin [--check] [--json]`

Stops the agent and records the drill.

1. It refuses, with no `launchctl` call, when the lifecycle does not admit it, when the [cutover window](#cutover-window) is invalid (`window-state-invalid`), when a drill is active (`drill-already-begun`), when this cutover's drill is already done (`drill-already-done`), or when the [failover forecast](#failover-forecast) refuses (`drill-failover-not-ready`).
2. It runs `launchctl bootout gui/<uid>/com.modus.qlb-auto` and waits up to 60 seconds for `~/.qlb/locks/auto.lock` to be free.
3. It checks that `launchctl print` reports the service unloaded (exit 113). A loaded service, or a probe that fails, refuses `agent-still-loaded`.
4. It takes the Claude switch lock (`~/.qlb/locks/switch-anthropic.lock`), which every Claude switch holds while it writes its `ok` or `rolled-back` row, so a switch still in flight finishes first. If the lock is not free within 10 seconds, it refuses `switch-lock-held`. Steps 5 and 6 run while it holds the lock. If another process took the lock over before step 6 (this one stalled past the lock's 60-second stale time), it refuses `switch-lock-lost` and records nothing.
5. It runs the failover forecast again on the state the stopped agent and any finished switch left, because the agent can switch accounts before it stops. A refusal here goes through the recovery below.
6. It reads the clock and, in one transaction, records `drill_began_at`, the attempt `drill.attempt` (`{"token","afterSwitchId"}`: a fresh random token and the highest `switch_log` id so far), and the current `auto.anthropic.suspendedUntil` and `auto.anthropic.lastResumeAt`, which the drill's end restores. A lifecycle row without a cutover window refuses `window-state-invalid`. It prints the lifecycle row with `"failover":{"from":"<A0>","to":"<C>","injectionsMax":<N>}` from step 5 (`--json`) or `auto drill began`, and exits `0`. The agent stays stopped. If releasing `auto.lock` fails after that, the drill stays recorded: the error is printed to stderr as `qlb auto drill-begin: warning: <redacted>` and the exit is still `0`.

When any step after the bootout refuses or throws, the command recovers. It releases `auto.lock`, waits until that lock is free or 75 seconds have passed since the bootout, bootstraps the agent, and waits for it. A release or wait that fails does not stop the recovery: the error is added to `cleanupErrors` in the output (`; cleanup failed: …` without `--json`), and the exit is `1` even when the agent is ready. Right before the bootstrap, the command reads the lifecycle again. A drill that is active then belongs to another drill command, which took `drill.lock` after this one lost it, so the command does not bootstrap: it looks at the agent once and exits `1` with `drill-changed`. If that read fails, it does the same with `drill-state-unknown`.

| After the bootout | Agent | `--json` output | Exit |
|---|---|---|---|
| refused (`bootout-timeout`, another bootout error, `auto-lock-still-held`, `agent-still-loaded`, `switch-lock-held`, `switch-lock-lost`, `drill-failover-not-ready`, or a lifecycle refusal) | ready | `{"ok":false,"code":"<refusal>","agent":{…}}`, with `"step"` and `"reason"` for `drill-failover-not-ready` | `3` |
| refused | not ready | `{"ok":false,"code":"agent-not-ready","refusal":"<refusal>","agent":{…}}` | `1` |
| threw an error | ready | `{"ok":false,"code":"drill-begin-failed","error":"<redacted>","agent":{…}}` | `1` |
| threw an error | not ready | `{"ok":false,"code":"agent-not-ready","error":"<redacted>","agent":{…}}` | `1` |
| refused or threw, and a drill is active at the bootstrap | not bootstrapped | `{"ok":false,"code":"drill-changed","refusal":"<refusal>","agent":{…}}`, with `"error"` in place of `"refusal"` after a throw | `1` |

#### Failover forecast

The forecast asks whether the drill's three switch steps can happen on the stored state. It uses the automatic agent's own decision code and writes nothing. Each check must pass at every instant of the next 120 seconds where the decision can change: now, 120 seconds later, every whole second between, and either side of each stored bucket reset (and of the point 4 hours before it, where a reset starts to count as a recovery). A peer's reading counts for only 300 seconds.

- **Step `a`, the injected failover.** After `N` injected usage failures in a row, where `N` is `autoswitch.unhealthyTicks` (default 3), the agent must decide a `failover` switch to another account C. It applies the injected tick's `http-500` status first, honours `qlb auto scope`, and excludes the peers the agent excludes: dead or archived slots, slots held by an unresolved refresh, and logins the last live tick recorded as expired. It reads no credential, so a login whose stored date passes after that tick is excluded only once an injected tick reads it. C's slot config must hold an `oauthAccount` whose `accountUuid` is C's account id, as the switch requires; otherwise the reason is `target-invalid`. An injected tick still polls an inactive peer for real when the peer is due, or, when no peer is due and the decision lacks a comparison, the peer an on-demand refresh picks. That answer is unknown in advance, so at each instant the forecast also decides as if each such peer's poll failed with `http-500`. A due peer whose real poll succeeds can still improve enough to become the target, so `to` names the target on the stored readings. When any two of these decisions pick different accounts, for example because a peer's window resets in between or because the target is a peer the injected tick will poll, the reason is `target-changes`; when the failed poll leaves no comparable peer, the reason is that decision's, such as `no-comparison`.
- **Step `b`, the switch back.** The active account A0 must have a slot that is neither dead nor archived and whose config passes the same check; otherwise the reason is `rollback-target-unusable`.
- **Step `c`, the breaker drill.** `qlb auto --once --inject breaker-rows anthropic` must reach `breaker` on its own input: the stored active status, plus its three seed failovers.

A refusal prints `{"ok":false,"code":"drill-failover-not-ready","step":"<a|b|c>","reason":"<reason>"}` (`--json`) or `qlb auto drill-begin: refused: drill-failover-not-ready (step <step>: <reason>)` to stderr, and exits `3`. The reason is the agent's decision reason, such as `no-candidates`, `no-comparison`, `no-qualifying-candidate`, `breaker` or `active-idle`, or one of `target-invalid`, `target-changes` and `rollback-target-unusable`. `no-candidates`, `target-invalid` and `rollback-target-unusable` need a slot change. The others depend on usage readings, so a later run can pass. A suspension still in force refuses step `a` with `breaker`.

With `--check`, the command runs only the precheck of step 1 and prints the forecast. It opens the store read-only, so it takes no `drill.lock`, calls no `launchctl`, writes nothing, leaves the database file's permissions, journal mode, schema version and bytes as they were (on a WAL store SQLite may create its `-wal` and `-shm` files), and needs no injected `launchctl` in test mode. It exits `0` with `{"ok":true,"failover":{"from":"<A0>","to":"<C>","injectionsMax":<N>}}`, or `drill failover ready: <A0> -> <C>; inject up to <N>` without `--json`. When this window's drill is already done, it still forecasts and adds `"drillAlreadyDone":true`. Its refusals are those of step 1 except `drill-already-done`, plus `no-store` when the store does not exist, which it does not create, `store-unreadable`, `schema-newer`, and `schema-migration-required` when the store needs a migration, which it does not run.

### `qlb auto drill-abort --note "<why>" [--json]`

Ends an active drill without its evidence and starts the agent again. Run it after a failed or interrupted drill, including a crash during `drill-begin`. `--note` is required: without it the command prints `usage: qlb auto drill-abort --note "<why>" [--json]` and exits `2`. It is admitted only in the `cutover` phase; otherwise it exits `3` with the refusal and no `launchctl` call.

In one transaction it clears `drill_began_at`, restores the breaker keys (see [Breaker keys at the drill's end](#breaker-keys-at-the-drills-end)), and appends an `aborted` record with the note to `drill.attempts`. With no active drill it changes nothing and reports `"aborted":false`, so a repeat is harmless. Either way it then bootstraps the agent and waits for it:

- Ready: `{"ok":true,"aborted":<true|false>,"agent":{…}}`, exit `0`.
- Not ready: `{"ok":false,"code":"agent-not-ready","aborted":<true|false>,"agent":{…}}`, exit `1`.
- If the transaction fails, it writes nothing, still starts the agent, and exits `1` with `drill-abort-failed` (agent ready) or `agent-not-ready`, plus the redacted `error`.
- If the store cannot be opened, admission is unknown, so it does not bootstrap. It looks at the agent once and exits `1` with `drill-abort-failed`, the redacted `error` and that state.

### `qlb lifecycle drill-done [--json]`

Finishes the active drill once its four facts are recorded since `drill-begin` (see [`qlb auto`](#qlb-auto)). In one transaction it records `drill_done_at`, appends a `done` record to `drill.attempts` and restores the breaker keys (see [Breaker keys at the drill's end](#breaker-keys-at-the-drills-end)). It then bootstraps the agent and waits for it:

- Ready: `{"ok":true,"row":{…},"agent":{…}}`, exit `0`.
- Not ready: `{"ok":false,"code":"agent-not-ready","row":{…},"agent":{…}}`, exit `1`. The drill stays done (`row.drillDoneAt` is set); fix the agent and confirm with `qlb auto ready`.
- A refusal exits `3`. It writes nothing and does not call `launchctl`, so a stopped agent stays stopped. `drill-not-active` means no drill is active: none began, it was aborted, or it is already done. To start the agent after a done drill, run `qlb auto drill-abort --note "<why>"`, which changes nothing else when no drill is active. `window-ended` means `window_end` has passed; the drill can only be aborted. `drill-rows-missing` names the facts still missing.
- If the store cannot be opened or the transaction fails, it writes nothing and does not bootstrap. It looks at the agent once and exits `1` with `drill-done-failed`, the redacted `error` and that state.

Each `drill.attempts` record is `{"lifecycleId","generation","beganAt","endedAt","outcome","note","factsPresent"}`. `generation` is the [cutover window](#cutover-window) generation the attempt ran in, or `null` when it was aborted while the window history was invalid. `outcome` is `aborted` or `done`, and `factsPresent` names the facts of that attempt dated inside the cutover window. If `drill.attempts` holds something that is not a JSON array, the next abort or done copies it to `drill.attempts.unreadable` and starts a new list, so the drill can still end.

### Breaker keys at the drill's end

Abort and done end the drill without hiding a genuine failover from the breaker and without leaving a suspension the drill wrote:

- `auto.anthropic.suspendedUntil` becomes the later of the value at `drill-begin` and the current value, counting each only while it is still in force and not counting the suspension the drill's breaker injection wrote. A value that is not a number counts as in force with no end, as `qlb switch` reads it as `breaker-open`. When neither counts, the drill's own suspension is deleted and any other value is left as it is. An expired suspension is never written back, because the next tick would clear it and move `auto.anthropic.lastSuspensionEnd` past failovers the breaker should count.
- `auto.anthropic.lastResumeAt` returns to its value at `drill-begin` (deleted if it was absent then), so a resume run during the drill does not hide earlier failovers.
- `auto.anthropic.lastSuspensionEnd` is not written.

## `qlb auto scope anthropic`

Inspect or configure which Anthropic model-scoped usage windows participate in automatic switching.
The default `all` scope is fail-safe: every reported scoped window, including `7d:Fable`, can make an account ineligible.
For Opus work, use `opus` so an exhausted `7d:Fable` window does not disqualify an account that still has Opus headroom.
This command changes only QLB's non-secret local configuration.
It never reads credentials, forces a switch, changes account ownership, or bypasses lifecycle admission or the automatic-switch breaker.

```console
$ qlb auto scope anthropic
anthropic automatic model scope: all (unchanged)

$ qlb auto scope anthropic opus --json
{"provider":"anthropic","scope":"opus","changed":true,"parkedCleared":false}

$ qlb auto scope anthropic all
anthropic automatic model scope: all (updated)
```

Setting the current scope is idempotent.
Changing the scope clears only a parked automatic-switch marker calculated from the old candidate set, so the next normally admitted tick can evaluate the new scope without being held by stale parking. Active auto loops read the setting on every tick, so no agent restart is needed.
It does not clear a breaker hold or start a tick.
`all` restores the default scope.
A model name must contain only letters, digits, dots, underscores, or hyphens and must start with a letter or digit.

Apply the same setting independently on both hosts:

```bash
# MacBook Pro
qlb auto scope anthropic opus

# Mac Mini
qlb auto scope anthropic opus
```

Use `qlb auto scope anthropic all` on either host to restore the default/all scope there.
Flags: `[--json]`.

## `qlb refresh`

Poll every enabled adapter for a fresh gauge reading. Without `--allow-probe` this is a no-network no-op (exit 0). Pass `--allow-probe` to invoke each adapter's `fetchSnapshots()` through its bounded provider probe. Use `--provider kimi-coding` or `--provider openai-codex` to explicitly probe only that provider; scoped refresh still requires `--allow-probe` before it makes a request.

`--allow-probe` makes **real provider requests** with your stored credentials. For xAI that is a 1-token completion that consumes quota. Codex's explicit scoped refresh calls its supported usage endpoint, persists provider-reported `primary` and `secondary` quota windows, and records the limited redacted diagnostic described in [`qlb codex usage-diagnostic`](#qlb-codex-usage-diagnostic); it never logs request headers, tokens, or response bodies. Invalid/missing Codex credentials and unavailable usage readings are `error`.

A fetch that fails inside the single-flight TTL keeps cached buckets and is classified **failed** (`probe.outcome = cached-after-failure`). Mixed ok + failed accounts on one provider are `partial` (`ok: false`).

```console
$ qlb refresh
refresh: no probes run (pass --allow-probe to poll providers)

$ qlb refresh --provider kimi-coding --allow-probe --json
{
  "probed": true,
  "results": [{ "provider": "kimi-coding", "status": "ok" }]
}

$ qlb refresh --allow-probe
[OK]   xai (xAI): 1 account(s)
[NONE] openai-codex (Codex (ChatGPT Pro)): no probe available — readings come from proxy traffic (1 account(s) from credentials)
[FAIL] openrouter (OpenRouter): no snapshots returned
Probed 3 provider(s): 1 ok, 0 partial, 0 no-data, 1 no-probe, 1 failed
```

Per-provider statuses:

| Glyph | `status` | Meaning |
|---|---|---|
| `[OK]` | `ok` | At least one account with a bucket reading and no error / cached-after-failure. |
| `[PART]` | `partial` | Some accounts ok and some failed. `ok` is false. One line per failed account. |
| `[NONE]` | `no-data` | Snapshots returned without `error` but none have gauge buckets. |
| `[NONE]` | `no-probe` | Adapter declares `probes: false` (the unscoped Codex adapter and some plugins). Readings come from proxy traffic. |
| `[FAIL]` | `error` | The adapter threw/rejected, returned no snapshots, every snapshot had `error`, or every account was `cached-after-failure`. One failed provider never aborts the others. |

`--json` prints `{ probed, results }` where each result is `{ provider, displayName, ok, status, accounts, accountsOk, accountsFailed, error?, errors, snapshots }`. `status` is one of `ok`, `partial`, `no-data`, `no-probe`, `error`. `errors` is `{accountId, error}[]`. Without `--allow-probe` that is `{"probed":false,"results":[]}`. Plugins that omit `probe` on snapshots are treated as fetched.

Flags: `[--provider kimi-coding|openai-codex] [--allow-probe] [--json]`. Exit `0` always on a completed refresh (a failed provider is a result, not a crash). Unknown arguments exit `1`.

## `qlb usage probe`

Make a direct, metadata-only usage request for one provider. This is a diagnostic probe, not a refresh: it does not persist readings or apply refresh backoff, and its JSON output contains `status`, `source`, and `keys` (plus `credentialSource` for Pi-auth mode). For Kimi, `keys` are the response's top-level keys.

```console
$ qlb usage probe kimi-coding --json --source pi-auth
{"status":200,"source":"kimi-api","credentialSource":"pi-auth","keys":["usage","limits"]}
```

`qlb usage probe kimi-coding --json` uses QLB's managed Kimi credential. Add `--source pi-auth` to instead use the `kimi-coding` entry from the configured `piAuthJsonPath` (including `--pi-auth-json-path`, `QLB_PI_AUTH_JSON_PATH`, or the config file). This mode is read-only: it never modifies Pi's `auth.json`. If that entry is missing, unreadable, the QLB placeholder, or has no non-empty `access` token, it makes no request, prints `status: null`, and exits `1`. It is accepted only for `kimi-coding`; `openai-codex` accepts `qlb usage probe openai-codex --json` and the evidence mode below.

The probe deliberately never prints a credential, request headers, or a response body. Any completed provider response, including an HTTP error response, exits `0`, so callers must inspect `status`. Pi-auth mode exits `1` when credential selection or the request fails and its result has `status: null`; the default preserves its historical exit `0` in that case.

`qlb usage probe openai-codex --json --evidence` (or `--evidence` alone for a text report) shows whether Codex's usage response parses a `primary` gauge. It makes the same read-only requests and writes nothing. It prints `status`, `source`, `keys`, the diagnostic's `endpoint`, `httpStatus`, `classification` and `fallbackAttempted`, `parsed: {primary, secondary}` and, per bucket, `{root, usedPct, clamped, resetAtPresent, windowMin}` or `"not parsed"` (`usedPct` rounded to a whole percent; `windowMin` printed only as a whole number of minutes from 1 to 525600, otherwise `"out-of-range"`), all for the last HTTP response. `attempts` lists each HTTP request with its `endpoint`, `httpStatus` and a value-free `shape` of the response: allowlisted key names, `<other-1>`, `<other-2>`, … for any other key (numbered in key order within each object), type names (`string`, `number`, `boolean`, `null`) for scalars, `{array: <length>, items: [<first three shapes>]}` for arrays, `"<more-keys>": <count>` when an object has more than 64 keys, and `empty`, `non-json` or `no-response` when there is no JSON body. `keys` uses the same placeholders. No string value from the response, and so no token, account id or email, is printed, so the output can be pasted into an issue. It exits `0` only when `source` is `wham` or `codex-api` and `parsed.primary` is true; a primary that only a local rollout supplies exits `1`.

```console
$ qlb usage probe openai-codex --json --evidence
{"status":200,"source":"wham","keys":["plan_type","rate_limits"],"endpoint":"wham","httpStatus":200,"classification":"provider-gauge","fallbackAttempted":false,"parsed":{"primary":true,"secondary":false},"buckets":{"primary":{"root":"rate_limits","usedPct":42,"clamped":false,"resetAtPresent":true,"windowMin":300},"secondary":"not parsed"},"attempts":[{"endpoint":"wham","httpStatus":200,"shape":{"plan_type":"string","rate_limits":{"primary":{"used_percent":"number","window_minutes":"number","resets_at":"number"}}}}]}
```

## `qlb native-resync`

Compare a QLB-owned credential with the provider's current native credential and resync QLB's Keychain copy if they differ. This is the manual trigger for the same fingerprint-compare-and-resync the proxy runs automatically on an auth failure — mechanism and the differ-vs-identical semantics are described in [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md#native-credential-drift-the-shadow-retain-tradeoff). It is one Keychain overwrite at most, never a re-migration, and exits `0` either way:

```console
$ qlb native-resync --provider kimi-coding --account acct-kimi
unchanged: native credential identical to QLB copy (genuine revocation; re-auth required)

$ qlb native-resync --provider kimi-coding --account acct-kimi --json
{"resynced":true,"reason":"native credential differed from QLB copy for kimi-coding/acct-kimi; Keychain updated"}
```

`resynced: true` means native had refreshed independently and QLB's copy was updated — whatever failed with an auth error is safe to retry. `resynced: false` with the "genuine revocation" reason means the credential is dead for real and needs a native re-login; QLB deliberately does not retry in that case.

Flags: `--provider <anthropic|xai|kimi-coding|openai-codex|openrouter>` (required), `--account <id>` (required), `[--db <path>]`, `[--json]`.

## `qlb import cswap`

An interrupted C-swap import leaves a QLB-owned journal in `~/.qlb/backups`. A normal import refuses while a journal needs attention, before it reads source credentials or writes new staging data. Reconcile those journals explicitly:

```console
$ qlb import cswap --reconcile --preview
journals=1; import-run-123:recover
```

`--preview` is read-only and reports each credential-free `runId:action` pair. With `--json`, each journal also includes its `phase` and SHA-256 digest. Run `qlb import cswap --reconcile` to perform the reported action: `recover` restores an uncommitted promotion, `finish-cleanup` removes leftover import staging and backup services after the SQLite commit, and `purge-staging` removes staging services from an import that never began promotion. `unclassifiable` is fail-closed: QLB refuses to reconcile or begin another import until the journal is made safe to classify.

Reconciliation and preview are admitted only while the lifecycle is `cutting-over` or `cutover`. A non-stale import lock also refuses the command as `import-in-progress`; a stale lock is left for the guarded mutation to reclaim. `--preview` requires `--reconcile`; `--reconcile` cannot be combined with `--dry-run` or `--replace`.

Flags: `[--dry-run] [--replace] [--json]`, or `--reconcile [--preview] [--json]`.

## `qlb codex usage-diagnostic`

Read the last persisted, redacted result of an explicitly authorized `qlb refresh --provider openai-codex --allow-probe` attempt.

This command is local and read-only: it opens SQLite read-only, never creates or migrates a database, and does not load adapters or credential stores, read credentials, call a provider, mutate an account, or append a health-log row.

```console
$ qlb codex usage-diagnostic --json
{"provider":"openai-codex","recorded":true,"attemptedAt":1700000000,"networkDispatchAttempted":true,"classification":"rate-limited","entitlementEvidence":"unknown","httpStatus":429,"endpoint":"wham","fallbackAttempted":false,"parserShape":"not-applicable","backoffUntil":1700004500,"authoritativeWindowObserved":false,"stale":false}
```

The finite classification distinguishes local preflight, transport, HTTP, recognized provider-gauge, and successful unrecognized-shape outcomes.

`entitlementEvidence` is evidence from the provider response only; it never claims a subscription plan, OAuth scope, token audience, account eligibility, or capacity.

`recorded: false` means no persisted diagnostic exists, not that a request was made or that quota is unavailable.

The command cannot create capacity or routing authority.

Only provider-reported recognized `primary` or `secondary` windows remain authoritative for snapshots, export, and routing.

Do not use `qlb usage probe` as a diagnostic substitute: it directly probes and does not apply the scoped-refresh backoff gate.

Flags: `[--json]`.

## `qlb codex stage report`

Show each Codex go-live stage's state and the rows behind it, without changing anything. It opens the store read-only, never records a stop, and never flips a flag; attach its output to each flag-flip PR.

```console
$ qlb codex stage report
codex stage report (build abc1234, flag off, phase cutover)
Preconditions:
  PASS lifecycle-cutover (stage 1, 2): phase=cutover
  FAIL codex-first-switch-pass (stage 1, 2): WARN receipt-overdue
  FAIL l13-receipt (stage 1, 2): absent
  PASS auto-tick-wired (stage 1, 2): present
  FAIL decide-and-switch-tick (stage 2): not built
  FAIL l13-receipt-writer (informational): not built
Latch: armed
  not yet recorded by the sweep:
    relogin_events:1 forced-relogin — relogin 1 at 2026-11-20T17:16:40.000Z: wiped
Stage 1 start 1 at 2026-11-20T17:00:00.000Z: build abc1234, flag on
Stage 1: STOP — 3 confirmed switches on 1 days
...
```

It prints:

- the six preconditions, each marked with the stage it gates. The lifecycle phase, the `codex:first-switch` check, the `codex.l13VerifiedAt` receipt and the auto-tick wiring gate both stages; the automatic decide-and-switch tick gates Stage 2; the receipt writer is informational, because the receipt precondition already needs one;
- the latch: `unarmed`, `armed`, `latched`, or `latch state unknown (<why>)`. It lists each recorded stop with its evidence row (marked `(cleared)` once a later clear covers it), each clear (its reason shows only as `recorded`), and every stop the next sweep would record but has not yet, judged exactly as the sweep judges it, even when the stage log is unreadable;
- the build stamp (the commit sha, with `-dirty` for a dirty tree) and flag value of each stage start;
- each stage's result (`PASS`, `NOT YET`, `STOP`, `NOT STARTED`, or `UNKNOWN` when the stage log cannot be read), whether it is frozen, the confirmed switch ids and their local dates, Stage 2's counted `qlb-auto` refreshes, and the stops that ended the run.

The latch, the stops and the stages are read in one read transaction, so they reflect one moment of the store; the lifecycle phase and the `codex:first-switch` check read it separately.

The output is meant to be shared on a public PR. Accounts show as report-local aliases (`account-01`, ...). Evidence rows show only their table, id, time, trigger, kind or outcome, a known detail code, and verdict; a doctor-gate stop shows only its check, level, code and stage-start id, read from its own row, never its message; any value that is not a known code shows as `unrecognized`, and so does a build stamp that is not a commit sha. The whole report is also redacted against known secrets.

It refuses, writing nothing, with:
- `no-store` when there is no database (it never creates one);
- `schema-migration-required` when the database needs a migration;
- `schema-newer` when a newer qlb wrote it;
- `store-unreadable` when the file cannot be opened as a database. The refusal never prints the path.

Exit `0` with a report, whatever the stages show; `3` on a refusal; `2` on a usage error. Flags: `[--json]` prints the report object, or `{"ok":false,"reason":...}` on a refusal.

## `qlb codex stage`

Record the owner's markers for taking Codex switching live in stages. **Live state:** both subcommands write `~/.qlb/qlb.db`; run them only on the owner's machine, never from an agent session.

```console
$ qlb codex stage start --stage 1
codex stage 1 started (event 4)
$ qlb codex stage close
codex stage 1 closed: pass (event 9)
```

`start --stage <1|2>` appends a stage-start row with the build stamp, the flag value and the doctor allow-list. Stage 1 takes the allow-list from `--allow <check>:<code>` (repeatable; only the WARN codes of `codex:slots` and `codex:first-switch` are accepted, never a FAIL). The list mostly matters for the pre-switch doctor gate during the run: at start, a current `codex:first-switch` WARN already fails the `codex-first-switch-pass` precondition. Stage 2 takes no `--allow`: it inherits Stage 1's list, and its row also holds Stage 1's frozen result. A start is refused, with the reason after `refused:`, when:

- `flag-off`: `CODEX_SWITCH_COMMAND_ENABLED` is false in this build (checked before anything else);
- `phase=<state>`: the lifecycle phase is not `cutover`;
- `latched` / `latch-unknown`: the stop latch is set, or its log cannot be read (the stop sweep runs first);
- `run-open`: the current run of this stage or a later one is still open (not closed, not stopped); run `close` first, which freezes its result. Stage 2 over an open Stage 1 run is the normal promotion and is allowed;
- `open-watch` / `recovery-fence`: a Codex switch watch is open or a recovery fence is set;
- `precondition-failing: <names>`: `codex-first-switch-pass`, `l13-receipt`, `auto-tick-wired`, or (Stage 2) `decide-and-switch-tick`;
- `check-fail: <check>:<code>`: a Codex check FAILs (an allow-list never admits a FAIL);
- `check-not-allowed: <check>:<code>`: a Codex check WARNs with a code not on the allow-list;
- `stage-1-not-passed`: (Stage 2) the latest Stage 1 run is not a pass;
- `codex-lock-busy`: a Codex switch, refresh or `codex add` holds a lock; nothing was recorded, so retry.

`close` freezes the current stage's result (pass, not yet, or stop) in a stage-close row; a stop recorded later does not change it. It is refused with `phase=<state>`, `latch-unknown`, `open-watch`, `recovery-fence`, `codex-lock-busy`, or `no-open-run` (no stage started, or the current stage is already closed).

Both run under the Codex switch and auth locks and take their timestamp only once they are held, so no switch, refresh or `codex add` is in flight across a marker. Exit `0` on a recorded marker, `3` on a refusal, `2` on a usage error. Flags: `[--json]` (prints the outcome object).

## `qlb codex latch clear`

Clear a Codex stop after reviewing it, or initialize the stage log of a restored database. **Live state:** every form writes `~/.qlb/qlb.db` and may finish a Codex switch recovery; run it only on the owner's machine, never from an agent session.

```console
$ qlb codex latch clear
codex latch: latched, newest stop 7
nothing else blocks a clear through stop 7
$ qlb codex latch clear --through 7 --reason "reviewed the wiped login; re-logged in"
codex latch cleared through stop 7 (event 8)
```

The probe and `--through` first settle what is already decided: Codex switch recovery (which can resolve a recovery fence, or commit an interrupted switch and open its watch), then the due-watch runner (which can record a watch verdict). Every form then runs the stop sweep (which records any stop those produced) and judges the latch under the Codex switch and auth locks.

- With no flags it is a probe: it prints the latch state, the newest stop id and anything else that would block a clear (`nothing to clear` when nothing is latched), and appends no clear row.
- `--through <stop-id> --reason <text>` appends a latch-clear row through that stop. It is refused when:
  - `newer-stop: <id>`: `--through` is not the newest stop; the refusal names the newest one;
  - `open-watch: <until>`: a Codex switch watch is still open; `<until>` is the latest watch's end, and the clear can pass only after it. A recovery fence set at the same time is named after it (`; fence-set: <reason>`), and the watch stays open until that fence resolves or the watch is a minute overdue;
  - `fence-set: <reason>`: a recovery fence is still set;
  - `not-latched`: nothing is latched;
  - `latch-unknown: <why>`: the stage log cannot be read (`initialize-required` means run `--initialize`);
  - `empty-reason` / `multi-line-reason`: the reason is empty or spans lines.
- `--initialize --reason <text>` is the only way past `latch-unknown: initialize-required`, which a restored database with Codex history carries. It appends an initialize row. It does not run recovery or the watch runner first, so restored recovery and watch state is not acted on before the owner initializes. It is refused with `not-required` when the log is readable, and with `latch-unknown: <why>` when the log is unreadable for another reason.

While the latch is set, or its log cannot be read, every Codex switch, manual or automatic, is refused with `codex-stop-latched`. The switch runs the stop sweep and checks three times: before recovery and preflight; again before each pre-switch refresh, which catches a stop that the switch's own recovery committed; and once more under its locks, just before it publishes. `qlb switch openai-codex` exits `3` and prints the newest stop and its evidence row, as `latched by stop <id> (evidence <table>:<id>)`, then this command to run. When the log cannot be read it prints `the latch state is unknown (<why>)` instead, naming `--initialize` for `initialize-required`. `--json` adds a `latch` object (`{state: "set", newestStopId, evidence}` or `{state: "unknown", reason}`). The same check refuses every trigger with `codex-switch-disabled` while `CODEX_SWITCH_COMMAND_ENABLED` is false; the manual command stops earlier with its not-enabled text, so that code comes from the engine's other callers. It refuses an automatic switch with `codex-auto-outside-stage-2` unless a Stage 2 run is open or Stage 2 closed passed. A lifecycle phase that does not admit the switch refuses it with `phase-<state>` (the lifecycle's `phase=<state>` with `=` replaced, so the receipt can print it), `undo-in-progress` or `cutover-begin-in-progress`. None of these refusals writes a `switch_log` row. An open watch keeps ticking to its verdict while latched. The stop sweep also runs after a switch commits, and after the foreground and due-watch runners tick, even when a later tick fails. A failure in one of those sweeps does not fail the switch or the runner, because the next latch check sweeps again.

The latch also stops every refresh of an owned Codex token. The check sits in the shared consume step, after any adoption of an already-issued successor and just before the refresh request, so it covers the scheduled refresh of the active login, the pre-switch refresh and `qlb codex refresh --force` alike. It runs the stop sweep and then reads the latch; a latch that cannot be read, or a check that fails to run (a busy database, say), counts as set. None of the three retries:
- The active refresh returns `refused` with reason `codex-stop-latched`.
- The active refresh also writes `codex:latch-check-failed` to `auto.log` when the check failed to run, since no stop was recorded.
- The pre-switch refresh refuses the switch with `codex-stop-latched` and the same latch output as above, without writing a `switch_log` row. When the switch itself then finds no stop to name, the latch output is `the latch state is unknown (latch-check-failed)`.
- `qlb codex refresh --force` prints `<slot>: stop-latched`, then `codex refresh refused: codex-stop-latched; see qlb codex stage report`, and exits `3`. The refusal adds `(latch state unknown)` or `(latch check failed; retry)` before the semicolon in those cases.

A request already on its way when a stop is recorded completes; the next one is refused. Adopting a stashed successor, importing and stashing send no request, so they still run while latched.

While a stage run is open, a new Codex doctor warning is a stop too. A run is open from a `qlb codex stage start` until that stage's `stage close` or the next stop. Right after its first latch check, the switch runs the `codex:slots` and `codex:first-switch` doctor checks, and no others. A FAIL, or a WARN whose `<check>:<code>` is not on the allow-list recorded with the run's start, records a stop. That stop's evidence is `doctor:<check>:<code>@<stage-start id>`, and its row keeps the check's level and message. The switch is then refused with `codex-stop-latched`, printing that evidence; `qlb codex stage report` shows the check, level and code from the stop's row without running the checks again. The same warning is recorded once per run; after `qlb codex latch clear`, it stops again only once a new stage start opens a new run. When a check cannot evaluate (the lifecycle phase is unreadable, or the check threw), the switch is refused with `codex-doctor-gate-unavailable`, and no stop is recorded. With no open run, including after `stage close`, the checks do not run.

A clear does not start a stage: no run is active, and automatic switching stays out of scope, until the next `qlb codex stage start`. It is admitted in `cutting-over`, `cutover` and `retired`; other phases refuse with the lifecycle's own code (`phase=<state>`, or `undo-in-progress` while undoing). It does not need `CODEX_SWITCH_COMMAND_ENABLED`, so a dark build can clear a stop. `codex-lock-busy` means a Codex switch, refresh or `codex add` holds a lock: no clear or initialize row was recorded, though recovery or a watch verdict may have been, so retry. Exit `0` on success or a probe, `3` on a refusal, `2` on a usage error; an error from recovery or the watch runner other than a busy lock is thrown. Flags: `[--json]` (prints the outcome object).

## `qlb codex verify-l13`

Run the owner's attended C9 rehearsal: prove that a Codex session left on account A, after A's access token expires, does not refresh A's grant while QLB has switched to account B. **Live state:** `--launch`, `--begin` and `--mark-message` write `~/.qlb/qlb.db`, and `--launch` starts the installed Codex; run them only on the owner's machine, never from an agent session. No form sends a refresh request or switches an account, though the Codex that `--launch` starts may refresh A itself, as any Codex session can. `--watch` and `--complete` are not built yet and refuse with `not-implemented`.

```console
$ qlb codex verify-l13 --status
attempt: none
last close: none
finding: none
receipt: none
live login: user-a:account-a; access token expires 2031-03-05T12:30:00.000Z, issued 2031-03-05T11:30:00.000Z, lifetime 60 min; last_refresh 2031-03-05T11:30:00.000Z; Codex may refresh it on use from 2031-03-05T12:25:00.000Z
--begin window: 2031-03-05T11:45:00.000Z to 2031-03-05T12:20:00.000Z
pane binding: launch-required; start pane 1 with qlb codex verify-l13 --launch
procedure: short
session observation: unobserved; Codex session evidence unavailable (refusal-rows-unconfirmed, rows-untied, retention-unproven, idle-refusal-unproven, log-unreadable, coverage-unproven)
next: with A live and no other Codex session on A, start pane 1 with qlb codex verify-l13 --launch, then run --begin in the window
$ qlb codex verify-l13 --launch
launching pane 1: codex --no-daemon on the Codex home QLB watches. This terminal is pane 1 until Codex exits; run --begin from another terminal
```

Pane 1 is the terminal that runs `--launch`: Codex takes it over and QLB waits. Run every other form from a second terminal. When Codex exits, `--launch` prints `pane 1 (pid <pid>) exited; its launch binding is closed` and exits `0`.

- `--status [--json]` reads the store read-only and the live Codex `auth.json`, and writes nothing. It prints the open attempt and its phase, the last closed attempt, any recorded finding or receipt, the live access token's expiry, issue time, lifetime and `last_refresh`, the `--begin` window (45 to 10 minutes before the token expires), and the procedure the token allows:
  - `short`: start pane 1 with `--launch`, then run `--begin` in the window;
  - `long` (with a pane deadline of `last_refresh` plus 8 days): start pane 1 with `--launch` before the pane deadline, send nothing in it, use Codex only on B until the window, switch back to A at least 16 minutes before the window closes, then run `--begin`;
  - `blackout`: the pane deadline has passed and a Codex session started after A's grant exists. If pane 1 is bound, keep it idle as for `long`. Otherwise a new session would refresh A, so this token's window cannot be used;
  - `next-cycle`: this token cannot be used; let A refresh once, run `qlb codex import-active`, then check again;
  - `unreachable`: the token lives under 20 minutes;
  - `spend-held`: A's current refresh token is held after a refresh whose outcome is unknown. It prints the recovery commands in order, `qlb codex refresh <A> --force` (adopts a stashed successor, if one was already issued, without sending a request) and then `qlb codex add --replace <A>`. QLB never resends the held token.

  It names the pane binding (`binding` in `--json`, with `launch: {pid, launchedAt, endedAt}` once a pane was launched): `launch-required` (no pane was launched), `bound` (the launched Codex and the `qlb` that launched it both still run, on the Codex home QLB watches), `gone` (either one exited, including one `ps` still lists as an unreaped zombie, its pid now names another process, or its Codex home is no longer the watched directory) or `unknown` (`ps` could not read either one, and neither is known to be gone; on Linux before stage `m2`, where neither is read, it names the stage code instead). The steps for `short`, `long` and `blackout` follow the binding; while it is `unknown` they say to run `--status` again. It also names the Codex session evidence for the installed Codex version. While that evidence is `unavailable`, the rehearsal cannot pass, and automatic switching stays off. It never creates or migrates the database: it refuses with `no-store`, `store-unreadable`, `schema-newer`, `schema-migration-required` or `attempt-unreadable`, and `--json` then prints `{"ok":false,"reason":...}`.
- `--launch` starts pane 1. It needs `CODEX_SWITCH_COMMAND_ENABLED` (refused with `flag-off` before anything else) and the `cutover` lifecycle phase. It runs the installed Codex only when the Codex package manifest beside its `bin/` names that binary as the entrypoint and its path has no whitespace, which `ps` output could not match (`codex-untrusted` otherwise). Everything else happens under the Codex switch and auth locks:
  - It resolves the watched home once: the real path of the directory holding the watched `auth.json`, and that directory's device and inode. It refuses `codex-home-unresolved` unless the watched file is `auth.json` in a directory that exists. A's grant is read from `auth.json` in that directory, and Codex gets exactly that path as `CODEX_HOME`, so retargeting a symlink in the configured path cannot make QLB check one home and start Codex on another.
  - It makes `--begin`'s checks on A's grant: `stop-latched`, `a-not-live`, `a-not-adopted`, `watch-open`, `fence-set`, `a-spend-held` (prints the recovery commands), `pi-shares-a`, `pi-unreadable`, `already-verified` and `finding-recorded`. It skips the end of the `--begin` window, since pane 1 may start days before it, but refuses `a-window` once A's access token expires in under 10 minutes: no window is left, and Codex would refresh A as it starts. It refuses `a-sessions-many (pids …)` while any Codex process may already hold A. An open attempt does not refuse it.
  - It refuses `launch-unverified` when it cannot read its own `ps` start time, and `codex-home-changed`, starting nothing, when the watched directory's device and inode changed before the spawn.
  - It runs `<binary> --no-daemon` with this terminal's input and output and an environment built from QLB's own: every `CODEX_*` variable except `CODEX_CA_CERTIFICATE` (the CA bundle Codex trusts for TLS, which is not a login), every `OPENAI_*` variable and `SPIFFE_ENDPOINT_SOCKET` are removed, then `CODEX_HOME` is set. Codex 0.174.0 would otherwise take its login from `CODEX_API_KEY` or `CODEX_ACCESS_TOKEN` before `auth.json`, install workload-identity auth from `OPENAI_FEDERATION_RULE_ID`, `OPENAI_IDENTITY_TOKEN_FILE`, `OPENAI_IDENTITY_TOKEN_SOURCE`, `OPENAI_SPIFFE_AUDIENCE`, `OPENAI_SPIFFE_ID`, `OPENAI_WORKLOAD_IDENTITY_CONTEXT` and `SPIFFE_ENDPOINT_SOCKET`, read `OPENAI_API_KEY`, and move its home, database, token endpoints or remote auth through variables such as `CODEX_HOME`, `CODEX_SQLITE_HOME`, `CODEX_REFRESH_TOKEN_URL_OVERRIDE` and `CODEX_REMOTE_AUTH_TOKEN`.
  - Before releasing the locks it records the child's pid and `ps` start time, read before QLB could have reaped the child, and its own pid and start time. It refuses `launch-failed` when Codex cannot be started, and `launch-exited` or `launch-unverified` when the child's start time cannot be tied to it; it records nothing then and stops a child that still runs. When that child does not exit within 5 seconds of SIGKILL, it refuses `launch-failed (pid <pid> did not exit within 5000 ms of SIGKILL)` and releases the locks anyway; nothing binds that process, so stop it yourself.

  The launch record binds pane 1 only while the `qlb` that launched it still runs. When Codex exits, that `qlb` closes the record. If that `qlb` is killed or its terminal closes, every reader treats the record as gone at once, because a pane nobody supervises could later share its pid and start second with another Codex. Each reader checks pane 1 and that `qlb` with one `ps -p <pid> -o stat=,lstart=` each: a missing pid, another start time or the zombie state `Z` is gone; a failed `ps` or a state it cannot parse is unknown, which neither binds nor closes.
- `--begin [--restart]` opens an attempt for the active login A. It needs `CODEX_SWITCH_COMMAND_ENABLED` (refused with `flag-off` before the store is opened) and the `cutover` lifecycle phase. It refuses, writing nothing, with: `stop-latched`, `a-not-live` (the live login is not the active one), `a-not-adopted` (run `qlb codex import-active`), `watch-open`, `fence-set`, `a-window` (outside the window above), `a-spend-held` (prints the recovery commands), `supervisor-unreadable` or `pane-unreadable` (`ps` could not read the `qlb` that launched pane 1, or pane 1; run it again), `no-a-session`, `a-sessions-many (pids …)` (more than one Codex process may hold A; close the others), `a-session-stale` (pane 1 started before A's current grant), `a-session-unbound` (pane 1 is not shown to be the installed Codex binary, started as exactly `codex --no-daemon` with no other arguments, on the Codex home QLB watches. QLB reads the program file through `lsof` (on Linux from stage `m2`, through `/proc/<pid>/exe`) and the arguments through `ps`, which cannot show argument boundaries. On Linux a process's start is boot ticks with no wall time, so `--begin` refuses `a-session-stale` there. It never reads a process's environment, and Codex 0.174.0 shows its home nowhere else, so the home is proven only by `--launch`: pane 1 must be the child the open launch record names, by pid and start time, the `qlb` that launched it must still run, and the record's Codex home must still be the watched directory, the same directory and not one put in its place. Start pane 1 again with `--launch`), `pi-shares-a` or `pi-unreadable`, `c9-in-progress` (an attempt is open; pass `--restart`), `already-verified` or `finding-recorded`.
- `--mark-message` records that you sent the one pane-1 message after A expired. It refuses with `before-exp` or `already-marked`, and closes the attempt as `PROOF-GAP a-session-gone` when pane 1 is no longer the process `--begin` recorded or the launch record no longer binds it. While `ps` cannot read pane 1 or the `qlb` that launched it, and neither is known to be gone, it refuses `supervisor-unreadable` or `pane-unreadable` (exit 3), changes nothing and can be run again.

A bound pane does not make the receipt possible. The launch proves which Codex home pane 1 uses, not that pane 1 refused to refresh A's grant. That needs Codex session evidence, which stays `unavailable` for Codex 0.174.0, so `--complete` cannot record the receipt and automatic switching stays off.

`--begin` and `--mark-message` run under the Codex switch and auth locks, inside one SQLite write transaction that rereads the attempt. They write only when it is still the attempt they read: otherwise they refuse with `attempt-changed`, and an attempt id already used is refused with `attempt-id-reused`. `codex-lock-busy` means a Codex switch, refresh or `codex add` holds a lock, and `attempt-unreadable` means a stored attempt row is invalid; neither writes anything.

Exit `0` on success or a status report, `1` on a `FINDING <code>` or `PROOF-GAP <code>`, `3` on a refusal, `2` on a usage error.

## `qlb codex pi-status`

Report Pi's own Codex login: the account Pi is signed into now, whether it is the account set with `qlb codex pi-account`, and the last usage reading QLB took for it. **Live state:** it reads Pi's `auth.json` and `~/.qlb/qlb.db`, and `--probe` also sends Pi's access token to the Codex usage endpoint and writes `qlb.db`. Run it only on the owner's machine, never from an agent session.

```console
$ qlb codex pi-status
pi account: user-AbC…:1a2b3c4d… (unmanaged)
expected account: user-AbC…:1a2b3c4d…
configuredMatch: match
last observation: ok at 2026-12-06T10:00:00.000Z for user-AbC…:1a2b3c4d…
next eligible: 2026-12-06T10:01:00.000Z
last reading: 2026-12-06T10:00:00.000Z, 42s old (fresh): 12% of 300m window, resets 2026-12-06T14:00:00.000Z
eligible at: 2026-12-06T10:01:00.000Z
```

- Account ids print as prefixes only: the first 8 characters of the user part and of the account part.
- `pi account` is derived from Pi's `auth.json` in this run. `managed` means the account is a QLB Codex slot. With no attributable account it prints `none (<status>)`, where the status is `no-pi-login`, `pi-auth-unreadable`, `qlb-placeholder` (QLB's own placeholder entry) or `unattributed` (Pi's stored account id disagrees with its token).
- `configuredMatch` compares the expected account with Pi's account in this run: `unset`, `unknown` (no attributable account), `match` or `mismatch`. It never reads the stored observation.
- `last observation` and `last reading` come from the last `--probe`. A reading is shown only for Pi's current account, and is `stale` once it is more than 5 minutes old.
- `next eligible` is when the 60-second spacing and any Retry-After wait end. It omits the Codex CLI's backoff. `codex cli backoff until` shows that backoff, the `usage_polls.backoff_until` that the Codex CLI usage poll keeps for Pi's account. `eligible at` is the later of the two.
- With no `qlb.db` it prints Pi's account and `no QLB database`, and exits `0`. It never creates or migrates the database, and refuses a schema that is not current with exit `1`.

`--probe` reads Pi's Codex usage first, then prints the report. It sends a request only when every gate is open, checked in this order: Pi's account is attributable; the access token has an `exp` and has not expired; 60 seconds have passed since the last attempt; any Retry-After wait has ended; the Codex CLI's backoff for Pi's account has ended. The first closed gate is recorded as the status (the account status above, `pi-login-expired`, `deferred-spacing`, `deferred-retry-after` or `deferred-cli-backoff`), and nothing is sent. When every gate is open:

- It records the attempt time before the first request, so a run that is killed still spaces the next one.
- It sends at most two GETs with Pi's own access token: `wham/usage`, then the Codex API usage endpoint only after a 404, 410 or unreadable answer. It never follows a redirect; a 3xx records `usage-unknown`.
- It re-reads Pi's account afterward. A changed or unreadable account records `discarded-account-changed`, and a 429's wait still applies. Otherwise a 401 or 403 records `rejected`, with no retry or refresh; a 429 records `http-429` and waits `max(60, Retry-After)` seconds, or 15 minutes when the wait is not a number; an answer with no usable window records `usage-unknown`; and a reading records `ok`.
- It writes only the `pi.codex.observation` config row. It never refreshes a token, reads the Codex CLI login, or writes `usage_polls` or any other shared table.

Exit `0` on success, `1` when the database is missing or refused or a result cannot be recorded, `2` on a usage error.

## `qlb codex pi-account`

Set the account Pi's Codex login is expected to use. `qlb codex pi-status` and `qlb export` compare it with Pi's account. **Live state:** `set` and `clear` write `~/.qlb/qlb.db`, and `set --current` reads Pi's `auth.json`. Run them only on the owner's machine, never from an agent session.

```console
$ qlb codex pi-account set --current
expected account: user-AbC…:1a2b3c4d… (unmanaged)
$ qlb codex pi-account show
expected account: user-AbC…:1a2b3c4d… (unmanaged)
$ qlb codex pi-account clear
expected account: unset
```

- `set <slotId>` takes a QLB Codex slot id exactly as stored (`<chatgpt_user_id>:<account_id>`). It refuses any other value, including a prefix of one, and writes nothing.
- `set --current` takes Pi's account from its `auth.json` in this run, whether or not it is a managed slot, and needs no earlier `--probe`. An expired access token is accepted, because the account comes from the token's claims. With no attributable account it exits `1` and writes nothing.
- `clear` removes the expected account. `show` prints it and writes nothing; with no `qlb.db` it prints `no QLB database` and exits `0`.
- `set` and `clear` write only the `pi.codex.expectedAccount` config row. They open `qlb.db` without the normal store, so nothing is migrated, and refuse a missing database or a schema that is not current with exit `1`.

Exit `0` on success, `1` on a refusal, `2` on a usage error.

## `qlb export`

Emit the last persisted usage readings as JSON without loading provider adapters or credential stores, making network requests, or migrating the database. The SQLite database is opened read-only and is never created when absent. This is the cache-only interface for status consumers; unlike `qlb status`, it does not refresh readings.

```console
$ qlb export --cache-only --json
{"exportedAt":1788844834325,"readings":[{"accountId":"acct-a","provider":"anthropic","label":"alice@example.com","bucket":"5h","usedPct":2,"used":null,"limit":null,"remaining":null,"resetAt":1788846834100,"fetchedAt":1788844834100,"source":"poll","confidence":"authoritative","status":"active","stale":false,"routingAuthority":"display-only"}],"surfaces":[{"id":"anthropic-pi-pool","source":"pool-inventory","recordedAt":1788844000000,"complete":true,"members":[{"target":"pi-slot-a","accountId":"acct-a","readings":[{"accountId":"acct-a","provider":"anthropic","label":"alice@example.com","bucket":"5h","usedPct":2,"used":null,"limit":null,"remaining":null,"resetAt":1788846834100,"fetchedAt":1788844834100,"source":"poll","confidence":"authoritative","status":"active","stale":false,"routingAuthority":"display-only"}]}]}]}
```

`exportedAt`, `fetchedAt`, `resetAt`, and surface `recordedAt` are Unix timestamps in milliseconds; `fetchedAt` and `resetAt` may be `null`. A reading is `stale: true` when its `fetchedAt` is more than 300 seconds old, including a missing timestamp. The remaining reading fields are the stored account and snapshot values. `routingAuthority` labels an individual persisted row `fresh-provider` only when it is a current direct provider reading with no later persisted failed provider attempt; every other value is `display-only`. Rows superseded by a newer provider poll are `display-only` and ignored by routing. This is provenance for consumers, not a route decision: export never selects an account. It reads persisted account, snapshot, and poll state, including providerless legacy `usage_polls` schemas, but never reads `observed:<provider>`. Failed Kimi or OpenRouter probes recorded only in `observed:<provider>` are therefore not reflected by cache-only export; use `qlb why` to inspect the saved observation or `qlb status` to probe live. An account can route a model only when it has at least one current relevant reading and every present current relevant reading is `fresh-provider`; absent buckets are skipped. `surfaces` is additive: `anthropic-pi-pool` records a non-secret Pi Anthropic inventory with `source: "pool-inventory"`, its `recordedAt`, and `complete` flag. `complete` means every non-empty current inventory member was classified exactly against a current slot; unmatched members and an empty pool make the surface incomplete. Re-running `qlb pi pool-inventory --against slots --record` refreshes the inventory without changing an existing non-empty target mapping. Recording is admitted only during `cutting-over`, `cutover`, or steady `retired` lifecycle states; it writes only the non-secret inventory snapshot. Export emits the pool surface only in those serving lifecycle states after an inventory has been recorded; target mappings alone emit no surface. `recordedAt` is membership-inventory time, not quota freshness. Consumers must reject a surface whose `complete` is false. The surface never includes credential data or lineage fingerprints. A missing database succeeds with `{"exportedAt":...,"readings":[],"surfaces":[]}`. A database with a schema newer than this QLB binary is refused without emitting rows; upgrade QLB before retrying.

`piCodex` is additive, and present whenever the database has a `config` table. It reports Pi's own Codex login as of its last `qlb codex pi-status --probe`, with account ids as prefixes only (the first 8 characters of each part):

- `status`: that probe's outcome (the `--probe` statuses of `qlb codex pi-status`), `none` before the first probe, or `unknown` when the stored row cannot be read. It is Pi's own probe outcome, separate from the `usage_polls` status behind any `openai-codex` reading.
- `slotIdPrefix`, `managedSlot` and `observedAtMs`: the observed account, whether it was a QLB Codex slot, and when the row was written. They are `null` when `status` is `none` or `unknown`.
- `nextEligibleAtMs`: when the next probe may send, as stored. It omits the Codex CLI's backoff, which `qlb codex pi-status` shows.
- `expectedSlotIdPrefix` and `configuredMatch`: the account set with `qlb codex pi-account`, and how it compares with the **last observation's** account: `unset`, `unknown` (no observed account), `match` or `mismatch`. It is not compared with Pi's live login. After Pi signs into another account, the export keeps the last observation's answer until the next probe, while `qlb codex pi-status` compares with Pi's account at once.
- `lastOk`: the last successful reading, `{slotIdPrefix, fetchedAtMs, readings, stale, routingAuthority}`, or `null`. `stale` is computed at export time and is true when `fetchedAtMs` is more than 5 minutes old or in the future. `routingAuthority` is always `display-only`: these readings never route.

The command accepts exactly `qlb export --cache-only --json` (the two flags may be ordered either way). It resolves the database through `QLB_DB_PATH`, config `dbPath`, or the default path; it does not accept per-invocation configuration flags such as `--db-path` or `--config`.

## `qlb status`

The dashboard view (default): one block per account with a health glyph, credential-ownership state, and any active override, followed by optional Anthropic operational details and indented bucket rows.

**`qlb status` reaches the provider adapters** (`runStatus` → `safeFetch` → `adapter.fetchSnapshots()`), so consecutive runs can show usage moving. It is not a cache-only read — unlike `qlb why`, which is non-probing. Do not treat `status` as free.

For QLB-owned Anthropic slots, the dashboard shows `login expires <ISO timestamp>` when the stored OAuth credential has an expiry. When persisted usage is unavailable, it shows `usage: <error>` and, while a retry backoff is active, `, retry <ISO timestamp>`.

Each bucket row reports capacity **both ways** — consumed and remaining — because "81%" alone is ambiguous when you are scanning for headroom:

| Element | Meaning |
|---|---|
| `81% used  19% left` | remaining is `100 - used`, clamped to 0–100 |
| `unknown used  unknown left` | the provider reported the bucket but no number (real case: kimi `5h`) |
| `(presentation-only)` | consumed/remaining values are display math, never routing input |
| `provider authority` | current direct provider reading that is routing evidence for this row |
| `stale cache (display-only)` | confidence explicitly marks the row stale |
| `advisory (display-only)` | confidence explicitly marks the row advisory |
| `<source> (display-only)` | cached, derived, malformed, or failed-probe reading that cannot route |
| `EXHAUSTED` | 0% left |
| `LOW` | 0% < left ≤ 5% |
| `resets in 4h 3m (today 04:20)` | relative **and** absolute local clock time |
| `not reported by <provider>` | that provider does not expose this window at all |

A `5h` and a `7d` row are shown for **every** account, even when the provider reports neither, so a missing window is visible rather than silently absent. Kimi's `weekly` bucket is displayed as `7d` (the raw key is preserved in `--json` and in `--flat`). Providers that report other buckets (`7d:Fable`, `requests`, `tokens`, `credits`) list them after the `5h`/`7d` rows. Account headers repeat any `EXHAUSTED`/`LOW` bucket so a burnt account is identifiable without reading its rows.

Displayed remaining and the `EXHAUSTED`/`LOW` markers are derived from a **single** normalized value (half-up to 1 decimal), so they can never contradict each other: a positive remainder never prints as `0%`, and a remainder above the LOW threshold never prints as exactly `5%`. This `100 - used` arithmetic, its rounding, and the dashboard labels are presentation-only; they cannot admit, exclude, or select an account. `provider authority` identifies a single current direct provider row; an account routes a model only when it has at least one current relevant reading and every present current relevant reading has that label. Absent or superseded buckets are skipped. All other values are display-only.

There is deliberately **no** "window not started" wording. A bucket with `usedPct: 0` and no `resetAt` is indistinguishable from a provider that never reports resets, so both render `not reported by <provider>` rather than guessing a reason.

| Glyph | Meaning |
|---|---|
| `✓` | every bucket under 80% |
| `⚠` | any bucket 80–99% |
| `✗` | any bucket at 100%, or the account has an error |

```console
$ qlb status
✓  Kimi K3  kimi-coding  NATIVE  override=none
     5h  unknown used  unknown left  (presentation-only)  provider-poll (display-only)  resets in 1h 7m (today 01:21)
     7d  57% used  43% left  (presentation-only)  provider authority  resets in 65h 7m (Fri 17:21)
✓  Grok (xAI)  xai  NATIVE  override=none
     5h        not reported by xai
     7d        not reported by xai
     requests  0% used  100% left  (presentation-only)  advisory (display-only)  reset: not reported by xai
     tokens    1.2% used  98.8% left  (presentation-only)  advisory (display-only)  reset: not reported by xai
✓  codex-default  openai-codex  NATIVE  override=none
     5h  not reported by openai-codex
     7d  not reported by openai-codex
✗  alice@example.com  anthropic  NATIVE  override=none  EXHAUSTED (7d:Fable)
     5h        4% used  96% left  (presentation-only)  provider authority  resets in 4h 3m (today 04:20)
     7d        81% used  19% left  (presentation-only)  provider authority  resets in 101h 43m (Sun 06:00)
     7d:Fable  100% used  0% left  (presentation-only)  EXHAUSTED  provider authority  resets in 101h 43m (Sun 06:00)
✗  bob@example.com  anthropic  NATIVE  override=none  EXHAUSTED (7d)  LOW (7d:Fable)
     5h        0% used  100% left  (presentation-only)  provider authority  reset: not reported by anthropic
     7d        100% used  0% left  (presentation-only)  EXHAUSTED  provider authority  resets in 8h 45m (today 09:00)
     7d:Fable  97% used  3% left  (presentation-only)  LOW  provider authority  resets in 8h 45m (today 09:00)
⚠  OpenRouter  openrouter  NATIVE  override=none  LOW (credits)
     5h       not reported by openrouter
     7d       not reported by openrouter
     credits  98.7% used  1.3% left  (presentation-only)  LOW  provider authority  reset: not reported by openrouter
```

(First two blocks and the error block are captured output with generic labels; glyph rules and line format are exactly as implemented in `src/dashboard.ts`.)

Kimi's shown `5h` row has no percentage, so it is display-only; the `7d` row's `provider authority` label does not make Kimi eligible for a model that requires both buckets.

`--flat` shows the original bucket table — raw reported buckets only, with raw bucket names (including kimi's `weekly`), no synthesized `5h`/`7d` rows, no `left` column, and unrounded percentages. It is the escape hatch to the underlying data and is intentionally **not** affected by the dashboard formatting above:

```console
$ qlb status --flat
provider     | account           | bucket | used | confidence    | resets
kimi-coding  | Kimi K3           | 5h     | 4%   | authoritative | resets in 2h 2m
kimi-coding  | Kimi K3           | weekly | 64%  | authoritative | resets in 88h 2m
xai          | Grok (xAI)        | tokens | 0%   | advisory      | resets -
anthropic    | alice@example.com | 5h     | 2%   | authoritative | resets in 4h 50m
anthropic    | alice@example.com | 7d     | 31%  | authoritative | resets in 124h 40m
anthropic    | bob@example.com   | 7d:Fable | 87% | authoritative | resets in 67h 40m
openrouter   | OpenRouter        | credits | 39.88% | authoritative | resets -
```

An account with a problem shows an `error` row with the reason in the resets column:

```console
anthropic    | bob@example.com   | - | - | error | resets auth expired or invalid — needs re-login
```

`qlb status --switches|--relogins [--window] [--json]` lists the switch or relogin history from a read-only store. `--window` limits it to the current [cutover window](#cutover-window) and exits `3` with `no-cutover-window` when there is none, or `window-state-invalid` when its history is invalid. On a [greenfield host](#greenfield-hosts) it prints `qlb status: refused: greenfield-no-cswap` and exits `3`.

`--json` is additive. Its top-level object includes `fetchedAt`, `accounts`, `lifecycle` (`state` and ISO-8601-or-`null` `windowEnd`), `activeLogin` (provider-to-account map), and ISO-8601-or-`null` `parked` and `breaker` timestamps for currently active Anthropic holds. Per account it adds `ownership`, `override`, `health`, and `healthGlyph`; Anthropic slots QLB owns may additionally include ISO-8601-or-`null` `loginExpiresAt`, numeric `threshold`, and, when persisted usage is unavailable, `usageError` and a future ISO-8601 `usageRetryAt`. Per bucket it adds `leftPct` (rounded to 1 decimal), `window` (normalized label, e.g. kimi `weekly` → `7d`), `resetInMs`, and `resetAtLocal`. Existing fields (`usedPct`, `source`, `confidence`, `fetchedAt`, `resetAt`) keep their names, types, and raw precision, and raw bucket keys such as `weekly` are preserved:

```json
{
  "fetchedAt": 1788844834325,
  "accounts": [
    {
      "accountId": "acct-a",
      "provider": "anthropic",
      "label": "alice@example.com",
      "buckets": {
        "5h": {
          "usedPct": 2,
          "source": "poll",
          "confidence": "authoritative",
          "fetchedAt": 1788844834100,
          "resetAt": 1788846834100,
          "windowMin": 300
        }
      },
      "ownership": "NATIVE",
      "override": null,
      "health": "ok",
      "healthGlyph": "✓"
    }
  ]
}
```

Flags: `[--json] [--dashboard|--flat]`.

## `qlb resolve`

Ask QLB to pick an account (and possibly a fallback model) for a request. Purely advisory unless something consumes its output: it uses only fresh direct provider quota readings for the relevant provider(s), scores eligible candidates, records an audit row, and prints the decision. When no fresh provider reading is available, it returns `UNAVAILABLE` rather than selecting from cached, imported, advisory, or other non-provider data. Run `qlb refresh --allow-probe` (or wait for a provider poll or eligible proxy header reading) before retrying.

```console
$ qlb resolve --model claude-sonnet-5 --fallback claude-opus-4 --session <uuid> --harness dispatch --json
```

Successful JSON shape (from `src/resolve.ts`):

```json
{
  "decisionId": 42,
  "provider": "anthropic",
  "accountId": "acct-a",
  "model": "claude-sonnet-5",
  "requestedModel": "claude-sonnet-5",
  "servedModel": "claude-sonnet-5",
  "reason": "headroom score 20 (ceiling 80)",
  "mode": "headroom",
  "snapshot": {
    "accountId": "acct-a",
    "provider": "anthropic",
    "label": "alice@example.com",
    "buckets": {
      "5h":     { "usedPct": 60, "confidence": "authoritative", "source": "provider-poll", "fetchedAt": 1788844834100 },
      "7d":     { "usedPct": 30, "confidence": "authoritative", "source": "provider-poll", "fetchedAt": 1788844834100 },
      "7d:Fable": { "usedPct": 45, "confidence": "authoritative", "source": "provider-poll", "fetchedAt": 1788844834100 }
    }
  }
}
```

`mode` is one of `headroom`, `all-in`, `fallback`, `fallback-all-in` (or `unavailable` / `exhausted` in the audit row). When the served model differs from the requested one, the human output prints `⚠ served by <model>` prominently — substitution is never silent.

When every candidate is exhausted:

```console
$ qlb resolve --model claude-sonnet-5 --json
{
  "error": "EXHAUSTED",
  "requestedModel": "claude-sonnet-5",
  "earliestReset": {
    "accountId": "acct-b",
    "at": 1788852000000,
    "limitType": "5h"
  },
  "decisionId": 43
}
```

(`earliestReset` is `null` when no candidate has a known reset time.) Exit code `1`.

Flags: `--model <modelId>` (required), `[--fallback m1,m2,...]`, `[--session <id>]`, `[--harness pi|claude-code|codex|dispatch]`, `[--effort <lvl>]`, `[--strategy headroom|spread|round-robin|failover]` (default `headroom`, or `defaultStrategy` from config), `[--json]`. Model → provider mapping is documented in `src/scoring.ts`: `claude*` → anthropic, `gpt-*`/`*sol*`/`*astra*`/`*luna*`/`*terra*` → openai-codex, `*grok*` → xai, `*k3*`/`*kimi*` → kimi-coding, `openrouter/*`, `z-ai/*`, `*glm*` → openrouter.

Strategies apply after the provider-reading admission gate:

- `headroom` — existing Rule-S score, single best account, headroom-then-all-in (default; unchanged).
- `spread` — same scoring, but near-tied candidates (within `SPREAD_MARGIN` = 10) are split across session ids via a deterministic hash of `--session`. No session id → falls back to `headroom`.
- `round-robin` — ignore scores except to skip unavailable, exhausted, or errored accounts; cycle in account-id order using a SQLite counter.
- `failover` — stick to the current account while every relevant bucket is under 100%; switch only when it is genuinely exhausted.

## `qlb why`

Explain the account the resolver would pick **based on the latest persisted observation per provider**. `qlb why` never probes the network and never writes a decision row or advances round-robin/failover state. Observations are recorded per provider by `qlb resolve`, `qlb refresh --allow-probe`, and `qlb status`. Enough normalized candidate data (including buckets) is stored so the observed pick can be reproduced; later live-store bucket changes do **not** change `why` until a new observation is recorded.

`qlb why` is observation and account-routing **input** for other tools (including Pi's Fable failover policy). It does **not** switch Pi sessions or change Pi's selected model. Exact invocation used by that policy: `qlb why --model claude-fable-5-1 --fallback claude-opus-5-5 --json`. Modes (`headroom`, `all-in`, `fallback`, `fallback-all-in`, `pin`, `spread`, `round-robin`, `failover`, …) describe how QLB would pick an **account**; `mode: failover` means the failover *strategy served Fable*, not that Opus was substituted. Observation `status: ok` reports a stored observation and is **not** a freshness certificate. The `hint` field is documentation data only — never execute it.

`why` is non-probing and does not persist a routing decision or rotate strategy state. It is **not** guaranteed zero-filesystem-write: opening the normal Store can create, migrate, or chmod local state.

Plugins that declare `persistsSnapshots: false` (or observations that fail validation) are excluded from the parity guarantee and labelled `observation: unavailable`.

When `--model` is omitted, `why` uses `requested_model` of the newest routing decision, else `claude-sonnet-5`. Unknown `--model` exits `1` (same as `resolve`). Human output includes `model: X (from last routing decision|default)`, an `observed:` timestamp/generation (or `never probed — store snapshots only`), and a hint to run `qlb refresh --allow-probe` to update. `--json` emits an `observations` array (one entry per provider), not a singular object.

```console
$ qlb why --json
{
  "model": "claude-sonnet-5",
  "modelSource": "default",
  "accountId": null,
  "strategy": "headroom",
  "score": null,
  "error": "EXHAUSTED",
  "reason": "EXHAUSTED",
  "losers": [],
  "observations": [],
  "hint": "run qlb refresh --allow-probe to update"
}
```

Flags: `[--model <modelId>]`, `[--fallback m1,m2,...]`, `[--session <id>]`, `[--strategy headroom|spread|round-robin|failover]`, `[--json]`. Unknown model exits `1`; otherwise `0`.

## `qlb audit`

Read-only listing of recent **routing** decisions (newest first, default `--limit 20`). Non-routing proxy rows (`proxy`, `proxy_error`, `proxy_auth_reject`, `policy_unmapped`, `native_resync`, `proxy_upstream_error`) are filtered **before** LIMIT.

`strategy` and `provider` are persisted on new rows. Legacy v4 rows derive strategy only when unambiguous (`pin|spread|round-robin|failover` → itself; `headroom|all-in` → `headroom`; otherwise `?` / `null`). Provider falls back `recorded` → `accounts` → `snapshot_json` → `providerForModel(requested_model)` → none. JSON includes `strategySource` and `providerSource` ∈ `recorded|derived|accounts|snapshot|model|none`.

The command opens the store with `readOnly: true` and never migrates. A missing path prints `no decisions` / `[]` and exits `0` without creating files. Zero-mutation promise = main-file bytes, mode, `user_version`, and all directory entries other than `<db>-wal` / `<db>-shm` (a WAL-mode DB may require those sidecars for any reader; audit may create or leave them). If the directory is unwritable and SQLite cannot create/map `-shm` for a WAL-mode file, audit does **not** fall back to a writable open: it prints `qlb audit: store is not readable without write access to <dir> (WAL sidecar); run from a writable location or vacuum the store`, exits `1`, prints no stack, and creates no new entries. Other open failures print `qlb audit: cannot open store read-only (<reason>)` and also exit `1`. `--limit` must be a positive safe integer; an invalid value exits `1` with a single stderr line.

Flags: `[--limit N]` (default 20), `[--json]`, `[--db <path>]`.

## `qlb override`

Explicit pin / reserve / drain-first over the existing `overrides` table. This is what makes **deliberate multi-account parallel use** possible: automatic scoring picks one best account, but you can pin different sessions to different accounts for a guaranteed parallel spread, take an account out of rotation entirely, or bias traffic toward one account to drain it. `--until` is an ISO datetime or a duration like `2h` / `30m` / `1d`. When omitted, the default lifetime is **24 hours from now**.

```console
$ qlb override pin --session synth-session-1 --account acct-a --until 2h --json
$ qlb override reserve --account acct-b --json
$ qlb override drain-first --account acct-c --json
$ qlb override list --json
{ "overrides": [] }
$ qlb override clear --all --json
```

- `pin` — `resolve --session <id>` always returns that account (bypassing scoring). If the pinned account is unusable, resolve fails with `PINNED_UNAVAILABLE` rather than silently substituting.
- `reserve` — exclude the account from automatic selection for every session.
- `drain-first` — consider this account before the others until it is exhausted.
- `clear` — `--session`, `--account`, or `--all`.
- `list` — active (non-expired) rows only.

## `qlb policy`

Virtual-model mapping for the proxy: harnesses like Claude Code can only send a model string, so QLB resolves the whole policy (real model, effort, fallback, session mode) from the name.

```console
$ qlb policy set --harness claude-code --virtual-model 'claude-sonnet-5--qlb-high' \
    --real-model claude-sonnet-5 --effort high --fallback opus
set claude-code claude-sonnet-5--qlb-high → claude-sonnet-5 effort=high

$ qlb policy list
claude-code  claude-sonnet-5--qlb-high  →  claude-sonnet-5  effort=high  fallback=opus  session=header

$ qlb policy list --json
{
  "policies": [
    {
      "harness": "claude-code",
      "virtualModel": "claude-sonnet-5--qlb-high",
      "realModel": "claude-sonnet-5",
      "effort": "high",
      "fallback": ["opus"],
      "sessionMode": "header",
      "createdAt": 1788844843482
    }
  ]
}
```

`qlb policy set` flags: `--harness <claude-code|codex>`, `--virtual-model <name>` (alias `--virtual`), `--real-model <id>` (alias `--real`), `--effort <low|medium|high|max>`, `[--fallback m1,m2]`, `[--session-mode header|anon]`, `[--db <path>]`, `[--json]`.

The proxy enforces policies fail-closed: a request for an unmapped model gets a `400` in the harness's native error shape with the exact fix:

```
QLB: no policy for model 'X' (harness claude-code).
Run: qlb policy set --harness claude-code --virtual-model 'X' --real-model <model> --effort <lvl>
```

## `qlb migrate`

The credential-ownership state machine: `NATIVE → MIRRORED → VALIDATED → QLB_OWNED → RETIRED`. Stage copies credentials into QLB's Keychain as *staging*, rehearse proves them with a live call, commit flips ownership with a single atomic file rename, rollback/resume converge after any interruption. See [CREDENTIAL-SAFETY.md](CREDENTIAL-SAFETY.md) for the guarantees.

On Linux, every provider and subcommand prints `qlb migrate: refused: linux-port-dark` (port stage `dark`) or `qlb migrate: refused: linux-m2-pending` (port stage `m1`) to stderr and exits `3` before it loads a plugin, checks a path or opens a store.

```console
$ qlb migrate status --pool-file /tmp/demo/anthropic-pool.json --owner-file /tmp/demo/qlb-owner.json --db /tmp/demo/qlb.db
store:     pi-pool
strategy:  rename
state:     NATIVE
owner:     absent
native:    intact
pi next:   native works
resume:    noop
```

`--json` shape:

```json
{
  "store": "pi-pool",
  "state": "NATIVE",
  "updatedAt": null,
  "ownerFile": "absent",
  "nativeStore": "intact",
  "piAtNextLaunch": "native works",
  "resumeAction": "noop",
  "detail": {},
  "nativeStrategy": "rename"
}
```

`qlb migrate status` and `qlb migrate status --json` are diagnostic. They report the filesystem and journal view, including `detail`, and are not a receipt. Status omits `completeSetCommitment` (including its digest). That commitment stays in the private journal and staging file. Diagnostic `detail` can still show staged account labels, and after a successful Anthropic rehearsal it can show `identityProof` aliases and the fixed `5h` / `7d` readings. The receipt does not print labels, and status output is not publication authority.

Gate 5's Anthropic path is `stage`, then `rehearse`, then `commit`, with `status` and `rollback` available throughout. After that commit, `pi-pool` is `QLB_OWNED`. The verified status fields are `ownerFile: "present"`, `piAtNextLaunch: "QLB works"`, and `detail.anthropicPoolExtension: "disabled"` (commit moves Pi's `extensions/anthropic-pool` to `extensions-disabled-by-qlb/anthropic-pool` and records that disposition). Human status prints those as `owner: present` and `pi next: QLB works`. `store` stays `pi-pool`, `strategy` stays `rename`, and the JSON object still includes `state`, `updatedAt`, `nativeStore`, `resumeAction`, `provider`, and the rest of `detail`. Once that commit's hygiene has finished, the native pool file is the `.pre-qlb` copy and, with no rollback intent pending, `resume` is `noop (already QLB_OWNED)`. `pi next: QLB works` means the next Pi launch uses QLB. `status` and `rollback` keep working while cswap consume is enabled; `stage`, `rehearse`, `commit`, and `resume` do not (see [`qlb consume`](#qlb-consume)).

### `qlb migrate receipt`

Anthropic-only read-only receipt, and the only operational migration receipt:

```console
$ qlb migrate receipt --provider anthropic --phase stage --pool-file /tmp/demo/anthropic-pool.json --owner-file /tmp/demo/qlb-owner.json --db /tmp/demo/qlb.db --json
```

`--phase` is `stage`, `rehearse`, `commit`, `failure`, `preflight`, or `smoke`. The command reads the pool file, the migration journal, and the staging owner file. It does not stage, rehearse, commit, resume, roll back, write a Keychain item, or call a provider. It does not take `--confirm-real-cutover` because it does not mutate.

`preflight` is read-only. It opens SQLite read-only, classifies each pool member against existing Claude slots (`matched`, `missing`, `ambiguous`, `dead-or-archived`) and expiry (`fresh`, `under-2h`, `expired`, `none`), and prints `disposition: "go"` or `"no-go"`. Email matching is exact. Ambiguity in either direction is `adoption-ambiguous`. It also prints `claudeCodeActiveToken` as `fresh`, `expiring`, `expired`, `expiry-unknown`, or `unreadable` from one in-process read of the live Claude Code credential. The receipt contains the class only, never the token, its expiry, or the account.

`qlb migrate rehearse --provider anthropic --initial-active member-000N` requires that alias to be the current Anthropic active login. R1b does not write `active_login`. An expired staged access token is the fixed code `token-expired`. A successful rehearse receipt adds `adoption: "verified"` and `initialActive`.

`smoke` prints `servedAlias`, `matchesInitialActive`, and `servedAfterCommit` for the account last served by `qlb gate anthropic --no-refresh`. It does not print the account id. `--no-refresh` fails closed with `smoke-token-expired` or `smoke-token-expiry-unknown` and does not refresh or retry.

The printed object is built from an allowlist: `schemaVersion`, `phase`, `disposition` (`success` or `refused`), and, when one applies, `code`, `membership`, `count`, `aliases`, and `buckets`. A stage receipt has `disposition: "success"` only when the journal binding and the staging binding are both readable and equal and the current pool file still admits to that same binding. The success object is:

```json
{
  "schemaVersion": 1,
  "phase": "stage",
  "disposition": "success",
  "membership": "complete",
  "count": 2,
  "aliases": ["member-0001", "member-0002"]
}
```

Aliases are cycle-local labels (`member-0001`), not source identities. The receipt never includes a cycle id, commitment, witness, credential, token hash, email, account id, label, path, Keychain coordinate, provider payload, provider display name, or raw error.

A rehearse receipt succeeds only when that same stage binding still matches and the journal holds a complete current-cycle identity proof. Success adds `buckets`, aligned with `aliases`. Each entry contains only the finite readings `5h` and `7d`:

```json
{
  "schemaVersion": 1,
  "phase": "rehearse",
  "disposition": "success",
  "membership": "complete",
  "count": 1,
  "aliases": ["member-0001"],
  "buckets": [{ "5h": 1, "7d": 2 }]
}
```

`code` is a fixed string. `source-membership-invalid` means the pool membership is rejected, including when a restage fails and the previous recovery files are left in place. `identity-mismatch` means rehearse refused because a profile did not match the admitted member. `proof-unavailable` means the current-cycle identity proof is absent. `source-witness-unavailable` means the journal witness is missing, malformed, or unequal to the source. `proof-stale` means that proof is older than 300000 ms. A commit receipt succeeds only after the private post-owner admission marker is recorded. `status --json` omits account labels, the commitment, and the source witness. Exit `0` only for a success receipt. A refusal still prints the allowlisted JSON with `--json` and exits `1`.

Subcommands: `stage`, `rehearse`, `commit`, `rollback`, `resume`, `status`, `receipt`. Common flags: `[--provider anthropic|xai|kimi-coding|openai-codex|openrouter]`, `[--pool-file <path>]`, `[--owner-file <path>]`, `[--auth-json <path>]`, `[--target-dir <path>]`, `[--db <path>]`, `[--json]`.

**The safety interlock** — mutating subcommands that resolve to the real `~/.pi/agent/` credential files are refused unless `--confirm-real-cutover` is also passed:

```console
$ qlb migrate stage
REFUSED: resolved native / owner path is inside ~/.pi/agent/.
This would perform a REAL Pi credential cutover.
Pass --pool-file / --auth-json and --owner-file pointing at a temp copy,
or pass --confirm-real-cutover if you truly intend to cut over live Pi.
(exit 2)
```

Each provider has a different native strategy, shown as `strategy:`: Anthropic's dedicated pool file is `rename` (moved to `.pre-qlb` on commit); the shared multi-provider `auth.json` entries (xai, kimi-coding, openai-codex) are `shadow-retain` (QLB never deletes or renames the shared file); OpenRouter's static Keychain key is `keychain-retain` (read-only, QLB never writes that Keychain service).

## `qlb undo cswap`

Hands every live Claude slot back to C-swap and returns the lifecycle to `rolled-back` (from `cutover`) or `aborted` (from `cutting-over`). `--dry-run` prints the plan and writes nothing. `--resume` continues an undo that stopped in `undoing`. Flags: `[--dry-run [--record-drill] | --resume] [--json]`.

`--record-drill` records the fire drill's undo fact (see [`qlb auto`](#qlb-auto)). It needs `QLB_FAULT_INJECTION=1` and an active drill, captured before the plan is built; with no active drill it exits 3 with `drill-not-active` and plans nothing. After the plan it writes `drill.undoDryRunAt` as `<lifecycleId>:<generation>:<token>:<ts>`, only if the drill attempt it captured is still the active one. If that attempt was aborted or done in the meantime, it exits 3 with `drill-attempt-changed` and writes nothing. A marker in any other form, such as the bare timestamp older versions wrote, never counts as a drill fact.

An imported slot plans `update` or `noop` from its C-swap Keychain item. A slot that `qlb claude add` created (`source = qlb-add`) needs three C-swap artifacts: the Keychain item `account-<N>-<email>`, the file `configs/.claude-config-<N>-<email>.json`, and the `sequence.json` member at `<N>`. The plan reads all three. It plans `noop` when all three match, and otherwise `create` with `writes` naming each artifact that is missing; for the Keychain item, also rotated or malformed. A crash between writes leaves a partial entry, and `--resume` plans it again and writes only what is still missing. The dry run prints `slot <N>: create account-<N>-<email> (writes: keychain, config, member) fingerprint=<prefix>`. The JSON lists `source`, `writes`, `oauthAccount` and `member` for each such slot, `skippedDead` for each dead slot the undo leaves alone, and `deleteEnc` for each encrypted C-swap fallback it deletes. For an imported slot that is every `credentials/.creds-<N>-*.enc`, since `<N>` is that account's own C-swap number. For a `qlb-add` slot it is only `credentials/.creds-<N>-<email>.enc`, the file C-swap opens for that account (on a case-insensitive volume, also a case variant of that name). A fallback another account left at `<N>` stays.

| Refusal (exit 3) | Cause |
|---|---|
| `qlb-add-dead-active` | QLB's active Claude account is a dead `qlb-add` slot. |
| `qlb-add-email-missing` | A `qlb-add` slot has no email in its row or in its stored `oauthAccount`. |
| `qlb-add-identity-mismatch` | A `qlb-add` slot's stored `oauthAccount` names another account id or email. |
| `qlb-add-duplicate-account` | Two `qlb-add` slots name one C-swap account (same uuid, or same email and organization). |
| `qlb-add-config-conflict` | C-swap's config file for `<N>` names another account. |
| `sequence-member-conflict` | `sequence.json` holds another account at `<N>`, or holds this account (same uuid, or same email and organization) at another number. |

A real run checks for these refusals before it fences the lifecycle in `undoing` or stops the QLB agent, and a conflict refuses before any credential read or C-swap write. A conflict that appears while the undo runs refuses at the slot's next write, or at verification, and can leave a partial entry. The undo checks a `qlb-add` slot's config and member again just before its first write. An account C-swap adds at `<N>` with the same email takes every name the undo writes there; C-swap's own add takes no lock, so only this late check stands between them. Before it sets C-swap's `activeAccountNumber` to a `qlb-add` slot, the undo checks that slot's member once more while it holds C-swap's sequence lock, so C-swap never names another account as active. Either way, the refusal names the conflicting file (`conflictPath`) and the next step (`nextStep`): resolve that C-swap entry, then run `qlb undo cswap` again, or `qlb undo cswap --resume` once the lifecycle is in `undoing`. A dry run names `qlb undo cswap --dry-run`. When any live slot is a `qlb-add` slot, `sequence.json` must hold a `sequence` list of whole account numbers; otherwise the undo refuses with `C-swap sequence.json is malformed` before any write. The same refusal applies when `sequence.json` has no member at the active slot's number, unless the plan writes that member. A dry run makes every check a real run makes before its fence and refuses the same way, and `--record-drill` then records nothing.

Do not run any C-swap command (`cswap …`/`claude-swap …`) while `qlb undo cswap` runs; C-swap's add takes no lock. An account it adds at `<N>` with the same email after the last check can lose its `.creds-<N>-<email>.enc` fallback to the undo.

## `qlb retire native`

Phase-4 gate for moving a native harness credential store aside after QLB ownership has been proven in production.

```console
$ qlb retire native status --harness claude-code
harness:    claude-code
eligible:   no
state:      (none)
committed:  (none)
ok:         0 / 20
failed:     0
reasons:
  - no migration recorded for harness 'claude-code'
  - migration state is not QLB_OWNED
  - soak period not met: no migration commit timestamp (need 7 days)
  - only 0 of 20 clean (outcome=ok) decisions recorded for harness 'claude-code'
(exit 1)
```

`retire native execute` requires **all** eligibility gates to pass (state `QLB_OWNED`, 7-day soak, 20 clean decisions, live ping through the new path) **and** an explicit confirmation flag:

```console
$ qlb retire native execute --harness claude-code
REFUSED: qlb retire native execute requires --confirm-real-retirement.
This would retire a native Claude Code / Codex CLI credential store.
Run `qlb retire native status --harness <h>` (read-only) first.
(exit 2)
```

Flags: `--harness <claude-code|codex-cli>` (required), `[--confirm-real-retirement]` (execute only), `[--db <path>]`, `[--json]`.

## `qlb accounts`

Maintenance for the local account store. Currently one subcommand, `prune`, for removing a stale/orphaned account row — e.g. a duplicate account ID left behind after a native credential file was hand-edited, whose corresponding `accounts`/`snapshots` rows were never cleaned up.

```console
$ qlb accounts prune --account account-1699999999999 --confirm --json
{
  "ok": true,
  "accountId": "account-1699999999999",
  "removed": { "accounts": 1, "snapshots": 3, "overrides": 0, "pollClaims": 0, "leases": 0, "usageDiscrepancies": 0 }
}
```

Deletes **local account metadata only**: `accounts`, `snapshots`, `overrides`, `poll_claims`, the account's refresh `leases` row, and its provider-usage discrepancy records. Credentials are never removed, moved, or rewritten (Keychain items, native stores, `.pre-qlb` backups, sidecars, owner files). `decisions` / `errors` rows are left untouched (audit history, not live state).

**Refused (exit 2)** with a stable reason token:

- `protected:<STATE>` — the account is named by a trusted `MIRRORED`, `VALIDATED`, `QLB_OWNED`, or `RETIRED` journal row **including after a completed rollback**. Post-rollback prune of `VALIDATED` participants is deferred until a separately reviewed cycle-bound receipt protocol and current-grant rollback both exist.
- `untrusted:<reason>` — some journal row cannot be decoded (malformed JSON, empty/mismatched inventories, bad shape, unknown store/state/version, provider conflict, …).
- `recovery_pending` — `config('migrations.recovery_pending')` is set; destructive maintenance is refused until an explicit reviewed reconciliation clears it.
- `no_such_account` — the id does not exist.
- `not_confirmed` — `--confirm` was not passed.

Usage errors (unknown subcommand/flag, missing `--account`) exit **1**. Infrastructure errors (SQLite, I/O) exit **1** and print the original error `code`/`errcode`/message. Refusals name the store and never print a command that could delete or rewrite credentials.

```console
$ qlb accounts prune --account account-1 --confirm
REFUSED: protected:QLB_OWNED (store 'pi-pool')
(exit 2)
```

Flags: `--account <id>` (required), `--confirm` (required), `[--db <path>]`, `[--json]`.

## `qlb auto resume anthropic`

Clears the Anthropic automatic-switch breaker hold and records the resume so a
concurrent auto tick cannot restore the cleared hold. It is admitted only in a
lifecycle state that permits auto operations; a refusal exits `3` without
changing the stored suspension or resume marker.

With `--json`, a normal cleared hold reports
`{"provider":"anthropic","resumed":true,"suspendedUntil":"<ISO-8601>"}`;
when no hold was present it reports `resumed: false` and `suspendedUntil: null`.
If an older or hand-edited hold contains an invalid timestamp, the command
still clears it and reports `resumed: "cleared-invalid"` with
`suspendedUntil: null` instead of failing after the write.

Flags: `[--json]`.

## `qlb claude threshold`

Usage: `qlb claude threshold [--default|--weekly|<account-id|slot> <pct|--clear>]`.

Shows or sets the usage line at which `qlb auto` switches Claude accounts. Set it below the level at which Claude Code warns, so that QLB switches first. `qlb auto` reads the lines on every tick, so a change takes effect on the next tick.

```
$ qlb claude threshold --default 80
default  80
weekly   same as 5h
slot 1  <account-id>  5h 80  weekly 80  default
slot 2  <account-id>  5h 75  weekly 75  override
```

| Form | Sets |
|---|---|
| `qlb claude threshold` | Nothing. Prints the lines in effect. |
| `--default <pct>` | The line for every account without an override (`autoswitch.threshold`, default 90). |
| `--weekly <pct>` | The line for the 7d and other non-5h windows of every account (`autoswitch.weeklyThreshold`). Unset, these windows use the account's 5h line. |
| `<account-id\|slot> <pct>` | One account's 5h line (`claude_slots.threshold`). Its weekly line follows it unless `--weekly` is set. The account is matched by account id, then by slot number. |
| any target with `--clear` | Removes that value, so the line falls back as described above. |

`qlb import cswap` copies claude-swap's `weeklyThreshold` into `--weekly`. When it is set, `--default` and a per-account line move only the 5h line. The `weekly` row of the output shows this. The `--default` and `--weekly` values are shared with the Codex auto tick, which `qlb auto` does not run yet.

Reaching the line does not by itself switch. `qlb auto` also needs another account that qualifies. With the default `best` strategy, the rule depends on whether any other account is still under its own line:

- Some account is under its line. A peer qualifies only when its headroom under its own line exceeds the active account's by at least 10 points (`autoswitch.hysteresisPct`). Peers over their line are skipped. With a line of 80 and the active account at 81%, a peer at 75% does not qualify yet; a peer at 69% does. Leave room for that margin when you choose the line.
- Every measured account is over its line. The 10-point margin does not apply. A peer whose limiting window resets more than 5 minutes before the active account's qualifies when either reset is within 4 hours, or when both accounts have 3 points of headroom or less. Otherwise a peer qualifies when its headroom under 100% is at least twice the active account's. When no peer qualifies and the active account has 3 points of headroom or less, a peer with at least as much headroom whose limiting window resets more than 5 minutes earlier is used: with the active account at 97% resetting in 500 minutes and a peer at 96% resetting in 490 minutes, `qlb auto` switches to the peer. With a line of 80, the active account at 90% resetting in 60 minutes and a peer at 85% resetting in 10 minutes, `qlb auto` switches to the peer.

`<pct>` is a plain decimal from 50 to 99.9, for example `80` or `82.5`. The account lines print as `override` when the account has its own value and `default` otherwise.

The bare form opens the database read-only, is admitted in every phase, and refuses `no-store` when no database exists. A write uses the admission operation `claude-threshold`, admitted in the `cutting-over`, `cutover` and `retired` phases. A write checks every refusal on a read-only connection before it opens the database for writing, and checks admission again in the transaction that writes. It never migrates the database or changes its file mode. A successful write prints the new lines.

Exit codes:

- `0`: shown, or written.
- `1`: a write to a database written by a newer `qlb`. The message ends `upgrade qlb`. Nothing is written.
- `2`: bad usage, or a `<pct>` that is not a number from 50 to 99.9. Nothing is written.
- `3`: refused, with `qlb claude threshold: refused: <reason>`. The reason is `no-store` when the database does not exist, `schema-migration-required` when the database is not at the current schema (a `qlb` command that opens the store for writing, such as `qlb auto`, migrates it), a lifecycle refusal (`phase=<state>`, `undo-in-progress`, `cutover-begin-in-progress`), or `unknown Claude account <id>` for an account that is missing or archived. The database's contents and file mode are left unchanged, and no backup is made. SQLite may create its `-shm` and `-wal` files beside the database.

## `qlb claude journal resolve`

Usage: `qlb claude journal resolve --forward|--back`.

Resolves an unfinished Claude switch journal
(`~/.qlb/journal/switch-anthropic.json`) whose
owner process has died, on the operator's explicit request. Automatic
reconciliation only ever rolls a switch back. This command is the only way to
complete one forward.

- `--back` restores the outgoing account. It puts back the pre-switch
  `oauthAccount` in the Claude config, and restores the live credential only
  when the live item still holds exactly what the switch wrote. It records a
  `rolled-back` switch row.
- `--forward` completes the switch to the target account. It finishes the
  config step and commits the switch row. It needs the live credential to
  still match the target slot's credential.

Both directions take the switch lock, Claude Code's credential locks, the
journal owner lock and the config-path lock, in that order. Both then close
the journal, delete the staged rollback blob, and remove the journal file.

Admission operation: `claude-journal-resolve`, admitted in the `cutting-over`,
`cutover` and `retired` phases.

Exit codes:

- `0`: resolved. It prints `Claude journal resolved forward|back`, with the
  12-character fingerprint prefixes of the credentials involved. When cleanup
  partly failed, it adds the warning
  `completed with cleanup warnings: journal|staged|lock-timeout`. The switch
  itself is still resolved.
- `1`: an unexpected error, for example an unreadable store, or a config file
  that can't be parsed during `--back`. It prints
  `qlb claude journal resolve: failed`.
- `2`: bad usage (not exactly one of `--forward` or `--back`).
- `3`: refused, with `qlb claude journal resolve: refused: <reason>`. Nothing
  is changed. The reasons:

| Reason | Direction | Meaning |
|---|---|---|
| `phase=<state>`, `undo-in-progress` | both | The lifecycle phase does not admit the command. |
| `cutover-begin-in-progress` | both | A `qlb cutover begin` has not finished (its marker is still set). Run `qlb cutover abort`: it backs out a begin whose process has ended. It refuses while that process runs. It also refuses when it cannot prove that the process has ended, and then names the next step. |
| `cswap-process-alive`, `cswap-process-check-failed` | both | A C-swap process is running, or the process check failed (checked before and again under the locks). |
| `journal-absent`, `journal-malformed` | both | There is no journal, or it can't be read. |
| `journal-identity-invalid` | both | The journal names slots the slot inventory does not match. |
| `journal-finished` | both | The journal is already closed or committed. |
| `owner-alive` | both | The switch that wrote the journal is still running, or its owner lock is less than 5 minutes old; retry later. |
| `owner-liveness-unknown` | both | `ps` can show neither that the switch that wrote the journal still runs nor that it is gone (for example, `ps` exited 1 or wrote to stderr). The owner is gone only once signal 0 finds its pid gone, or `ps` cleanly shows that pid held by a process that started later than the journal records; retry then. A journal that records no start time for its owner clears only once its pid is gone. |
| `lock-timeout` | both | A lock wasn't acquired in time, or a held lock was lost. |
| `staged-unreadable` | back | The staged rollback copy of the outgoing credential is missing or can't be read. |
| `live-unreadable` | both | Claude Code's live credential can't be read. |
| `live-not-outgoing` | back | The live credential is neither the switch's written bytes, the staged copy, nor the outgoing account. |
| `credentials-not-written` | forward | The journal does not record that the target credential write finished (the target may already be live), so only `--back` applies. |
| `target-slot-removed` | forward | The target slot's stored login is gone. A warning names the fix: run `--back`, which does not read the target slot; once it resolves, log in to Claude Code as that account and run `qlb claude add --replace <account_id>`. A new login before `--back` resolves can leave a journal that refuses both directions. If `--back` refuses `live-not-outgoing`, the journal is stuck (see [Stuck journal](#stuck-journal)): don't log in again. |
| `target-unreadable` | forward | The target slot's credential can't be read for another reason, such as a locked Keychain, a denied or cancelled access prompt, or a timeout. |
| `target-lineage-missing` | forward | The live credential no longer matches the target slot's credential, for example because Claude Code renewed it. |
| `target-invalid` | forward | The target slot has no usable `oauthAccount`. |
| `config-invalid` | forward | The Claude config can't be read or parsed. |
| `config-moved` | forward | The Claude config changed since the switch recorded it. |

### Stuck journal

If Claude Code renews its token after the switch wrote the target credential
but before the journal was closed, both directions can refuse:

- `--back` refuses `live-not-outgoing`, because the live credential is now a
  renewed one;
- `--forward` refuses `target-lineage-missing`, because the live credential
  no longer matches the target slot's copy, `target-slot-removed` if the
  target slot's stored login is gone, or `credentials-not-written` if the
  switch died before recording that write.

While the journal stays in place:

- the doctor row `claude:switch-journal` shows FAIL;
- every Claude switch, manual or made by `qlb auto`, refuses
  `switch-journal-present`, so automatic switching is paused;
- Claude Code itself stays signed in to the target account.

There is a known double-renewal hazard in this state: QLB can renew a grant
that Claude Code also holds. So the owner should resolve the journal promptly.
Recovery is supervised by the owner. Don't delete or move the journal, the
staged blob or any credential by hand.

## `qlb claude add`

Usage: `qlb claude add [--replace <id>] [--alias <a>]`.

Stores Claude Code's live login as a QLB slot. Without `--replace` it adds a new account. With `--replace <id>` it replaces the stored login of account `<id>`, which is how you re-login a dead or expiring account: log in to Claude Code as that account, then run `qlb claude add --replace <id>`. You don't need to pause `qlb auto` first.

`qlb auto` can switch Claude Code to another account between your sign-in and the command. The switch saves the login it overwrites as an unclaimed stash, and `add --replace <id>` then refuses with `replace target belongs to a different identity` and writes nothing. When QLB can prove a stash belongs to `<id>`, by the same rules `qlb claude restore-unclaimed` uses, the refusal names the exact command:

```console
qlb claude add: refused: replace target belongs to a different identity
qlb claude add: qlb auto switched accounts after you signed in; your new login was saved. Restore it with: qlb claude restore-unclaimed <stash> <id>
```

When no stash is proven, it says `Claude Code is logged in as another account` and points at `qlb doctor`, whose `claude:unclaimed` row names any restore command. QLB never restores the stash itself. Every re-login instruction QLB prints (doctor rows, switch warnings, `qlb status`) ends with the same fallback: if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command.

Exit codes: `0` added, replaced or already current, `2` usage, `3` refused.

## `qlb claude restore-unclaimed`

Usage: `qlb claude restore-unclaimed <stash> <slot>`.

Writes an unclaimed Claude stash into slot `<slot>` and deletes the stash. It refuses, and changes nothing, unless the stash is tagged for no other account and one of these holds:

- the stash was issued from the slot's current login (its consumed lineage matches the slot);
- a switch tagged the stash with this account, it was saved after the account's last stored login, its refresh token is unused, and the slot is dead.

The second case is the `qlb auto` race in [`qlb claude add`](#qlb-claude-add): the stash holds the login you signed in with. Restore a dead slot's stash only while Claude Code is not logged in as that account, because QLB refreshes the restored token. A refusal for `unclaimed lineage mismatch` names [`qlb claude discard-unclaimed`](#qlb-claude-discard-unclaimed) for the same stash. Exit codes: `0` restored (a warning says when stash cleanup is pending), `2` usage, `3` refused or failed.

## `qlb claude discard-unclaimed`

Usage: `qlb claude discard-unclaimed <stash> <slot>`.

Deletes an unclaimed Claude stash (its Keychain item, its fallback file and its index row) only when QLB can prove it holds no login worth keeping. It takes the same switch and database locks as `qlb claude restore-unclaimed`. Every copy of the stash must pass one of these proofs:

| Proof | What QLB has recorded |
|---|---|
| sent | A `lineage_log` row leaves this refresh token for a different one with cause `post` or `stash-adopt`: QLB sent it and got a successor. A refresh that kept the same token proves nothing, and neither does a row written while the slot's Keychain item held another login: QLB marks that case with a `keychain-ahead` row, because the token it sent was the Keychain one, not the one the row names. Builds before this command never wrote that mark, so only rows from `lineage.keychainAheadMarksSince` on count: the first `lineage_log` id after the store was first opened by a build that marks. Without that `config` row, no row counts. |
| rejected | Anthropic rejected this refresh token for the slot: its `dead` re-login event, or its rejected refresh spend record. |
| held | The slot row and its Keychain item hold the same refresh token. |

It refuses, and deletes nothing, when:

- the stash was issued from the slot's current login, so it may be the live successor: use `qlb claude restore-unclaimed`;
- it is an unused login a switch tagged for the slot: `qlb claude restore-unclaimed` accepts it once the slot is dead;
- no proof holds. A newer `qlb claude add --replace` is not a proof: a new login does not revoke the old one;
- a copy cannot be read, belongs to another account, or the slot does not exist.

A refusal for lack of proof needs no follow-up: keeping the stash is safe. `qlb doctor` cannot see which proof holds, so its `claude:unclaimed` row never names this command for a particular stash; it lists old stashes it cannot place as kept, under `INFO`.

Before it deletes anything it appends a `stash-discard` row to `lineage_log` with the token's fingerprint, never the token. Doctor rows that clear on a later lineage change ignore that row. When `qlb claude restore-unclaimed` refuses with `unclaimed lineage mismatch`, it names this command for the same stash. If the index row outlives its body (a run stopped between the two deletes), a rerun removes the row. Exit codes: `0` discarded, `1` stopped part-way because another QLB process took over the switch lock after the `stash-discard` row was written (run the same command again), `2` usage, `3` refused or failed.

## `qlb setup`

Non-destructive harness wiring: prints copy-paste snippets only, never edits files outside this repo.

```console
$ qlb setup claude-code
QLB setup — Claude Code

NON-DESTRUCTIVE: copy these exports into the shell that launches Claude Code.
QLB never auto-edits Claude Code config.

1. Start the loopback proxy:  qlb proxy
   It binds 127.0.0.1:<ephemeral-port> and writes ~/.qlb/proxy.json
   (override with QLB_PROXY_INFO_PATH) mode 0600: { port, token, pid, startedAt }.

2. Point Claude Code at the proxy. [...]
export ANTHROPIC_BASE_URL="http://127.0.0.1:${PORT}"
export ANTHROPIC_AUTH_TOKEN="$TOKEN"
export ANTHROPIC_API_KEY="$TOKEN"
```

Harnesses: `pi` (additionally writes a sourceable `scripts/hooks/pi-advisory.sh` inside this repo and reports the path), `claude-code`, `codex-cli` (prints the `~/.codex/config.toml` `[model_providers.qlb]` block), `generic` (a `qlb resolve --json` + `jq` snippet for cron/CI/any shell runner). Flags: `[--json]` → `{ harness, instructions, snippetWritten? }`.

## `qlb codex gate`

The Codex CLI compatibility gate (G0–G4 from the design spec): verifies that Codex CLI requests actually work through the proxy against the real Codex backend with QLB-supplied credentials, and records a `GO` / `NO-GO` verdict. Makes a handful of real quota-consuming requests (reads `$CODEX_HOME/auth.json` when `CODEX_HOME` is set, else `~/.codex/auth.json`, read-only) — **never run casually**; automated tests never take this path.

Human output shape:

```console
$ qlb codex gate
verdict:  GO
version:  0.42.0
time:     2026-09-08T12:00:00.000Z
path:     path1
  G0  pass  captured request body shape (model, input/instructions, stream)
  G1  pass  3/3 exec pings through proxy
  G2  pass  tool round-trip
  G4  pass  streaming parity
```

(Fields per `CodexGateResult` in `src/codex-gate.ts`: `{ verdict, timestamp, codexVersion, steps: [{ step, passed, skipped?, detail }], path? }`. The exact step list depends on which path passes.) Exit `0` only on `GO`. Flags: `[--json] [--db <path>]`.

## `qlb proxy`

Start the loopback selection proxy (foreground process; `SIGINT`/`SIGTERM` stop it gracefully). Binds `127.0.0.1` on an OS-assigned port, writes `{ port, token, pid, startedAt }` mode-0600 to `~/.qlb/proxy.json`, and exits by itself after an idle timeout with zero in-flight requests (default 10 minutes, never mid-stream).

```console
$ qlb proxy
qlb-proxy listening on 127.0.0.1:52134 (token in /Users/you/.qlb/proxy.json, mode 0600)
```

```console
$ qlb proxy --json
{
  "port": 52134,
  "pid": 41234,
  "startedAt": 1788844900000,
  "infoPath": "/Users/you/.qlb/proxy.json"
}
```

Flags: `[--info-path <path>]`, `[--idle-ms <n>]` (positive integer; `--idle-ms 0` is invalid), `[--no-idle]` (do not arm the idle timer; used by the supervising wrapper), `[--port <n>]`, `[--started-by wrapper|cli]`, `[--db <path>]`, `[--json]`. A second `qlb proxy` on an already-bound `--port` exits 1 and does not rewrite `proxy.json` or mint a token. Security posture: loopback-only bind (refuses anything else), per-launch random 32-byte token minted only after listen in the same `proxy.json` write as `startedBy`/`pid`/`lstart`, constant-time token comparison, `Host` header allow-list, path allow-list (`/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses`, `/backend-api/codex/responses`, `/qlb/health`), local auth-failure rate limiting, and credentials injected only for providers whose migration journal says `QLB_OWNED` or `RETIRED`. Anthropic consume is not one of those injections: the proxy returns unavailable before reading a Claude Code credential. Pi's consume mode is a separate read-only Keychain path (see below).

`lstart` is the proxy's start identity. On macOS it is the `ps -o lstart=` text. On Linux it is the `proc:` identity from `/proc` (boot id, pid and time namespaces, start ticks), and the proxy publishes it only from Linux port stage `m2`; below `m2`, or when `/proc` cannot prove the proxy's own identity, it closes its listener and writes no `proxy.json`. The `harness/claude` wrapper and `harness/qlb-proxy-token` read it by the same rules (`harness/qlb_proc_identity.py`): the helper prints the token only for a proxy proven alive, and the wrapper stops a proxy or removes a lease only once its identity is proven dead.

## `qlb consume`

Code-only journal for Consume Option B. Does **not** enable a live proxy, PATH wrapper, or `settings.json` change by itself.

```console
$ qlb consume enable --provider anthropic
cswap-anthropic: CONSUMED
```

```console
$ qlb consume disable --provider anthropic
cswap-anthropic: NATIVE
```

`--provider` must be `anthropic`. Enable writes `consume-anthropic.json` `{state:"CONSUMED"}` (no tokens) beside the QLB database (`~/.qlb/` by default; `QLB_DB_PATH` / config `dbPath` move it, and Pi resolves it the same way — a per-invocation `--db`/`--db-path` flag is not visible to Pi), then upserts journal store `cswap-anthropic=CONSUMED`. Disable journals `NATIVE` and deletes the marker. On a [greenfield host](#greenfield-hosts) enable and disable print `qlb consume <enable|disable>: refused: greenfield-no-cswap` and exit `3` without writing either. Consume is a different store from `pi-pool`. With Gate 5 committed, `pi-pool` stays `QLB_OWNED` and `cswap-anthropic` stays `NATIVE`: Claude Code keeps its own switching path, and Pi keeps the owned pool. Do not enable consume on that host. `com.modus.claude-pool-refresh` stays disabled for the same reason; QLB's Pi loop is `com.modus.qlb-auto`, not that agent.

`qlb consume enable --provider anthropic` then exits `1` with empty stdout and this stderr line. It does not write the marker or the journal:

```text
qlb consume enable: DUAL_OWNERSHIP_REFUSED — Pi's Anthropic accounts are QLB-owned (pi-pool QLB_OWNED). Roll back with `qlb migrate rollback --provider anthropic` first.
```

The same refusal fires for pi-pool `MIRRORED`, `VALIDATED`, or `RETIRED`, or when a Pi owner file is present or unreadable (`pi-pool owner file present` when the journal has no owning state). The other direction matches: `qlb migrate stage|rehearse|commit|resume --provider anthropic` exits `1` with `qlb migrate <sub>: DUAL_OWNERSHIP_REFUSED — cswap consume is enabled for Anthropic.` while consume is enabled. `qlb migrate status` and `qlb migrate rollback` still run.

`decidePiMode` in `extensions/qlb-pi/consume.ts` is the Pi-side half of that guard. A valid Anthropic owner file (or `QLB_PI_REHEARSAL=1`) plus a consume journal of `NATIVE` is `owned`. The same ownership claim plus `CONSUMED`, or plus a journal Pi could not read, is `conflict`, as is a malformed owner file. Conflict replaces Anthropic with an error-only stub. It does not fall back to `anthropic-pool`. The stub tells you to run `qlb consume disable --provider anthropic` or `qlb migrate rollback --provider anthropic`, then restart Pi.

Pi chooses its Anthropic mode at startup, so restart running Pi sessions after a successful `enable` or `disable`. A Pi that starts while the marker and journal disagree (mid-change or after a crash) refuses Anthropic until you re-run `enable` or `disable`. The proxy still fails an Anthropic consume request as unavailable before reading a Claude Code credential, because routing has no credential-attributable provider quota for `cswap-active`. Pi does not use that gate. In consume mode Pi serves the active Claude Code Keychain item (`Claude Code-credentials`) with a read-only `find-generic-password`: it never refreshes or writes the token, it refuses an expired token, and after one HTTP 401 it re-reads the item once and retries only if the access fingerprint changed. A missing quota reading, or a stale, cached, imported, or otherwise non-authoritative one, is `unknown`; the request proceeds and the outcome log records `quota:"unknown"`. Pi refuses before that Keychain read only when a fresh provider reading (`provider-poll` or `provider-headers`, `authoritative`, at most five minutes old) stored for `cswap-active` or for the account named by the anthropic `active_login` row has `usedPct` of at least 100. Readings on other slots are ignored, so a stale fleet cannot block Pi. cswap remains the Claude account brain; QLB does not attribute the Keychain login to a sequence slot, so an `active_login` row is only as accurate as the last account QLB recorded.

## `qlb gate`

S30 credential boundary for Pi. `qlb-pi` calls it per request with `QLB_PI_TOKEN_CALL=1`. A shell that is not that Pi parent never receives a credential.

```text
usage: qlb gate anthropic|openai-codex|xai|kimi-coding|openrouter [--json] [--retry-after-401 sha256-at:…]
```

`--json` is accepted and is how Pi asks for the envelope. A refusal still prints no JSON. `--retry-after-401` takes one `sha256-at:` fingerprint (64 hex digits). `--no-refresh` is accepted only with `anthropic` (the usage line does not list it). It is the bounded smoke path: the gate does not refresh. Combining it with `--retry-after-401` prints `smoke-no-retry` on stderr and exits `1`. An access token with no expiry prints `smoke-token-expiry-unknown` and exits `1`; an expired one prints `smoke-token-expired` and exits `1`. Any other flag, or `--no-refresh` on another provider, is a usage error (exit `2`, the usage line on stderr).

The guard lives in `tokenCallAllowed` (`src/token-guard.ts`) and `piRpcCallAllowed` (`src/pi-rpc-guard.ts`). Both require `QLB_PI_TOKEN_CALL=1`. Either stdin or stdout being a TTY is a refusal. An interactive Pi parent is accepted only when Pi's package root can be located and `process.title` has replaced argv with exactly `pi` while the executable name is still Node (`ps comm` and `ps command` are `pi`, `ps ucomm` stays `node` on macOS). Pi RPC mode is a separate check. A `pi-rpc` title is accepted only when the kernel comm, the Node text executable, Pi's RPC environment, and an RPC entry inside the located package agree. An argv that was not overwritten is accepted only when it is Node running that package's `dist/rpc-entry.js` or `dist/bundle/rpc-entry.js`, with no Node option other than `--` before it and no code-injecting option after it. A title by itself is not enough. Any uncertainty refuses.

On Linux below port stage `m2`, `qlb gate` exits `3` with `qlb gate: refused: linux-port-dark` or `linux-m2-pending` before anything else runs. Lifecycle admission runs first otherwise. A phase that does not admit `gate` exits `3` with `qlb gate: refused: <code>` and empty stdout. After admission, an unauthorized parent exits `3` with stderr `token-call-refused` and empty stdout, before any credential read. Setting `QLB_PI_TOKEN_CALL=1` does not authorize a plain shell:

```console
$ QLB_PI_TOKEN_CALL=1 qlb gate anthropic --json --no-refresh
# stderr only; stdout is empty; exit 3
token-call-refused
```

`qlb-pi` maps that stderr line through the fixed cause list in `extensions/qlb-pi/active-access.ts`, so Pi shows `QLB unavailable for anthropic — run qlb doctor (token-call-refused)` instead of a raw parent-process dump. The cause list is data: `token-call-refused` is one of the codes safe to display. When a `ps` read of the parent passes its deadline, the gate exits `3` with stderr `token-call-ps-timeout` and empty stdout instead.

For a provider a v2 owner entry claims, other than OpenRouter, the gate also requires QLB's placeholder in Pi's `auth.json`. It refuses with exit `1` and one of these codes:

| Code | `auth.json` | Pi says |
| --- | --- | --- |
| `auth-json-missing` | is missing | run `qlb pi repair <provider>` |
| `placeholder-missing` | has no entry for the provider | run `qlb pi repair <provider>` |
| `placeholder-replaced` | has another entry for the provider, such as a login | run `qlb pi repair <provider>` |
| `auth-json-malformed` | cannot be read as a JSON object, or its path cannot be resolved | run `qlb doctor` |
| `auth-json-in-backup-dir` | lacks the placeholder and leads into the directory where QLB keeps the copies `qlb pi repair` makes | run `qlb doctor` |
| `auth-json-number-inexact` | lacks the placeholder and holds a number that a rewrite would change | run `qlb doctor` |
| `migration-unfinished` | lacks the placeholder while a migration or rollback of the provider is part way | run `qlb doctor` |

`qlb doctor` and `qlb pi repair` name the same code.

For `anthropic`, when the live login needs a refresh and the active slot's stored login is gone, the gate exits `1` with `active-slot-removed`. Pi shows `QLB unavailable for anthropic — run qlb doctor (active-slot-removed)`, and the doctor row `claude:login-expiry` names the slot and the fix: log in to Claude Code as that account and run `qlb claude add --replace <id>`. A slot that cannot be read for any other reason still exits `1` with `refresh-deferred-unexpected`.

A v1 owner claim has no placeholder; Pi keeps its own login. When that login is missing the gate refuses with `shadow-login-missing`: run `pi --no-extensions`, then `/login`.

A successful call prints one JSON object on the secret channel and nothing else. The object is `{ token, accountId, source }` plus `chatgptAccountId` and `expiresAt` only when the provider supplied them. Do not log it.

## `qlb release install`

Publishes one immutable build under `~/.qlb/app/<sha>` and atomically points the relative symlink `~/.qlb/app/current` at that directory. `qlb auto install-agent` and `qlb pi deploy` both read `current`.

```console
$ node dist/cli.js release install
installed <sha> at ~/.qlb/app/<sha>
```

`qlb release install` is the same command once `qlb` is on `PATH`. With a clean source tree the SHA is `git rev-parse HEAD`. A dirty tree exits `1` with `qlb release: source tree is dirty`. When git cannot name `HEAD`, pass `--sha <sha>` or the command exits `1` with `qlb release: cannot determine release SHA; pass --sha <sha>`. Usage errors (`qlb release: expected install [--sha <sha>]`) exit `2`. An integrity failure (`ReleaseIntegrityError`: incomplete tree, digest mismatch, unexpected symlink, and the same class of refusal) exits `3` with `qlb release: <message>`.

The command copies the compiled tree, checks the build stamp, writes a manifest of `{ sha, digest }`, and only then swaps `current`. A running `qlb-auto` keeps the build it started with, so the command ends by printing how to restart it. On Linux, in every phase, that is the short form of "Install a build later" in [LINUX-PORT-RUNBOOK.md](LINUX-PORT-RUNBOOK.md): `systemctl --user stop qlb-auto`, wait until `systemctl --user show -p MainPID --value qlb-auto` prints `0`, the install, `systemctl --user start qlb-auto`, `qlb auto ready` naming a new pid, then `qlb doctor` showing `auto:agent` PASS. On macOS it is the short form of "Install a build" in [CODEX-GO-LIVE-RUNBOOK.md](CODEX-GO-LIVE-RUNBOOK.md) for the lifecycle phase it reads (read-only). In a phase whose admission table runs `qlb-auto` (`cutover`, `retired`), that is: stop the agent with `launchctl kill SIGTERM` and wait until `launchctl print` shows no pid, `launchctl bootout`, the install, wait until `launchctl print` fails, `launchctl bootstrap`, `qlb auto ready`, `qlb codex stage report` naming the installed build, then `qlb doctor` showing `auto:agent` PASS. In any other phase no agent ticks, so it prints only the stage report and `qlb doctor` checks. When it cannot read the phase, it prints both, labeled. Until a running agent is reloaded, `qlb doctor` reports `auto:agent` `FAIL` `stale-build`. On POSIX systems, a fresh release installs `dist/cli.js` with mode `0755`, so a `qlb` symlink to `~/.qlb/app/current/dist/cli.js` can run it directly. Reusing an existing SHA directory requires a manifest matching the bytes just built and preserves the existing CLI permissions.

After `current` points at the new release, the command runs `qlb backups prune` and prints `pruned <n> old database backups (<size>) from <dir>` when it removed any. A prune that refuses or fails is reported on stderr as `qlb release: installed, but backups were not pruned: <reason>`, and the install still exits `0`. A failed install never prunes.

## `qlb backups prune`

```bash
qlb backups prune [--dry-run] [--json]
```

Deletes old copies of `qlb.db` from `~/.qlb/backups`. Only two kinds are ever pruned, each with its `-wal`, `-shm` and `-journal` files:

| Kind | Files | Written by |
|---|---|---|
| `db-release` | `db-<ms>.sqlite` | `qlb release install`, before it installs |
| `db-migrate` | `db-<ms>-<pid>.sqlite` | a store schema migration and a Codex account rekey |

For each kind it keeps the newest 10, anything modified in the last 30 days, any snapshot whose name appears in any value in `qlb.db` (such as `codex.rekey.backupPath`), and, while a cutover lifecycle row is open, the newest snapshot taken before that row began. Before it deletes a snapshot, it checks that the live `qlb.db` still holds that snapshot's history: the last `lineage_log` and `health_log` rows in the snapshot must be in `qlb.db` unchanged. QLB only appends to those tables, so after `qlb.db` was lost and created again, emptied, or replaced by an older copy, the check fails and the snapshot is kept (`not-in-live-db`). A snapshot with no such rows, or one it cannot read, is kept for the same reason. It opens each snapshot read-only and immutable, so the check writes nothing. It deletes the rest. Leftover `-wal` or `-shm` files whose snapshot is gone never count toward the newest 10 or stand in for the lifecycle baseline; they are deleted once they are 30 days old.

Everything else in the directory is left alone, because it can be the only copy of a login or something an undo needs: `pi-auth/`, `pi-replaced/`, `cswap-plist/`, `qlb-plist/`, `cswap-import-*` journals and their lock, `cswap-retired-*.tar.gz`, and any name it does not recognise. It never follows a symlink and deletes only regular files. Just before it deletes a snapshot it checks that every file is still the one it planned to delete; a file that changed is skipped and reported.

`--dry-run` deletes nothing and prints `would delete …` for exactly the files a real run would delete. `--json` prints `{ ok, dryRun, dir, pruned, kept, excluded, failed }`. Exit `0` when done, `1` when a file could not be deleted, `2` for a usage error (`usage: qlb backups prune [--dry-run] [--json]`), and `3` when it refuses and deletes nothing: `backups-dir-not-directory` (the path is a symlink or a file) or `references-unknown` (`qlb.db` is missing or cannot be read, so a snapshot might be its only copy).

## `qlb pi deploy`

Copies `qlb-pi` from the release selected by `~/.qlb/app/current` onto the Pi agent directory, so doctor can see one installed tree.

```text
qlb pi deploy [--dry-run] [--json]
```

`qlb release install` has to have succeeded first. The source is `~/.qlb/app/<sha>/extensions/qlb-pi` plus that release's `src/redact.ts` and `src/pi-owner-document.ts`. The target is `~/.pi/agent/extensions/qlb-pi`, with the two shared files beside the resolved extensions directory. Deploy replaces the whole directory from a staging dir outside `extensions/` (so a half-published tree is restored), records `pi.deployedAt` (epoch seconds) and `pi.extensionHash`, and is what makes `pi:extension` and `pi:extension-drift` pass when the installed bytes match the current release and, for `pi:extension`, this repo.

```console
$ qlb pi deploy
deployed <hash> from ~/.qlb/app/<sha>/extensions/qlb-pi to ~/.pi/agent/extensions/qlb-pi
```

`--dry-run` prints `would deploy …` and writes nothing. `--json` prints `{ "source", "target", "hash", "dryRun" }` and does not include the timestamp. A repeated or unknown flag exits `2` with `qlb pi deploy: expected [--dry-run] [--json]`. A missing `current` release exits `1` with `qlb pi deploy: current release is missing or invalid under ~/.qlb/app; run qlb release install first`. Publishing across volumes exits `1`. The thrown text is `qlb pi deploy: the Pi extensions folder and ~/.pi/agent are on different volumes; this layout is not supported`, and the command wrapper prefixes `qlb pi deploy:` again.

Before the first installed file moves, deploy sets `pi.deployPending`; the transaction that records `pi.deployedAt` and `pi.extensionHash` clears it. If a deploy fails or is killed after that point, `pi:stale-sessions` reports `unknown: the last qlb pi deploy did not record; run qlb pi deploy again` and `qlb cutover commit` refuses with `pi-stale-sessions-unknown` until a deploy records. If a deploy changes that record while `pi:stale-sessions` lists Pi processes, the check reports `unknown: a qlb pi deploy changed the deployment record during the check; run it again`. Each database keeps its own deployment record, but every database deploys into the same Pi install, so the check and `qlb cutover commit` also hash the installed qlb-pi before and after they list Pi processes. A PASS stands only if both hashes equal that database's `pi.extensionHash` (or nothing is installed and the database recorded no deploy). Otherwise the check reports `unknown: the installed qlb-pi is not the deployment this database recorded; run qlb pi deploy again` and the commit refuses with `pi-stale-sessions-unknown`. One deploy runs at a time for each Pi install, whatever database it records to: a second one waits a few seconds for `.qlb-pi-deploy.lock` in the resolved Pi agent directory, the folder that receives `src/` (normally `~/.pi/agent/.qlb-pi-deploy.lock`), then exits `1` with `another qlb pi deploy holds <path>; if none is running, remove that directory and deploy again`. A lock left by a deploy that died is taken over after one second.

## `qlb pi repair`

Puts QLB's placeholder back into Pi's `auth.json` for one provider QLB owns. Use it when Pi or `qlb doctor` reports `auth-json-missing`, `placeholder-missing` or `placeholder-replaced`.

On Linux, `qlb pi repair`, `qlb pi migrate` and `qlb pi rollback` print `qlb pi <command>: refused: linux-port-dark` (port stage `dark`) or `refused: linux-m2-pending` (port stage `m1`) to stderr and exit `3` before they read `auth.json`, take a lock or open a store.

```text
qlb pi repair anthropic|openai-codex|xai|kimi-coding [--json]
```

```console
$ qlb pi repair xai
xai: placeholder restored (placeholder-replaced)
The auth.json it changed is kept whole, logins included, at ~/.qlb/backups/pi-replaced/xai.<digest>.json; delete that file when you no longer need it.
```

The command works under Pi's auth lock. It resolves `auth.json` once, locks that file, and reads and replaces only that file. If the path cannot be resolved, or leads into the directory where it keeps copies, it locks and writes nothing. Otherwise, if the name leads elsewhere after the lock is taken, or the bytes are no longer the ones it read, it refuses with `auth-json-changed`. It changes only that provider's entry, reads no Keychain item and starts no login. Before it replaces an entry it copies the whole `auth.json`, byte for byte, to a mode-0600 file, reads the copy back, and syncs the file and its directories to disk. The copy can hold live logins, those of other providers included. Nothing reads it later.

The command parses `auth.json` and writes it back with two-space indentation, as Pi itself does for every login, refresh and logout. Formatting can change, of two entries with one name only the last remains, and bytes that are not UTF-8 are replaced. A number that JavaScript cannot keep, such as `1e999` or `9007199254740993`, stops the repair instead. A second run changes nothing. `--json` prints `{ "ok", "provider", "state", "fault", "keptAt" }` with `state` `repaired` or `present`, or `{ "ok": false, "provider", "code", "message" }` for a refusal in the table below, with `keptAt` when a copy was already kept.

A later `qlb migrate rollback` or `qlb pi rollback` restores what it would have restored without the overwrite. The exception: if `qlb native-resync` copied the replacing login into QLB's Keychain item before the repair, a later rollback may restore the login from commit time, or the replacing login's own lineage if QLB has refreshed it since. The replacing login stays in the kept file.

Exit `0` repaired or already present, `2` usage, `3` refused with nothing written. A lock that another run takes over, and `auth-json-changed`, exit `3` before the first write and `1` after a copy was kept. A copy or a new `auth.json` that cannot be synced to disk, for any reason, exits `1` with `auth.json` unchanged. A temporary file that cannot be removed exits `1` and is named. Every failure after a copy was kept names the copy. Refusals:

| Code | Meaning |
| --- | --- |
| `owner-entry-missing` | QLB does not own the provider in Pi. |
| `owner-file-malformed` | A Pi owner file exists but cannot be read or is not valid. Restore a valid one. |
| `owner-file-legacy-v1` | A v1 owner claim has no placeholder. For `shadow-login-missing`, run `pi --no-extensions`, then `/login`. |
| `auth-json-malformed` | Restore a valid `auth.json` at a path that can be resolved, then run the command again. |
| `migration-unfinished` | A migration or rollback of the provider is part way. Finish it first. |
| `auth-json-in-backup-dir` | `auth.json` leads to a file in `~/.qlb/backups/pi-replaced/`, or that directory cannot be read to rule it out. A repair could overwrite the copy it makes. Move the file out of that directory, point `auth.json` at it, then run the command again. |
| `auth-json-number-inexact` | A rewrite would change a number in `auth.json`. Correct that number, then run the command again. |
| `auth-json-changed` | `auth.json` moved, or a writer that ignores the lock changed it, during the repair. It was not written. Run the command again. `qlb pi migrate` and `qlb pi rollback` give the same code, exit `3`, when they read `auth.json` back through its links before they record the migration state or delete the Keychain item, and Pi would read something other than what they wrote. They keep the Keychain item and the migration state. Point `auth.json` directly at the real file, then run `qlb pi rollback <provider>`. |
| `auth-json-symlink-chain` | `auth.json` is a link to another link. Pi locks only the first link and the final file, so another run could change the link in between. Point `auth.json` directly at the real file, then run the command again. `qlb pi migrate` and `qlb pi rollback` refuse such a chain the same way, also before any write. |
| `pi-auth-locked` | Pi or another QLB run holds the auth lock. Try again. |

A lifecycle phase that does not admit `qlb gate` does not admit this command. That refusal comes before the command runs, so it is text on stderr even with `--json`.

### Finishing a migration

For `migration-unfinished`:

1. Run `qlb migrate resume --provider <provider> --confirm-real-cutover`. If it finishes, stop.
2. If it refuses with `owner-file-orphan` for `openai-codex` or `anthropic`, do what that refusal says and stop.
3. If it refuses because the entry changed or is invalid, or with `owned-by-pi-migrate` or `owner-file-orphan`, remove the provider's entry: start `pi --no-extensions` and run `/logout`. Copy the entry first if you want to keep it.
4. After `owned-by-pi-migrate` or `owner-file-orphan`, run `qlb pi rollback <provider>`. Otherwise run `qlb migrate rollback --provider <provider> --confirm-real-cutover`.

Step 3 comes first because a rollback that finds a login in the entry keeps that login instead of handing back the migrated one.

## `qlb pi signals`

Prints the Pi cutover signals QLB keeps in its own store: when `qlb gate` last served each Pi provider, and how many `health_log` rows `qlb doctor` wrote. [PI-PROVIDERS-CUTOVER-RUNBOOK.md](PI-PROVIDERS-CUTOVER-RUNBOOK.md) uses it for the smoke check and the L4 observation day.

```text
qlb pi signals [--provider anthropic|openai-codex|xai|kimi-coding|openrouter] [--since <epoch-ms|ISO time with zone>] [--json]
```

```console
$ qlb pi signals --provider xai --since 1764899999999
database: /home/you/.qlb/qlb.db
since: 2025-12-05T01:59:59.999Z (1764899999999)
xai: served 2025-12-05T02:00:00.000Z (1764900000000), after --since: yes, fingerprint: present
health_log after --since: 3 (PASS 1, WARN 1, FAIL 1, other 0)
```

The command reads the database every `qlb` command resolves: `--db-path`, then `QLB_DB_PATH`, then `dbPath` in the config file, then `~/.qlb/qlb.db`. It opens that file read-only, so it never creates, migrates or chmods it and never changes its journal mode. For a store in WAL mode, SQLite may create `qlb.db-shm` and an empty `qlb.db-wal` beside it, as any reader does. It is not lifecycle-admitted, because admission opens a writable store. Like other `qlb` commands, it loads the plugins in the plugins folder first, and their top-level code runs outside these guarantees.

For each provider it reads `pi.<provider>.lastServedAt`, which `qlb gate` records with every credential it serves. `servedAfterSince` is `true` only when that time is strictly later than `--since`, as the runbook's earlier `> T1` query was. It is `false` when the provider was never served or was served at or before `--since`. It is `null` when `--since` is missing or the stored value is not a millisecond timestamp, so a `jq -e '… == true'` check fails on it. `fingerprint` is only `present` or `absent`; the command never reads or prints the fingerprint, and it prints no stored value it did not parse as a timestamp. `healthLog` counts the rows with `ts` later than `--since`, or every row without it, split by `overall`.

`--since` takes milliseconds since the epoch, as `node -p 'Date.now()'` prints, or an ISO time that names its zone, such as `2026-12-05T10:00:00Z`. A date that does not exist, such as `2026-02-30`, and a time after the last date JavaScript can print are usage errors; a stored time after that date counts as malformed. `--json` prints `{ "dbPath", "since", "providers": [{ "provider", "lastServedAt", "lastServedAtValid", "servedAfterSince", "fingerprint" }], "healthLog": { "count", "PASS", "WARN", "FAIL", "other" } }`.

Exit `0` printed, `2` usage, `3` refused with nothing read: `no-store`, `store-unreadable`, `schema-newer` or `schema-migration-required`.

## `/qlb` (Pi in-session command)

When `qlb-pi` is active (see [README · qlb-pi footer](../README.md#qlb-pi-footer)), Pi registers an in-session `/qlb` command (`extensions/qlb-pi/index.ts`, `pi.registerCommand('qlb', ...)`):

| Command | Effect |
|---|---|
| `/qlb` (no args), or `/qlb status` | Runs `qlb status --json` and shows the result via a Pi notification. |
| `/qlb migrate` | Runs `qlb migrate status --json` and shows the result the same way. |
| `/qlb expand` (alias `/qlb details`) | Toggles the footer's expanded detail panel — the same panel opened by the `ctrl+alt+q` shortcut. |

All three are read-only from the extension's side (they only shell out to `qlb status`/`qlb migrate status`, or toggle a UI panel) and fail open: a failed `qlb` invocation is reported via a notification rather than crashing the session.

## Not yet wired (honest gaps)

- **Organic Codex/xAI gauges.** Codex's supported usage endpoint is called only by `qlb refresh --provider openai-codex --allow-probe`; xAI's CLI probe is a quota-consuming 1-token completion. Otherwise those readings still come from organic traffic (proxy header parsing).
