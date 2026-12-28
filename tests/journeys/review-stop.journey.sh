#!/usr/bin/env bash
# HOK-3746: a review voluntary stop (own turn ended, no verdict) is
# classified from the typed exit fact, not stamp-wording regexes. Before this
# change the settle fell through `detectFailureKind`'s coding-only regexes to
# `native-unclassified` (the HOK-3688 14:32 stop). It must now resolve
# `review-no-output`, relaunch once under stage-failure-review, and merge
# with zero operator touches.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP review-stop journey: $reason"; exit 0; fi
ISSUE=JRN-1
export FAKE_AGENT_SCRIPT_DIR="$JOURNEY_HARNESS_DIR/fixtures/review-stop/fake-agent"
journey_init review-stop
journey_set_approval_budget 1
journey_set_tick_budget 120
fakes_linear_add_issue "$ISSUE" 'Add journey output file' Todo
journey_start_monitor
journey_wait_until "$ISSUE" 15 'backlog offers task' journey_backlog_offers "$ISSUE"
journey_command 'select 1'
journey_wait_until "$ISSUE" 65 'task merged after a reviewer retry' journey_pr_merged
journey_wait_until "$ISSUE" 12 'task reaped' journey_task_reaped "$ISSUE"
journey_assert 'the voluntary stop routed through stage-failure-review' \
  journey_mill_logged "review agent stopped incomplete (agent-idle-after-launch) - routing to stage-failure-review"
journey_assert 'never misclassified as native-unclassified (the HOK-3688 bug)' \
  journey_mill_not_logged 'native-unclassified'
journey_assert 'one relaunch' test "$(journey_agent_launch_count "$ISSUE" review)" = 2
journey_assert 'no operator recovery' test "$(journey_approval_count)" = 1
journey_assert_landed "$ISSUE"
journey_finish
