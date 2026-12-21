#!/usr/bin/env bash
# HOK-3696: bash, not a word list, decides which monitor functions exist.
#
# 1. Sourcing the real monitor yields every function of every library it loads.
# 2. The shapes the old regex scan misread run clean under the fakes'
#    not-found handler, and an exercised undefined call is caught and named.
# The end-to-end half is tests/journeys/monitor-undefined-function.journey.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=fakes/lib.sh
source "$SCRIPT_DIR/fakes/lib.sh"
FIXTURES="$SCRIPT_DIR/fixtures/incident-replay/real/hok3696-monitor-function-lint"

if (( BASH_VERSINFO[0] < 4 )); then
  echo "SKIP monitor function resolution: bash >= 4 required (have $BASH_VERSION)"
  exit 0
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wavemill-function-resolution.XXXXXX")"
trap 'fakes_teardown; rm -rf "$TMP"' EXIT

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }
check_eq() {
  if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi
}

echo "=== sourced monitor scope covers every library it loads ==="
mkdir -p "$TMP/repo" "$TMP/state"
printf '%s=%q\n' SESSION "mfr$$" REPO_DIR "$TMP/repo" STATE_DIR "$TMP/state" \
  STATE_FILE "$TMP/state/workflow-state.json" WORKTREE_ROOT "$TMP/worktrees" \
  TASKS_FILE "$TMP/tasks.txt" WAVEMILL_INSTALL_DIR "$INSTALL_DIR" TOOLS_DIR "$INSTALL_DIR/tools" \
  LIB_DIR "$INSTALL_DIR/shared/lib" WAVEMILL_LIB_DIR "$INSTALL_DIR/shared/lib" \
  BASE_BRANCH main POLL_SECONDS 10 MAX_PARALLEL 1 DRY_RUN true > "$TMP/env.sh"

# With extdebug, `declare -F name` prints "name line file": bash itself reports
# which files contributed to the scope, so there is no library list to keep.
if WAVEMILL_MONITOR_SOURCE_ONLY=1 bash --noprofile --norc -c '
     source "$1" "$2" >&2
     shopt -s extdebug
     declare -F $(compgen -A function)
   ' _ "$INSTALL_DIR/shared/lib/wavemill-monitor.sh" "$TMP/env.sh" > "$TMP/scope" 2> "$TMP/scope.err"; then
  pass "monitor sources in a fresh bash"
else
  fail "monitor could not be sourced: $(tail -5 "$TMP/scope.err")"
fi
cut -d' ' -f1 "$TMP/scope" | sort -u > "$TMP/defined"
cut -d' ' -f3- "$TMP/scope" | sort -u > "$TMP/files"

libraries=0
monitor_seen=no
while IFS= read -r file; do
  if [[ "$(basename "$file")" == "wavemill-monitor.sh" ]]; then
    monitor_seen=yes
    continue
  fi
  libraries=$((libraries + 1))
  if ! bash --noprofile --norc -c 'set -Eeuo pipefail; source "$1" >&2; compgen -A function' _ "$file" \
       2> "$TMP/library.err" | sort -u > "$TMP/library"; then
    fail "$(basename "$file") could not be sourced alone: $(tail -5 "$TMP/library.err")"
    continue
  fi
  check_eq "$(basename "$file"): every function is in monitor scope" \
    "$(comm -23 "$TMP/library" "$TMP/defined" | tr '\n' ' ')" ""
done < "$TMP/files"
check_eq "the monitor's own functions are in scope" "$monitor_seen" "yes"
if (( libraries > 0 )); then pass "bash reported $libraries sourced libraries"; else fail "no sourced library contributed a function"; fi

echo "=== incident shapes under the not-found handler ==="
fakes_setup "$TMP/world"

# Args: label, expected stdout, snippet, snippet args...
replay_clean() {
  local label="$1" expected="$2" snippet="$3" out rc=0; shift 3
  out="$(bash "$FIXTURES/$snippet" "$@" 2>&1)" || rc=$?
  check_eq "$label" "$rc:$out" "0:$expected"
  if fakes_assert_no_undefined_commands; then pass "$label: nothing recorded"; else fail "$label: nothing recorded"; fi
}
replay_clean "(( x == 3 || x == 4 )) || f skips f on a match" "" arithmetic-or.sh 3
replay_clean "(( x == 3 || x == 4 )) || f calls f otherwise" "counted" arithmetic-or.sh 1
replay_clean "case a|b|c) takes the listed arm" "listed" case-alternatives.sh advanced
replay_clean "case a|b|c) falls through to the default arm" "default" case-alternatives.sh other
replay_clean "if (( a > 0 && b >= a )) skips the branch" "" arithmetic-and.sh 0 2
replay_clean "if (( a > 0 && b >= a )) takes the branch" "limit" arithmetic-and.sh 2 2
replay_clean "an undefined call on a path that does not run" "survived" undefined-call.sh no

echo "=== an exercised undefined call ==="
check_eq "the caller hides the failure" "$(bash "$FIXTURES/undefined-call.sh" yes 2>&1)" "survived"
rc=0; report="$(fakes_assert_no_undefined_commands 2>&1)" || rc=$?
check_eq "the world assertion fails anyway" "$rc" "1"
if [[ "$report" == *"no_such_fn"*"undefined-call.sh:"* ]]; then
  pass "the failure names the function and its call site"
else
  fail "the failure names the function and its call site (got: $report)"
fi
if [[ "$report" != *"secret-argument"* ]]; then pass "arguments are not recorded"; else fail "arguments are not recorded"; fi
rc=0; err="$(bash -c 'no_such_fn' 2>&1)" || rc=$?
check_eq "an undefined call still returns 127 and says so" "$rc:$err" "127:no_such_fn: command not found"

# macOS /bin/bash 3.2 never runs the handler; the captured log is the evidence.
if [[ "$(/bin/bash -c 'echo "${BASH_VERSINFO[0]}"' 2>/dev/null)" == 3 ]]; then
  : > "$FAKE_ROOT/logs/undefined-commands.log"
  /bin/bash -c 'no_such_fn' 2> "$TMP/old-bash.err" || true
  rc=0
  report="$(/bin/bash -c 'root="$FAKE_ROOT"; source "$1"; FAKE_ROOT="$root"; fakes_assert_no_undefined_commands "$2"' \
    _ "$SCRIPT_DIR/fakes/lib.sh" "$TMP/old-bash.err" 2>&1)" || rc=$?
  if [[ "$rc" == 1 && "$report" == *no_such_fn* ]]; then
    pass "bash 3.2: the captured log names the function"
  else
    fail "bash 3.2: the captured log names the function (rc=$rc: $report)"
  fi
fi

echo ""
echo "Passed: $PASS  Failed: $FAIL"
(( FAIL == 0 ))
