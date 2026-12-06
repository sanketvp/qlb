# Claude switching

Claude Code switching and Pi's Anthropic pool are separate owners. After Gates 5, 6, and 7, both are live and each keeps its own journal.

## Re-login while qlb auto runs

To re-login an account, log in to Claude Code as that account, then run `qlb claude add --replace <account_id>`. You don't need to pause `qlb auto`. If a `qlb auto` tick switches Claude Code to another account in between, the switch saves the login it overwrites as an unclaimed stash tagged with your account, and `add --replace` refuses without writing anything. When QLB can prove the stash is yours (the slot is dead and the stash holds an unused login saved after the account's last stored login), the refusal names `qlb claude restore-unclaimed <stash> <account_id>`; run it. Otherwise run `qlb doctor`: its `claude:unclaimed` row names any restore command. Every re-login instruction QLB prints ends with this fallback. See [`qlb claude add`](CLI.md#qlb-claude-add).

## Two journals

| Store | Verified state | Who it serves |
| --- | --- | --- |
| `pi-pool` | `QLB_OWNED` (`ownerFile: "present"`, `detail.anthropicPoolExtension: "disabled"`, `piAtNextLaunch: "QLB works"`) | Pi, through `qlb-pi` and `qlb gate anthropic` |
| `cswap-anthropic` | `NATIVE` | Claude Code switching. Consume is not enabled. |

`qlb auto` under LaunchAgent `com.modus.qlb-auto` is the automatic Claude switcher for both Claude Code and Pi. When a tick decides to switch, it runs the same switch as `qlb switch anthropic` (`switchClaude` in `src/cc-switch.ts`). That switch replaces Claude Code's live login and sets QLB's active Anthropic login. `qlb gate anthropic` serves Pi the live login of that active account, so one switch moves Claude Code and Pi together. `com.modus.claude-pool-refresh` stays disabled so a second scheduler does not refresh or rotate the same logins.

`qlb switch anthropic <account_id> [--trigger manual] [--republish] [--json]` is the manual form of that switch. It does not write `pi-pool` and it does not require `cswap-anthropic=CONSUMED`.

Before it replaces the live login, the switch decides by recorded lineage whether the outgoing account's slot keeps its Keychain copy or takes the live login. When the slot's Keychain copy differs from its recorded login, the live login is that recorded login, and the lineage log records no order between the two (or both orders), the switch exits `3` with `qlb switch anthropic: refused: outgoing-lineage-unknown`. It changes neither the live login nor the slot and sends no refresh for the outgoing account. An expiring target slot may already have been refreshed before the refusal; it keeps that newer login. The switch warns with the remedy: use Claude Code once as that account so it renews its login, logging in again if it asks, then switch again or run `qlb claude add --replace <account_id>`. QLB's own refresh of that account defers in this state for the same reason, so it never sends or restores either login. Until a switch away succeeds or the slot changes, `qlb doctor` names the account in its `claude:outgoing-lineage` row with the same remedy.

The switch writes the live login into the outgoing slot only when it has evidence the login is that account's. The evidence is a profile that names the account, the same refresh token as the slot, or a lineage record that the live login is the slot's recorded login or its recorded successor. A failed profile lookup is unknown, not a match, and so is a profile that names another account without its email and organization. When the outgoing slot differs from the live login and none of that evidence exists, the switch exits `3` with `qlb switch anthropic: refused: outgoing-identity-unknown`. It changes neither the live login nor the outgoing slot, stashes nothing and never sends the live login's refresh token. It warns with the remedy: wait until the Claude profile lookup works, then switch again, or log in to Claude Code as that account and run `qlb claude add --replace <account_id>`. A new Claude Code login does not help while the profile lookup still fails, because the switch refuses it the same way. Until a switch away succeeds, a refresh records lineage or the slot changes, `qlb doctor` names the account in its `claude:outgoing-identity` row with the same remedy.

When the target account's login expires within ten minutes, the switch refreshes it first. If Anthropic answers `invalid_grant`, the switch exits `3` with `freshen-dead` and marks the account dead. QLB never sends that refresh token again: a later switch to it exits `3` with `target-dead`, `qlb auto` stops choosing it, and `qlb doctor` fails `claude:slots` until the account is logged in again and stored with `qlb claude add --replace <account_id>`. When QLB cannot store the dead mark, it keeps the token held as rejected, `claude:refresh-hold` names the account, and the next refresh of that account stores the mark without sending the token. A crash that left the slot's Keychain item ahead of its row also blocks the mark: the token stays held, `qlb auto` stops choosing the account, and `qlb doctor` names it under `claude:keychain-ahead` (`FAIL` once Anthropic rejected the token) until it is logged in again and stored with `qlb claude add --replace <account_id>`.

A switch to an account whose stored login date (`refreshTokenExpiresAt`) has passed exits `3` with `target-login-expired` if no refresh for that account succeeded after the date. It sends no refresh and warns on stderr: `qlb switch anthropic: warning: Claude slot <id>: its stored login expired <date> with no refresh after it; log in to Claude Code as that account, then qlb claude add --replace <id>; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command`. No flag overrides this refusal; storing a new login lifts it. `qlb auto` skips such accounts too (see `qlb auto` in [CLI.md](CLI.md)). A date within seven days still switches.

When the target slot's stored login is gone, the reason is `target-slot-removed` and the live login is left unchanged. The switch warns on stderr with the fix: log in to Claude Code as that account and run `qlb claude add --replace <account_id>`. When the slot cannot be read for any other reason, such as a locked Keychain, a denied or cancelled access prompt, or a timeout, the reason is `target-unreadable`. The outcome depends on which read fails:

| Target slot read | `target-slot-removed` | `target-unreadable` |
| --- | --- | --- |
| At the start of every switch, and again inside the transaction before anything is staged | `failed`, exit `1` | `failed`, exit `1` |
| Under the locks, in a switch to the account that is already active, with or without `--republish` | `failed`, exit `1` | `refused`, exit `3` |
| `qlb claude journal resolve --forward` | `refused`, exit `3` | `refused`, exit `3` |

These are the switch outcome and the exit code of `qlb switch anthropic`; `qlb auto` records the same outcome but its own tick still exits `0`. `qlb report cutover` AC19 counts a `failed` or `rolled-back` switch unless it was injected or was a republish (`--republish`, or a switch to the active account that QLB turned into one). It never counts a `refused` switch. A `--republish` whose slot was removed while it waited for the locks fails before it writes anything, so it never re-creates the slot from the live login. For a removed slot, the journal resolve warning says to run `qlb claude journal resolve --back` first and to add the account again only once that resolves.

## Why consume stays off

`qlb consume enable --provider anthropic` is the command that would journal `cswap-anthropic=CONSUMED` and point Pi at the active Claude Code Keychain item. `src/app.ts` refuses that command while Pi already owns Anthropic. With `pi-pool` at `QLB_OWNED` the refusal is exit `1`, empty stdout, and:

```text
qlb consume enable: DUAL_OWNERSHIP_REFUSED — Pi's Anthropic accounts are QLB-owned (pi-pool QLB_OWNED). Roll back with `qlb migrate rollback --provider anthropic` first.
```

The same code refuses `MIRRORED`, `VALIDATED`, and `RETIRED`, and an owner file that is present or unreadable. Leaving `cswap-anthropic` at `NATIVE` is the steady state, not a half-finished migrate. The forward migrate commands (`stage`, `rehearse`, `commit`, `resume`) are the mirror image: they exit `1` with `DUAL_OWNERSHIP_REFUSED` if consume is enabled. `qlb migrate status` and `qlb migrate rollback` still run.

Pi enforces the same split at load. `decidePiMode` in `extensions/qlb-pi/consume.ts` returns `owned` when the Anthropic owner file is valid and the consume journal is `NATIVE`. That is the Gate 5/6/7 mode: Pi registers the QLB Anthropic source and keeps calling `qlb gate`. If an owner file (or `QLB_PI_REHEARSAL=1`) is ever combined with `CONSUMED`, or with a journal Pi cannot read, `decidePiMode` returns `conflict`. A malformed owner file is `conflict` too. Conflict registers an error-only Anthropic stub. It does not fall back to `anthropic-pool`, and it does not read the Claude Code Keychain item. The stub's text says to run `qlb consume disable --provider anthropic` or `qlb migrate rollback --provider anthropic`, then restart Pi.

Do not clear `DUAL_OWNERSHIP_REFUSED` by deleting `pi-pool` rows or by enabling consume "just for Claude Code." Claude Code switching already has its `NATIVE` journal. Pi already has `QLB_OWNED`.

## Provenance

QLB's Claude switching implementation ports selected behavior from
[claude-swap v0.28.0](https://github.com/realiti4/claude-swap). The vendored
oracle at `test/oracle/claude-swap-v0.28.0/` is the pinned reference for that
port.

The ports preserve the behavior identified in the module mapping table in
spec §3.1, including Claude lock coordination, OAuth handling, line
calculation, polling policy, and atomic file publication.

QLB deliberately differs where the specification says it must: its
transaction and credential-safety boundaries are defined in §§4.1–4.2, its
auto policy integration is defined in §4.3, and its lifecycle, admission, and
migration behavior is defined in §§4.7.3 and 4.15. Those requirements take
precedence over upstream behavior; this page does not restate them.

See `NOTICE` for the included upstream license text and
`docs/templates/ported-module-header.txt` for the per-module attribution
format.
