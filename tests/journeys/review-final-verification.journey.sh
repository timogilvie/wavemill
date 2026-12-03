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

# This behavioral replay is the executable counterpart of the recorded
# HOK-3525 incident. Keep the fixture linked to the assertions below so the
# incident evidence cannot become a detached static record.
REPLAY_FIXTURE="$JOURNEY_INSTALL_DIR/tests/fixtures/incident-replay/real/hok3525-final-review-fix-unverified.json"
journey_assert "incident fixture declares this journey" \
  test "$(jq -r '.journey' "$REPLAY_FIXTURE")" = "review-final-verification"
journey_assert "incident fixture records the unverified final finding" \
  jq -e '.failure.detail | contains("no verification pass ran")' "$REPLAY_FIXTURE" >/dev/null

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
journey_assert_landed "$ISSUE"
attention_before_unresolved="$JOURNEY_SAW_ATTENTION"

# Pair the successful automatic verification with an unresolved verification:
# it must publish no second task PR. Since HOK-3547 a fixable not_ready blocker
# is not parked for the operator: the review stage fails with the blocker
# recorded as an open obligation and coding is relaunched to fix it.
UNRESOLVED_ISSUE="JRN-2"
phase_is_unresolved() { [[ "$(journey_task_field "$UNRESOLVED_ISSUE" phase)" == "$1" ]]; }
fakes_linear_add_issue "$UNRESOLVED_ISSUE" "Leave final review blocker unresolved" Todo
journey_wait_until "$UNRESOLVED_ISSUE" 5 "backlog offers $UNRESOLVED_ISSUE" journey_backlog_offers "$UNRESOLVED_ISSUE"
journey_command "select 1"
journey_wait_until "$UNRESOLVED_ISSUE" 8 "unresolved task launched into planning" phase_is_unresolved planning
journey_wait_until "$UNRESOLVED_ISSUE" 12 "unresolved task launched into coding" phase_is_unresolved coding
journey_wait_until "$UNRESOLVED_ISSUE" 12 "unresolved task launched into review" phase_is_unresolved review
unresolved_feature="$(journey_feature_dir "$UNRESOLVED_ISSUE")"
unresolved_refused() {
  jq -e '.status == "failed"
      and .artifacts.failureKind == "review-blocking-finding"
      and (tostring | contains("blockers=1") and contains("default namespace remains user scoped"))' \
    "$unresolved_feature/.review-result.json" >/dev/null 2>&1 \
    && cp "$unresolved_feature/.review-result.json" "$JOURNEY_TMP/unresolved-review.json"
}
journey_wait_until "$UNRESOLVED_ISSUE" 12 "unresolved verification fails review with blocker evidence" unresolved_refused
unresolved_recoded() { grep -q "$UNRESOLVED_ISSUE → coding failed (review-blocking-finding, code-failure)" "$JOURNEY_TMP/logs/status.log"; }
journey_wait_until "$UNRESOLVED_ISSUE" 12 "unresolved blocker relaunches coding" unresolved_recoded

echo ""
echo "assertions:"
journey_assert "verification result records the fourth invocation" \
  test "$(jq -r '.iterations' "$JOURNEY_TMP/verified-review.json")" = 4
journey_assert "third ordinary pass found a blocker and committed its fix before verification" \
  test "$(cat "$JOURNEY_TMP/review-events.txt")" = $'three ordinary review iterations completed; third found one blocker\nblocker fix committed at iteration 3\nverification-only invocation passed'
journey_assert "PR carries the verified head" \
  test "$(jq -r '.reviewHeadSha' "$JOURNEY_TMP/verified-review.json")" = "$(fakes_gh_pr_field 1 headRefOid)"
journey_assert "successful verification needed no operator attention" test "$attention_before_unresolved" = 0
journey_assert "unresolved verification created no task PR" \
  test "$(jq -r '.prs | length' "$FAKE_GH_STATE")" = 1
journey_assert "unresolved blocker was recorded as an open obligation" \
  jq -e '[.artifacts.openBlockers[]? | select(.description == "default namespace remains user scoped")] | length == 1' \
    "$JOURNEY_TMP/unresolved-review.json"
journey_assert "unresolved verification was not parked as a policy verdict" \
  bash -c '! grep -q "Configuration or policy review required" "$1"' _ "$JOURNEY_TMP/logs/status.log"

JOURNEY_EXPECT_ATTENTION=any
journey_finish
