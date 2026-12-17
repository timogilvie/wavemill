#!/usr/bin/env bash
# Golden journey (HOK-3679): a review refuses a head whose PR is already open.
# The findings go back to coding, the new head gets its own review, and the
# task merges with no operator touch.
#
# Protects against: answering a refused verdict with another review at the same
# head. That relaunch used to be the only way out once a PR existed; the launch
# decision now holds it, so the refusal must reach the coding stage instead.
#
# Reaches the state the way the mill does: red CI makes Ready launch one
# remediation, whose new head is reviewed while PR #1 is open.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-refused-with-open-pr journey: $reason"
  exit 0
fi

ISSUE="JRN-3680"
FIX_LINE="fixed: unit-tests green"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-refused-with-open-pr/fake-agent" && pwd)"
journey_init review-refused-with-open-pr
export WAVEMILL_CODER_MODEL="claude-opus-4-7"
fakes_linear_add_issue "$ISSUE" "Change refused after its PR opened" Todo

# ── fake CI ────────────────────────────────────────────────────────────────
# Runs on every journey poll. Takes the gh fake's own state lock so a write
# never races a concurrent `gh` call's read-modify-write.
ci_verdict_for_head() {
  local head="$1"
  if git --git-dir "$FAKE_GH_ORIGIN" show "$head:journey-output.txt" 2>/dev/null | grep -qx "$FIX_LINE"; then
    echo SUCCESS
  else
    echo FAILURE
  fi
}

ci_set_pr1() {
  local conclusion="$1"
  fakes_gh_state_lock
  fakes_gh_state '.checks.byPr["1"] = [{name: "unit-tests", conclusion: $c}]' --arg c "$conclusion"
  fakes_gh_state_unlock
}

CI_LAST=""
ci_tick() {
  local head conclusion
  head="$(jq -r '.prs["1"].headRefName // empty' "$FAKE_GH_STATE" 2>/dev/null)"
  [[ -n "$head" ]] || return 0
  head="$(git --git-dir "$FAKE_GH_ORIGIN" rev-parse -q --verify "refs/heads/$head" 2>/dev/null)" || return 0
  conclusion="$(ci_verdict_for_head "$head")"
  if [[ "$head/$conclusion" != "$CI_LAST" ]]; then
    ci_set_pr1 "$conclusion"
    CI_LAST="$head/$conclusion"
    journey_log "fake CI: ${head:0:7} → $conclusion"
  fi
}

# Every PR head starts red until CI has looked at it.
ci_set_pr1 FAILURE

phase_is() { ci_tick; [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
launches_reach() { ci_tick; [[ "$(journey_agent_launch_count "$ISSUE" "$1")" -ge "$2" ]]; }
pr_merged() { ci_tick; journey_pr_merged; }
review_heads() { grep "review-head issue=$ISSUE " "$FAKE_AGENT_LOG" | sed 's/.* head=//'; }

journey_set_approval_budget 1
journey_start_monitor
journey_set_tick_budget 110
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8  "first review launched" launches_reach review 1
journey_wait_until "$ISSUE" 12 "red CI launched one remediation" launches_reach coding 2
journey_wait_until "$ISSUE" 15 "the remediation head was reviewed" launches_reach review 2
journey_wait_until "$ISSUE" 15 "the refused review went back to coding" launches_reach coding 3
journey_wait_until "$ISSUE" 12 "the new head was reviewed" launches_reach review 3
journey_wait_until "$ISSUE" 20 "PR merged by tend" pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "three reviews launched, each at its own head" \
  test "$(review_heads | wc -l | tr -d ' ')/$(review_heads | sort -u | wc -l | tr -d ' ')" = "3/3"
journey_assert "the refusal launched exactly one more coder" \
  test "$(journey_agent_launch_count "$ISSUE" coding)" = "3"
journey_assert "the merged change carries the blocker's fix" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" | grep -qx "review blocker addressed"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH"
journey_assert "zero operator touches beyond the workflow's plan approval" \
  test "$(journey_approval_count)" = "1"
journey_assert_landed "$ISSUE"

journey_finish
