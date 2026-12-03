# AGENTS.md — QLB

Guide for coding agents working in this repo. Start with `README.md` (what QLB is and how it is run), `docs/ARCHITECTURE.md` (the pipeline and credential ownership) and `docs/CREDENTIAL-SAFETY.md` (the rules credential code must keep). `CONTRIBUTING.md` holds the development setup.
Check every proposed change against `STRATEGY.md`, QLB's product vision and strategy.

## Build and test

- Node.js 22 or newer. `npm ci`, then:
  - `npm run build`: cleans the registry output, compiles `src/` to `dist/`, verifies discovered doctor checks against `test/wiring/checks.d` on macOS and Linux, then writes the build stamp. Keep that manifest in sync when adding, renaming, or removing a doctor check; a non-empty file contains its accepted dynamic-result prefix. Windows skips this check because NTFS cannot store its colon-named entries.
  - `npm run typecheck:pi`: typechecks this package, then `extensions/qlb-pi` against the installed Pi.
  - `npm test`: rebuilds, deletes `dist-test/test`, compiles `tsconfig.test.json` to `dist-test/`, and runs every `dist-test/test/*.test.js` with `QLB_TEST_MODE=1` and a temporary `QLB_HOME`.
  - `npm run build:helper`: builds the signed macOS Keychain helper in `native/keychain-helper/` (needed for `release install`, not for tests; requires exact owner approval).
- One file: `export QLB_TEST_MODE=1 QLB_HOME="$(mktemp -d)"; unset CODEX_HOME`, `npm run build && node scripts/clean-registry-output.cjs dist-test/src && rm -rf dist-test/test && npx tsc -p tsconfig.test.json`, then `node --test dist-test/test/<name>.test.js`.
- `QLB_TEST_MODE=1` swaps in the in-process credential backend (`src/credential-backends.ts`) and points `qlbHomeDir()` (`src/home.ts`) at `QLB_HOME`. Tests must never touch the live `~/.qlb`, `~/.pi/agent` or the Keychain.
- Every code file under `test/` starts with `import '../test-support/runtime-guard';`, which refuses to run without `QLB_TEST_MODE=1` and a temporary `QLB_HOME`, pins `HOME` below that directory and drops inherited `QLB_*` and provider-home variables. Node runs every code file under a `test` folder as a test, so helpers and code fixtures live in `test-support/`, and no file there may use a test name (`test.js`, `test-*`, `*.test.*`, `*-test.*`, `*_test.*`). `test/test-runtime.test.ts` checks the import in every file Node would run, with no exemption. As a backstop, `qlbHomeDir()` and the Keychain client refuse real state in any test process. Only `test/keychain-real.test.ts`, run alone with `QLB_REAL_KEYCHAIN_TESTS=1` and no `QLB_TEST_MODE`, is exempt; it touches the real Keychain, so it needs owner approval.
- CI (`.github/workflows/ci.yml`) runs one leg per pinned Pi (`PI_VERSION` 1.4.0 and 1.6.1) and requires `skipped 0` for `dist-test/test/qlb-pi-*.test.js` and `dist-test/test/keychain-client.test.js`. Keep those files runnable on both. A test that cannot run on an older Pi is listed in that leg's `exclude_tests` by file name, never skipped; `test/qlb-pi-continuation-real.test.ts` needs Pi >= 1.6 and is excluded on 1.4.0.
- Known local-only failures: in a git worktree (where `.git` is a file), the two T-SCEN head checks in `test/accounts-prune.test.ts` fail. The Python oracle tests need Python 3.12+, which they find through `uv` under your real `HOME`.
- Lean models live in `proofs/`; check them with `scripts/check-lean-model.sh`.

## Module map

- `src/cli.ts` → `src/app.ts`: argument parsing and the older commands. `src/registry.ts` discovers the newer commands in `src/commands/` and the doctor checks in `src/checks/` (the build clears their `dist/` output first, so a removed module never lingers); keep those doctor checks synchronized with `test/wiring/checks.d`.
- `src/adapters/`: built-in provider adapters (the `Adapter` interface is in `src/types.ts`; register in `src/adapters/index.ts`).
- `src/store.ts`: the SQLite store. `src/lifecycle.ts`: the cutover lifecycle row and `PHASE_RULES`, the admission table for every lifecycle-governed command (including `qlb gate`).
- `src/migration.ts`: the generic `qlb migrate` state machine (NATIVE → MIRRORED → VALIDATED → QLB_OWNED, plus rollback and resume). `src/pi-migrate.ts`: the separate `qlb pi migrate` path; the two refuse each other.
- `src/pi-placeholder.ts`: the `auth.json` placeholder QLB leaves for a provider it owns, and `classifyPiPlaceholder`, the one rule for why it is gone. `readPiPlaceholder` (`src/pi-gate.ts`) applies it for the gate, the `pi:placeholder` doctor row (`src/checks/pi-placeholder.ts`) and `src/pi-repair.ts`, which is behind `qlb pi repair` (`src/commands/pi-repair.ts`).
- `src/pi-gate.ts` and `src/gate/`: `qlb gate <provider>`, the only path that hands a credential to the Pi extension. `src/token-guard.ts`: the parent check in front of it. `src/token/`, `src/oauth/` and `src/single-consume.ts`: reading and the fenced refresh of QLB-owned grants.
- `src/keychain.ts`: Keychain access and the QLB item names (`qlb:<provider>:<account>`). `src/credential-backends.ts` also holds the Linux file store, whose key creation and every save run under one lock (`withCredentialLock`, `.credkey.lock`).
- `src/fsutil.ts`: the one atomic writer (`atomicWriteText`, `atomicWriteBytes`) and the directory syncs: `fsyncDirSync` throws on failure, `fsyncDirOrWarn` warns and keeps the write.
- `src/lineage-log.ts`: the recorded refresh-token lineage of each login. `lineageOrder` and `isSuccessor` answer which of two logins came first.
- Stashes, where a refreshed successor waits until it is adopted: `src/unclaimed-index.ts` holds the index (`recordStash`) and the shared body writer (`writeStashBody`). The writers are `src/cc-slots.ts` (Claude), `src/single-stash.ts` (xAI and Kimi) and `src/codex-slots.ts` (Codex).
- Claude switching: `src/cc-switch.ts` is `qlb switch anthropic`, `src/cc-slots.ts` holds the slots and the refresh hold (`claudeSpendHold`), and `src/cc-consume.ts` and `src/cc-resync.ts` send Claude refreshes. The doctor rows `claude:outgoing-lineage` and `claude:outgoing-identity` name accounts a refused switch left behind, and `claude:refresh-hold` names held refresh tokens. `docs/CLAUDE-SWITCHING.md` has the rules.
- `src/switch-journal.ts`: the switch-journal store that `src/cc-switch-journal.ts` (Claude) and `src/codex-switch-journal.ts` (Codex) share.
- Codex switching (dark until `CODEX_SWITCH_COMMAND_ENABLED`, the dark-launch flag in `src/codex-flag.ts` re-exported by `src/codex-switch.ts`, flips): `src/codex-switch.ts` is the switch engine (preflight, publish, recovery, and the post-switch watch with `runDueCodexWatches`); `src/codex-consume.ts` holds the one Codex refresh step every caller goes through, including its stop-latch check; `src/codex-active.ts` renews the active login; `src/auto/openai-codex.ts` is the Codex usage and active-login tick, not yet wired into `qlb auto` (`AUTO_BINDINGS` in `src/auto.ts` lists the wired providers). `src/codex-slots.ts`, `src/codex-add.ts` and `src/codex-attribution.ts` hold the slots, `qlb codex add` and live-login attribution. `src/codex-repair.ts` classifies a slot's Keychain item and restores a missing or malformed one from the native login of the same account; the Lean model in `proofs/codex-slot-repair/` replays through it. The commands are `src/commands/switch-openai-codex.ts`, `codex-refresh.ts`, `codex-import-active.ts`, `codex-add.ts` and `codex-repair.ts`.
- Codex go-live stages: `src/codex-stage.ts` holds the pure stage and latch rules, which the Lean model in `proofs/codex-stop-latch/` replays; `src/codex-stop.ts` is the stop sweep and latch read; `src/codex-refusals.ts` is the named refusal set. The owner commands are `src/commands/codex-stage.ts`, `src/commands/codex-stage-report.ts` and `src/commands/codex-latch.ts`, and the doctor check is `src/checks/codex-stop-latch.ts`. `docs/CODEX-GO-LIVE-RUNBOOK.md` is the owner's go-live and back-to-dark runbook.
- `src/diagnostics.ts`: `qlb doctor`. `src/release.ts`: `qlb release install`. `src/pi-deploy.ts`: `qlb pi deploy`, which holds `.qlb-pi-deploy.lock` in the Pi agent directory and sets `pi.deployPending` until the deploy is recorded. Until then the stale-session gate (`src/checks/pi-stale-sessions.ts`, `confirmPiDeployRecord`) reports unknown and `qlb cutover commit` refuses. `withPiAuthLock` (`src/pi-migrate.ts`) is the Pi `auth.json` lock. It takes a lock with no QLB record only after Pi's 30 s stale time (`PI_AUTH_LOCK_STALE_MS`).
- `extensions/qlb-pi/`: the Pi extension. Deployed, it sits in `~/.pi/agent/extensions/qlb-pi` beside a shared `~/.pi/agent/src/` holding `src/redact.ts` and `src/pi-owner-document.ts`.
- `native/keychain-helper/`: the Swift helper. `harness/`: harness integrations. `test/oracle/claude-swap-v0.28.0/`: the vendored oracle for the claude-swap ports; its LICENSE is in `third_party/claude-swap/`.

## Live state: hands off

These change the owner's live machine. Never run them from an agent session unless the owner has approved that exact run:

- `qlb release install`, `qlb pi deploy`, `qlb switch`, `qlb cutover`, `qlb consume`, `qlb keychain`, `qlb codex stage start|close`, `qlb codex latch clear`;
- `qlb migrate stage|rehearse|commit|rollback|resume` and `qlb pi migrate|rollback|repair`;
- LaunchAgent edits, and anything that writes `~/.qlb/qlb.db` or a Keychain item.

Agents may run exactly these on the live machine without asking, with no other flags or arguments: `qlb export --cache-only --json`, `qlb why` and `qlb why --json`. Prefer the export: it opens `~/.qlb/qlb.db` read-only and loads no adapters or plugins. QLB's own `qlb why` path makes no provider request, reads no Keychain item and writes no routing decision, but it opens the normal store, which may create, migrate or chmod `~/.qlb/qlb.db`, and it `require()`s every `~/.qlb/plugins/*.js`, whose top-level code runs and is outside those guarantees. `qlb why` output mentions `qlb refresh --allow-probe` (its hint, and the reason when a fresh reading is missing); that text is not permission, and the refresh needs the owner's approval like any other live run. These three are the only exception to the `~/.qlb/qlb.db` rule above, and they match the Vision's scope line in `STRATEGY.md`.

`qlb status` and `qlb doctor` are not read-only. Default `qlb status` opens the normal store (create, migrate, chmod), calls every provider adapter and plugin (the xAI probe spends a token), reads Keychain items and records an `observed:<provider>` row per adapter; only `qlb status --switches` and `--relogins` open the database read-only. `qlb doctor` reads Keychain items, which can prompt, and appends a `health_log` row that `qlb report cutover` checks when the database exists at the current schema; `--live` adds provider requests.

Any other `qlb` or `node dist/cli.js` run from an agent session uses `QLB_TEST_MODE=1` and a temporary `QLB_HOME`, unless the owner has approved that exact live-state run. That approval is required for every other live-state command, including `qlb status`, `qlb doctor`, `qlb migrate status`, `qlb report cutover`, `qlb refresh --allow-probe`, migrations with temporary input paths, and `npm run build:helper`. Agents never run `qlb gate`: it prints a live credential, and S30 (`docs/CREDENTIAL-SAFETY.md`) reserves it for the Pi extension.

## Changes and pull requests

- TDD: a behaviour change starts with a failing test. A characterization test shows it is live by a named mutation.
- Keep TypeScript strict and the existing style. Prefer Node built-ins over new dependencies. Credential code stays read-only unless a migration command owns the write.
- A credential write (the credential store, a stash body, a stash index row) publishes its bytes before any directory sync. A failed directory sync warns and never blocks or undoes that write.
- Refresh-token lineage decides which login succeeds which, never expiry. A new refresh token outranks any expiry, and expiry ranks only copies of one refresh token. Claude and Codex read the order from `src/lineage-log.ts`, and xAI and Kimi match a stash by `consumedFp`. When the order is unknown, QLB sends no refresh and writes nothing (`outgoing-lineage-unknown`, `live-unattributed-newer`).
- Every refresh POST uses `redirect: 'manual'` and never follows a redirect. The Keychain helper check (`assertHelperUsable`) runs immediately before each POST.
- A read error is never "absent". Only `isCredentialNotFound` or `ENOENT` means absent. Any other error fails closed as unreadable.
- One slice per pull request, Conventional Commits. Run `npm run build`, `npm run typecheck:pi` and `npm test` before opening it, and say what you ran.
- The owner merges. Do not merge, approve, enable auto-merge or force-push.
- Never commit credentials, account addresses, machine-specific absolute paths, or `dist/` / `dist-test/` output.

## Threat model

In scope: accidents, crashes (kill, power loss) and races between QLB's own processes, Pi and the Claude Code CLI. Out of scope: an active attacker running as the same user.
