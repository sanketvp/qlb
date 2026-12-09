#!/usr/bin/env bash
# Builds a Lean model in proofs/<model>, rejects proof escapes, checks the
# committed fixture against the generator, and replays it through the shipped
# code. Usage: scripts/check-lean-model.sh [model | --self-test]; with no
# argument, every model. A model's fixture is test/fixtures/<model>-model-cases.json
# and its replay test is test/<model>-model.test.ts, plus
# test/<model>-report.test.ts when the model has report-level cases.
#
# Two gates refuse escapes. scripts/lean-escapes.cjs rejects escape words in
# Lean code (comments and string literals are skipped). The axioms gate then
# lists the axioms behind every declaration of every module in the model's
# directory and refuses any outside allowed_axioms. --self-test runs both
# gates against test-support/fixtures/lean-escapes.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ "$#" -gt 1 ]; then
  echo "usage: scripts/check-lean-model.sh [model | --self-test]" >&2
  exit 64
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The axioms a model's declarations may rest on.
allowed_axioms() {
  case "$1" in
    # Classical.choice arrives only through core: in codex-poll from the
    # String functions its parsers use (String.toList and String.toNat? rest
    # on it), in codex-l13 from the core lemmas that simp applies in tail_zero
    # and the inv_* proofs, and in process-identity only from Gen's
    # String.toUpper. None of them states a classical axiom.
    codex-l13 | codex-poll | process-identity) echo "propext Quot.sound Classical.choice" ;;
    *) echo "propext Quot.sound" ;;
  esac
}

# Reports every proof escape in the Lean files under the given paths.
scan_escapes() {
  node "$root/scripts/lean-escapes.cjs" "$@"
}

# Prints its arguments as a comma-separated list of Lean name literals.
lean_names() {
  printf '`%s, ' "$@" | sed 's/, $//'
}

# Prints the module name of every Lean source file of the project in $1: its
# libraries, submodules and executables, not only the lean_lib roots.
project_modules() {
  (cd "$1" && find . -path ./.lake -prune -o -name '*.lean' ! -path ./lakefile.lean -print) |
    sed 's|^\./||; s|\.lean$||; s|/|.|g' | sort
}

# Lists the axioms behind every declaration in every module of the built Lean
# project in $1, and fails if any is outside the space-separated list $2. The
# run must also print its completion line, so a Lean run that stops early
# without an error still fails.
check_axioms() {
  local dir="$1" allowed="$2" gate modules out status=0
  read -ra modules <<<"$(project_modules "$dir" | tr '\n' ' ')"
  if [ "${#modules[@]}" -eq 0 ]; then
    echo "No Lean modules in $dir" >&2
    return 1
  fi
  gate="$work/axioms-gate.lean"
  {
    echo "import Lean.Util.CollectAxioms"
    echo "import Lean.Elab.Command"
    printf 'import %s\n' "${modules[@]}"
    printf 'def QlbAxiomsGate.modules : List Lean.Name := [%s]\n' "$(lean_names "${modules[@]}")"
    # shellcheck disable=SC2086 # $allowed is a space-separated list
    printf 'def QlbAxiomsGate.allowed : List Lean.Name := [%s]\n' "$(lean_names $allowed)"
    cat <<'LEAN'
open Lean Elab Command in
run_cmd do
  let env ← getEnv
  let mut theorems := 0
  let mut refused := 0
  let mut used : NameSet := {}
  for module in QlbAxiomsGate.modules do
    let some idx := env.header.moduleNames.findIdx? (· == module)
      | throwError "axioms gate: module {module} is not imported"
    for name in env.header.moduleData[idx]!.constNames do
      if (env.find? name) matches some (.thmInfo _) then theorems := theorems + 1
      for ax in ← liftCoreM (collectAxioms name) do
        used := used.insert ax
        unless QlbAxiomsGate.allowed.contains ax do
          refused := refused + 1
          logError m!"axioms gate: {name} depends on axiom {ax}"
  if theorems == 0 then throwError "axioms gate: no theorems in {QlbAxiomsGate.modules}"
  let names := (used.toList.map toString).toArray.qsort (· < ·)
  logInfo m!"axioms gate: {QlbAxiomsGate.modules.length} modules, {theorems} theorems; axioms used: {names.toList}"
  if refused == 0 then logInfo m!"QLB-AXIOMS-GATE-OK theorems={theorems}"
LEAN
  } > "$gate"
  out="$(cd "$dir" && lake env lean "$gate" 2>&1)" || status=$?
  printf '%s\n' "$out"
  if [ "$status" -ne 0 ] || ! grep -qE 'QLB-AXIOMS-GATE-OK theorems=[1-9]' <<<"$out"; then
    echo "axioms gate refused $dir (lean exit $status)" >&2
    return 1
  fi
}

self_test() {
  local fixtures="$root/test-support/fixtures/lean-escapes" failures=0
  fail() { echo "SELF-TEST FAIL: $1" >&2; failures=$((failures + 1)); }
  if (cd "$fixtures" && scan_escapes rejected.lean) > "$work/rejected.out"; then
    fail "rejected.lean passed the escape scan"
  fi
  if ! diff "$fixtures/rejected.expected" "$work/rejected.out" >&2; then
    fail "the escape scan did not report exactly rejected.expected"
  fi
  if ! (cd "$fixtures" && scan_escapes accepted.lean) >&2; then
    fail "accepted.lean (escape words in comments, strings and longer names) was rejected"
  fi

  # Each fixture project must be refused, naming each expected dependency and
  # never its clean theorem.
  expect_refused() {
    local name="$1" project="$work/$1" out expected
    shift
    cp -R "$fixtures/$name" "$project"
    cp "$(ls "$root"/proofs/*/lean-toolchain | head -n 1)" "$project/lean-toolchain"
    (cd "$project" && lake build >/dev/null)
    if out="$(check_axioms "$project" "$(allowed_axioms "$name")" 2>&1)"; then
      fail "the axioms gate passed $name"
    fi
    printf '%s\n' "$out" >&2
    for expected in "$@"; do
      grep -qF "$expected" <<<"$out" || fail "the axioms gate did not report for $name: $expected"
    done
    if grep -q "clean depends" <<<"$out"; then
      fail "the axioms gate refused the clean theorem in $name"
    fi
  }
  expect_refused axiom-escape "rests_on_fresh depends on axiom fresh" \
    "rests_on_sorry depends on axiom sorryAx" "rests_on_native depends on axiom"
  # Model.Helper is imported but no root declaration uses it.
  expect_refused submodule-escape "helperUses depends on axiom helperFresh" \
    "computedCertificate depends on axiom computedCertificate._native"

  if [ "$failures" -gt 0 ]; then
    echo "check-lean-model self-test: $failures failure(s)" >&2
    exit 1
  fi
  echo "check-lean-model self-test: ok"
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit 0
fi

if [ "$#" -eq 1 ]; then
  models=("$1")
else
  models=()
  for dir in "$root"/proofs/*/; do
    [ -f "$dir/lakefile.lean" ] && models+=("$(basename "$dir")")
  done
fi

tmp_fixture="$work/fixture.json"
test_home="$work/home"
mkdir "$test_home"
drifted=()

for model in "${models[@]}"; do
  proofs="$root/proofs/$model"
  fixture="$root/test/fixtures/$model-model-cases.json"
  if [ ! -f "$proofs/lakefile.lean" ]; then
    echo "No Lean model at proofs/$model" >&2
    exit 1
  fi
  if ! scan_escapes "$proofs"; then
    echo "Lean source in proofs/$model contains a proof escape" >&2
    exit 1
  fi
  (cd "$proofs" && lake build)
  check_axioms "$proofs" "$(allowed_axioms "$model")"
  (cd "$proofs" && lake exe gen "$tmp_fixture")
  if ! cmp -s "$tmp_fixture" "$fixture"; then
    echo "FIXTURE DRIFT: test/fixtures/$model-model-cases.json differs from the output of lake exe gen in proofs/$model" >&2
    { diff "$fixture" "$tmp_fixture" || true; } | head -n 20 | cut -c 1-200 >&2 || true
    drifted+=("test/fixtures/$model-model-cases.json")
  fi
done
if [ "${#drifted[@]}" -gt 0 ]; then
  echo "Regenerate and commit: ${drifted[*]}" >&2
  exit 1
fi

cd "$root"
npm run build
node scripts/clean-registry-output.cjs dist-test/src
./node_modules/.bin/tsc -p tsconfig.test.json
for model in "${models[@]}"; do
  replays=("dist-test/test/$model-model.test.js")
  [ -f "dist-test/test/$model-report.test.js" ] && replays+=("dist-test/test/$model-report.test.js")
  QLB_TEST_MODE=1 QLB_HOME="$test_home" HOME="$test_home" node --test "${replays[@]}"
done
