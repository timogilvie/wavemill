#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$name"
  else
    echo "    missing: $needle"
    fail "$name"
  fi
}

check_not_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "    unexpected: $needle"
    fail "$name"
  else
    pass "$name"
  fi
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT
READY_ATTEMPT_REF='{"task_id":"HOK-2348","run_id":"019b4a65-7b3a-7e28-b671-47f6a431c216","stage_attempt_id":"019b4a65-7b3a-7e28-b671-47f6a431c217"}'
export READY_ATTEMPT_REF

extract_function() {
  local source_file="$1"
  local function_name="$2"
  awk -v name="$function_name" '
    $0 ~ "^" name "\\(\\) \\{" { capture=1 }
    capture { print }
    capture && $0 == "}" { exit }
  ' "$source_file"
}

MONITOR_FUNC_FILE="$TEST_TMP/monitor_issue_state.sh"
# The extracted helpers are thin wrappers over the shared bounded-retry
# module (HOK-2924); make it available first.
cat "$REPO_DIR/shared/lib/bounded-retry.sh" > "$MONITOR_FUNC_FILE"
cat "$REPO_DIR/shared/lib/transient-marker.sh" >> "$MONITOR_FUNC_FILE"
# HOK-3206: pin the inline Ready contract via the HOK-3235 shim.
cat "$REPO_DIR/shared/lib/monitor-async-jobs.sh" >> "$MONITOR_FUNC_FILE"
cat "$REPO_DIR/tests/lib/inline-ready-checks.sh" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_base_sha" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "get_main_head_sha" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_stage_allows_merge" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_stage_warn_bypass_once" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_stage_pending_verdict" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_pending_reason" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_pending_is_challenge_work" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "pane_release_marker_path" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "pane_release_reason_actionable" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "clear_stale_pane_release_blocked_marker" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "release_task_pane_window_only" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_remediation_disposition" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_recover_retirement_chooser" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_recovery_running" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_agent_disposition" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "challenge_maybe_materialize_deferred_arms" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "challenge_maybe_materialize_expanded_route_arms" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "conflict_remediation_marker_path" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "conflict_remediation_awaiting_ready" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "conflict_remediation_exhausted_hold" >> "$MONITOR_FUNC_FILE"
# HOK-3371: the failed-ready-recheck wrappers are retired; the failed-status
# block dispatches through ready_failure_classify_and_act →
# _maybe_retry_failed_stage_now (shared stage-failure-ready bucket).
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_reason" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ensure_ready_failure_blocks_pr" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_transition_redact" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_evidence_detail" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_base_drift" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_stage_failure_ready_relaunch" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_classify_and_act" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_result_field" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "native_hook_terminal_failure_detail" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "native_coding_failure_handoff_reason" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "native_stage_failure_envelope_json" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_failure_owned_by_bucket" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_failure_decision" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "phase_launch_head" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "phase_launch_base" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_failure_retry_key" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_recovery_continuation_current" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_maybe_retry_failed_stage_now" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_monitor_claim_failed_stage_action" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_dispatch_failed_stage_recovery" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_execute_recovery_escalation" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_ready_failure_update_base" >> "$MONITOR_FUNC_FILE"

extract_function "$MONITOR_SCRIPT_FILE" "review_gate_input_sha" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_decision_json" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_cache_field" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_passes" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_result_summary" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "handle_review_gate_refusal" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_has_final_evidence" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_missing_final_evidence" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_infra_failure" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_deferred" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_launch_needed" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_review_at_head" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_queue_field" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_artifacts_with_pr_number" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "record_review_pr_reconciliation" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "clear_review_gate_attention" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "publish_review_running_bound" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_review_for_missing_evidence" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "resolve_pair_on_primary_merge" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "cleanup_merged_primary_challenge_task" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "resolve_stage_result_model" >> "$MONITOR_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "monitor_issue_state" >> "$MONITOR_FUNC_FILE"

if [[ ! -s "$MONITOR_FUNC_FILE" ]]; then
  echo "Could not extract monitor_issue_state()"
  exit 1
fi

run_monitor_case() {
  local case_name="$1"
  local case_dir="$TEST_TMP/$case_name"
  mkdir -p "$case_dir"

  CASE_NAME="$case_name" CASE_DIR="$case_dir" MONITOR_FUNC_FILE="$MONITOR_FUNC_FILE" SOURCE_REPO_DIR="$REPO_DIR" bash -lc '
    set -euo pipefail
    shopt -s expand_aliases
    source "$SOURCE_REPO_DIR/shared/lib/wavemill-common.sh"
    source "$SOURCE_REPO_DIR/tests/lib/state-fixtures.sh"
    LIB_DIR="$SOURCE_REPO_DIR/shared/lib"
    TOOLS_DIR="$SOURCE_REPO_DIR/tools"
    REVIEW_GATE_CLI_PATH="$SOURCE_REPO_DIR/tools/review-gate-remediation-cli.ts"
    source "$MONITOR_FUNC_FILE"

    declare -Ag BRANCH_BY_ISSUE=()
    declare -Ag SLUG_BY_ISSUE=()
    declare -Ag PR_BY_ISSUE=()

    ISSUE="HOK-1249"
    SLUG="monitor-ready"
    BRANCH="task/monitor-ready"
    PR="321"
    FOUND_PR=""
    SESSION="ready-transition-test"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    REPO_DIR="$CASE_DIR/repo"
    BASE_BRANCH="main"
    AGENT_CMD="codex"
    STATE_FILE="$CASE_DIR/state.json"
    API_TIMEOUT=5
    AUTO_EVAL="false"
    REQUIRE_CONFIRM="false"
    QUIT_REQUESTED="false"
    active_count=0
    CURRENT_PHASE="review"
    CURRENT_TITLE="Monitor ready transition"
    CURRENT_AGENT="codex"
    RESOLVED_PHASE="review"
    REVIEW_STATUS="running"
    READY_STATUS="completed"
    PR_STATUS="OPEN"
    VALIDATE_MERGED="false"
    RESTORE_SHOULD_FAIL="false"
    READY_LAUNCH_RC=0
    ABORTED="false"
    ATTENTION_STATE=""
    SET_PHASE_TO=""
    READY_LAUNCH_COUNT=0
    REVIEW_LAUNCH_COUNT=0
    RESTORE_COUNT=0
    CLEANUP_COUNT=0
    INVOKE_COUNT=1
    WRITE_STAGE_CALLS=""
    WRITE_READY_ATTENTION_CALLS=""
    SAVE_TASK_STATE_CALLS=""
    LOG_OUTPUT=""
    MAIN_SHA_RETURN="current-main-sha"
    MERGE_QUEUE_ON="false"
    QUEUE_STATE="ready"
    CHALLENGE_TASK="false"
    HANDLER_RC=0
    HANDLER_CALLS=0
    ESCALATION_COUNT=0
    REFUSAL_CALLS=0

    mkdir -p "$WORKTREE_ROOT/$SLUG/features/$SLUG" "$REPO_DIR"
    FEATURE_DIR="$WORKTREE_ROOT/$SLUG/features/$SLUG"
    READY_DIR="$FEATURE_DIR/ready"
    fixture_workflow_state "$STATE_FILE" "$ISSUE" status=active phase=ready slug="$SLUG" worktree="$WORKTREE_ROOT/$SLUG"
    mkdir -p "$READY_DIR"
    review_head="$(git -C "$WORKTREE_ROOT/$SLUG" rev-parse HEAD 2>/dev/null || printf '%s' 'current-head')"
    jq -cn --arg head "$review_head" "{stage:\"review\",status:\"completed\",artifacts:{type:\"review\",prNumber:321,exitCode:0,verdict:\"ready\",iterations:1,blockerCount:0,reviewHeadSha:\$head,reviewIterations:[{source:\"tool\",headSha:\$head,iteration:1,recordedAt:\"2026-12-01T00:00:00Z\",verdict:\"ready\",findings:[]}]}}" > "$FEATURE_DIR/.review-result.json"
    printf "{\"title\":\"Monitor ready transition\"}\n" > "/tmp/${SESSION}-${ISSUE}-issue.json"

    BRANCH_BY_ISSUE["$ISSUE"]="$BRANCH"
    SLUG_BY_ISSUE["$ISSUE"]="$SLUG"
    PR_BY_ISSUE["$ISSUE"]="$PR"

    case "$CASE_NAME" in
      review_to_ready)
        ;;
      # HOK-3273: Ready launched a resolver at old-head (its marker records
      # the launch head); HEAD is now current-head.
      ready_conflict_rerun)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        printf "%s\n" "{\"stage\":\"ready\",\"status\":\"running\",\"artifacts\":{\"mergeConflict\":\"CONFLICTED\",\"launchHead\":\"old-head\"}}" > "$READY_DIR/.ready-result.json"
        marker_write "$READY_DIR/.conflict-remediation.json" --kind conflict-remediation --head old-head \
          --expires-on "head,remote,operator-event" --detail-json "{\"launchHead\":\"old-head\"}"
        ;;
      ready_conflict_in_flight)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        jq -cn --argjson ref "$READY_ATTEMPT_REF" "{stage:\"ready\",status:\"running\",artifacts:{mergeConflict:\"CONFLICTED\",launchHead:\"current-head\",remediationAttemptRef:\$ref}}" > "$READY_DIR/.ready-result.json"
        marker_write "$READY_DIR/.conflict-remediation.json" --kind conflict-remediation --head current-head \
          --expires-on "head,remote,operator-event" --detail-json "$(jq -cn --argjson ref "$READY_ATTEMPT_REF" "{launchHead:\"current-head\",attemptRef:\$ref}")"
        # Every launch records its ownership row before the child starts (HOK-3328).
        launched_epoch=$(( $(date +%s) - 60 ))
        printf "{\"schemaVersion\":1,\"type\":\"launch\",\"sessionRef\":\"resolver-1\",\"harness\":\"claude-code\",\"kind\":\"conflict-resolution\",\"model\":\"m\",\"launchedAt\":\"%s\",\"attemptId\":\"conflict-resolution@nohead#%s\",\"attemptRef\":%s}\n" \
          "$(date -u -r "$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null || date -u -d "@$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z)" "$launched_epoch" \
          "$READY_ATTEMPT_REF" \
          > "$READY_DIR/.session-ownership.jsonl"
        ;;
      ready_conflict_exhausted)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        printf "%s\n" "{\"stage\":\"ready\",\"status\":\"running\",\"artifacts\":{\"mergeConflict\":\"CONFLICTED\",\"launchHead\":\"old-head\"}}" > "$READY_DIR/.ready-result.json"
        bounded_retry_increment "$READY_DIR" "conflict-remediation-relaunch" "current-head" >/dev/null
        bounded_retry_mark_exhausted "$READY_DIR" "conflict-remediation-relaunch" "Conflict remediation exhausted"
        ;;
      ready_pending_repolls_ci)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=4
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        ;;
      ready_pending_transitions_to_pass)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        ;;
      ready_pending_failure_needs_user)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=1
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        ;;
      ready_failed_resume_repolls)
        CURRENT_PHASE="ready"
        READY_STATUS="failed"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"failed","agent":"codex","artifacts":{"verdict":"fail"}}
JSON
        ;;
      ready_failed_recheck_backoff_holds)
        CURRENT_PHASE="ready"
        READY_STATUS="failed"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"failed","agent":"codex","artifacts":{"verdict":"fail"}}
JSON
        # HOK-3371: the shared stage-failure-ready budget holds the relaunch.
        printf "%s\n" "1" > "$READY_DIR/.retry-stage-failure-ready-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-stage-failure-ready-head"
        date +%s > "$READY_DIR/.retry-stage-failure-ready-last-at"
        ;;
      ready_failed_recheck_exhausted)
        CURRENT_PHASE="ready"
        READY_STATUS="failed"
        INVOKE_COUNT=2
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"failed","agent":"codex","finishedAt":"2026-08-27T09:52:37Z","failureReason":"Cross-PR revert guard blocked ready phase","notes":"Cross-PR revert guard blocked ready phase","artifacts":{"verdict":"fail"}}
JSON
        printf "%s\n" "4" > "$READY_DIR/.retry-stage-failure-ready-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-stage-failure-ready-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-stage-failure-ready-last-at"
        ;;
      ready_failed_recheck_new_head_resets)
        CURRENT_PHASE="ready"
        READY_STATUS="failed"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"failed","agent":"codex","artifacts":{"verdict":"fail"}}
JSON
        printf "%s\n" "4" > "$READY_DIR/.retry-stage-failure-ready-count"
        printf "%s\n" "old-head" > "$READY_DIR/.retry-stage-failure-ready-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-stage-failure-ready-last-at"
        : > "$READY_DIR/.retry-stage-failure-ready-exhausted"
        ;;
      ready_remediation_repolls_active)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=5
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending","remediationAttempts":1,"remediationLaunchHead":"old-head"}}
JSON
        printf "%s\n" "1" > "$READY_DIR/.retry-ready-remediation-count"
        printf "%s\n" "old-head" > "$READY_DIR/.retry-ready-remediation-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-ready-remediation-last-at"
        ;;
      ready_remediation_inflight_same_head)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        jq -cn --argjson ref "$READY_ATTEMPT_REF" "{stage:\"ready\",status:\"running\",artifacts:{verdict:\"fail\",remediationAttempts:1,remediationLaunchHead:\"current-head\",remediationAttemptRef:\$ref}}" > "$READY_DIR/.ready-result.json"
        printf "%s\n" "1" > "$READY_DIR/.retry-ready-remediation-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-ready-remediation-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-ready-remediation-last-at"
        # Every launch records its ownership row before the child starts (HOK-3328).
        launched_epoch=$(( $(date +%s) - 60 ))
        printf "{\"schemaVersion\":1,\"type\":\"launch\",\"sessionRef\":\"fix-1\",\"harness\":\"claude-code\",\"kind\":\"ready-remediation\",\"model\":\"m\",\"launchedAt\":\"%s\",\"attemptId\":\"ready-remediation@nohead#%s\",\"attemptRef\":%s}\n" \
          "$(date -u -r "$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null || date -u -d "@$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z)" "$launched_epoch" \
          "$READY_ATTEMPT_REF" \
          > "$READY_DIR/.session-ownership.jsonl"
        ;;
      # HOK-3322 incident: the remediation agent reran flaky CI without a
      # commit and went idle. Same head, status still running/verdict fail.
      ready_remediation_settled_same_head)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=0
        jq -cn --argjson ref "$READY_ATTEMPT_REF" "{stage:\"ready\",status:\"running\",artifacts:{verdict:\"fail\",remediationAttempts:1,remediationLaunchHead:\"current-head\",remediationAttemptRef:\$ref}}" > "$READY_DIR/.ready-result.json"
        printf "%s\n" "1" > "$READY_DIR/.retry-ready-remediation-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-ready-remediation-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-ready-remediation-last-at"
        launched_epoch=$(( $(date +%s) - 600 ))
        printf "{\"schemaVersion\":1,\"type\":\"launch\",\"sessionRef\":\"fix-1\",\"harness\":\"claude-code\",\"kind\":\"ready-remediation\",\"model\":\"m\",\"launchedAt\":\"%s\",\"attemptId\":\"ready-remediation@nohead#%s\",\"attemptRef\":%s}\n" \
          "$(date -u -r "$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null || date -u -d "@$launched_epoch" +%Y-%m-%dT%H:%M:%S.000Z)" "$launched_epoch" \
          "$READY_ATTEMPT_REF" \
          > "$READY_DIR/.session-ownership.jsonl"
        # The remediation agent Stop record, stamped with its Claude session id
        # (launched with --session-id fix-1) as claude-status-hook.sh writes it.
        # HOK-3642: an unstamped record is not admitted once the launch is bound.
        idle_epoch=$(( $(date +%s) - 60 ))
        printf "{\"state\":\"idle\",\"event\":\"Stop\",\"agent\":\"claude\",\"timestamp\":%s,\"writer\":\"agent\",\"sessionRef\":\"fix-1\",\"agentRecord\":{\"state\":\"idle\",\"event\":\"Stop\",\"agent\":\"claude\",\"timestamp\":%s,\"sessionRef\":\"fix-1\"}}\n" \
          "$idle_epoch" "$idle_epoch" > "/tmp/wavemill-${SESSION}-${ISSUE}.hook"
        ;;
      pending_recheck_backoff_holds)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=1
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        printf "%s\n" "1" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        date +%s > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        ;;
      pending_recheck_exhausted)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=1
        INVOKE_COUNT=2
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","failureReason":"launch refused by review gate","artifacts":{"verdict":"pending"}}
JSON
        printf "%s\n" "4" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        ;;
      pending_recheck_new_head_resets)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=4
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        printf "%s\n" "4" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "old-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        printf "%s\n" "stale reason" > "$READY_DIR/.retry-pending-ready-recheck-exhausted"
        ;;
      pending_recheck_pass_clears_budget)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        printf "%s\n" "2" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        ;;
      pending_recheck_terminal_review_gate)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        READY_LAUNCH_RC=1
        INVOKE_COUNT=2
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        cat > "$READY_DIR/.review-result.json" <<JSON
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":321,"exitCode":"missing","verdict":"unknown","iterations":0,"blockerCount":1}}
JSON
        ;;
      # HOK-2963: typed challenge waits route to the orchestration handler
      # and never consume the generic pending-ready-recheck budget.
      challenge_pending_orchestrates)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        CHALLENGE_TASK="true"
        HANDLER_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending","pendingReason":"challenge-eval-pending","implementationReady":true}}
JSON
        printf "%s\n" "1" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        ;;
      challenge_pending_terminal)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        CHALLENGE_TASK="true"
        HANDLER_RC=1
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending","pendingReason":"challenge-comparison-pending","implementationReady":true}}
JSON
        ;;
      challenge_pending_settled_reruns_ready)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        CHALLENGE_TASK="true"
        HANDLER_RC=2
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending","pendingReason":"challenge-comparison-pending","implementationReady":true}}
JSON
        printf "%s\n" "2" > "$READY_DIR/.retry-pending-ready-recheck-count"
        printf "%s\n" "current-head" > "$READY_DIR/.retry-pending-ready-recheck-head"
        printf "%s\n" "0" > "$READY_DIR/.retry-pending-ready-recheck-last-at"
        ;;
      challenge_pending_compared_falls_back)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        CHALLENGE_TASK="true"
        HANDLER_RC=3
        READY_LAUNCH_RC=4
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending","pendingReason":"challenge-eval-pending","implementationReady":true}}
JSON
        ;;
      challenge_pending_untyped_uses_generic)
        CURRENT_PHASE="ready"
        READY_STATUS="running"
        CHALLENGE_TASK="true"
        READY_LAUNCH_RC=4
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"running","artifacts":{"verdict":"pending"}}
JSON
        ;;
      ready_conflict_merged)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        PR_STATUS="MERGED"
        VALIDATE_MERGED="true"
        marker_write "$READY_DIR/.conflict-remediation.json" --kind conflict-remediation --head old-head \
          --expires-on "head,remote,operator-event" --detail-json "{\"launchHead\":\"old-head\"}"
        printf "%s\n" "{\"status\":\"completed\",\"artifacts\":{\"verdict\":\"pass\"}}" > "$READY_DIR/.ready-result.json"
        ;;
      ready_closed_cleanup)
        CURRENT_PHASE="ready"
        PR_STATUS="CLOSED"
        ;;
      review_to_ready_pending)
        READY_LAUNCH_RC=4
        ;;
      merged_without_ready)
        PR_STATUS="MERGED"
        VALIDATE_MERGED="true"
        ;;
      merged_without_ready_twice)
        PR_STATUS="MERGED"
        VALIDATE_MERGED="true"
        INVOKE_COUNT=2
        ;;
      merged_after_ready)
        PR_STATUS="MERGED"
        VALIDATE_MERGED="true"
        printf "%s\n" "{\"status\":\"completed\",\"artifacts\":{\"verdict\":\"pass\"}}" > "$READY_DIR/.ready-result.json"
        printf "%s\n" "stale transient attention" > "$READY_DIR/.needs-attention"
        ;;
      discovered_pr_from_coding)
        unset "PR_BY_ISSUE[$ISSUE]"
        PR=""
        FOUND_PR="321"
        CURRENT_PHASE="coding"
        ;;
      discovered_pr_missing_review_evidence)
        unset "PR_BY_ISSUE[$ISSUE]"
        PR=""
        FOUND_PR="321"
        CURRENT_PHASE="coding"
        rm -f "$FEATURE_DIR/.review-result.json"
        ;;
      discovered_pr_verdictless_stub)
        unset "PR_BY_ISSUE[$ISSUE]"
        PR=""
        FOUND_PR="321"
        CURRENT_PHASE="coding"
        cat > "$FEATURE_DIR/.review-result.json" <<JSON
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":321}}
JSON
        ;;
      ready_stale_main_advanced)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="new-main-sha"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"old-main-sha"}}
JSON
        ;;
      ready_fresh_base_sha)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="same-sha"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"same-sha"}}
JSON
        ;;
      ready_empty_base_sha_treated_as_stale)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="current-main-sha"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass"}}
JSON
        ;;
      ready_main_sha_fetch_fails)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN=""
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"old-sha"}}
JSON
        ;;
      ready_merge_candidate_current_base)
        # HOK-2267: merge-candidate with current base should NOT re-run
        # ready checks — the PR is waiting in the merge lane for its turn to merge.
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="same-sha"
        MERGE_QUEUE_ON="true"
        QUEUE_STATE="merge-candidate"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"same-sha","queueState":"merge-candidate"}}
JSON
        ;;
      ready_merge_candidate_main_advanced_not_selected)
        # When main has advanced and the PR is merge-candidate but NOT currently
        # selected, the controller marks it stale and waits (no ready re-run).
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="new-sha"
        MERGE_QUEUE_ON="true"
        QUEUE_STATE="merge-candidate"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"old-sha","queueState":"merge-candidate"}}
JSON
        ;;
      # HOK-3093: with no tend to merge, a merge-needed Ready result holds the
      # arm at needs-user indefinitely; no base-staleness churn, no re-run, no
      # merge-lane wait log.
      ready_merge_needed_operator_parks)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="new-main-sha"
        MERGE_QUEUE_ON="false"
        QUEUE_STATE="merge-needed"
        SESSION_EXECUTOR_OVERRIDE="operator"
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"old-main-sha","queueState":"merge-needed","mergeExecutor":"operator"}}
JSON
        ;;
      # HOK-3093: when capabilities later resolve to tend (integration gets
      # turned on mid-session), a merge-needed arm must call mark_ready_stale
      # and emit the "merge executor is now tend" status so the normal flow
      # can publish the handoff on a subsequent tick.
      ready_merge_needed_tend_arrives_marks_stale)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="current-main-sha"
        MERGE_QUEUE_ON="true"
        QUEUE_STATE="merge-needed"
        SESSION_EXECUTOR_OVERRIDE="tend"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"current-main-sha","queueState":"merge-needed","mergeExecutor":"operator"}}
JSON
        ;;
      # HOK-3453: tend arrives with the merge queue off and main unmoved. The
      # merge-needed pass published no handoff, so Ready must re-run now.
      ready_merge_needed_tend_arrives_reruns_ready)
        CURRENT_PHASE="ready"
        READY_STATUS="completed"
        MAIN_SHA_RETURN="current-main-sha"
        MERGE_QUEUE_ON="false"
        QUEUE_STATE="merge-needed"
        SESSION_EXECUTOR_OVERRIDE="tend"
        READY_LAUNCH_RC=0
        cat > "$READY_DIR/.ready-result.json" <<JSON
{"stage":"ready","status":"completed","artifacts":{"verdict":"pass","readyBaseSha":"current-main-sha","queueState":"merge-needed","mergeExecutor":"none"}}
JSON
        ;;
      # HOK-3110: primary whose merged PR was landed by tend before monitor
      # discovered it must bind the PR via lineage and cleanup, even if its
      # challenger was aborted. This exercises the early merged-PR discovery
      # inserted before the aborted-challenge/no-PR guard.
      primary_merged_pr_discovered_via_lineage)
        unset "PR_BY_ISSUE[$ISSUE]"
        PR=""
        FOUND_MERGED_PR="4242"
        CURRENT_PHASE="review"
        VALIDATE_MERGED="true"
        ;;
      completed_not_ready_review)
        CURRENT_PHASE="review"
        REVIEW_STATUS="completed"
        CURRENT_TITLE="Task with unresolved review blocker"
        PR=""
        unset "PR_BY_ISSUE[$ISSUE]"
        FOUND_PR=""
        REVIEW_DISPOSITION="terminal"
        cat > "$FEATURE_DIR/.review-result.json" <<JSON
{"stage":"review","status":"completed","startedAt":"2026-12-19T00:00:00Z","finishedAt":"2026-12-19T00:01:00Z","agent":"claude","model":"fixture-reviewer","notes":null,"artifacts":{"type":"review","reviewIterations":[{"iteration":3,"source":"tool","headSha":"current-head","recordedAt":"2026-12-19T00:01:00Z","verdict":"not_ready","findings":[{"category":"requirements","severity":"blocker","description":"default namespace remains user scoped","disposition":"open"}]}]}}
JSON
        ;;
      *)
        echo "unknown case: $CASE_NAME" >&2
        exit 1
        ;;
    esac

    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { LOG_OUTPUT+="WARN:$*\n"; }
    log_error() { LOG_OUTPUT+="ERROR:$*\n"; }
    log_task() { LOG_OUTPUT+="TASK:$*\n"; }
    # HOK-3371: the challenge retirement path is exercised by
    # tests/ready-exhausted-challenge.test.sh; here it is a knob so the
    # failed-status dispatch cases pin their own side of the contract.
    ready_exhausted_challenge_terminalize() { return "${TERMINALIZE_RC:-1}"; }
    ready_exhausted_challenge_sibling_green() { return 1; }
    monitor_task_reap_reason() { return 1; }
    codex_capacity_idle_confirmed() { return 1; }
    review_gate_refusal_is_terminal() { return 1; }
    review_gate_decide_disposition() { printf "%s\n" "${REVIEW_DISPOSITION:-terminal}"; }
    review_gate_record_obligations() { printf '[]\n'; }
    strip_ready_label_if_review_not_passed() { :; }
    relaunch_review_after_infra_recovery() { REVIEW_LAUNCH_COUNT=$((REVIEW_LAUNCH_COUNT + 1)); return 0; }
    effective_task_base_branch() { printf "%s\n" "$BASE_BRANCH"; }
    read_state_value() { printf "%s\n" "${1-}"; }
    inject_depends_on_pr_block() { :; }
    set_window_attention_state() { ATTENTION_STATE="$2"; }
    cleanup_completed_task() { CLEANUP_COUNT=$((CLEANUP_COUNT + 1)); }
    execute() { :; }
    tmux() { return 1; }
    get_linear_issue_id() { printf "%s\n" "$ISSUE"; }
    should_update_linear_state() { return 1; }
    linear_set_state() { :; }
    get_task_meta() { :; }
    save_task_state() {
      printf -v SAVE_TASK_STATE_CALLS '%s%s\n' "$SAVE_TASK_STATE_CALLS" "$*"
    }
    _with_timeout() { shift; "$@"; }
    gh() { return 1; }
    # HOK-3109: ensure_ready_failure_blocks_pr spawns wavemill_run_tool; silence it so
    # the extracted helper is callable here without pulling in the real tool.
    # HOK-3322: the Ready remediation disposition is the real decision, not a stub.
    # HOK-3692: wavemill_run_tool replaced npx tsx; route review-gate and disposition
    # tools to the real node execution; silence everything else.
    wavemill_run_tool() {
      local tool="${1:-}"
      local resolved
      if [[ "$tool" == /* ]]; then
        resolved="$(realpath "$tool" 2>/dev/null || echo "$tool")"
      else
        resolved="$(realpath "$(wavemill_tool_path "$tool")" 2>/dev/null || wavemill_tool_path "$tool")"
      fi
      shift
      if [[ "$resolved" == *"/review-gate-remediation-cli.ts" ]]; then
        (cd "$SOURCE_REPO_DIR" && node --experimental-strip-types --no-warnings "$resolved" "$@")
        return $?
      fi
      if [[ "$resolved" == *"/stage-agent-disposition.ts" || "$resolved" == *"/task-recovery-controller.ts" ]]; then
        node --experimental-strip-types --no-warnings "$resolved" "$@"
        return $?
      fi
      return 0
    }
    is_challenge_task() { [[ "${CHALLENGE_TASK:-false}" == "true" ]]; }
    handle_challenge_pending_ready() {
      HANDLER_CALLS=$((HANDLER_CALLS + 1))
      return "${HANDLER_RC:-0}"
    }
    maybe_run_challenge_eval() { :; }
    maybe_run_challenge_comparison() { :; }
    dispatch_queued_children_for_parent() { :; }
    resolve_monitor_branch_pr() {
      printf "resolve\n" >> "$CASE_DIR/pr-discovery.log"
      if [[ -n "${FOUND_MERGED_PR:-}" ]]; then
        printf "current-merged\037%s\n" "$FOUND_MERGED_PR"
      elif [[ -n "${FOUND_PR:-$PR}" ]]; then
        printf "current-open\037%s\n" "${FOUND_PR:-$PR}"
      else
        printf "no-pr\n"
      fi
    }
    find_pr_for_branch() {
      printf "lookup\n" >> "$CASE_DIR/pr-discovery.log"
      printf "%s\n" "${FOUND_PR:-$PR}"
    }
    get_task_phase() { printf "%s\n" "$CURRENT_PHASE"; }
    pr_state() { printf "%s\n" "$PR_STATUS"; }
    resolve_phase() { printf "%s\n" "$RESOLVED_PHASE"; }
    read_stage_status() {
      local feature_dir="$1" stage="$2"
      if [[ "$stage" == "review" ]]; then
        printf "%s\n" "$REVIEW_STATUS"
      elif [[ "$stage" == "ready" && "$feature_dir" == "$READY_DIR" ]]; then
        printf "%s\n" "$READY_STATUS"
      else
        printf "\n"
      fi
    }
    write_stage_result() {
      printf -v WRITE_STAGE_CALLS '%s%s\n' \
        "$WRITE_STAGE_CALLS" \
        "${1-}|${2-}|${3-}|${4-}|${5-}|${6-}|${7-}"
    }
    write_stage_result_with_history() { write_stage_result "$@"; }
    set_task_phase() {
      CURRENT_PHASE="$2"
      SET_PHASE_TO="$2"
    }
    launch_ready_phase() {
      READY_LAUNCH_COUNT=$((READY_LAUNCH_COUNT + 1))
      READY_LAUNCH_ARGS="$*"
      return "$READY_LAUNCH_RC"
    }
    launch_review_phase() {
      REVIEW_LAUNCH_COUNT=$((REVIEW_LAUNCH_COUNT + 1))
      REVIEW_LAUNCH_ARGS="$*"
      return 0
    }
    read_phase_config() { printf "\n"; }
    resolve_phase_model() { printf "%s\n" "${2:-$3}"; }
    check_stage_aborted() { [[ "$ABORTED" == "true" ]]; }
    restore_review_task_window() {
      RESTORE_COUNT=$((RESTORE_COUNT + 1))
      [[ "$RESTORE_SHOULD_FAIL" != "true" ]]
    }
    validate_pr_merge() { [[ "$VALIDATE_MERGED" == "true" ]]; }
    # HOK-3360: the one escalation step; capture the full call (basis + message).
    escalate_operator_attention() {
      ESCALATION_COUNT=$((ESCALATION_COUNT + 1))
      printf -v WRITE_READY_ATTENTION_CALLS '%s%s\n' "$WRITE_READY_ATTENTION_CALLS" "$*"
      return 0
    }
    ready_state_dir() { printf "%s\n" "$READY_DIR"; }
    git() {
      if [[ "${1:-}" == "-C" && "${3:-}" == "rev-parse" && "${4:-}" == "HEAD" ]]; then
        printf "%s\n" "current-head"
        return 0
      fi
      return 1
    }
    get_main_head_sha() { printf "%s\n" "$MAIN_SHA_RETURN"; }
    # HOK-3092: the failed-ready re-check loop now calls out to a helper
    # that would fetch and merge origin/<base>. The transition harness
    # runs against a scratch worktree with no origin, so short-circuit to
    # "not-behind" — the normal re-check path is what these cases assert.
    try_update_branch_from_base() { printf "not-behind\n"; return 0; }
    merge_queue_enabled() { [[ "$MERGE_QUEUE_ON" == "true" ]]; }
    # HOK-3102: default the session-capability resolvers to tend for the pre-3102
    # semantics the existing scenarios rely on. HOK-3093: SESSION_EXECUTOR_OVERRIDE
    # lets a scenario flip to operator/none to exercise the merge-needed path.
    wavemill_session_merge_executor() {
      printf "%s\n" "${SESSION_EXECUTOR_OVERRIDE:-tend}"
    }
    wavemill_session_has() {
      case "${1:-}" in
        tend|observer) return 0 ;;
        mergeQueue) [[ "${MERGE_QUEUE_ON:-false}" == "true" ]] ;;
        *) return 1 ;;
      esac
    }
    wavemill_session_capabilities_json() { printf '{"tend":true,"observer":false,"mergeExecutor":"tend","mergeQueue":true}'; }
    surface_merge_needed() { :; }
    ready_queue_state() { printf "%s\n" "$QUEUE_STATE"; }
    mark_ready_stale() { :; }
    log_ready_stale_merge_lane_once() { :; }
    ready_candidate_selected() { return 1; }
    closed_pr_resource_policy() { printf "%s\n" "full-cleanup"; }
    wavemill_release_terminal_pane() { return 0; }
    get_challenge_sibling_pr() { :; }
    check_challenge_sibling_merged() { return 1; }
    phase_should_remain_active_without_pr() { return 1; }
    codex_has_pending_approval() { return 1; }

    for ((i = 0; i < INVOKE_COUNT; i++)); do
      monitor_issue_state "$ISSUE"
    done

    discovery_calls=0
    if [[ -f "$CASE_DIR/pr-discovery.log" ]]; then
      discovery_calls=$(grep -c . "$CASE_DIR/pr-discovery.log")
    fi
    printf "pr_discovery_calls=%s\n" "$discovery_calls"
    stage_summary=$(printf "%s" "$WRITE_STAGE_CALLS" | tr "\n" ";")
    bypass_warn_count=$(printf "%s" "$LOG_OUTPUT" | grep -c "was merged before ready checks passed" || true)
    save_task_state_status=""
    if printf "%s" "$SAVE_TASK_STATE_CALLS" | grep -q " merged "; then
      save_task_state_status="merged"
    fi
    needs_attention="absent"
    [[ -f "$READY_DIR/.needs-attention" ]] && needs_attention="present"
    [[ -f "$FEATURE_DIR/.needs-attention" ]] && needs_attention="present"
    transient_attention="absent"
    [[ -f "$READY_DIR/.needs-attention-transient" ]] && transient_attention="present"
    printf "phase=%s\nattention=%s\nready_launches=%s\nreview_launches=%s\nrestore_calls=%s\ncleanup_count=%s\nactive_count=%s\nwrite_stage=%s\nready_args=%s\nreview_args=%s\nattention_calls=%s\nbypass_warn_count=%s\nsave_task_state_status=%s\nneeds_attention=%s\ntransient_attention=%s\nlogs=%s\n" \
      "$CURRENT_PHASE" \
      "$ATTENTION_STATE" \
      "$READY_LAUNCH_COUNT" \
      "$REVIEW_LAUNCH_COUNT" \
      "$RESTORE_COUNT" \
      "$CLEANUP_COUNT" \
      "$active_count" \
      "$stage_summary" \
      "${READY_LAUNCH_ARGS:-}" \
      "${REVIEW_LAUNCH_ARGS:-}" \
      "$WRITE_READY_ATTENTION_CALLS" \
      "$bypass_warn_count" \
      "$save_task_state_status" \
      "$needs_attention" \
      "$transient_attention" \
      "$LOG_OUTPUT"
    recheck_count="$(cat "$READY_DIR/.retry-stage-failure-ready-count" 2>/dev/null || echo "")"
    recheck_sentinel="absent"
    [[ -f "$READY_DIR/.retry-stage-failure-ready-exhausted" ]] && recheck_sentinel="present"
    exhausted_log_count="$(printf "%s" "$LOG_OUTPUT" | grep -o "escalating to needs-user" | grep -c . || true)"
    printf "recheck_count=%s\nrecheck_sentinel=%s\nexhausted_log_count=%s\n" \
      "$recheck_count" "$recheck_sentinel" "$exhausted_log_count"
    pending_count="$(cat "$READY_DIR/.retry-pending-ready-recheck-count" 2>/dev/null || echo "")"
    pending_sentinel="absent"
    [[ -f "$READY_DIR/.retry-pending-ready-recheck-exhausted" ]] && pending_sentinel="present"
    pending_exhausted_log_count="$(printf "%s" "$LOG_OUTPUT" | grep -o "Pending-ready re-checks exhausted" | grep -c . || true)"
    printf "pending_count=%s\npending_sentinel=%s\npending_exhausted_log_count=%s\n" \
      "$pending_count" "$pending_sentinel" "$pending_exhausted_log_count"
    printf "handler_calls=%s\nescalation_count=%s\nrefusal_calls=%s\n" "$HANDLER_CALLS" "$ESCALATION_COUNT" "$REFUSAL_CALLS"
    printf "attention_evidence=%s\n" "$WRITE_READY_ATTENTION_CALLS"
  '
}

echo "=== Monitor Ready Transition ==="

review_to_ready_output="$(run_monitor_case review_to_ready)"
check_contains "review with open PR transitions to ready" "$review_to_ready_output" "phase=ready"
check_contains "review with open PR launches ready checks" "$review_to_ready_output" "ready_launches=1"
check_contains "review with open PR does not only restore review window" "$review_to_ready_output" "restore_calls=0"
check_contains "review with open PR records completed review stage" "$review_to_ready_output" "|review|completed|"

# HOK-3273: the resolver pushed (HEAD moved past its launch head), so Ready
# re-runs at once; a pass clears attention.
ready_conflict_output="$(run_monitor_case ready_conflict_rerun)"
check_contains "ready conflict rerun keeps task in ready" "$ready_conflict_output" "phase=ready"
check_contains "ready conflict rerun launches ready checks again" "$ready_conflict_output" "ready_launches=1"
check_contains "ready conflict rerun clears attention after a pass" "$ready_conflict_output" "attention=clear"

ready_conflict_in_flight_output="$(run_monitor_case ready_conflict_in_flight)"
check_contains "in-flight resolver keeps task in ready" "$ready_conflict_in_flight_output" "phase=ready"
check_contains "in-flight resolver does not relaunch ready" "$ready_conflict_in_flight_output" "ready_launches=0"
check_contains "in-flight resolver keeps the arm active" "$ready_conflict_in_flight_output" "attention=clear"

ready_conflict_exhausted_output="$(run_monitor_case ready_conflict_exhausted)"
check_contains "exhausted conflict budget does not relaunch ready" "$ready_conflict_exhausted_output" "ready_launches=0"
check_contains "exhausted conflict budget leaves attention on task" "$ready_conflict_exhausted_output" "attention=needs-user"

ready_pending_repolls_ci_output="$(run_monitor_case ready_pending_repolls_ci)"
check_contains "pending ready re-polls CI" "$ready_pending_repolls_ci_output" "ready_launches=1"
check_contains "pending ready stays in ready phase" "$ready_pending_repolls_ci_output" "phase=ready"
check_contains "pending ready does not flag user" "$ready_pending_repolls_ci_output" "attention=clear"
check_contains "pending ready holds slot active" "$ready_pending_repolls_ci_output" "active_count=1"

ready_pending_transitions_to_pass_output="$(run_monitor_case ready_pending_transitions_to_pass)"
check_contains "pending ready passes on re-poll" "$ready_pending_transitions_to_pass_output" "ready_launches=1"
check_contains "pending ready pass keeps attention clear" "$ready_pending_transitions_to_pass_output" "attention=clear"
check_contains "pending ready pass holds slot active" "$ready_pending_transitions_to_pass_output" "active_count=1"
check_contains "pending ready pass logs status completion once" "$ready_pending_transitions_to_pass_output" "logs=status HOK-1249 → Ready checks completed for PR #321"

ready_pending_failure_needs_user_output="$(run_monitor_case ready_pending_failure_needs_user)"
check_contains "pending ready failure relaunches once" "$ready_pending_failure_needs_user_output" "ready_launches=1"
check_contains "pending ready failure needs user" "$ready_pending_failure_needs_user_output" "attention=needs-user"

ready_failed_resume_repolls_output="$(run_monitor_case ready_failed_resume_repolls)"
check_contains "failed ready resumes by re-running checks" "$ready_failed_resume_repolls_output" "ready_launches=1"
check_contains "failed ready re-run logs bounded attempt" "$ready_failed_resume_repolls_output" "re-running Ready checks (attempt 1/3)"
check_contains "failed ready pass clears attention" "$ready_failed_resume_repolls_output" "attention=clear"
check_contains "failed ready pass holds slot active" "$ready_failed_resume_repolls_output" "active_count=1"

ready_failed_recheck_backoff_output="$(run_monitor_case ready_failed_recheck_backoff_holds)"
check_contains "recheck backoff skips relaunch" "$ready_failed_recheck_backoff_output" "ready_launches=0"
check_contains "recheck backoff holds slot active" "$ready_failed_recheck_backoff_output" "active_count=1"
check_contains "recheck backoff leaves attention untouched" "$ready_failed_recheck_backoff_output" $'attention=\nready_launches=0'

ready_failed_recheck_exhausted_output="$(run_monitor_case ready_failed_recheck_exhausted)"
check_contains "recheck exhaustion stops relaunching" "$ready_failed_recheck_exhausted_output" "ready_launches=0"
check_contains "recheck exhaustion flags user" "$ready_failed_recheck_exhausted_output" "attention=needs-user"
check_contains "recheck exhaustion logs terminal status once" "$ready_failed_recheck_exhausted_output" "exhausted_log_count=1"
check_contains "recheck exhaustion writes sentinel" "$ready_failed_recheck_exhausted_output" "recheck_sentinel=present"
check_contains "recheck exhaustion names failing gate" "$ready_failed_recheck_exhausted_output" "Cross-PR revert guard blocked ready phase"

ready_failed_recheck_new_head_output="$(run_monitor_case ready_failed_recheck_new_head_resets)"
check_contains "new commit re-enables failed-ready recheck" "$ready_failed_recheck_new_head_output" "ready_launches=1"
check_contains "new commit resets attempt numbering" "$ready_failed_recheck_new_head_output" "(attempt 1/3)"
check_contains "new commit clears exhausted sentinel" "$ready_failed_recheck_new_head_output" "recheck_sentinel=absent"
check_contains "new head recheck pass clears attention" "$ready_failed_recheck_new_head_output" "attention=clear"

ready_remediation_repolls_active_output="$(run_monitor_case ready_remediation_repolls_active)"
check_contains "ready remediation rc 5 relaunches once" "$ready_remediation_repolls_active_output" "ready_launches=1"
check_contains "ready remediation rc 5 clears attention" "$ready_remediation_repolls_active_output" "attention=clear"
check_contains "ready remediation rc 5 holds slot active" "$ready_remediation_repolls_active_output" "active_count=1"

ready_remediation_inflight_same_head_output="$(run_monitor_case ready_remediation_inflight_same_head)"
check_contains "ready remediation in-flight keeps task active" "$ready_remediation_inflight_same_head_output" "active_count=1"
check_contains "ready remediation in-flight does not relaunch ready" "$ready_remediation_inflight_same_head_output" "ready_launches=0"
check_contains "ready remediation in-flight clears attention" "$ready_remediation_inflight_same_head_output" "attention=clear"

# protects: HOK-3322 — the same-head running hold latching a settled remediation forever.
ready_remediation_settled_output="$(run_monitor_case ready_remediation_settled_same_head)"
rm -f "/tmp/wavemill-ready-transition-test-HOK-1249.hook"
check_contains "settled same-head remediation re-runs Ready" "$ready_remediation_settled_output" "ready_launches=1"
check_contains "settled same-head remediation is logged with its reason" "$ready_remediation_settled_output" "Ready remediation settled at current (agent-idle-after-launch)"
check_contains "settled same-head remediation clears attention" "$ready_remediation_settled_output" "attention=clear"

pending_recheck_backoff_output="$(run_monitor_case pending_recheck_backoff_holds)"
check_contains "pending recheck backoff skips relaunch" "$pending_recheck_backoff_output" "ready_launches=0"
check_contains "pending recheck backoff holds slot active" "$pending_recheck_backoff_output" "active_count=1"

pending_recheck_exhausted_output="$(run_monitor_case pending_recheck_exhausted)"
check_contains "pending recheck exhaustion stops relaunching" "$pending_recheck_exhausted_output" "ready_launches=0"
check_contains "pending recheck exhaustion flags user" "$pending_recheck_exhausted_output" "attention=needs-user"
check_contains "pending recheck exhaustion logs terminal status once" "$pending_recheck_exhausted_output" "pending_exhausted_log_count=1"
check_contains "pending recheck exhaustion writes sentinel" "$pending_recheck_exhausted_output" "pending_sentinel=present"
check_contains "pending recheck exhaustion names the failing reason" "$pending_recheck_exhausted_output" "launch refused by review gate"

pending_recheck_new_head_output="$(run_monitor_case pending_recheck_new_head_resets)"
check_contains "new commit re-enables pending recheck" "$pending_recheck_new_head_output" "ready_launches=1"
check_contains "new commit clears pending exhausted sentinel" "$pending_recheck_new_head_output" "pending_sentinel=absent"

pending_recheck_pass_output="$(run_monitor_case pending_recheck_pass_clears_budget)"
check_contains "ready pass relaunches pending recheck once" "$pending_recheck_pass_output" "ready_launches=1"
check_contains "ready pass clears pending recheck budget" "$pending_recheck_pass_output" $'pending_count=\npending_sentinel=absent'

pending_recheck_terminal_output="$(run_monitor_case pending_recheck_terminal_review_gate)"
check_contains "unacceptable review artifact launches once" "$pending_recheck_terminal_output" "ready_launches=1"
check_contains "verdictless review artifact does not terminalize pending recheck" "$pending_recheck_terminal_output" "pending_sentinel=absent"
check_not_contains "verdictless review artifact is recoverable" "$pending_recheck_terminal_output" "refused by review gate"
check_contains "unacceptable review artifact flags user" "$pending_recheck_terminal_output" "attention=needs-user"

echo "=== Challenge Typed Pending Routing (HOK-2963) ==="

# REQ-F1/F5: a typed challenge wait routes to the orchestration handler,
# leaves the generic pending-ready budget untouched, and stays active.
challenge_orchestrates_output="$(run_monitor_case challenge_pending_orchestrates)"
check_contains "challenge wait invokes orchestration handler" "$challenge_orchestrates_output" "handler_calls=1"
check_contains "challenge wait does not relaunch ready" "$challenge_orchestrates_output" "ready_launches=0"
check_contains "challenge wait leaves generic budget untouched" "$challenge_orchestrates_output" "pending_count=1"
check_contains "challenge wait keeps attention clear" "$challenge_orchestrates_output" "attention=clear"
check_contains "challenge wait holds slot active" "$challenge_orchestrates_output" "active_count=1"

challenge_terminal_output="$(run_monitor_case challenge_pending_terminal)"
check_contains "challenge terminal state invokes handler" "$challenge_terminal_output" "handler_calls=1"
check_contains "challenge terminal state flags user" "$challenge_terminal_output" "attention=needs-user"
check_contains "challenge terminal state does not relaunch ready" "$challenge_terminal_output" "ready_launches=0"

# REQ-F3/F4: a settled comparison triggers exactly one Ready re-run outside
# the generic budget so the fresh record can complete Ready.
challenge_settled_output="$(run_monitor_case challenge_pending_settled_reruns_ready)"
check_contains "settled comparison reruns ready once" "$challenge_settled_output" "ready_launches=1"
check_contains "settled comparison completes ready" "$challenge_settled_output" "Ready checks completed after challenge comparison (PR #321)"
check_contains "settled comparison keeps attention clear" "$challenge_settled_output" "attention=clear"
check_contains "settled comparison does not increment generic budget" "$challenge_settled_output" "pending_count=2"

# Missing pair identity (rc=3) falls back to the bounded generic pending
# path, which behaves exactly as before.
challenge_fallback_output="$(run_monitor_case challenge_pending_compared_falls_back)"
check_contains "handler fallback invokes handler" "$challenge_fallback_output" "handler_calls=1"
check_contains "handler fallback relaunches ready via generic path" "$challenge_fallback_output" "ready_launches=1"
check_contains "handler fallback clears generic budget after relaunch" "$challenge_fallback_output" "pending_count=
"

# An untyped pending on a challenge task keeps the generic CI re-poll path.
challenge_untyped_output="$(run_monitor_case challenge_pending_untyped_uses_generic)"
check_contains "untyped challenge pending skips handler" "$challenge_untyped_output" "handler_calls=0"
check_contains "untyped challenge pending re-polls via generic path" "$challenge_untyped_output" "ready_launches=1"

ready_conflict_merged_output="$(run_monitor_case ready_conflict_merged)"
check_contains "ready merge wins over conflict rerun" "$ready_conflict_merged_output" "cleanup_count=1"
check_contains "ready merge does not relaunch ready" "$ready_conflict_merged_output" "ready_launches=0"
check_contains "ready merge clears attention" "$ready_conflict_merged_output" "attention=clear"

ready_closed_cleanup_output="$(run_monitor_case ready_closed_cleanup)"
check_contains "ready closed PR cleans up" "$ready_closed_cleanup_output" "cleanup_count=1"
check_contains "ready closed PR clears attention" "$ready_closed_cleanup_output" "attention=clear"
check_contains "ready closed PR avoids ready relaunch" "$ready_closed_cleanup_output" "ready_launches=0"

review_to_ready_pending_output="$(run_monitor_case review_to_ready_pending)"
check_contains "pending ready checks keep task in ready" "$review_to_ready_pending_output" "phase=ready"
check_contains "pending ready checks clear attention" "$review_to_ready_pending_output" "attention=clear"
check_contains "pending ready checks count as active work" "$review_to_ready_pending_output" "active_count=1"

merged_without_ready_output="$(run_monitor_case merged_without_ready)"
check_contains "merged PR without ready pass clears attention" "$merged_without_ready_output" "attention=clear"
check_contains "merged PR without ready pass is cleaned up" "$merged_without_ready_output" "cleanup_count=1"
check_contains "merged PR without ready pass writes attention" "$merged_without_ready_output" "Release Readiness Check passed"
check_contains "merged PR without ready pass does not persist merged state for review hold" "$merged_without_ready_output" "save_task_state_status="

merged_without_ready_twice_output="$(run_monitor_case merged_without_ready_twice)"
check_contains "merged-before-ready warning logs only once across ticks" "$merged_without_ready_twice_output" "bypass_warn_count=1"
check_contains "merged-before-ready clears attention after repeat tick" "$merged_without_ready_twice_output" "attention=clear"
check_contains "merged-before-ready does not persist merged task status on repeat tick" "$merged_without_ready_twice_output" "save_task_state_status="

merged_after_ready_output="$(run_monitor_case merged_after_ready)"
check_contains "merged PR after ready pass can clean up" "$merged_after_ready_output" "cleanup_count=1"
check_contains "merged PR after ready pass clears stale attention" "$merged_after_ready_output" "needs_attention=absent"
check_contains "merged PR after ready pass clears transient marker" "$merged_after_ready_output" "transient_attention=absent"

discovered_pr_from_coding_output="$(run_monitor_case discovered_pr_from_coding)"
check_contains "newly discovered PR moves stale coding phase to ready" "$discovered_pr_from_coding_output" "phase=ready"
check_contains "newly discovered PR launches ready immediately" "$discovered_pr_from_coding_output" "ready_launches=1"
check_contains "newly discovered PR uses one lineage decision" "$discovered_pr_from_coding_output" "pr_discovery_calls=1"
check_contains "newly discovered PR does not restore review window first" "$discovered_pr_from_coding_output" "restore_calls=0"

discovered_pr_missing_review_output="$(run_monitor_case discovered_pr_missing_review_evidence)"
check_contains "PR without review artifact stays in review" "$discovered_pr_missing_review_output" "phase=review"
check_contains "PR without review artifact launches review" "$discovered_pr_missing_review_output" "review_launches=1"
check_contains "PR without review artifact does not launch ready" "$discovered_pr_missing_review_output" "ready_launches=0"
check_contains "PR without review artifact records running review" "$discovered_pr_missing_review_output" "|review|running|"
check_contains "PR without review artifact records missing evidence" "$discovered_pr_missing_review_output" '"missingReviewEvidence":true'

discovered_pr_stub_output="$(run_monitor_case discovered_pr_verdictless_stub)"
check_contains "PR with verdictless stub stays in review" "$discovered_pr_stub_output" "phase=review"
check_contains "PR with verdictless stub launches review" "$discovered_pr_stub_output" "review_launches=1"
check_contains "PR with verdictless stub does not launch ready" "$discovered_pr_stub_output" "ready_launches=0"
check_contains "PR with verdictless stub marks missing evidence" "$discovered_pr_stub_output" '"missingReviewEvidence":true'

ready_stale_main_advanced_output="$(run_monitor_case ready_stale_main_advanced)"
check_contains "stale ready (main advanced) re-runs ready checks" "$ready_stale_main_advanced_output" "ready_launches=1"
check_contains "stale ready (main advanced) clears attention on pass" "$ready_stale_main_advanced_output" "attention=clear"
check_contains "stale ready (main advanced) holds slot active" "$ready_stale_main_advanced_output" "active_count=1"

ready_fresh_base_sha_output="$(run_monitor_case ready_fresh_base_sha)"
check_contains "fresh base SHA does not re-run ready" "$ready_fresh_base_sha_output" "ready_launches=0"
check_contains "fresh base SHA keeps task active" "$ready_fresh_base_sha_output" "active_count=1"
check_contains "fresh base SHA clears attention" "$ready_fresh_base_sha_output" "attention=clear"

ready_empty_base_sha_output="$(run_monitor_case ready_empty_base_sha_treated_as_stale)"
check_contains "empty baseSha (legacy record) treated as stale" "$ready_empty_base_sha_output" "ready_launches=1"

ready_main_sha_fetch_fails_output="$(run_monitor_case ready_main_sha_fetch_fails)"
check_contains "main SHA fetch failure skips re-check" "$ready_main_sha_fetch_fails_output" "ready_launches=0"
check_contains "main SHA fetch failure keeps task active" "$ready_main_sha_fetch_fails_output" "active_count=1"

# HOK-2267: merge-candidate with current base must not re-run checks
ready_merge_candidate_current_base_output="$(run_monitor_case ready_merge_candidate_current_base)"
check_contains "merge-candidate current-base does not re-run ready" "$ready_merge_candidate_current_base_output" "ready_launches=0"
check_contains "merge-candidate current-base keeps task active" "$ready_merge_candidate_current_base_output" "active_count=1"
check_contains "merge-candidate current-base clears attention" "$ready_merge_candidate_current_base_output" "attention=clear"
check_contains "merge-candidate current-base logs saved-verdict status" "$ready_merge_candidate_current_base_output" "live CI unverified, saved verdict only"

ready_merge_candidate_main_advanced_not_selected_output="$(run_monitor_case ready_merge_candidate_main_advanced_not_selected)"
check_contains "merge-candidate main-advanced not-selected does not re-run ready" "$ready_merge_candidate_main_advanced_not_selected_output" "ready_launches=0"
check_contains "merge-candidate main-advanced not-selected keeps task active" "$ready_merge_candidate_main_advanced_not_selected_output" "active_count=1"
check_contains "merge-candidate main-advanced not-selected clears attention" "$ready_merge_candidate_main_advanced_not_selected_output" "attention=clear"

# HOK-3093: a merge-needed arm with no tend consumer stays parked at needs-user
# even when the base has moved on. No ready re-runs, no merge-lane log, and
# the controller still counts it as active work.
ready_merge_needed_operator_parks_output="$(run_monitor_case ready_merge_needed_operator_parks)"
check_contains "merge-needed operator does not re-run ready" "$ready_merge_needed_operator_parks_output" "ready_launches=0"
check_contains "merge-needed operator keeps the arm needs-user" "$ready_merge_needed_operator_parks_output" "attention=needs-user"
check_not_contains "merge-needed operator never logs waiting in merge lane" "$ready_merge_needed_operator_parks_output" "waiting in merge lane"

# HOK-3093: when integration gets turned on mid-session, a merge-needed arm
# must mark the ready result stale and emit the "merge executor is now tend"
# status so the normal flow can republish the handoff on a subsequent tick.
ready_merge_needed_tend_arrives_output="$(run_monitor_case ready_merge_needed_tend_arrives_marks_stale)"
check_contains "merge-needed tend arrival logs the handoff transition" "$ready_merge_needed_tend_arrives_output" "merge executor is now tend"
check_contains "merge-needed tend arrival keeps the arm active" "$ready_merge_needed_tend_arrives_output" "active_count=1"
check_contains "merge-needed tend arrival with the queue on waits for selection" "$ready_merge_needed_tend_arrives_output" "ready_launches=0"

# HOK-3453: with the queue off and main unmoved, tend arrival re-runs Ready
# itself; before, the arm sat at ready-stale with no handoff for tend to claim.
ready_merge_needed_tend_reruns_output="$(run_monitor_case ready_merge_needed_tend_arrives_reruns_ready)"
check_contains "merge-needed tend arrival (queue off) re-runs ready once" "$ready_merge_needed_tend_reruns_output" "ready_launches=1"
check_contains "merge-needed tend arrival (queue off) keeps the arm active" "$ready_merge_needed_tend_reruns_output" "active_count=1"

echo ""
echo "=== HOK-3110 merged-PR lineage discovery ==="

completed_not_ready_review_output="$(run_monitor_case completed_not_ready_review)"
check_contains "completed not-ready review stays in Review" "$completed_not_ready_review_output" "phase=review"
check_contains "completed not-ready review never launches Ready" "$completed_not_ready_review_output" "ready_launches=0"
check_not_contains "completed not-ready review does not spend PR-open retries" "$completed_not_ready_review_output" "review-pr-open"
check_contains "completed not-ready review attention includes its blocker count" "$completed_not_ready_review_output" "blockers=1"

# HOK-3110: when tend merged a PR before monitor first observed it, the
# primary must bind the merged PR via launch lineage and take the merged
# cleanup path — even when its challenger aborted with no PR.
primary_merged_pr_discovered_via_lineage_output="$(run_monitor_case primary_merged_pr_discovered_via_lineage)"
check_contains "lineage-bound merged PR is discovered and bound" "$primary_merged_pr_discovered_via_lineage_output" "lineage-bound"
check_contains "lineage-bound merged PR persists merged state" "$primary_merged_pr_discovered_via_lineage_output" "save_task_state_status=merged"
check_contains "lineage-bound merged PR runs cleanup once" "$primary_merged_pr_discovered_via_lineage_output" "cleanup_count=1"
check_contains "lineage-bound merged PR clears attention" "$primary_merged_pr_discovered_via_lineage_output" "attention=clear"
check_not_contains "lineage-bound merged PR does not skip completed-external reconciliation" "$primary_merged_pr_discovered_via_lineage_output" "skipping completed-external reconciliation"

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
