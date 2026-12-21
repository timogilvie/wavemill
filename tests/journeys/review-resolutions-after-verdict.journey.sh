#!/usr/bin/env bash
# Golden journey: a reviewer that records blockerResolutions after the tool's
# ready verdict is not refused while it is still working.
#
# Replays the 2026-12-19 incident (fixture:
# tests/fixtures/incident-replay/real/hok3680-ready-verdict-refused-before-resolutions/).
# The review tool wrote a ready verdict at head; the mill completed the review
# from that verdict while the reviewer agent was still live, the ready gate
# refused it because the prior obligations had no resolution yet, and the task
# went back to coding 26 s later. The agent recorded its resolutions after
# that, so every ready verdict with open obligations was lost.
#
# Oracles (none of them is "the PR merged"):
#   - review 2 wrote its ready verdict at least three monitor passes before it
#     recorded its resolutions, so the window was exercised;
#   - only review 1's not_ready verdict was refused: one refusal, two coding
#     launches, two review launches;
#   - no operator attention was needed.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-resolutions-after-verdict journey: $reason"
  exit 0
fi

ISSUE="JRN-3753"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-resolutions-after-verdict/fake-agent" && pwd)"
journey_init review-resolutions-after-verdict
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" "Record journey output" Todo

journey_start_monitor
journey_set_tick_budget 60

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_launches() { local n; n="$(grep -c "review-launch issue=$ISSUE " "$FAKE_AGENT_LOG" 2>/dev/null)" || true; [[ "${n:-0}" -ge "$1" ]]; }
status_log_count() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/mill.log" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -c "$1" || true
}
resolutions_recorded_after_verdict_window() {
  local verdict_tick resolved_tick
  verdict_tick="$(grep "review-verdict issue=$ISSUE n=2 " "$FAKE_AGENT_LOG" | sed -E 's/.*tick=//')" || return 1
  resolved_tick="$(grep "review-resolutions issue=$ISSUE n=2 " "$FAKE_AGENT_LOG" | sed -E 's/.*tick=//')" || return 1
  [[ -n "$verdict_tick" && -n "$resolved_tick" ]] && (( resolved_tick - verdict_tick >= 3 ))
}
second_review_saw_obligation() {
  grep -Eq "review-launch issue=$ISSUE n=2 obligations=\[\"rb-[0-9a-f]{12}\"\]" "$FAKE_AGENT_LOG"
}

journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning"         phase_is planning
journey_wait_until "$ISSUE" 10 "coding launched"                     phase_is coding
journey_wait_until "$ISSUE" 8  "first review launched"               review_launches 1
journey_wait_until "$ISSUE" 20 "second review launched after a fix"  review_launches 2
journey_wait_until "$ISSUE" 30 "PR merged by tend"                   journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"             journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the second review was launched with the recorded obligation" \
  second_review_saw_obligation
journey_assert "the reviewer recorded its resolutions three passes after the ready verdict" \
  resolutions_recorded_after_verdict_window
journey_assert "only the first review's not_ready verdict was refused" \
  test "$(status_log_count "review refused on fixable findings")" = "1"
journey_assert "coding ran twice: the first build and one remediation" \
  test "$(journey_agent_launch_count "$ISSUE" coding)" = "2"
journey_assert "the agent CLI got exactly two review launches" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "2"
journey_assert "no operator attention or manual re-review was needed" \
  bash -c 'test "$1" = 0 && ! grep -q "re-review" "$2"' _ "$JOURNEY_SAW_ATTENTION" "$JOURNEY_TMP/logs/status.log"
journey_assert_landed "$ISSUE"

journey_finish
