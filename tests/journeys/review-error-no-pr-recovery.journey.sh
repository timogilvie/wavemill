#!/usr/bin/env bash
# HOK-3591: a no-PR review error relaunches automatically; after a second
# error exhausts recovery, attention remains until its condition changes.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP review-error-no-pr-recovery journey: $reason"; exit 0; fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-error-no-pr-recovery/fake-agent" && pwd)"
export WAVEMILL_REVIEW_INFRA_RETRY_MAX=1
journey_init review-error-no-pr-recovery
fakes_linear_add_issue "$ISSUE" "Recover review tool error without a PR" Todo
journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_runs() { cat "$(journey_feature_dir "$ISSUE")/.journey-review-runs" 2>/dev/null || echo 0; }
review_relaunched() {
  (( $(review_runs) >= 2 )) &&
    [[ -f "$(journey_feature_dir "$ISSUE")/.journey-no-pr-recovery-audit-verified" ]]
}
monitor_logged() { grep -qF "$1" "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null; }
journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "review launched without a PR" phase_is review
journey_wait_until "$ISSUE" 20 "monitor automatically relaunched review" review_relaunched
feature_dir="$(journey_feature_dir "$ISSUE")"
journey_assert "launched recovery recorded no PR as JSON null" test -f "$feature_dir/.journey-no-pr-recovery-audit-verified"
attention_is_present() { [[ -f "$feature_dir/.needs-attention" ]]; }
journey_wait_until "$ISSUE" 12 "repeated tool error exhausted recovery" attention_is_present
attention_identity() { jq -c '.condition' "$feature_dir/.needs-attention"; }
original_condition="$(attention_identity)"
tick_advanced() { (( $(journey_tick) > PREVIOUS_TICK )); }
for _ in 1 2; do
  PREVIOUS_TICK="$(journey_tick)"
  journey_wait_until "$ISSUE" 3 "monitor reconciled exhausted review attention" tick_advanced
  journey_assert "attention remains for the same review condition" \
    test "$(attention_identity)" = "$original_condition"
done

echo ""
echo "assertions:"
journey_assert "automatic recovery did not fail to record its request" bash -c '! grep -qF "could not record review recovery request" "$1" "$2" 2>/dev/null' _ "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log"
journey_assert "task has no PR while awaiting manual re-review" test -z "$(journey_task_field "$ISSUE" pr)"
journey_assert "exhausted review remains in the attention inbox" test "$JOURNEY_SAW_ATTENTION" = 1
journey_assert_no_unhandled_fake_calls
journey_finish
