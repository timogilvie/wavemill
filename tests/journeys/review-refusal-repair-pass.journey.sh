#!/usr/bin/env bash
# HOK-3779. A refused review's full finding (requirement, observed behavior,
# evidence, proposed fix) reaches the remediation coder's launch prompt and the
# next review's ledger. The coder repairs, the second review closes the blocker
# and passes, and nobody has to touch the task.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-refusal-repair-pass journey: $reason"
  exit 0
fi

ISSUE="JRN-3779"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/hok-3779/fake-agent" && pwd)"
journey_init review-refusal-repair-pass
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" "Record journey output" Todo

journey_start_monitor
journey_set_tick_budget 70

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_launches() { local n; n="$(grep -c "review-launch issue=$ISSUE " "$FAKE_AGENT_LOG" 2>/dev/null)" || true; [[ "${n:-0}" -ge "$1" ]]; }

journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning"        phase_is planning
journey_wait_until "$ISSUE" 10 "coding launched"                    phase_is coding
journey_wait_until "$ISSUE" 8  "first review launched"              review_launches 1
journey_wait_until "$ISSUE" 20 "second review launched after repair" review_launches 2
journey_wait_until "$ISSUE" 30 "PR merged by tend"                  journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"            journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the refusal went back to coding through code-failure" \
  journey_mill_logged "coding failed (review-blocking-finding, code-failure)"
journey_assert "the remediation coder's launch prompt carried all four fields" \
  grep -q "phase=coding issue=$ISSUE relaunch=yes fields=yes,yes,yes,yes" "$FAKE_AGENT_LOG"
journey_assert "the second review started from a ledger carrying all four fields" \
  grep -q "review-launch issue=$ISSUE n=2 ledger-fields=\[true\]" "$FAKE_AGENT_LOG"
journey_assert "the monitor rendered the assignment without a handoff failure" \
  journey_mill_not_logged "[review-handoff] render failed"
journey_assert "the agent CLI got exactly two review launches" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "2"
journey_assert "no operator attention was needed" test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert "zero operator touches beyond the required plan approval" \
  test "$(journey_approval_count)" = "1"
journey_assert_landed "$ISSUE"

journey_finish
