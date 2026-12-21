#!/usr/bin/env bash
# Golden journey: a merged task whose cleanup archive step keeps failing
# escalates to operator attention through bounded_retry_increment — not a
# private counter — and no "Cleanup retry budget exhausted" string is ever
# emitted (HOK-3680 replaying HOK-3480).
#
# Mechanism: archive-task-evidence.ts is intercepted via the npx() function
# hook so archive_stage_artifacts fails on every attempt. The first failure
# charges bounded_retry_increment (cleanup-decision-job bucket). With
# WAVEMILL_ASYNC_CHECK_JOB_RETRY_LIMIT=1 the second cleanup pass detects
# exhaustion via _async_check_retry_gate and routes through
# escalate_operator_attention → .needs-attention.
#
# archive_stage_artifacts is called unconditionally in cleanup_completed_task
# before any "reap" vs "archive-and-reap" branch, so the interceptor fires
# regardless of how the TS decider classified the task.
# wavemill_run_tool routes through the npx() shell function when one is
# defined (declare -F npx); defining it in MONITOR_ENV makes it available
# to both the monitor process and its background async jobs.
#
# Oracles:
#   - "cleanup held (cleanup-decision-exhausted)" appears in monitor log
#   - .needs-attention carries "Cleanup-decision exhausted"
#   - no "Cleanup retry budget exhausted" string anywhere
#   - task row is retained (escalated, not reaped)
set -euo pipefail
source "$(dirname "$0")/harness.sh"
source "$JOURNEY_INSTALL_DIR/tests/lib/state-fixtures.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP terminal-cleanup-physical-failure-escalates journey: $reason"; exit 0; fi

ISSUE="JRN-7"
SLUG="jrn-7-terminal-cleanup-physical-failure"
BRANCH="task/$SLUG"
journey_init terminal-cleanup-physical-failure-escalates

git -C "$REPO_DIR" checkout -q "$JOURNEY_INTEGRATION_BRANCH"
mkdir -p "$REPO_DIR/features/$SLUG"
printf 'task work\n' > "$REPO_DIR/features/$SLUG/work.txt"
git -C "$REPO_DIR" add -f "features/$SLUG/work.txt"
git -C "$REPO_DIR" commit -q -m "task work"
git -C "$REPO_DIR" push -q origin "$JOURNEY_INTEGRATION_BRANCH"
BASE_SHA="$(git -C "$REPO_DIR" rev-parse "refs/remotes/origin/$JOURNEY_INTEGRATION_BRANCH")"

fakes_origin_branch "$BRANCH" "$JOURNEY_INTEGRATION_BRANCH"
fakes_gh_state \
  '.prs["1"] = {number: 1, title: "JRN-7 terminal cleanup test", body: "", headRefName: $branch,
    baseRefName: $base, headRefOid: $head, observedHead: $head, state: "MERGED", isDraft: false,
    labels: [], createdAt: "2026-12-14T10:00:00Z", updatedAt: "2026-12-14T11:00:00Z",
    mergedAt: "2026-12-14T11:00:00Z", mergeCommitOid: $sha} | .nextPr = 2' \
  --arg branch "$BRANCH" --arg base "$JOURNEY_INTEGRATION_BRANCH" \
  --arg head "$BASE_SHA" --arg sha "$BASE_SHA"
fakes_linear_add_issue "$ISSUE" "Terminal cleanup physical step failure" Done

WORKTREE="$WORKTREE_ROOT/$SLUG"
git -C "$REPO_DIR" worktree add -q -b "$BRANCH" "$WORKTREE" "$BASE_SHA"

# Provide a valid ready result so the monitor does not raise merged-before-ready
# attention before the cleanup exhaustion path can fire.
mkdir -p "$WORKTREE/features/$SLUG"
printf '{"status":"completed","artifacts":{"verdict":"pass"}}\n' \
  > "$WORKTREE/features/$SLUG/.ready-result.json"

fixture_workflow_state "$STATE_FILE" "$ISSUE" \
  slug="$SLUG" branch="$BRANCH" worktree="$WORKTREE" pr=1 status=merged phase=done \
  lifecycle:="$(jq -cn --arg base "$JOURNEY_INTEGRATION_BRANCH" \
    '{schemaVersion: 1, workflowOutcome: "merged", resourceDisposition: "verification-required",
      retention: {reason: "verification-required"},
      launchContract: {baseBranch: $base,
        remoteBranchDeletionPolicy: {allowed: false, mode: "manual-verification"}}}')"

# Intercept archive-task-evidence.ts so archive_stage_artifacts fails on every
# attempt, charging bounded_retry_increment. With limit=1 the second cleanup
# pass hits exhaustion and raises operator attention.
# wavemill_run_tool checks declare -F npx and routes through it; the monitor
# sources MONITOR_ENV at startup, defining the function in its shell context.
cat >> "$MONITOR_ENV" <<'EOF'
npx() {
  if [[ "${2:-}" == *archive-task-evidence* ]]; then
    printf 'journey: archive-task-evidence intercepted; forcing archive failure\n' >&2
    return 1
  fi
  # Use the same node --experimental-strip-types path that wavemill_run_tool
  # would have used without the npx() intercept, so all other tools work
  # exactly as they would in production. ${@:2} skips the leading "tsx" arg.
  node --experimental-strip-types --no-warnings "${@:2}"
}
WAVEMILL_ASYNC_CHECK_JOB_RETRY_LIMIT=1
EOF

journey_start_monitor
journey_set_tick_budget 30

FEATURE_DIR="$WORKTREE/features/$SLUG"
cleanup_exhausted() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' \
    "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -q "cleanup held.*cleanup-decision-exhausted"
}
task_still_registered() {
  jq -e --arg i "$ISSUE" '.tasks[$i] != null' "$STATE_FILE" >/dev/null 2>&1
}

journey_wait_until "$ISSUE" 30 \
  "cleanup-decision exhausted → bounded-retry hold logged" cleanup_exhausted

echo ""
echo "assertions:"
journey_assert "task row still present (escalated, not reaped)" task_still_registered
journey_assert "no 'Cleanup retry budget exhausted' string in monitor output" \
  bash -c '! sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" "$2" 2>/dev/null \
    | grep -q "Cleanup retry budget exhausted"' _ \
  "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"
journey_assert "cleanup-decision held with exhaustion reason in monitor log" \
  bash -c 'sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" "$2" 2>/dev/null \
    | grep -q "cleanup held.*cleanup-decision-exhausted"' _ \
  "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"
journey_assert ".needs-attention carries the Cleanup-decision exhausted reason" \
  grep -q "Cleanup-decision exhausted" "$FEATURE_DIR/.needs-attention"
journey_assert_no_unhandled_fake_calls
journey_finish
