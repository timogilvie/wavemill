#!/usr/bin/env bash
# Golden journey: a reviewer that follows the HOK-3690 prompt contract —
# appending the tool iteration and setting prTitle/prBody, without writing
# --status completed — results in a merged task with zero operator touches.
#
# Protects against: the mill failing to derive review completion from the
# tool verdict at head (decideReviewFinished), or stamping "settled without
# a result" for a reviewer that correctly wrote a tool iteration (REQ-F10).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-prompt-contract journey: $reason"
  exit 0
fi

ISSUE="JRN-3690"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-prompt-contract/fake-agent" && pwd)"
journey_init review-prompt-contract
fakes_linear_add_issue "$ISSUE" "Prompt contract review journey" Todo

journey_start_monitor
journey_set_tick_budget 80
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
monitor_logged() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -qF "$1"
}

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review
# The cross-PR revert guard adds ~300s before wm:ready is applied; widen the
# safety window so both steps survive it.
JOURNEY_WAIT_SAFETY_SECONDS=600
journey_wait_until "$ISSUE" 20 "task reached ready phase"    phase_is ready
journey_wait_until "$ISSUE" 20 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
journey_assert "mill did not stamp 'settled without a result' for a tool-iteration reviewer" \
  bash -c '! sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" "$2" 2>/dev/null | grep -qF "settled without a result"' _ \
    "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"
journey_assert "PR title matches what the reviewer recorded (prTitle in artifacts)" \
  test "$(fakes_gh_pr_field 1 title)" = "JRN-3690: prompt contract review"

journey_finish
