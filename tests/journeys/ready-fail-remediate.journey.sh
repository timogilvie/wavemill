#!/usr/bin/env bash
# Golden journey: CI is red when Ready first checks the PR, the mill launches
# one Ready remediation carrying the failure, the fix commit turns CI green,
# and the task merges with no operator touch.
#
# Also protects (HOK-3328): a launch path that starts a session without an
# ownership row, a Ready remediation recorded as coding, and workflow cost
# drifting from the @hokusai/costs total over the owned sessions.
#
# Protects against: the Ready failure → remediation → re-check chain breaking
# across module boundaries — a red check not classified as actionable (the
# task parks at needs-user instead of remediating), the remediation budget
# charged twice for one head (a second agent launched over the first), the
# re-check after the fix push never running (wm:blocked latched on a green
# PR), or Ready passing the old red head.
#
# CI is modelled as a function of the PR head's content, not the mill's view
# of it: any head whose journey-output.txt lacks the fix line reports a
# failing `unit-tests` check; a head carrying it reports green.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP ready-fail-remediate journey: $reason"
  exit 0
fi

ISSUE="JRN-4"
FIX_LINE="fixed: unit-tests green"
# Before journey_init: the tmux server (and so every agent pane) inherits the
# environment at init.
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/ready-fail-remediate/fake-agent" && pwd)"
journey_init ready-fail-remediate
# Ready remediation relaunches the task's recorded coder (task_launch_model).
# The harness runs with the router off, and the direct-launch path persists
# coderModel only when a coder is chosen up front, so pin one the way an
# operator's `--coder-model` does; without it remediation refuses with
# "no model configured" and the task parks in failed-ready rechecks.
export WAVEMILL_CODER_MODEL="claude-opus-4-7"
fakes_linear_add_issue "$ISSUE" "Change whose first push fails CI" Todo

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
# The first head CI marked red. Recorded here, when the verdict is set: the
# remediation agent can push its fix before the journey next looks, so the
# head read after "remediation launched" may already be the green one.
RED_HEAD=""
ci_tick() {
  local head conclusion
  head="$(jq -r '.prs["1"].headRefName // empty' "$FAKE_GH_STATE" 2>/dev/null)"
  [[ -n "$head" ]] || return 0
  head="$(git --git-dir "$FAKE_GH_ORIGIN" rev-parse -q --verify "refs/heads/$head" 2>/dev/null)" || return 0
  conclusion="$(ci_verdict_for_head "$head")"
  if [[ "$head/$conclusion" != "$CI_LAST" ]]; then
    ci_set_pr1 "$conclusion"
    CI_LAST="$head/$conclusion"
    [[ "$conclusion" == "FAILURE" && -z "$RED_HEAD" ]] && RED_HEAD="$head"
    journey_log "fake CI: ${head:0:7} → $conclusion"
  fi
}

# Every PR head starts red until CI has looked at it.
ci_set_pr1 FAILURE

# ── observation ────────────────────────────────────────────────────────────
phase_is() { ci_tick; [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
remediation_launches() { grep -c "phase=coding issue=$ISSUE role=ready-remediation" "$FAKE_AGENT_LOG" 2>/dev/null || true; }
remediation_launched() { ci_tick; [[ "$(remediation_launches)" -ge 1 ]]; }
fix_pushed() {
  ci_tick
  [[ "$CI_LAST" == */SUCCESS ]]
}
pr_merged() { ci_tick; journey_pr_merged; }
mill_log_count() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -c "$1" || true
}

journey_start_monitor
journey_set_tick_budget 85
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

# Budgets are monitor ticks (passes), not seconds.
journey_wait_until "$ISSUE" 5  "task launched into planning"          phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"                      phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"                      phase_is review
journey_wait_until "$ISSUE" 10 "red CI made Ready launch remediation" remediation_launched
# HOK-3371: the failed-ready-recheck budget is retired — no legacy sentinel may
# appear in the ready state dir (the feature dir itself, ready_state_dir) while
# the mill drives a failed Ready phase.
legacy_recheck_sentinels_count() {
  local ready_dir
  ready_dir="$(journey_feature_dir "$ISSUE")" || return 1
  if ls "$ready_dir"/.failed-ready-recheck-* >/dev/null 2>&1; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}
LEGACY_SENTINELS_AT_REMEDIATION="$(legacy_recheck_sentinels_count)"
journey_wait_until "$ISSUE" 8  "remediation pushed a green head"      fix_pushed
LEGACY_SENTINELS_AFTER_FIX="$(legacy_recheck_sentinels_count)"
journey_wait_until "$ISSUE" 15 "PR merged by tend after the fix"      pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"              journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "exactly one remediation launched (one budget unit for the red head)" \
  test "$(remediation_launches)" = "1"
journey_assert "the remediation prompt carried the failing check" \
  grep -q "unit-tests" "$FAKE_ROOT/remediation-prompt-2.txt"
journey_assert "the retired failed-ready-recheck budget never reappears (HOK-3371)" \
  bash -c '[[ "$1" == "absent" && "$2" == "absent" ]]' _ "$LEGACY_SENTINELS_AT_REMEDIATION" "$LEGACY_SENTINELS_AFTER_FIX"
journey_assert "no untyped github-api transition default ever reached the mill log (HOK-3371)" \
  test "$(mill_log_count "github-api transition failed")" = "0"
journey_assert "Ready logged the remediation launch" \
  bash -c '(( $1 >= 1 ))' _ "$(mill_log_count "Launched ready remediation (attempt 1/")"
journey_assert "no 'Ready remediation exhausted' at any point" \
  test "$(mill_log_count "Ready remediation exhausted")" = "0"
journey_assert "the red head never merged (merge commit carries the fix)" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" | grep -qx "$3"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$FIX_LINE"
journey_assert "the PR merged at a head other than the red one" \
  bash -c '[[ -n "$1" && "$(jq -r ".prs[\"1\"].headRefOid // empty" "$2")" != "$1" ]]' _ "$RED_HEAD" "$FAKE_GH_STATE"
journey_assert_landed "$ISSUE"
head_move_events="$(grep -c "Ready remediation advanced the worktree head to .* (head-moved)" "$JOURNEY_TMP/logs/status.log" || true)"
head_move_count="$(grep "Ready remediation advanced the worktree head to .* (head-moved)" "$JOURNEY_TMP/logs/status.log" \
  | sed -E 's/.* to ([[:xdigit:]]+) \(head-moved\).*/\1/' | sort -u | wc -l | tr -d ' ')"
recovery_launch_count="$(grep -c 'review relaunched after infrastructure recovery' "$JOURNEY_TMP/logs/status.log" || true)"
# A recovery scope refresh can review the remediation head itself. Subtract
# that overlap once, while keeping every recorded moved-head transition as a
# separate review obligation in the scenario.
recovery_moved_head_count=0
while IFS= read -r moved_head; do
  [[ -n "$moved_head" ]] || continue
  if grep -F "review relaunched after infrastructure recovery" "$JOURNEY_TMP/logs/status.log" \
      | grep -F "scope refreshed: head " \
      | grep -Fq "→$moved_head)"; then
    recovery_moved_head_count=$((recovery_moved_head_count + 1))
  fi
done < <(grep "Ready remediation advanced the worktree head to .* (head-moved)" "$JOURNEY_TMP/logs/status.log" \
  | sed -E 's/.* to ([[:xdigit:]]+) \(head-moved\).*/\1/' | sort -u)
journey_assert "the remediation produced one distinct reviewable head" test "$head_move_count" = "1"
journey_assert "the expected review recovery was recorded once" test "$recovery_launch_count" = "1"
expected_review_launches=$((1 + head_move_events + recovery_launch_count - recovery_moved_head_count))
review_launches="$(journey_agent_launch_count "$ISSUE" review)"
journey_assert "review launches match initial, moved-head, and recovery reviews" \
  test "$review_launches" = "$expected_review_launches"
expected_ownership_kinds=(planning coding review ready-remediation)
for ((review_index = 1; review_index < expected_review_launches; review_index++)); do
  expected_ownership_kinds+=(review)
done
journey_assert_session_ownership "$ISSUE" "${expected_ownership_kinds[@]}"

journey_finish
