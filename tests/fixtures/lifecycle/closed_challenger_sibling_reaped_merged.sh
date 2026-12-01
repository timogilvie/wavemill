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
  node --import tsx --input-type=module - "$STATE_FILE" "$ISSUE" "$CHALLENGE_PAIR_ID" "$CHALLENGE_SIBLING_PR" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { buildWorkflowState } from './tests/lib/task-builder.ts';
const [path, issue, pair, pr] = process.argv.slice(2);
const { tasks, ...topLevel } = JSON.parse(readFileSync(path, 'utf8'));
tasks[issue] = { ...tasks[issue], challenge: true, challengeRole: 'challenger', challengePairId: pair };
topLevel.terminalTaskHistory = { challengePairs: { [pair]: { primary: { issue: pair, prNumber: pr, challengePairId: pair, challengeRole: 'primary' } } } };
writeFileSync(path, JSON.stringify(buildWorkflowState(tasks, { bare: true, topLevel })));
NODE
  write_stage_result "$FEATURE_DIR" "review" "completed" "$CURRENT_AGENT"
}

assert_closed_challenger_sibling_reaped_merged() {
  local output="$1"
  local scenario_dir linear_applied

  scenario_dir=$(printf '%s\n' "$output" | awk -F= '/^scenario_dir=/{print $2; exit}')
  # The reconciler marks linearApplied only once it resolves a Linear status
  # from the sibling's outcome; an unresolved sibling leaves it false and
  # retries every poll. (The challenger itself never writes Linear, HOK-3115.)
  linear_applied=$(jq -r --arg issue "HOK-1294" --arg key "pr_closed_unmerged:1392" \
    '.tasks[$issue].terminalReconciliations[$key].linearApplied // "missing"' \
    "$scenario_dir/workflow-state.json" 2>/dev/null || echo "missing")

  check_eq "reaped merged sibling resolves the arm's Linear outcome" "true" "$linear_applied"
  check_contains "monitor reports the reaped sibling's merge" "$output" "Challenge sibling merged → marking Linear as Done"
  check_not_contains "monitor does not defer on a missing sibling row" "$output" "Challenge sibling PR not found yet"
  check_not_contains "reaped merged sibling never demotes Linear to Backlog" "$output" "|Backlog"
}
