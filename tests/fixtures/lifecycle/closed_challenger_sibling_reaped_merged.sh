#!/usr/bin/env bash
# shellcheck shell=bash disable=SC2034,SC2153,SC2154

# HOK-3537: the monitor's closed-PR dispatch for a challenge arm whose merged
# sibling has already been reaped. The sibling's row is gone from
# workflow-state.json; its PR survives only in
# terminalTaskHistory.challengePairs. The real sibling lookup (not the harness
# stub) must still find it, so the arm resolves to Done instead of deferring
# with "sibling PR not found yet" forever.
register_lifecycle_scenario closed_challenger_sibling_reaped_merged

setup_closed_challenger_sibling_reaped_merged() {
  load_terminal_reconciler_for_scenario
  load_real_challenge_sibling_lookup_for_scenario
  CURRENT_PHASE="review"
  PR="1392"
  PR_BY_ISSUE["$ISSUE"]="$PR"
  PR_STATUS="CLOSED"
  CHALLENGE_TASK="true"
  CHALLENGE_ROLE="challenger"
  CHALLENGE_PAIR_ID="HOK-1287"
  # pr_state's stub answers MERGED for this PR; the lookup must find it.
  CHALLENGE_SIBLING_PR="1393"
  CHALLENGE_SIBLING_STATE="MERGED"
  LINEAR_UPDATES="true"
  validate_pr_merge() { [[ "${1:-}" == "$CHALLENGE_SIBLING_PR" ]]; }
  jq --arg issue "$ISSUE" --arg pair "$CHALLENGE_PAIR_ID" --arg sibPr "$CHALLENGE_SIBLING_PR" '
    .tasks[$issue] += {challenge: true, challengeRole: "challenger", challengePairId: $pair}
    | .terminalTaskHistory.challengePairs[$pair].primary = {issue: $pair, prNumber: $sibPr, challengePairId: $pair, challengeRole: "primary"}
  ' "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
  write_stage_result "$FEATURE_DIR" "review" "completed" "$CURRENT_AGENT"
}

assert_closed_challenger_sibling_reaped_merged() {
  local output="$1"
  local linear_done_count
  linear_done_count=$(awk 'BEGIN { c=0 } { n=gsub(/\|Done/, "&"); c+=n } END { print c }' <<<"$output")

  check_eq "reaped merged sibling moves the shared issue to Done once" "1" "$linear_done_count"
  check_contains "monitor reports the reaped sibling's merge" "$output" "Challenge sibling merged → marking Linear as Done"
  check_not_contains "monitor does not defer on a missing sibling row" "$output" "Challenge sibling PR not found yet"
  check_not_contains "reaped merged sibling never demotes Linear to Backlog" "$output" "|Backlog"
}
