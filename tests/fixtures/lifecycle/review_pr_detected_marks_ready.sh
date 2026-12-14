#!/usr/bin/env bash
# shellcheck shell=bash disable=SC2034,SC2153,SC2154
# Fixture provenance: hand-authored lifecycle scenario, updated for HOK-3604's
# tool-authored review iteration shape.

register_lifecycle_scenario review_pr_detected_marks_ready

setup_review_pr_detected_marks_ready() {
  CURRENT_PHASE="review"
  PR="321"
  PR_BY_ISSUE["$ISSUE"]="$PR"
  PR_STATUS="OPEN"
  create_git_worktree
  local head_sha
  head_sha="$(git -C "$WT_DIR" rev-parse HEAD)"
  write_stage_result "$FEATURE_DIR" "review" "running" "$CURRENT_AGENT" "" "" \
    "$(jq -cn --arg head "$head_sha" '{type:"review",prNumber:321,exitCode:0,verdict:"ready",iterations:1,blockerCount:0,reviewHeadSha:$head,reviewIterations:[{source:"tool",iterationId:"review-run-1",headSha:$head,iteration:1,recordedAt:"2026-12-13T12:00:00Z",verdict:"ready",findings:[]}] }')"
}

assert_review_pr_detected_marks_ready() {
  local output="$1"

  check_contains "open PR moves review to ready" "$output" "phase=ready"
  check_contains "open PR completes review" "$output" "|review|completed|"
  check_contains "open PR launches ready" "$output" "ready_launches=1"
  check_contains "open PR records PR number" "$output" "PR #321"
}
