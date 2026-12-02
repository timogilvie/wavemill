#!/usr/bin/env bash
# Golden journey: with mill.planningMode auto-low-risk, a low-risk task goes
# from plan to coding with no operator action, and the approval record says
# the mill approved it (HOK-3471).
#
# Protects against: a low-risk plan waiting overnight for a person, an
# automatic approval written around the inputs-before-approval gate or its
# record, and an auto-approved plan still paging the operator.
#
# Oracles (none of them is "the PR merged"):
#   - zero approval requests (budget 0: any awaiting_user the operator sees
#     fails the journey);
#   - when coding launches, .plan-packet-hash is the preparation binding of
#     the packet and plan coding launched against, annotated approver
#     automatic, rule low-risk-v1 (risk Low) and packetDigest == packetHash;
#   - no attention projection ever held an approve-plan item for the task;
#   - the monitor logged the automatic approval exactly once;
#   - the agent CLI got one planning and one coding launch.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP plan-auto-approval journey: $reason"
  exit 0
fi

FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/hok-3471" && pwd)"
ISSUE="$(jq -r '.identifier' "$FIXTURE_DIR/issue.json")"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
# Before journey_init: the monitor env is written there.
export JOURNEY_PLANNING_MODE=auto-low-risk
journey_init plan-auto-approval
journey_write_config '{"mill": {"planningMode": "auto-low-risk"}}'
journey_set_approval_budget 0
fakes_linear_add_issue_from_file "$FIXTURE_DIR/issue.json"

ATTENTION_FILE="$STATE_DIR/attention.json"
APPROVE_ITEMS_SEEN="$JOURNEY_TMP/approve-plan-items-seen"
: > "$APPROVE_ITEMS_SEEN"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
# Sample every projection the monitor writes while waiting.
phase_is_watching_attention() {
  jq -c --arg id "$ISSUE" '.items[]? | select(.kind == "approve-plan" and .taskId == $id)' \
    "$ATTENTION_FILE" 2>/dev/null >> "$APPROVE_ITEMS_SEEN" || true
  phase_is "$1"
}

journey_start_monitor
journey_set_tick_budget 63
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is_watching_attention planning
journey_wait_until "$ISSUE" 10 "coding launched with no operator action" phase_is_watching_attention coding
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review
journey_wait_until "$ISSUE" 15 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

coding_snapshot_jq() { jq -e "$1" <<<"$JOURNEY_CODING_SNAPSHOT" >/dev/null 2>&1; }
monitor_log() {
  local log="$JOURNEY_TMP/logs/status.log"
  [[ -s "$log" ]] || log="$JOURNEY_TMP/logs/monitor.out"
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$log" 2>/dev/null || true
}

echo ""
echo "assertions:"
journey_assert "no plan approval was requested" test "$(journey_approval_count)" = "0"
journey_assert "the approval record says the mill approved it under rule low-risk-v1" \
  coding_snapshot_jq '.binding.approver == "automatic" and .binding.rule.id == "low-risk-v1" and .binding.rule.inputs.risk == "Low" and (.binding.approvedAt | type == "string")'
journey_assert "the automatic approval accepted the preparation binding of the packet coding launched against" \
  coding_snapshot_jq '.binding.source == "preparation" and .binding.packetHash == .packetHash and .binding.packetDigest == .packetHash and .binding.planHash == .planHash'
journey_assert "no attention projection held an approve-plan item for the task" test ! -s "$APPROVE_ITEMS_SEEN"
journey_assert "the monitor logged the automatic approval exactly once" \
  test "$(monitor_log | grep -c "$ISSUE → Plan approved automatically (rule low-risk-v1")" = "1"
journey_assert "no plan was preserved as stale (no re-plan)" coding_snapshot_jq '.stalePlans == 0'
journey_assert "the agent CLI got exactly one planning launch" test "$(journey_agent_launch_count "$ISSUE" planning)" = "1"
journey_assert "the agent CLI got exactly one coding launch" test "$(journey_agent_launch_count "$ISSUE" coding)" = "1"
journey_assert_landed "$ISSUE"

journey_finish
