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
#     with the blocker recorded as an obligation and named in the remediation
#     coder's launch prompt (HOK-3558);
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

remediation_tick_spans() {
  awk -v issue="$ISSUE" '
    $0 ~ "remediation-start issue=" issue " " { start=$NF; sub("tick=", "", start); waiting=1; next }
    waiting && $0 ~ "remediation-commit issue=" issue " " { finish=$NF; sub("tick=", "", finish); if (finish-start < 3) exit 1; count++; waiting=0 }
    END { if (count != 2 || waiting) exit 1 }
  ' "$FAKE_AGENT_LOG"
}

remediation_heads_match_reviews() {
  local -a coding_heads=() condition_heads=() review_heads=()
  local head
  while IFS= read -r head; do coding_heads+=("${head%% *}"); condition_heads+=("${head##*condition-head=}"); done \
    < <(grep "coding-complete issue=$ISSUE " "$FAKE_AGENT_LOG" | sed -E 's/.* head=//')
  while IFS= read -r head; do review_heads+=("$head"); done \
    < <(grep "review-launch issue=$ISSUE " "$FAKE_AGENT_LOG" | sed -E 's/.* head=//')
  [[ "${#coding_heads[@]}" == 3 && "${#condition_heads[@]}" == 3 && "${#review_heads[@]}" == 3 ]] \
    && [[ "${coding_heads[0]}" == "${condition_heads[0]}" ]] \
    && [[ "${coding_heads[1]}" == "${condition_heads[1]}" ]] \
    && [[ "${coding_heads[2]}" == "${condition_heads[2]}" ]] \
    && [[ "${coding_heads[1]}" == "${review_heads[1]}" ]] \
    && [[ "${coding_heads[2]}" == "${review_heads[2]}" ]] \
    && [[ "${review_heads[0]}" != "${coding_heads[1]}" ]]
}

# HOK-3558: both remediation coders were launched with a prompt naming exactly
# the blocker on the ledger, and that is the blocker review 3 accounted for.
# Reads the fixture's coding-launch line, written before the fake records its
# session or sleeps, so a coder torn down right after launch still leaves it.
remediation_prompts_name_blocker() {
  local log="$1" lines line ledger prompt reviewed
  reviewed="$(grep -oE "review-launch issue=$ISSUE n=3 obligations=\[\"rb-[0-9a-f]{12}\"\]" "$log" | sed 's/.*obligations=//')" || return 1
  lines="$(grep "phase=coding issue=$ISSUE relaunch=yes " "$log")" || return 1
  [[ "$(wc -l <<<"$lines" | tr -d ' ')" == "2" ]] || return 1
  while IFS= read -r line; do
    ledger="${line##* obligations=}"; ledger="${ledger%% realBlocker=*}"
    prompt="${line##* prompt=}"
    [[ "$prompt" == "$reviewed" && "$ledger" == "$reviewed" ]] || return 1
  done <<<"$lines"
}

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
journey_assert "both refusals relaunched coding (two remediation launches)" \
  test "$(journey_agent_launch_count "$ISSUE" coding)" = "3"
journey_assert "head-keyed completion markers match commits and next reviews judge each new head" \
  remediation_heads_match_reviews
journey_assert "each remediation coder survived at least three monitor passes" \
  remediation_tick_spans
journey_assert "both remediation coders' prompts named the recorded blocker" \
  remediation_prompts_name_blocker "$FAKE_AGENT_LOG"
journey_assert "the coder received the full tool-recorded blocker text" \
  test "$(grep -c "phase=coding issue=$ISSUE relaunch=yes .* realBlocker=yes" "$FAKE_AGENT_LOG")" = "2"
# The oracle itself refuses a remediation prompt that names no blocker or a
# different one.
sed -E 's/(relaunch=yes .* prompt=).*/\1[]/' "$FAKE_AGENT_LOG" > "$JOURNEY_TMP/agent-log.no-blocker"
sed -E 's/(relaunch=yes .* prompt=).*/\1["rb-000000000000"]/' "$FAKE_AGENT_LOG" > "$JOURNEY_TMP/agent-log.wrong-blocker"
oracle_refuses() { ! remediation_prompts_name_blocker "$1"; }
journey_assert "the oracle refuses a prompt without the blocker" \
  oracle_refuses "$JOURNEY_TMP/agent-log.no-blocker"
journey_assert "the oracle refuses a prompt naming another blocker" \
  oracle_refuses "$JOURNEY_TMP/agent-log.wrong-blocker"
journey_assert "the second judge's unaccounted ready verdict was refused" \
  grep -Eq "review-launch issue=$ISSUE n=3 obligations=\[\"rb-[0-9a-f]{12}\"\]" "$FAKE_AGENT_LOG"
journey_assert "no refusal was parked as a policy verdict" \
  bash -c '! grep -q "Configuration or policy review required" "$1"' _ "$JOURNEY_TMP/logs/status.log"
journey_assert "the agent CLI got exactly three review launches" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "3"
journey_assert "no operator attention or manual re-review was needed" \
  bash -c 'test "$1" = 0 && ! grep -q "re-review" "$2"' _ "$JOURNEY_SAW_ATTENTION" "$JOURNEY_TMP/logs/status.log"
journey_assert_landed "$ISSUE"

journey_finish
