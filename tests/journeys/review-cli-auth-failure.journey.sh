#!/usr/bin/env bash
# Golden journey (HOK-3769): the 2026-12-22 cloud-host incident replay.
#
# The reviewer's tool run cannot reach Claude: its environment has no
# CLAUDE_CODE_OAUTH_TOKEN and the host has no stored login. The tool records
# the typed review-cli-auth-failure category with the CLI's own text.
#
# Protects against: the untyped "review-infra-unknown" label, two infra
# relaunches spent on a condition no relaunch can repair, and an escalation
# that does not say what to do. End state: one review launch, one terminal
# escalation that names "authenticate Claude as the mill user", no retry
# budget charged.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP review-cli-auth-failure journey: $reason"; exit 0; fi

ISSUE="JRN-3769"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-cli-auth-failure/fake-agent" && pwd)"
journey_init review-cli-auth-failure
JOURNEY_EXPECT_ATTENTION=1
fakes_linear_add_issue "$ISSUE" "Review on a host without a stored Claude login" Todo
journey_start_monitor
journey_set_tick_budget 60
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "review launched" phase_is review
feature_dir="$(journey_feature_dir "$ISSUE")"
escalated_terminal() {
  jq -e '.detail.escalationBasis == "policy-terminal:terminal"' "$feature_dir/.needs-attention" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 12 "the auth failure escalated as terminal" escalated_terminal
tick_advanced() { (( $(journey_tick) > PREVIOUS_TICK )); }
for _ in 1 2 3; do
  PREVIOUS_TICK="$(journey_tick)"
  journey_wait_until "$ISSUE" 3 "monitor ticked after the escalation" tick_advanced
done

echo ""
echo "assertions:"
journey_assert "the review ran exactly once (no infra relaunch)" \
  test "$(cat "$feature_dir/.journey-review-runs")" = "1"
journey_assert "no review-infra-recovery retry was charged" \
  bash -c '[[ -z "$(ls "$1"/.retry-review-infra-recovery-count* 2>/dev/null)" ]]' _ "$feature_dir"
journey_assert "the escalation names the fix" \
  grep -qF "authenticate Claude as the mill user" "$feature_dir/.needs-attention"
journey_assert "the escalation names the typed category, not review-infra-unknown" \
  bash -c 'grep -qF review-cli-auth-failure "$1" && ! grep -qF review-infra-unknown "$1"' _ "$feature_dir/.needs-attention"
journey_assert "the task holds in review for the operator" test "$(journey_task_field "$ISSUE" phase)" = "review"
journey_assert_no_unhandled_fake_calls
journey_finish
