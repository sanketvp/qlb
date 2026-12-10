# Linux port runbook (M1)

Owner steps for bringing up QLB's Claude Code auto-switching on a Linux host (first host: fm-crew-1), stages S0 to S7 of milestone M1. Commands, flags, refusal codes and exit codes match `src/` on `main`. `docs/CLI.md` has the full reference for each command. Paths use `~/`. This page contains no account identifiers or credentials.

Every `qlb` command below reads or changes the live store on the Linux host. The owner runs them there, one stage at a time, and each stage needs its own owner approval. No agent runs them. Agents never run `qlb gate`. `test/linux-port-runbook.test.ts` checks that every command in this page's `bash` blocks exists, runs every row of its `| Command | Stage | When | Prints | Exit |` tables against Linux test homes, and checks that each doctor row and code in the doctor table exists, so a change to a documented answer changes this page in the same PR.

## What this build does

The Linux port opens in stages. `LINUX_PORT_STAGE` in `src/linux-stage.ts` holds the stage, and macOS ignores it. `main` ships `dark`.

| Stage | Admitted on Linux | Refused |
|---|---|---|
| `dark` (shipped) | The read-only commands: `qlb export --cache-only --json`, `qlb why`, `qlb doctor`, `qlb status --switches`. Also `qlb release install`. | `qlb lifecycle init-greenfield` and every form of `qlb auto`, `linux-port-dark`. `qlb migrate`, `qlb gate`, `qlb pi migrate`, `pi rollback`, `pi repair`, `pi pool-inventory --record` and every Codex credential command, also `linux-port-dark`. With no pin, every credential operation refuses `credential-backend-unpinned`. |
| `m1` | All of the above, plus `init-greenfield`, `qlb claude add`, `qlb switch anthropic`, `qlb auto`, `qlb auto install-agent`, `qlb auto ready`. | `qlb migrate`, the Codex credential commands, `qlb gate` (Pi stays native until `m2`, Q94), `qlb pi migrate`, `pi rollback`, `pi repair` and `pi pool-inventory --record`, `linux-m2-pending`. Other Pi commands, such as `qlb pi deploy` and `qlb pi pool-inventory`, run. `qlb auto` runs the Claude tick and no Codex tick. It logs `auto: codex refused: linux-m2-pending` only in a build with the Codex switch flag on (`CODEX_SWITCH_COMMAND_ENABLED`, `src/codex-flag.ts`), which ships `false`. |
| `m2` | Everything macOS admits, including the gate path from Pi to Claude. | None. |

`src/cli.ts` checks the stage before it loads any adapter or plugin. Steps marked **[m1]** below refuse with `linux-port-dark` until a PR sets `LINUX_PORT_STAGE = 'm1'` (G13a-2) and the owner installs that build.

### Not on `main` yet

These M1 pieces from the plan are missing on `main`. Stages that depend on them say so. The stage must not move to `m1` before they land.

- **G9b, the live Claude login file.** `src/cc-live-file.ts` reads and writes `~/.claude/.credentials.json`, but nothing calls it. `qlb claude add`, `qlb switch anthropic`, the gate and the `qlb auto` Claude tick still read and write the live Claude login through the platform credential store (`readLiveClaudeCredentials`, `src/cc-credentials.ts`), and Claude Code never writes there on Linux. S5, S6 and the switching part of S7 cannot pass until G9b lands.
- **P0 and G8L, the Linux lock target.** No P0 result is recorded, so the Claude Code lock path QLB takes on Linux (`claudeLockPaths`, `src/cc-locks.ts`: `<config home>/.oauth_refresh.lock` and the lexical sibling `<config home>.lock`) is not yet confirmed against Claude Code's own.
- **The `claude:live-file` doctor row** (G12a). The four Linux rows in "Doctor rows" are on `main`. This one is not.

## How `qlb` runs on the Linux host

`qlb release install` copies the build to `~/.qlb/app/<sha>` and points `~/.qlb/app/current` at it. It does not put `qlb` on `PATH`. In this page, `qlb` means a wrapper that S2 step 4 creates once at `~/.local/bin/qlb`. It runs `/usr/bin/node ~/.qlb/app/current/dist/cli.js` with the same arguments, so every `qlb` command runs the installed build under `/usr/bin/node`. Before S2, run the build in the checkout as `node dist/cli.js`.

## Before you start

These are prerequisites, not stages. Do not run S2 until each one holds.

- **P0: observe Claude Code's lock folders (owner-run, read-only).** On the Linux host, keep a Claude Code session running until its access token refreshes on its own. While it refreshes, watch both the lexical parent (`~/.claude/.oauth_refresh.lock` and `~/.claude.lock`) and the realpath parent of `~/.claude` (on fm-crew-1, `~/.claude` is a symlink into `~/GIT/modus-dev-vault/claude-config`), including any takeover sidecar files. Record which directories Claude Code creates. If no refresh happens while you watch, the result is inconclusive: watch again. The result decides G8L.
- **G9b merged**, and the release SHA you install contains it, SAN-369 (the agent starts no poll or switch after SIGTERM) and every other M1 slice.
- **SAN-369** in the release SHA. S7 checks its behaviour.

## S0: preflight (read-only)

Collect these facts. Each failed check is a stop.

1. `/etc/machine-id` is readable and holds 32 hex digits. `init-greenfield` pins it.
2. `systemctl --version` is 240 or newer, `systemctl --user` reaches a user manager, and `loginctl show-user` reports `Linger=yes`.
3. A process's own `/proc/<pid>/status` has an `NSpid` line with exactly one field, and that field equals the process's pid (`procfsIsProven`, `src/process-sighting.ts`). The command below prints the shell's pid, then its `NSpid` line: the line must hold that pid and nothing else. The `/proc` process-identity reader needs it.
4. `harness/claude` is not installed: `command -v claude` names Claude Code itself, not QLB's wrapper.
5. **Q90, the live login is not in git.** Find the real directory behind `~/.claude` with `realpath`. If that directory is inside a git work tree, `git check-ignore` must name `.credentials.json` and `git ls-files --error-unmatch` must fail. If `check-ignore` fails, or `ls-files` succeeds, stop. Then `git log --all` for the file must print nothing: any line means it was committed once, even if it was removed later, so stop and rotate that login first. On fm-crew-1, `claude-config` is a plain copy and not a work tree, so `rev-parse` fails, the three git checks after it do not apply, and the check passes.

```bash
cat /etc/machine-id
systemctl --version
systemctl --user show-environment
loginctl show-user "$USER" -p Linger
sh -c 'echo "pid $$"; grep NSpid "/proc/$$/status"'
command -v claude
realpath ~/.claude
git -C "$(realpath ~/.claude)" rev-parse --is-inside-work-tree
git -C "$(realpath ~/.claude)" check-ignore -v .credentials.json
git -C "$(realpath ~/.claude)" ls-files --error-unmatch .credentials.json
git -C "$(realpath ~/.claude)" log --all --oneline -- .credentials.json
```

## S1: set the old store aside (Q92)

fm-crew-1 has an old `~/.qlb` from an earlier QLB build. Never import it, read it, or copy anything out of it. First check that nothing uses it: no `qlb` process runs, and no unit or cron line names it. Then move it aside and close its permissions. The two `find` lines set every directory in it to 700 and every regular file to 600. They read no file and change nothing else; symbolic links keep their modes.

```bash
mv ~/.qlb ~/.qlb.pre-linux-port-2026-12
find ~/.qlb.pre-linux-port-2026-12 -type d -exec chmod 700 {} +
find ~/.qlb.pre-linux-port-2026-12 -type f -exec chmod 600 {} +
```

`init-greenfield` refuses `store-not-empty` if any of it is still under `~/.qlb`. The pin does not protect a store copied from another host (see "One machine per login" in `docs/CREDENTIAL-SAFETY.md`), so this step is the guard.

## S2: build and install

1. In `~/GIT/qlb`, check that `git status` is clean, then check out the release SHA.
2. Build and test in test mode, with a temporary home.
3. Install with `node dist/cli.js release install`. It prints `installed <sha> at <dir>`, then the systemd restart steps of "Install a build later". Before S7 no agent is installed, so there is nothing to restart.
4. Create the `qlb` wrapper (see "How `qlb` runs on the Linux host"). Ubuntu's `~/.profile` adds `~/.local/bin` to `PATH` only at login, and only if the directory exists then, so add it to `PATH` in this shell with `export PATH="$HOME/.local/bin:$PATH"`; your next login adds it for good. Then check that `command -v qlb` prints `~/.local/bin/qlb`; if it prints another path, an older `qlb` comes first on `PATH`, so remove it from `PATH`. Check that `readlink -f ~/.qlb/app/current` ends in the release SHA.
5. Run `qlb doctor`. Before S4 the store has no credential pin, so doctor stops at the first row that reaches the credential store and exits `3`. It prints two rows: `linux:credential-pin` WARN `no-pin`, and `doctor:credential-rows` FAIL `credential-backend-unpinned: …; the remaining rows were not evaluated`. That is the expected state before S4.

```bash
npm ci
npm run build
npm run typecheck:pi
QLB_TEST_MODE=1 QLB_HOME="$(mktemp -d)" npm test
node dist/cli.js release install
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec /usr/bin/node "$HOME/.qlb/app/current/dist/cli.js" "$@"\n' > ~/.local/bin/qlb
chmod 755 ~/.local/bin/qlb
export PATH="$HOME/.local/bin:$PATH"
command -v qlb
readlink -f ~/.qlb/app/current
qlb doctor
```

## S3: read-only routing

These open the store read-only or make no provider request. Neither writes a credential.

```bash
qlb export --cache-only --json
qlb why
```

## S4: initialise the greenfield store [m1]

`qlb lifecycle init-greenfield --confirm-no-cswap-history` is the only way into the `cutover` phase on Linux. The flag is the owner's attestation that this host never ran claude-swap; the probes still run as a backstop. It checks the host, the store content and the claude-swap probes before it opens the store, re-runs them under the credential lock, and commits the greenfield row, the credential pin and the evidence record in one transaction. It never imports anything.

```bash
qlb lifecycle init-greenfield --confirm-no-cswap-history
qlb lifecycle status
qlb doctor
```

| Command | Stage | When | Prints | Exit |
|---|---|---|---|---|
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `dark` | Any host | `qlb lifecycle init-greenfield: refused: linux-port-dark` | `3` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | An empty home | `lifecycle: cutover (greenfield); credentials pinned to linux-file` | `0` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | This host is already initialised | `lifecycle init-greenfield: already-initialised` | `0` |
| `qlb lifecycle init-greenfield` | `m1` | The attestation flag is missing | `usage: qlb lifecycle init-greenfield --confirm-no-cswap-history [--json]` | `2` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | `~/.qlb` still holds an old store | `qlb lifecycle init-greenfield: refused: store-not-empty` | `3` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | A claude-swap trace is present | `qlb lifecycle init-greenfield: refused: cswap-trace-present` | `3` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | A claude-swap surface cannot be read | `qlb lifecycle init-greenfield: refused: cswap-trace-unknown` | `3` |
| `qlb lifecycle init-greenfield --confirm-no-cswap-history` | `m1` | No machine id can be read | `qlb lifecycle init-greenfield: refused: greenfield-machine-id-unknown` | `3` |
| `qlb lifecycle status` | `m1` | After S4 | `lifecycle: cutover (greenfield)` | `0` |
| `qlb cutover begin` | `m1` | After S4 | `qlb cutover: refused: greenfield-no-cswap` | `3` |
| `qlb import cswap` | `m1` | After S4 | `qlb import cswap: refused: greenfield-no-cswap` | `3` |

Each refusal writes nothing. Under the refusal line, the text output lists each finding that caused it.

- `store-not-empty`: S1 was skipped or incomplete. Go back to S1. Never empty the store by hand.
- `cswap-trace-present`: this host has a claude-swap history. **Stop** and take it to the owner. The greenfield path is not for this host.
- `cswap-trace-unknown`: a surface could not be read. Fix that surface (the finding names it), then run S4 again.
- `greenfield-machine-id-unknown`: fix `/etc/machine-id` (S0 step 1), then run S4 again.
- After S4, `qlb doctor` evaluates every row again: `linux:credential-pin` PASS, and `linux:service` WARN `agent-not-installed` until S7.
- After S4, every claude-swap and trial-window command refuses `greenfield-no-cswap` in every form, dry runs included. That is expected: a greenfield host has no claude-swap lifecycle.

There is no undo for S4 and no re-pin command. To start over, follow "Starting over on the same host".

## S5: Claude onboarding [m1, needs G9b]

Decision D1: this host manages the same accounts as the Mac, and every login on it is made on it. For each account:

1. On the Linux host itself, run `claude`, then `/login`, to make a fresh login for that account here.
2. Run `qlb claude add` to add the live login as a slot.

```bash
qlb claude add
qlb doctor
```

Never copy a credential or a file from the Mac or any other machine: not `~/.claude/.credentials.json`, not a Keychain export, not `~/.qlb`, a stash or a backup. QLB cannot tell a copied login from a fresh one, so this rule is the guard. For 24 hours after the last add, run `qlb status --relogins` on the Mac and watch for new relogin events on those accounts. A new one means the two machines share a login: stop the Linux agent and log in fresh on the Linux host again.

## S6: manual switch round trip [m1, needs G9b]

1. With a Claude Code session already running, run `qlb switch anthropic <account_id>` for account B.
2. Check that the session's next request uses B.
3. After A's next natural refresh window, check that A's slot still refreshes on its own.
4. Check that `~/.claude/.credentials.json` is still mode 600 and is not a symlink.
5. Switch back to A.

```bash
qlb switch anthropic <account_id>
stat -c '%a %F' ~/.claude/.credentials.json
qlb doctor
```

## S7: the agent [m1]

`qlb auto install-agent` writes `~/.config/systemd/user/qlb-auto.service`, then runs `systemctl --user daemon-reload` and `enable --now`. The unit's `ExecStart` runs `/usr/bin/env -i` with an explicit environment, then `node <home>/.qlb/app/current/dist/cli.js auto` with the `--expect-*` paths this shell resolves. Before it opens a store, the agent compares its own paths with those flags and exits 78 on any difference. `RestartPreventExitStatus=78` keeps it stopped until you fix the paths or reinstall. The unit names the node that ran `install-agent` (`process.execPath`), so run it with the node the agent should use: `/usr/bin/node ~/.qlb/app/current/dist/cli.js auto install-agent`. The `qlb` wrapper runs `/usr/bin/node` too.

1. Run `/usr/bin/node ~/.qlb/app/current/dist/cli.js auto install-agent`.
2. Run `qlb auto ready`. It waits up to 180 seconds for a heartbeat from the installed build and prints `agent ready: pid <pid>, ticked at <time>`.
3. Run `qlb doctor`. Check for `auto:agent`, `linux:service`, `linux:agent-env` and `linux:deps` PASS, and `lifecycle:window`, `lifecycle:drill` and `cswap:agent` N/A.
4. On the real user manager:
   - `systemctl --user stop qlb-auto` stops it, and it stays stopped. `~/.qlb/auto.log` shows no refresh POST or switch started after the SIGTERM (SAN-369).
   - `kill -9` of its main pid restarts it after 60 seconds.
   - `systemctl --user set-environment QLB_DB_PATH=/tmp/qlb-wrong.db`, then a restart of the unit, leaves the agent on its own paths: `qlb auto ready` and `linux:agent-env` still PASS. Then `systemctl --user unset-environment QLB_DB_PATH`.
   - `sudo systemctl restart user@<uid>.service` brings the unit back enabled and active.
5. Let it run, and record findings in `docs/DESIGN-HISTORY.md`.

The Claude switching the agent does needs G9b. Before G9b, steps 1 to 4 still check the unit, the restart rules and the path check.

```bash
/usr/bin/node ~/.qlb/app/current/dist/cli.js auto install-agent
qlb auto ready
qlb doctor
systemctl --user stop qlb-auto
systemctl --user show -p MainPID --value qlb-auto
systemctl --user start qlb-auto
systemctl --user set-environment QLB_DB_PATH=/tmp/qlb-wrong.db
systemctl --user restart qlb-auto
qlb auto ready
systemctl --user unset-environment QLB_DB_PATH
```

| Command | Stage | When | Prints | Exit |
|---|---|---|---|---|
| `qlb auto install-agent` | `dark` | Any host | `qlb auto: refused: linux-port-dark` | `3` |
| `qlb auto ready` | `dark` | Any host | `qlb auto: refused: linux-port-dark` | `3` |
| `qlb auto install-agent` | `m1` | The user manager answers | `enabled and started qlb-auto.service; confirm its first tick with qlb auto ready` | `0` |
| `qlb auto install-agent` | `m1` | No user manager answers | `qlb auto install-agent: refused: service-manager-unavailable` | `3` |
| `qlb auto ready` | `m1` | The agent is stopped | `agent not ready: unloaded` | `1` |
| `qlb auto <the unit's --expect-* flags>` | `m1` | The agent resolves another database than its unit names | `qlb auto: refused: agent-env-mismatch (dbPath)` | `78` |
| `qlb codex add` | `m1` | Any host | `qlb codex add: refused: linux-m2-pending` | `3` |
| `qlb pi migrate` | `m1` | Any host | `qlb pi migrate: refused: linux-m2-pending` | `3` |
| `qlb gate anthropic` | `m1` | Any host | `qlb gate: refused: linux-m2-pending` | `3` |

## Doctor rows

On Linux, `qlb doctor` adds four M1 rows (`src/checks/linux-*.ts`) and two M2 rows (`codex:credential-store`, `pi:rpc-guard`), and keeps the lifecycle rows quiet on a greenfield row. Below stage `m2`, the M2 rows and every other `pi:*` row are N/A with the stage refusal as their code; their message names the Pi commands that stay closed until then (`qlb gate` in every form, `pi migrate`, `pi rollback`, `pi repair`, `pi pool-inventory --record`) and says the legacy Codex gate, `qlb codex gate`, runs at every stage. `qlb doctor` exits `1` when any row FAILs. On a store with no pin, the first row that reaches the credential store stops the report: it holds only `linux:credential-pin` and `doctor:credential-rows`, and doctor exits `3`. `test/linux-port-runbook.test.ts` evaluates each row below under its condition and compares the level and code.

| Row | When | Level | Code |
|---|---|---|---|
| `linux:credential-pin` | Before S4 | WARN | `no-pin` |
| `linux:credential-pin` | After S4, on the host and key it pinned | PASS | |
| `linux:credential-pin` | A greenfield row whose pin is gone | FAIL | `credential-backend-unpinned` |
| `linux:credential-pin` | The pin names another backend, or does not parse | FAIL | `credential-backend-changed` |
| `linux:credential-pin` | The store was pinned on another host | FAIL | `credential-host-changed` |
| `linux:credential-pin` | `.credkey` is not the key the pin names | FAIL | `credential-key-foreign` |
| `linux:service` | Before S7 | WARN | `agent-not-installed` |
| `linux:service` | After S7: manager reachable, linger on, unit enabled, linked into `default.target` and running | PASS | |
| `linux:service` | Any of those fails; the message names which | FAIL | `service-unhealthy` |
| `linux:agent-env` | No unit installed | N/A | |
| `linux:agent-env` | The unit's `--expect-*` paths equal this shell's | PASS | |
| `linux:agent-env` | They differ; the agent refuses to start (exit 78) | FAIL | `agent-env-mismatch` |
| `linux:agent-env` | The unit has no `env -i` `ExecStart` with the full `--expect-*` set | FAIL | `unit-unparseable` |
| `linux:deps` | `node`, `env`, `systemctl`, `python3`, `cat` and `git` are present and executable | PASS | |
| `linux:deps` | One is missing or not executable | FAIL | `deps-missing` |
| `codex:credential-store` | Stage `m1` | N/A | `linux-m2-pending` |
| `pi:rpc-guard` | Stage `m1` | N/A | `linux-m2-pending` |
| `doctor:credential-rows` | Before S4: a row reached the credential store, which has no pin | FAIL | |

`codex:credential-store` reads `cli_auth_credentials_store` from `/etc/codex/requirements.toml`, `/etc/codex/managed_config.toml`, `/etc/codex/config.toml`, `$CODEX_HOME/config.toml` and each `$CODEX_HOME/<name>.config.toml`. Its PASS does not cover two other places Codex 0.174.0 takes the setting from, and its message says so:

- Project config: `.codex/config.toml` in the directory a Codex session starts in and in each directory above it up to the project root, the nearest one holding a root marker (`.git` by default). Codex applies these files only when it trusts the project. It does not open a bare `config.toml` in the session's directory. Doctor has no session directory to read them from.
- The enterprise cloud config bundle that Codex fetches for a ChatGPT workspace. Codex caches it in `$CODEX_HOME/cloud-config-bundle-cache.json`, signed, scoped to one account and with a short expiry. At startup Codex applies a cache that is valid, unexpired and matches the signed-in account. Doctor does not read the cache, and the bundle in it can still set `keyring`.

Keep `cli_auth_credentials_store` out of project config, and confirm with the workspace administrator that the managed config does not set it to `keyring` or `auto`.

## Procedures

### Install a build later

`qlb release install` swaps `~/.qlb/app/current`. A running agent keeps the build it started with, so stop it first:

1. `systemctl --user stop qlb-auto`.
2. Wait until `systemctl --user show -p MainPID --value qlb-auto` prints `0`.
3. `node dist/cli.js release install`.
4. `systemctl --user start qlb-auto`, then `qlb auto ready`, which must name a new pid.
5. `qlb doctor`: `auto:agent` PASS. A `stale-build` FAIL means the old build still runs: go back to step 1.

### Clone or snapshot restore

The pin cannot detect a full clone of the virtual machine: the clone has the same machine id, the same `.credkey` and the same logins (the limit plan r3 states in C3 and Q98). The procedure is the guard.

1. Before cloning: `systemctl --user disable --now qlb-auto` on the source.
2. On the clone, before its agent ever starts: delete the clone's copies of the Claude, Codex and Pi login files (`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.pi/agent/auth.json`); move `~/.qlb` aside; repeat S2, because `app/current` moved with `~/.qlb`; then S4 and S5 with fresh logins made on the clone.
3. Source and clone must not both run the agent until step 2 is done. After that they are two ordinary hosts, each with its own logins.

A snapshot restored onto the same host: keep the agent stopped until `qlb doctor` reads every slot, and log in fresh for any slot it reports `refresh-dead`.

### Starting over on the same host

Stop the agent (`systemctl --user disable --now qlb-auto`), move `~/.qlb` aside, then repeat S2, S4 and S5. There is no re-pin command.

### Way back

`systemctl --user disable --now qlb-auto`. Claude Code keeps the last active account's valid login. Pi is not affected.
