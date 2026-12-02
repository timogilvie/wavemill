#!/usr/bin/env bash
# Golden journey (HOK-3547): a review that ends not_ready with one fixable
# blocker and no typed findings goes back to coding through the bounded
# stage-failure route, and a later review cannot pass that head without
# saying what happened to the blocker.
#
# Before HOK-3547 the first verdict was parked as terminal ("Configuration or
# policy review required"), and an operator re-review let a second judge
# return ready with the blocker unaddressed (HOK-3537, PR #1928).
#
# Oracles (none of them is "the PR merged"):
#   - review 1 (not_ready, blockerCount 1, no findings[]) failed the review
#     stage and relaunched coding through code-failure (review-blocking-finding)
#     with the blocker recorded as an obligation;
#   - review 2 (ready, no account of the blocker) was refused by the ready gate
#     and went back to coding the same way, never paging the operator;
#   - review 3 saw the obligation, recorded it fixed, and the ledger cleared;
#   - no operator attention was needed.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-blocker-finding journey: $reason"
  exit 0
fi

ISSUE="JRN-3547"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-blocker-finding/fake-agent" && pwd)"
journey_init review-blocker-finding
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" "Record journey output" Todo

journey_start_monitor
journey_set_tick_budget 60

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_launches() { local n; n="$(grep -c "review-launch issue=$ISSUE " "$FAKE_AGENT_LOG" 2>/dev/null)" || true; [[ "${n:-0}" -ge "$1" ]]; }

journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning"           phase_is planning
journey_wait_until "$ISSUE" 10 "coding launched"                       phase_is coding
journey_wait_until "$ISSUE" 8  "first review launched"                 review_launches 1
journey_wait_until "$ISSUE" 20 "second review launched after a fix"    review_launches 2
journey_wait_until "$ISSUE" 20 "third review launched after a fix"     review_launches 3
journey_wait_until "$ISSUE" 30 "PR merged by tend"                     journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"               journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the not_ready blocker went back to coding through code-failure" \
  grep -q "coding failed (review-blocking-finding, code-failure)" "$JOURNEY_TMP/logs/status.log"
# Count launches from the agent CLI's own launch line: the fixture's
# relaunch line is written after the fake's startup sleep, and a relaunched
# coder can be torn down before then on a slow runner.
journey_assert "both refusals relaunched coding (two remediation launches)" \
  test "$(grep -c "phase=coding issue=$ISSUE wt=" "$FAKE_AGENT_LOG")" = "3"
journey_assert "the remediation coder started with the blocker on the ledger" \
  grep -Eq "phase=coding issue=$ISSUE relaunch=yes obligations=\[\"rb-[0-9a-f]{12}\"\]" "$FAKE_AGENT_LOG"
journey_assert "the second judge's unaccounted ready verdict was refused" \
  grep -Eq "review-launch issue=$ISSUE n=3 obligations=\[\"rb-[0-9a-f]{12}\"\]" "$FAKE_AGENT_LOG"
journey_assert "no refusal was parked as a policy verdict" \
  bash -c '! grep -q "Configuration or policy review required" "$1"' _ "$JOURNEY_TMP/logs/status.log"
journey_assert "the agent CLI got exactly three review launches" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "3"
journey_assert "no operator attention needed" test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert_landed "$ISSUE"

journey_finish
