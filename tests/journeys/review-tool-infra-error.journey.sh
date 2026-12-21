#!/usr/bin/env bash
# Golden journey: a review tool infra error (ETIMEDOUT, no reviewIterations)
# is routed through relaunch_review_after_infra_recovery, not stage-failure-review.
#
# Protects against: an infra error written via the currentHeadErrorFallback
# path being misclassified as a code-failure or no-usable-verdict, or the
# mill failing to route it to the infra recovery relaunch path (HOK-3690).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-tool-infra-error journey: $reason"
  exit 0
fi

ISSUE="JRN-3691"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-tool-infra-error/fake-agent" && pwd)"
journey_init review-tool-infra-error
fakes_linear_add_issue "$ISSUE" "Review tool infra error recovery journey" Todo

journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_runs() { cat "$(journey_feature_dir "$ISSUE")/.journey-review-runs" 2>/dev/null || echo 0; }
review_relaunched() { (( $(review_runs) >= 2 )); }
monitor_logged() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -qF "$1"
}

journey_wait_until "$ISSUE" 5  "task launched into planning"            phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"                        phase_is coding
journey_wait_until "$ISSUE" 8  "first review launched"                  phase_is review
# The recovery coordinator can take 300–500s; the cross-PR revert guard adds
# another ~300s before wm:ready is applied. Use a wide safety window for both.
JOURNEY_WAIT_SAFETY_SECONDS=600
journey_wait_until "$ISSUE" 20 "review relaunched after infra recovery"  review_relaunched
journey_wait_until "$ISSUE" 20 "task reached ready phase"               phase_is ready
journey_wait_until "$ISSUE" 20 "PR merged by tend"                      journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"                journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
journey_assert "monitor logged infra recovery relaunch" \
  monitor_logged "review relaunched after infrastructure recovery"
journey_assert "review was not routed to stage-failure-review (code-failure bucket)" \
  bash -c '! sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" "$2" 2>/dev/null | grep -qF "stage-failure-review"' _ \
    "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"
journey_assert "review settled 'without a result' was not logged (error used currentHeadErrorFallback)" \
  bash -c '! sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" "$2" 2>/dev/null | grep -qF "settled without a result"' _ \
    "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"

journey_finish
