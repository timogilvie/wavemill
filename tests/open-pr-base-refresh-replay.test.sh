#!/usr/bin/env bash
# Replay fixture for the #2021 incident (HOK-3787/HOK-3796):
#
#   PR #2021 sat green, carried no wm:ready label, and was parked in
#   needs-user (spend budget) when a sibling PR merged and moved
#   auto/integration out from under it. Nothing refreshed the branch: it
#   was never in the tend lane, never hit a Ready failure, and the
#   observer's threshold (BEHIND_BASE_THRESHOLD_COMMITS=5) never fires for
#   a 1-commit drift. The operator found it behind by hand ~10h later.
#
# HOK-3796's fix: `monitor_open_pr_base_refresh_tick` runs the one
# behind-base decision (`isAncestor` folded into `updateBranchWithBase`,
# via `try_update_branch_from_base`) for every registered task PR,
# unconditionally of phase, label, or attention state.
#
# This fixture reproduces the exact incident shape — green CI, unlabelled
# PR, workflow status needs-user, branch one commit behind after a second
# PR merges — and asserts one tick refreshes the branch (the merge commit
# lands and is pushed to the bare origin, standing in for "CI re-running on
# the new head") with zero operator touches: no bounded-retry spend, no
# operator-attention escalation.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local name="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

extract_function() {
  local source_file="$1" function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture = 1; depth = 0 }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$source_file"
}

# shellcheck source=../shared/lib/wavemill-run-tool.sh
source "$REPO_DIR/shared/lib/wavemill-run-tool.sh"
# shellcheck source=../shared/lib/bounded-retry.sh
source "$REPO_DIR/shared/lib/bounded-retry.sh"

FUNC_FILE="$TEST_TMP/funcs.sh"
: > "$FUNC_FILE"
extract_function "$REPO_DIR/shared/lib/wavemill-common.sh" "monitor_task_registered" >> "$FUNC_FILE"
printf '\n' >> "$FUNC_FILE"
for fn in \
  pass_task_field \
  effective_task_base_branch \
  ready_state_dir \
  read_stage_status \
  try_update_branch_from_base \
  monitor_open_pr_base_refresh_interval \
  monitor_open_pr_base_refresh_tick \
  _open_pr_base_refresh_one; do
  body="$(extract_function "$MONITOR_SCRIPT_FILE" "$fn")"
  [[ -n "$body" ]] || { echo "FAIL: could not extract $fn" >&2; exit 1; }
  printf '%s\n\n' "$body" >> "$FUNC_FILE"
done
cat >> "$FUNC_FILE" <<'STUB'
read_state_value() {
  local default="$1"
  shift
  if [[ ! -r "${STATE_FILE:-}" || ! -s "${STATE_FILE:-}" ]]; then
    printf '%s\n' "$default"
    return 0
  fi
  jq -r "$@" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$default"
}
ESCALATE_CALLS_FILE="${ESCALATE_CALLS_FILE:-/dev/null}"
escalate_operator_attention() {
  printf 'call: %s\n' "$*" >> "$ESCALATE_CALLS_FILE"
  return 0
}
RETRY_INCREMENT_CALLS_FILE="${RETRY_INCREMENT_CALLS_FILE:-/dev/null}"
bounded_retry_increment() {
  printf 'call: %s\n' "$*" >> "$RETRY_INCREMENT_CALLS_FILE"
}
log_warn() { :; }
STUB
# shellcheck disable=SC1090
source "$FUNC_FILE"

# ── Fixture: bare origin + task worktree, exactly matching the incident. ──
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com

ORIGIN="$TEST_TMP/origin.git"
git init -q --bare --initial-branch=auto/integration "$ORIGIN"

SEED="$TEST_TMP/seed"
git init -q -b auto/integration "$SEED"
git -C "$SEED" commit -q --allow-empty -m base
git -C "$SEED" push -q "$ORIGIN" HEAD:refs/heads/auto/integration

WORKTREE_ROOT="$TEST_TMP/worktrees"
SLUG="hok-2021-fixture"
WT_DIR="$WORKTREE_ROOT/$SLUG"
mkdir -p "$WORKTREE_ROOT"
git clone -q "$ORIGIN" "$WT_DIR"
git -C "$WT_DIR" checkout -q -b task/hok-2021
printf 'work\n' > "$WT_DIR/f.txt"
git -C "$WT_DIR" add f.txt
git -C "$WT_DIR" commit -q -m work
git -C "$WT_DIR" push -q -u origin task/hok-2021

# A second PR merges and moves auto/integration out from under #2021 —
# the exact incident trigger.
ADVANCE="$TEST_TMP/advance"
git clone -q -b auto/integration "$ORIGIN" "$ADVANCE"
git -C "$ADVANCE" commit -q --allow-empty -m "second PR merges"
git -C "$ADVANCE" push -q origin auto/integration

# Task state: green CI, no wm:ready label (irrelevant to this decision —
# it is read nowhere in this path), parked in needs-user.
STATE_DIR="$TEST_TMP/state"
mkdir -p "$STATE_DIR"
STATE_FILE="$STATE_DIR/workflow-state.json"
cat > "$STATE_FILE" <<JSON
{"tasks":{"HOK-2021":{"status":"needs-user","baseBranch":"auto/integration"}}}
JSON

declare -A BRANCH_BY_ISSUE=() SLUG_BY_ISSUE=() PR_BY_ISSUE=()
BRANCH_BY_ISSUE["HOK-2021"]="task/hok-2021"
SLUG_BY_ISSUE["HOK-2021"]="$SLUG"
PR_BY_ISSUE["HOK-2021"]="2021"

DRY_RUN=false
OPEN_PR_BASE_REFRESH_INTERVAL_SECONDS=1
ESCALATE_CALLS_FILE="$TEST_TMP/escalate-calls"
RETRY_INCREMENT_CALLS_FILE="$TEST_TMP/retry-increment-calls"
: > "$ESCALATE_CALLS_FILE"
: > "$RETRY_INCREMENT_CALLS_FILE"

before_head="$(git -C "$ORIGIN" rev-parse task/hok-2021)"

monitor_open_pr_base_refresh_tick

after_head="$(git -C "$ORIGIN" rev-parse task/hok-2021)"

if [[ "$after_head" != "$before_head" ]]; then
  pass "one tick refreshed the branch head on the bare origin"
else
  fail "one tick refreshed the branch head on the bare origin"
fi

if git -C "$ORIGIN" merge-base --is-ancestor auto/integration task/hok-2021; then
  pass "task branch now contains the new auto/integration tip"
else
  fail "task branch now contains the new auto/integration tip"
fi

check_eq "no operator-attention escalation" "$(wc -l < "$ESCALATE_CALLS_FILE" | tr -d ' ')" "0"
check_eq "no bounded-retry spend on a clean refresh" "$(wc -l < "$RETRY_INCREMENT_CALLS_FILE" | tr -d ' ')" "0"

echo ""
echo "--- open-pr-base-refresh-replay: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
