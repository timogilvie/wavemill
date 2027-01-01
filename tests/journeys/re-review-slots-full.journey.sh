#!/usr/bin/env bash
# Golden journey (HOK-3768): a typed `re-review <issue>` command must launch
# in the same pass even when every admission slot is held, instead of being
# silently parked like the 2026-12-22 incident (monitorCommandOffset stuck at
# 0 for 2+ hours while three re-review commands sat unread with freeSlots=0).
#
# The fixture's reviewer settles without a verdict four times in a row,
# exhausting the mill's own automatic stage-failure recovery (confirmed
# empirically: with this fixture's input, automatic retry stops for good
# after the fourth attempt). The task is then genuinely parked, holding the
# mill's only slot with no automatic path forward — exactly the "parked
# task" the acceptance criterion describes. Only the operator-typed
# `re-review` reaches a fifth attempt, and it must do so immediately, with
# freeSlots=0, with no `select`/`enter` typed in between.
#
# Protects against: re-introducing a second operator-command executor path
# (or a free-slots gate in front of the one that remains) that only runs
# typed commands inside the free_slots>0 offer branch.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP re-review-slots-full journey: $reason"
  exit 0
fi

ISSUE="JRN-3768"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/re-review-slots-full/fake-agent" && pwd)"

JOURNEY_MAX_PARALLEL=1
# Automatic stage-failure recovery exhausts and pages the operator
# (.needs-attention) before the typed re-review clears it — expected here.
JOURNEY_EXPECT_ATTENTION=1
journey_init re-review-slots-full
fakes_linear_add_issue "$ISSUE" "Fix after a full mill" Todo
journey_set_tick_budget 100
journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_launches() { journey_agent_launch_count "$ISSUE" review; }
free_slots_is_zero() { [[ "$(jq -r '.freeSlots // empty' "$STATE_FILE" 2>/dev/null)" == "0" ]]; }
retries_exhausted() { [[ "$(review_launches)" -ge 4 ]]; }
manual_review_launched() { [[ "$(review_launches)" -ge 5 ]]; }

journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 10 "first review launched" phase_is review
journey_wait_until "$ISSUE" 10 "every admission slot is held (freeSlots=0)" free_slots_is_zero

# No `select`/`enter` is typed from here on; the acceptance criterion is
# "zero operator touches beyond typing [re-review]".
journey_wait_until "$ISSUE" 30 "automatic retry exhausted at 4 settled reviews" retries_exhausted

# Confirm automatic recovery has genuinely stopped (plateaued at 4, not
# still climbing) before crediting the next launch to the typed command.
_plateau_deadline=$(( $(journey_tick) + 6 ))
while (( $(journey_tick) <= _plateau_deadline )); do
  journey_record_timeline "$ISSUE"
  if [[ "$(review_launches)" -gt 4 ]]; then
    journey_fail "a fifth review launched automatically before any operator command was typed"
  fi
  journey_operator_tick "$ISSUE"
  sleep 0.2
done
journey_assert "automatic recovery plateaued at exactly 4 settled reviews" \
  test "$(review_launches)" -eq 4
journey_assert "every admission slot is still held after automatic recovery gave up" \
  free_slots_is_zero

journey_command "re-review $ISSUE"
journey_wait_until "$ISSUE" 20 "manual re-review launched despite freeSlots=0" manual_review_launched
journey_wait_until "$ISSUE" 25 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "re-review launched the fifth reviewer with zero free slots, after automatic recovery gave up" \
  test "$(review_launches)" -eq 5
journey_assert_landed "$ISSUE"
journey_finish
