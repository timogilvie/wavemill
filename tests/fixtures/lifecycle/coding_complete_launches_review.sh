#!/usr/bin/env bash
# shellcheck shell=bash disable=SC2034,SC2153,SC2154
# Fixture provenance: hand-authored HOK-3630 incident replay from the issue timeline.

register_lifecycle_scenario coding_complete_launches_review
register_lifecycle_scenario post_refusal_no_new_head_returns_to_review
register_lifecycle_scenario pr_with_real_review_artifact_enters_ready
register_lifecycle_scenario pr_without_review_artifact_relaunches_review

setup_coding_complete_launches_review() {
  CURRENT_PHASE="coding"
  MONITOR_ITERATIONS=2
  write_stage_result "$FEATURE_DIR" "coding" "running" "$CURRENT_AGENT"
  printf '{"stage":"coding","confidence":"high"}\n' > "$FEATURE_DIR/.coding-complete"
}

assert_coding_complete_launches_review() {
  local output="$1"

  check_contains "coding complete reaches review phase" "$output" "phase=review"
  check_contains "coding complete records coding completed" "$output" "|coding|completed|"
  check_contains "coding complete starts review" "$output" "|review|running|"
  check_contains "coding complete launches review" "$output" "review_launches=1"
}

setup_post_refusal_no_new_head_returns_to_review() {
  create_git_worktree
  CURRENT_PHASE="coding"
  MONITOR_ITERATIONS=2
  local head
  head="$(git -C "$WT_DIR" rev-parse HEAD)"
  cat > "$FEATURE_DIR/.review-result.json" <<JSON
{"stage":"review","status":"failed","finishedAt":"2026-12-08T08:42:04.000Z","artifacts":{"type":"review","verdict":"not_ready","reviewHeadSha":"$head"}}
JSON
  cat > "$FEATURE_DIR/.coding-result.json" <<JSON
{"stage":"coding","status":"completed","launch":{"launchedAt":"2026-12-08T08:42:57.000Z"}}
JSON
  jq -n --arg head "$head" '{schemaVersion:1,stage:"coding",confidence:"high",commit:$head,condition:{head:$head,expiresOn:["head"]}}' > "$FEATURE_DIR/.coding-complete"
}

assert_post_refusal_no_new_head_returns_to_review() {
  local output="$1"
  check_contains "no-new-head remediation returns to review" "$output" "phase=review"
  check_contains "no-new-head remediation launches review" "$output" "review_launches=1"
  check_not_contains "no-new-head remediation avoids no-PR error" "$output" "Agent exited without creating PR"
  check_not_contains "no-new-head remediation avoids error phase" "$output" "|error"
}

setup_pr_with_real_review_artifact_enters_ready() {
  CURRENT_PHASE="review"
  PR="862"
  PR_BY_ISSUE["$ISSUE"]="$PR"
  PR_STATUS="OPEN"
  create_git_worktree
  local head_sha
  head_sha="$(git -C "$WT_DIR" rev-parse HEAD)"
  cat > "$FEATURE_DIR/.review-result.json" <<JSON
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":862,"exitCode":0,"verdict":"ready","iterations":1,"blockerCount":0,"reviewHeadSha":"$head_sha","reviewIterations":[{"source":"tool","iterationId":"review-run-1","headSha":"$head_sha","iteration":1,"recordedAt":"2026-12-13T12:00:00Z","verdict":"ready","findings":[]}],"history":["kept"]}}
JSON
}

assert_pr_with_real_review_artifact_enters_ready() {
  local output="$1"

  check_contains "real review artifact enters ready" "$output" "phase=ready"
  check_contains "real review artifact launches ready" "$output" "ready_launches=1"
  check_contains "real review artifact preserves exit code" "$output" '"exitCode":0'
  check_contains "real review artifact preserves history field" "$output" '"history":["kept"]'
}

setup_pr_without_review_artifact_relaunches_review() {
  CURRENT_PHASE="review"
  PR="863"
  PR_BY_ISSUE["$ISSUE"]="$PR"
  PR_STATUS="OPEN"
  # A launch is decided for a head, so the task needs a real one (HOK-3679).
  create_git_worktree
  rm -f "$FEATURE_DIR/.review-result.json"
}

assert_pr_without_review_artifact_relaunches_review() {
  local output="$1"

  check_contains "missing review artifact stays review" "$output" "phase=review"
  check_contains "missing review artifact records running review" "$output" "|review|running|"
  check_contains "missing review artifact launches review" "$output" "review_launches=1"
  check_contains "missing review artifact does not launch ready" "$output" "ready_launches=0"
  check_contains "missing review artifact records missing evidence" "$output" '"missingReviewEvidence":true'
}
