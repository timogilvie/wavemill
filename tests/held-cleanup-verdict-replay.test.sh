#!/usr/bin/env bash
# A retained terminal task is decided once and then held.
#
# Replays 30 monitor passes over a merged task whose cleanup decider answers
# `retain`, through the real cleanup path (monitor_cleanup_episode_skip ->
# cleanup_completed_task -> cleanup_decision_launch_job), the real condition
# reconciler and the tick clock seam. Only the decider tool is scripted.
#
#   - one warning for the verdict, not one per pass
#   - the monitor step never fails (a held verdict is not an error)
#   - no second decision job while the verdict stands
#   - exactly one new decision once the recheck deadline passes
#   - an operator event buys exactly one more
#   - a decider that cannot run is still a failure, announced once

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS_DIR="$(mktemp -d)"
trap 'rm -rf "$HARNESS_DIR"' EXIT

# One monitor pass is one minute; the recheck interval is ten.
export WAVEMILL_TICK_CLOCK_FILE="$HARNESS_DIR/tick-clock"
export WAVEMILL_TICK_CLOCK_SECONDS=60
export WAVEMILL_RETAINED_CHECK_INTERVAL_SECONDS=600
source "$SCRIPT_DIR/../shared/lib/mill-clock.sh"
source "$SCRIPT_DIR/fixtures/monitor-perf/async-harness.sh"
source "$SCRIPT_DIR/lib/state-fixtures.sh"
eval "$(harness_extract_function monitor_cleanup_episode_skip)"

ISSUE="HOK-7504"
SLUG="retained-task"
WORKTREE_ROOT="$HARNESS_DIR/worktrees"
WT="$WORKTREE_ROOT/$SLUG"
FEATURE_DIR="$WT/features/$SLUG"
JOB_ID="cleanup-decision-$ISSUE"
declare -A BRANCH_BY_ISSUE=()
set_window_attention_state() { harness_record "attention-state $2"; }

# The decider is the external edge. It writes its verdict to --out, or fails
# when the scripted verdict is empty.
DECIDER_VERDICT=""
wavemill_run_tool() {
  if [[ "$1" != "decide-terminal-cleanup.ts" ]]; then
    _harness_tool "$@"
    return $?
  fi
  harness_record "decider-run"
  local out=""
  while (( $# > 0 )); do
    [[ "$1" == "--out" ]] && out="$2"
    shift
  done
  [[ -n "$DECIDER_VERDICT" ]] || return 1
  printf '%s\n' "$DECIDER_VERDICT" > "$out"
}

new_task() {
  rm -rf "$WT" "$STATE_FILE" "$STATE_DIR/async-jobs" "$WAVEMILL_TICK_CLOCK_FILE"
  : > "$HARNESS_LOG"
  mkdir -p "$FEATURE_DIR"
  git -C "$WT" init -q
  git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m one
  fixture_workflow_state "$STATE_FILE" "$ISSUE" slug="$SLUG" branch="task/$SLUG" worktree="$WT" \
    status=merged phase=merged
  BRANCH_BY_ISSUE=(["$ISSUE"]="task/$SLUG")
}

# One monitor pass over the task: reconcile markers, then the terminal-cleanup
# step exactly as monitor_issue_state orders it. A non-zero cleanup is what the
# monitor reports as a failed step.
monitor_pass() {
  reconcile_condition_markers_tick
  if ! monitor_cleanup_episode_skip "$ISSUE" "$SLUG" ""; then
    cleanup_completed_task "$ISSUE" "$SLUG" "post-review cleanup" || harness_record "step-failed rc=$?"
  fi
  harness_wait_job "$JOB_ID"
  # The tracked-job poll charges a failed job to its retry budget.
  local result="$STATE_DIR/async-jobs/$JOB_ID/job-result.json"
  if [[ -f "$result" && "$(jq -r '.ok' "$result")" == "false" ]]; then
    handle_check_job_failure "$JOB_ID" cleanup-decision failed job_failed "$result"
    rm -f "$result"
  fi
  mill_clock_advance_tick
}
run_passes() { local i; for (( i = 0; i < $1; i++ )); do monitor_pass; done; }

echo "=== retain verdict: decided once across 30 passes ==="
new_task
DECIDER_VERDICT='{"action":"retain","decision":{"refusalReason":"dirty_worktree"}}'
run_passes 8
assert_eq "one decision before the deadline" "1" "$(harness_count "decider-run")"
assert_eq "one warning for the verdict" "1" "$(harness_count "^warn .*cleanup held")"
assert_eq "the task is recorded as retained" "retained" \
  "$(jq -r --arg i "$ISSUE" '.tasks[$i].lifecycle.resourceDisposition' "$STATE_FILE")"
assert_eq "the retention reason is the decider's" "dirty_worktree" \
  "$(jq -r --arg i "$ISSUE" '.tasks[$i].lifecycle.retention.reason' "$STATE_FILE")"
assert_eq "the worktree is untouched" "yes" "$([[ -d "$WT/.git" ]] && echo yes || echo no)"
run_passes 22
assert_eq "30 passes: the monitor step never failed" "0" "$(harness_count "step-failed")"
assert_eq "30 passes: no error line" "0" "$(harness_count "^error ")"
assert_eq "30 passes: one new decision per elapsed deadline" "3" "$(harness_count "decider-run")"
assert_eq "30 passes: one warning per decision" "3" "$(harness_count "^warn .*cleanup held")"
assert_eq "30 passes: the task still exists" "true" "$(jq -r --arg i "$ISSUE" '.tasks | has($i)' "$STATE_FILE")"

echo "=== operator event: exactly one re-decision ==="
new_task
run_passes 4
assert_eq "held after the first decision" "1" "$(harness_count "decider-run")"
operator_event_record "$FEATURE_DIR" "re-review" "$ISSUE"
run_passes 4
assert_eq "the event buys one new decision" "2" "$(harness_count "decider-run")"
assert_eq "and it is announced once" "2" "$(harness_count "^warn .*cleanup held")"

echo "=== a new head is new input ==="
new_task
run_passes 4
harness_commit "$WT" moved >/dev/null
run_passes 4
assert_eq "the new head is decided once" "2" "$(harness_count "decider-run")"

echo "=== a decider that cannot run is a failure, held once exhausted ==="
new_task
DECIDER_VERDICT=""
run_passes 30
assert_eq "the retry budget bounds the attempts" "$ASYNC_CHECK_JOB_RETRY_LIMIT" "$(harness_count "decider-run")"
assert_eq "exhaustion is announced once" "1" "$(harness_count "^warn .*cleanup held (cleanup-decision-exhausted)")"
assert_eq "exhaustion reaches the operator once" "1" "$(harness_count "^attention Cleanup-decision exhausted")"
assert_eq "an undecided task is not recorded as retained" "verification-required" \
  "$(jq -r --arg i "$ISSUE" '.tasks[$i].lifecycle.resourceDisposition' "$STATE_FILE")"
assert_eq "the worktree is untouched" "yes" "$([[ -d "$WT/.git" ]] && echo yes || echo no)"

harness_finish
