#!/usr/bin/env bash
# protects: a task parked in needs-user with a green, unlabelled PR falls
# behind its base while awaiting a human merge (HOK-3796, replaying the
# #2021 incident) — one monitor tick after the base advances refreshes the
# branch with zero operator touches. Drives `monitor_open_pr_base_refresh_tick`
# + the real `update-branch-with-base.ts` CLI directly against a bare git
# remote, so this journey only needs real git — no tmux/gh/Linear.
set -euo pipefail

JOURNEY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$JOURNEY_DIR/../.." && pwd)"
LIB_DIR="$ROOT/shared/lib"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/journey-open-pr-base-refresh.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }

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

# shellcheck source=../../shared/lib/wavemill-run-tool.sh
source "$LIB_DIR/wavemill-run-tool.sh"
# shellcheck source=../../shared/lib/bounded-retry.sh
source "$LIB_DIR/bounded-retry.sh"

FUNCS_FILE="$WORK/funcs.sh"
: > "$FUNCS_FILE"
extract_function "$LIB_DIR/wavemill-common.sh" "monitor_task_registered" >> "$FUNCS_FILE"
printf '\n' >> "$FUNCS_FILE"
for fn in \
  pass_task_field \
  effective_task_base_branch \
  ready_state_dir \
  read_stage_status \
  try_update_branch_from_base \
  monitor_open_pr_base_refresh_interval \
  monitor_open_pr_base_refresh_tick \
  _open_pr_base_refresh_one; do
  body="$(extract_function "$LIB_DIR/wavemill-monitor.sh" "$fn")"
  [[ -n "$body" ]] || fail "could not extract $fn"
  printf '%s\n\n' "$body" >> "$FUNCS_FILE"
done
cat >> "$FUNCS_FILE" <<'STUB'
read_state_value() {
  local default="$1"
  shift
  if [[ ! -r "${STATE_FILE:-}" || ! -s "${STATE_FILE:-}" ]]; then
    printf '%s\n' "$default"
    return 0
  fi
  jq -r "$@" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$default"
}
escalate_operator_attention() {
  printf 'call: %s\n' "$*" >> "$ESCALATE_CALLS_FILE"
  return 0
}
bounded_retry_increment() {
  printf 'call: %s\n' "$*" >> "$RETRY_INCREMENT_CALLS_FILE"
}
log_warn() { :; }
STUB
# shellcheck source=/dev/null
source "$FUNCS_FILE"

# ── A task parked in needs-user with a green, unlabelled PR. ──────────────
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com

ORIGIN="$WORK/origin.git"
git init -q --bare --initial-branch=auto/integration "$ORIGIN"

SEED="$WORK/seed"
git init -q -b auto/integration "$SEED"
git -C "$SEED" commit -q --allow-empty -m base
git -C "$SEED" push -q "$ORIGIN" HEAD:refs/heads/auto/integration

WORKTREE_ROOT="$WORK/worktrees"
SLUG="awaiting-merge-fixture"
WT_DIR="$WORKTREE_ROOT/$SLUG"
mkdir -p "$WORKTREE_ROOT"
git clone -q "$ORIGIN" "$WT_DIR"
git -C "$WT_DIR" checkout -q -b task/awaiting-merge
printf 'work\n' > "$WT_DIR/f.txt"
git -C "$WT_DIR" add f.txt
git -C "$WT_DIR" commit -q -m work
git -C "$WT_DIR" push -q -u origin task/awaiting-merge

STATE_DIR="$WORK/state"
mkdir -p "$STATE_DIR"
STATE_FILE="$STATE_DIR/workflow-state.json"
cat > "$STATE_FILE" <<JSON
{"tasks":{"HOK-9900":{"status":"needs-user","baseBranch":"auto/integration"}}}
JSON

declare -A BRANCH_BY_ISSUE=() SLUG_BY_ISSUE=() PR_BY_ISSUE=()
BRANCH_BY_ISSUE["HOK-9900"]="task/awaiting-merge"
SLUG_BY_ISSUE["HOK-9900"]="$SLUG"
PR_BY_ISSUE["HOK-9900"]="9900"

DRY_RUN=false
OPEN_PR_BASE_REFRESH_INTERVAL_SECONDS=1
ESCALATE_CALLS_FILE="$WORK/escalate-calls"
RETRY_INCREMENT_CALLS_FILE="$WORK/retry-increment-calls"
: > "$ESCALATE_CALLS_FILE"
: > "$RETRY_INCREMENT_CALLS_FILE"

# ── Tick 1: base has not moved yet — the branch stays untouched. ──────────
before_head="$(git -C "$ORIGIN" rev-parse task/awaiting-merge)"
monitor_open_pr_base_refresh_tick
after_tick1_head="$(git -C "$ORIGIN" rev-parse task/awaiting-merge)"
[[ "$after_tick1_head" == "$before_head" ]] || fail "tick 1 must leave the branch untouched (base has not moved)"

# ── A second PR merges, advancing the base between ticks — the condition
# this journey protects: the operator merges by hand, so nothing else in
# the mill would ever notice this task's PR fell behind.
ADVANCE="$WORK/advance"
git clone -q -b auto/integration "$ORIGIN" "$ADVANCE"
git -C "$ADVANCE" commit -q --allow-empty -m "second PR merges"
git -C "$ADVANCE" push -q origin auto/integration

# Clear the per-task interval stamp so tick 2 is not skipped by the
# interval gate (the journey asserts per-tick behavior, not real-time
# pacing).
rm -f "$WT_DIR/features/$SLUG/.open-pr-base-refresh-last-at" 2>/dev/null || true

# ── Tick 2: base is now behind — the branch is refreshed, unattended. ─────
monitor_open_pr_base_refresh_tick
after_tick2_head="$(git -C "$ORIGIN" rev-parse task/awaiting-merge)"
[[ "$after_tick2_head" != "$after_tick1_head" ]] || fail "tick 2 must push a refreshed head once the base has moved"
git -C "$ORIGIN" merge-base --is-ancestor auto/integration task/awaiting-merge \
  || fail "task branch must contain the new auto/integration tip after tick 2"

[[ "$(wc -l < "$ESCALATE_CALLS_FILE" | tr -d ' ')" == "0" ]] \
  || fail "zero operator-attention escalations expected across both ticks"
[[ "$(wc -l < "$RETRY_INCREMENT_CALLS_FILE" | tr -d ' ')" == "0" ]] \
  || fail "zero bounded-retry spend expected: this was a clean refresh, not a conflict"

echo "--- open-pr-base-refresh-awaiting-merge journey passed ---"
