#!/usr/bin/env bash
# Golden journey (HOK-3529): a last-pass blocker gets one automatic verification.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-final-verification journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-final-verification/fake-agent" && pwd)"
journey_init review-final-verification
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 8 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 12 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 12 "review launched" phase_is review

feature="$(journey_feature_dir "$ISSUE")"
capture_review_evidence() {
  [[ -f "$feature/.journey-verified-review.json" ]] \
    && cp "$feature/.journey-verified-review.json" "$JOURNEY_TMP/verified-review.json" \
    && cp "$feature/.journey-review-events" "$JOURNEY_TMP/review-events.txt"
}
verification_published() {
  [[ "$(fakes_gh_pr_field 1 title)" == "$ISSUE: verified final review" ]] \
    && [[ "$(fakes_gh_pr_field 1 headRefOid)" != "" ]]
}
journey_wait_until "$ISSUE" 30 "verified review result published as a PR" verification_published
capture_review_evidence || journey_fail "verification evidence was not available before reaping"
journey_wait_until "$ISSUE" 20 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
journey_assert "verification result records the fourth invocation" \
  test "$(jq -r '.iterations' "$JOURNEY_TMP/verified-review.json")" = 4
journey_assert "third ordinary pass found a blocker and committed its fix before verification" \
  test "$(cat "$JOURNEY_TMP/review-events.txt")" = $'three ordinary review iterations completed; third found one blocker\nblocker fix committed at iteration 3\nverification-only invocation passed'
journey_assert "PR carries the verified head" \
  test "$(jq -r '.reviewHeadSha' "$JOURNEY_TMP/verified-review.json")" = "$(fakes_gh_pr_field 1 headRefOid)"
journey_assert "no operator attention was needed" test "$JOURNEY_SAW_ATTENTION" = 0

journey_finish
