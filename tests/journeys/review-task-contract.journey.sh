#!/usr/bin/env bash
# HOK-3758. An approved plan overrides the packet's acceptance criterion.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-task-contract journey: $reason"
  exit 0
fi

fixture="$(cd "$(dirname "$0")/fixtures/review-task-contract" && pwd)"
ISSUE="JRN-3758"
export FAKE_AGENT_SCRIPT_DIR="$fixture/fake-agent"
export JOURNEY_PLANNING_MODE=auto
journey_init review-task-contract
journey_write_config '{"mill":{"planningMode":"auto"}}'
journey_set_approval_budget 0
fakes_linear_add_issue_from_file "$fixture/issue.json"

review_saw_contract() { grep -Fq "$ISSUE verified approved review contract" "$FAKE_AGENT_LOG"; }

journey_start_monitor
journey_set_tick_budget 65
journey_wait_until "$ISSUE" 6 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 38 "review used the approved contract" review_saw_contract
journey_wait_until "$ISSUE" 16 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"

journey_assert "the mill approved the plan with zero human approvals" test "$(journey_approval_count)" = "0"
journey_assert "one coding and one review launch were sufficient" test "$(journey_agent_launch_count "$ISSUE" coding):$(journey_agent_launch_count "$ISSUE" review)" = "1:1"
journey_assert "the substantive reviewer produced a ready verdict" jq -e '.verdict == "ready"' "$FAKE_ROOT/logs/approved-review-result.json"
journey_assert_landed "$ISSUE"
journey_finish
