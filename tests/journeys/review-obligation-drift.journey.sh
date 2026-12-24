#!/usr/bin/env bash
# A late obligation needs fresh review even when the task head is unchanged.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP review-obligation-drift journey: $reason"; exit 0; fi

ISSUE=JRN-3753
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-obligation-drift/fake-agent" && pwd)"
journey_init review-obligation-drift
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" 'Verify a late review obligation' Todo
journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 8 'backlog offers task' journey_backlog_offers "$ISSUE"
journey_command 'select 1'
first_tool_verdict() {
  local dir
  dir="$(journey_feature_dir "$ISSUE" 2>/dev/null)" || return 1
  [[ -f "$dir/.journey-first-verdict" ]]
}
journey_wait_until "$ISSUE" 38 'tool verdict arrives while the reviewer is live' first_tool_verdict
feature_dir="$(journey_feature_dir "$ISSUE")"
(cd "$JOURNEY_INSTALL_DIR" && node --experimental-strip-types --input-type=module - "$feature_dir" <<'JS'
import { writeReviewBlockerObligations } from './shared/lib/review-blocker-obligations.ts';
writeReviewBlockerObligations(process.argv[2], [{
  id: 'rb-late', description: 'Verify the journey output is recorded.',
}]);
JS
)
journey_assert 'the stale review has opened no PR' test -z "$(journey_get_pr_number)"
journey_wait_until "$ISSUE" 32 'fresh verification merges the PR' journey_pr_merged
journey_wait_until "$ISSUE" 8 'task reaped after merge' journey_task_reaped "$ISSUE"
journey_assert 'the stale verdict triggered a review retry' \
  journey_mill_logged 'review relaunched after infrastructure recovery (category=review-obligations-changed)'
journey_assert 'the fresh review did not charge coding remediation' test "$(journey_agent_launch_count "$ISSUE" coding)" = 1
journey_assert 'exactly one replacement review was launched' test "$(journey_agent_launch_count "$ISSUE" review)" = 2
journey_assert_landed "$ISSUE"
journey_finish
