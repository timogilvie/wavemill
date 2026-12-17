#!/usr/bin/env bash
# Golden journey (HOK-3561): after an interrupted review leaves committed code
# but no PR, an operator re-review must retain the persisted review route rather
# than borrowing the coding task row's executor.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP re-review-no-pr-routed-reviewer journey: $reason"
  exit 0
fi

ISSUE="JRN-3561"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/re-review-no-pr-routed-reviewer/fake-agent" && pwd)"
journey_init re-review-no-pr-routed-reviewer
fakes_linear_add_issue "$ISSUE" "Retain reviewer route on no-PR re-review" Todo
journey_set_tick_budget 100
journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_launches() { journey_agent_launch_count "$ISSUE" review; }
manual_review_launched() { [[ "$(review_launches)" -ge 2 ]]; }
reviewer_route_is_persisted() {
  [[ "$(sed -n '2p' "$FAKE_ROOT/review-launches" 2>/dev/null)" == *"model=claude-sonnet-5"* ]]
}

journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 10 "first review launched without a PR" phase_is review
# The first reviewer intentionally settles without a verdict or PR.  This is
# the operator's recovery input, not an automatic retry.
journey_command "re-review $ISSUE"
journey_wait_until "$ISSUE" 20 "manual no-PR re-review launched" manual_review_launched
journey_wait_until "$ISSUE" 20 "manual reviewer retained persisted route" reviewer_route_is_persisted
journey_wait_until "$ISSUE" 25 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "manual no-PR re-review launched a second reviewer" test "$(review_launches)" -ge 2
journey_assert "manual re-review used the persisted Claude review model, not the coder row" reviewer_route_is_persisted
journey_assert_landed "$ISSUE"
journey_finish
