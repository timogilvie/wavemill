#!/usr/bin/env bash
# HOK-3670: the review assigns new coding work after initial retries were spent.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP remediation-retry-input journey: $reason"; exit 0; fi
ISSUE=JRN-3670
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/remediation-retry-input/fake-agent" && pwd)"
export WAVEMILL_CODING_OWNER_GRACE_SECONDS=0
export WAVEMILL_STAGE_FAILURE_MAX_ATTEMPTS=2
journey_init remediation-retry-input
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" 'Retry a new review assignment' Todo
journey_start_monitor
journey_set_tick_budget 120
journey_wait_until "$ISSUE" 10 'backlog offers task' journey_backlog_offers "$ISSUE"
journey_command 'select 1'
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
second_review_launched() { (( $(journey_agent_launch_count "$ISSUE" review) >= 2 )); }
journey_wait_until "$ISSUE" 44 'initial coding reached review after two retries' phase_is review
journey_wait_until "$ISSUE" 34 'fix-up retry reached the second review' second_review_launched
journey_wait_until "$ISSUE" 24 'PR merged after coding remediation retry' journey_pr_merged
journey_wait_until "$ISSUE" 8 'task reaped after merge' journey_task_reaped "$ISSUE"

echo 'assertions:'
journey_assert 'three initial coding launches and two fix-up launches' \
  test "$(journey_agent_launch_count "$ISSUE" coding)" = 5
journey_assert 'exactly one refused review assigned the fix-up' \
  test "$(journey_mill_log_count 'review refused on fixable findings')" = 1
journey_assert 'one plan approval was sufficient' test "$(journey_approval_count)" = 1
journey_assert_landed "$ISSUE"
journey_finish
