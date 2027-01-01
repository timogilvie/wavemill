#!/usr/bin/env bash
# HOK-3753. Hold when review upholds a coder dispute. The operator records the
# decision through stage-result-cli and the next review withdraws the blocker.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-blocker-dispute journey: $reason"
  exit 0
fi

ISSUE="JRN-3754"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-blocker-dispute/fake-agent" && pwd)"
journey_init review-blocker-dispute
journey_set_approval_budget 1
JOURNEY_EXPECT_ATTENTION=1
fakes_linear_add_issue "$ISSUE" "Record journey output" Todo
journey_start_monitor
journey_set_tick_budget 80

dispute_waiting() {
  local feature
  feature="$(journey_feature_dir "$ISSUE")" || return 1
  jq -e '.detail.escalationBasis == "operator-decision:review-blocker-dispute"' \
    "$feature/.needs-attention" >/dev/null 2>&1
}

journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 45 "upheld dispute waits for the operator" dispute_waiting
journey_assert "the dispute did not launch another coder" test "$(journey_agent_launch_count "$ISSUE" coding)" = "2"
feature="$(journey_feature_dir "$ISSUE")"
journey_assert "the worker command was rejected before the coder dispute" \
  grep -Fq 'Review adjudication requires a separate interactive operator terminal' "$feature/.journey-worker-adjudication"
blocker="$(jq -r '.obligations[0].id' "$feature/.review-blocker-obligations.json")"
# Run the operator command from the harness terminal, outside the task pane.
# script supplies the interactive terminal on headless runners.
adjudicate=(node --import tsx "$JOURNEY_INSTALL_DIR/tools/stage-result-cli.ts" adjudicate "$feature" review "$blocker"
  "The approved plan makes this operation optional. Verification confirms the documented behavior.")
if [[ "$(uname -s)" == "Darwin" ]]; then
  script -q /dev/null "${adjudicate[@]}"
else
  printf -v adjudicate_command '%q ' "${adjudicate[@]}"
  script -q -e -c "$adjudicate_command" /dev/null
fi
journey_assert "interactive operator adjudication was recorded" \
  jq -e '.obligations[0].dispute.actor == "operator"' "$feature/.review-blocker-obligations.json"
journey_wait_until "$ISSUE" 28 "PR merged after the review withdrew the blocker" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"
journey_assert "the operator decision triggered exactly one fresh review" test "$(journey_agent_launch_count "$ISSUE" review)" = "3"
journey_assert_landed "$ISSUE"
journey_finish
