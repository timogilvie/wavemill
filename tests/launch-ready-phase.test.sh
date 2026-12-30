#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"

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

extract_function() {
  local source_file="$1"
  local function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, opened, closed) {
      opened = gsub(/\{/, "{", line)
      closed = gsub(/\}/, "}", line)
      return opened - closed
    }

    $0 ~ "^" name "\\(\\) \\{" {
      capture=1
      depth=0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) {
        exit
      }
    }
  ' "$source_file"
}

LAUNCH_FUNC_FILE="$TEST_TMP/launch_ready_phase.sh"
cat "$REPO_DIR/shared/lib/transient-marker.sh" > "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "conflict_remediation_marker_path" >> "$LAUNCH_FUNC_FILE"
# HOK-3360: operator attention is raised by escalate_operator_attention, which
# each harness stubs below (write_ready_attention_file was removed).
extract_function "$MONITOR_SCRIPT_FILE" "_write_cross_pr_diagnostic" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "write_cross_pr_guard_ready_result" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "clear_cross_pr_guard_ready_evidence" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "cross_pr_revert_gate_allows_merge" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "cross_pr_revert_gate_apply_result" >> "$LAUNCH_FUNC_FILE"
# HOK-3206: launch_ready_phase reaches the guard through the async gate; these
# cases pin the inline contract via the HOK-3235 shim (the async path is
# covered by tests/cross-pr-revert-job.test.sh).
cat "$REPO_DIR/shared/lib/monitor-async-jobs.sh" >> "$LAUNCH_FUNC_FILE"
cat "$REPO_DIR/tests/lib/inline-ready-checks.sh" >> "$LAUNCH_FUNC_FILE"
# HOK-3371: the failed-ready-recheck wrappers are retired; Ready relaunches
# through the shared stage-failure-ready bucket (see
# tests/ready-failure-classify-and-act.test.sh).
extract_function "$MONITOR_SCRIPT_FILE" "stage_failure_retry_key" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_reason" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_transition_redact" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "log_ready_failure_result" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "log_ready_unparseable_result" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failure_is_actionable_for_remediation" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_failed_check_summary" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_input_sha" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_decision_json" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_current_worktree_head" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_cache_field" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_passes" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_has_final_evidence" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_missing_final_evidence" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_infra_failure" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_deferred" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_launch_needed" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_review_at_head" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_result_failure_category" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_result_review_head_sha" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_decide_disposition" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_record_obligations" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_gate_has_fixable_blockers" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "read_stage_result" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_scope_stop_evidence" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "stage_result_field" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_infra_recovery_category_label" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_infra_recovery_next_action" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_infra_recovery_record_category" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_infra_recovery_categories_seen" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "recovery_contract_json" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_contract_payload" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_claim_path" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_write_claim" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_settle_claim" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_pr_json" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_write_audit" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_clear_ready_handoff_state" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "publish_review_running_bound" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_publish_running" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_window_observable" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_coordinator" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_recovery_coordinator_locked" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "relaunch_review_after_infra_recovery" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_result_summary" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "handle_review_gate_refusal" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "review_artifacts_with_pr_number" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "strip_ready_label_if_review_not_passed" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_route_stamp_config_json" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_route_stamp_enabled" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_route_stamp_requires_complete" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_current_github_head" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_sync_worktree_to_github_head" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "set_ready_pass_labels" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "post_pr_reconciliation_config_json" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "post_pr_reconciliation_enabled" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_feature_task_packet" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_capsule_refresh" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_project_prompt" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_record_attempt" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_review_invalidated_by_commit" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "reconciliation_mark_review_stale" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "task_launch_model" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "log_coding_launch_refusal" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_remediation_agent" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_launch_ready_remediation_attempt" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_ready_watchdog_remediation" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_pending_reason" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_implementation_ready" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "ready_pending_is_challenge_work" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "handle_challenge_pending_ready" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "launch_ready_phase" >> "$LAUNCH_FUNC_FILE"
# HOK-3695: Recovery path functions exercised by review-refused-with-open-pr.journey.sh
extract_function "$MONITOR_SCRIPT_FILE" "_monitor_recover_failed_stage" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_maybe_retry_failed_stage_now" >> "$LAUNCH_FUNC_FILE"
extract_function "$MONITOR_SCRIPT_FILE" "_stage_failure_coding_relaunch" >> "$LAUNCH_FUNC_FILE"

if [[ ! -s "$LAUNCH_FUNC_FILE" ]]; then
  echo "Could not extract launch_ready_phase()"
  exit 1
fi

# HOK-3272: native remediation cases run the REAL launch chain —
# launch_remediation_agent → _launch_agent_in_pane → agent_launch_interactive →
# agent_native_launch_preflight — and stub only tmux, the native launch probe,
# and the native launcher binary (npx on PATH, run from the generated launcher
# script). HOK-2879's cases mock _launch_agent_in_pane and so never saw that
# the conflict / CI-fix prompt filenames normalized to an empty phase.
REPLAY_FIXTURE="$REPO_DIR/tests/fixtures/incidents/hok3241c_native_conflict_remediation.json"
# HOK-3273: the HOK-3241 primary arm, whose resolver pushed a clean fix before
# a guard-deferred Ready spent the one-shot conflict budget.
PRIMARY_REPLAY_FIXTURE="$REPO_DIR/tests/fixtures/incidents/hok3241_conflict_remediation_latch.json"
NATIVE_HARNESS_FILE="$TEST_TMP/native-remediation-harness.sh"
{
  printf 'source %q\n' "$REPO_DIR/shared/lib/agent-adapters.sh"
  extract_function "$MONITOR_SCRIPT_FILE" "_launch_agent_in_pane"
  cat <<'HARNESS'
REPLAY_AGENT="$(jq -r '.task.agent' "$REPLAY_FIXTURE")"
REPLAY_MODEL="$(jq -r '.task.model' "$REPLAY_FIXTURE")"
WORKTREE_ROOT="$CASE_DIR/worktrees"
NATIVE_PROBE_PHASES="$CASE_DIR/native-probe-phases"
NATIVE_DISPATCHED="$CASE_DIR/native-dispatched"
pass_task_field() {
  case "$2" in
    agent) printf "%s\n" "$REPLAY_AGENT" ;;
    model) printf "%s\n" "$REPLAY_MODEL" ;;
    *) printf "\n" ;;
  esac
}
get_task_meta() { [[ "$2" == "challenge" ]] && jq -r '.task.challenge' "$REPLAY_FIXTURE"; return 0; }
build_ready_remediation_prompt() { printf "FIX CI: %s on PR #%s\n" "$8" "$1"; }
build_conflict_resolution_prompt() {
  printf "RESOLVE CONFLICT on PR #%s against %s: %s\n" "$1" "$5" "$(jq -r '.pr.conflictingFiles | join(", ")' "$REPLAY_FIXTURE")"
}
challenge_stage_for_launch_env() { printf "implementation\n"; }
challenge_varied_stage_model() { printf "\n"; }
tmux() { printf "%s\n" "$*" >> "$CASE_DIR/tmux.log"; }
agent_prepare_pane_for_launch() { return 0; }
agent_resolve_dashboard_pid() { printf "0\n"; }
agent_validate_model() { return 0; }
agent_resolve_model() { printf "%s\n" "$2"; }
agent_model_launch_preflight() { printf "%s\n" "$1"; }
agent_resolve_from_model() { printf "%s\n" "$REPLAY_AGENT"; }
# The native launch probe: the only certification seam. A *_refused case is an
# uncertified model — a deterministic refusal the arm must not be charged for.
agent_validate_phase_launch() {
  printf "%s\n" "$2" >> "$NATIVE_PROBE_PHASES"
  if [[ "$TEST_CASE" == *_refused ]]; then
    AGENT_NATIVE_LAUNCH_LAST_JSON="{\"ok\":false,\"code\":\"uncertified\",\"surface\":\"certification\",\"reason\":\"$3 has no current coding certificate\"}"
    AGENT_NATIVE_LAUNCH_LAST_REASON="$3 has no current coding certificate"
    return 1
  fi
  AGENT_NATIVE_LAUNCH_LAST_JSON="{\"ok\":true,\"model\":\"$3\"}"
  return 0
}
agent_tmux_target() { printf "%s:%s\n" "$1" "$2"; }
agent_tmux_guard_export_command() { printf "\n"; }
agent_hydrate_repo_env_in_pane() { :; }
agent_write_initial_status() { :; }
agent_supersede_terminal_hook() { :; }
routing_emit_phase() { :; }
agent_pane_is_ready() { return 0; }
_pane_current_command() { printf "bash\n"; }
_pane_child_count() { printf "0\n"; }
agent_send_tmux_guarded_command() { printf "%s\n" "$2" >> "$NATIVE_DISPATCHED"; }
agent_verify_launch() { return 0; }
AGENT_LAUNCH_SETTLE_DELAY=0 AGENT_LAUNCH_ENTER_DELAY=0
mkdir -p "$CASE_DIR/bin"
# HOK-3692: pane launcher now uses `node --experimental-strip-types --no-warnings`
# instead of `npx tsx`. Intercept `node`; skip the two node flags (args 1-2),
# print the tool path (arg 3) so tool-identity checks still pass, then capture
# the remaining tool arguments exactly as the old npx stub did.
cat > "$CASE_DIR/bin/node" <<NODE
#!/bin/bash
out="$CASE_DIR/native-launcher-argv"
shift 2  # skip --experimental-strip-types --no-warnings
tool_path="\$1"; shift  # capture and consume <tool-path>
printf "phase=%s\\n" "\$WAVEMILL_PHASE" > "\$out"
printf "model=%s\\n" "\$WAVEMILL_RESOLVED_MODEL" >> "\$out"
printf "tool=%s\\n" "\$tool_path" >> "\$out"
printf "arg=%s\\n" "\$@" >> "\$out"
while [[ \$# -gt 0 ]]; do
  [[ "\$1" == "--prompt-file" ]] && cat "\$2" > "$CASE_DIR/native-prompt-seen"
  shift
done
NODE
chmod +x "$CASE_DIR/bin/node"
HARNESS
} > "$NATIVE_HARNESS_FILE"

run_launch_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/$test_case"
  # Each invocation starts from a clean state dir: the bounded-retry backoff
  # (HOK-2924) would otherwise hold a re-run of the same case name because a
  # previous invocation's attempt timestamp is still inside the window.
  rm -rf "$case_dir"
  mkdir -p "$case_dir"

  CASE_DIR="$case_dir" LAUNCH_FUNC_FILE="$LAUNCH_FUNC_FILE" COMMON_SCRIPT="$COMMON_SCRIPT" TEST_CASE="$test_case" \
    NATIVE_HARNESS_FILE="$NATIVE_HARNESS_FILE" REPLAY_FIXTURE="$REPLAY_FIXTURE" \
    PRIMARY_REPLAY_FIXTURE="$PRIMARY_REPLAY_FIXTURE" RECONCILER_SCRIPT="$REPO_DIR/shared/lib/condition-reconciler.sh" \
    LAUNCH_PR_OVERRIDE="${LAUNCH_PR_OVERRIDE-304}" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$LAUNCH_FUNC_FILE"

    # HOK-3273 replays drive real-looking SHAs so the condition reconciler can
    # expire the conflict marker on the resolver push; every other case keeps
    # the abc123/main456 placeholders.
    REPLAY_HEAD="abc123" REPLAY_BASE="main456"
    if [[ "$TEST_CASE" == replay_primary_* ]]; then
      REPLAY_HEAD="$(jq -r ".replay.resolverPushHead" "$PRIMARY_REPLAY_FIXTURE")"
      REPLAY_BASE="$(jq -r ".replay.baseSha" "$PRIMARY_REPLAY_FIXTURE")"
    fi

    SESSION="ready-phase-test-$TEST_CASE"
    TOOLS_DIR="$CASE_DIR/tools"
    REVIEW_GATE_CLI_PATH="${COMMON_SCRIPT%/shared/lib/wavemill-common.sh}/tools/review-gate-remediation-cli.ts"
    REPO_DIR="$CASE_DIR/repo"
    if [[ "$TEST_CASE" == head_sync_* ]]; then REPO_DIR="$CASE_DIR/seed"; fi
    AGENT_CMD="codex"
    mkdir -p "$TOOLS_DIR" "$REPO_DIR"

    STATE_DIR="$CASE_DIR/worktree/features/ready"
    WT_DIR="$CASE_DIR/worktree"
    if [[ "$TEST_CASE" != head_sync_* ]]; then
      export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
      command git init -q "$REPO_DIR"
      command git -C "$REPO_DIR" commit -q --allow-empty -m base
      command git -C "$REPO_DIR" worktree add -q -b task/fix-failing-ci-tests "$WT_DIR"
      mkdir -p "$STATE_DIR"
    fi
    HANDOFF_CLAIM_COUNT_FILE="$CASE_DIR/handoff-claim-count"
    # Every --head the handoff/label tools receive (HOK-3112).
    HANDOFF_HEADS_FILE="$CASE_DIR/handoff-heads"
    # Queue of heads the gh stub reports, one per call; the last line sticks,
    # and a FAIL line makes that read fail.
    GH_HEADS_FILE="$CASE_DIR/gh-heads"
    printf "%s\n" "$REPLAY_HEAD" > "$GH_HEADS_FILE"
    SHA_OLD="" SHA_NEW="" SHA_LOCAL=""
    if [[ "$TEST_CASE" == head_sync_* ]]; then
      # Real git topology for HOK-3112: the PR branch was pushed at OLD and the
      # task worktree still sits there; Tend then rebased the PR onto a new
      # base from a scratch clone and force-pushed NEW (OLD is not an
      # ancestor of NEW). The worktree origin/<branch> ref still says OLD.
      export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
      command git init -q --bare --initial-branch=main "$CASE_DIR/origin.git"
      command git -C "$CASE_DIR/origin.git" symbolic-ref HEAD refs/heads/main
      command git init -q -b main "$REPO_DIR"
      command git -C "$REPO_DIR" commit -q --allow-empty -m base
      # Push HEAD explicitly: runner Git may create the initial branch under a
      # different name despite `-b main`.
      command git -C "$REPO_DIR" remote add origin "$CASE_DIR/origin.git"
      command git -C "$REPO_DIR" push -q origin HEAD:refs/heads/main
      command git -C "$REPO_DIR" worktree add -q -b task/fix-failing-ci-tests "$WT_DIR"
      mkdir -p "$STATE_DIR"
      printf "work\n" > "$WT_DIR/feature.txt"
      command git -C "$WT_DIR" add feature.txt
      command git -C "$WT_DIR" commit -q -m work
      command git -C "$WT_DIR" push -q -u origin task/fix-failing-ci-tests
      SHA_OLD=$(command git -C "$WT_DIR" rev-parse HEAD)
      command git clone -q -b main "$CASE_DIR/origin.git" "$CASE_DIR/tend-scratch"
      command git -C "$CASE_DIR/tend-scratch" commit -q --allow-empty -m "integration advanced"
      command git -C "$CASE_DIR/tend-scratch" push -q origin main
      command git -C "$CASE_DIR/tend-scratch" checkout -q -b task/fix-failing-ci-tests
      command git -C "$CASE_DIR/tend-scratch" cherry-pick "$SHA_OLD" >/dev/null
      command git -C "$CASE_DIR/tend-scratch" push -q -f origin task/fix-failing-ci-tests
      SHA_NEW=$(command git -C "$CASE_DIR/tend-scratch" rev-parse HEAD)
      case "$TEST_CASE" in
        head_sync_stale_worktree)
          printf "%s\n" "$SHA_NEW" > "$GH_HEADS_FILE"
          jq -cn --arg prev "$SHA_OLD" --arg pushed "$SHA_NEW" \
            "{version:1,prNumber:304,previousHeadSha:\$prev,pushedHeadSha:\$pushed,pushedAt:\"t\",by:\"tend\"}" \
            > "$STATE_DIR/.tend-pushed-head.json"
          ;;
        head_sync_github_unavailable)
          printf "%s\n" "FAIL" > "$GH_HEADS_FILE"
          ;;
        head_sync_publish_head_unavailable)
          # Checkout already matches at preflight; GitHub then stops answering.
          printf "%s\n%s\n" "$SHA_OLD" "FAIL" > "$GH_HEADS_FILE"
          ;;
        head_sync_unpushed_commits)
          printf "local\n" > "$WT_DIR/local.txt"
          command git -C "$WT_DIR" add local.txt
          command git -C "$WT_DIR" commit -q -m "unpushed remediation fix"
          SHA_LOCAL=$(command git -C "$WT_DIR" rev-parse HEAD)
          printf "%s\n" "$SHA_NEW" > "$GH_HEADS_FILE"
          ;;
        head_sync_head_moved_during_ready)
          printf "%s\n%s\n" "$SHA_NEW" "newer999" > "$GH_HEADS_FILE"
          ;;
        head_sync_head_moved_identity_differs)
          printf "%s\n%s\n" "$SHA_NEW" "newer999" > "$GH_HEADS_FILE"
          ;;
        head_sync_github_lag)
          # HOK-3171: the agent pushed a fix and origin/<branch> holds it, but
          # the GitHub API still reports the parent as the PR head.
          command git -C "$WT_DIR" fetch -q origin
          command git -C "$WT_DIR" reset -q --hard "origin/task/fix-failing-ci-tests"
          printf "fix\n" > "$WT_DIR/fix.txt"
          command git -C "$WT_DIR" add fix.txt
          command git -C "$WT_DIR" commit -q -m "pushed fix"
          command git -C "$WT_DIR" push -q origin task/fix-failing-ci-tests
          SHA_LOCAL=$(command git -C "$WT_DIR" rev-parse HEAD)
          printf "%s\n" "$SHA_NEW" > "$GH_HEADS_FILE"
          ;;
      esac
    fi
    cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"ready","iterations":1,"blockerCount":0,"warningCount":0}}
EOF
    DEBUG_FILE="$(ready_debug_log_file)"
    rm -f "$DEBUG_FILE"
    trap '\''rm -f "$DEBUG_FILE"'\'' EXIT

    case "$TEST_CASE" in
      # HOK-3370: pin the seam and the freshness primitive deterministically —
      # the harness intercepts tool spawns, so the real CLI never runs here.
      head_sync_unpushed_commits)
        publish_stage_head() {
          PUBLISH_STAGE_HEAD_OUTCOME="pushed"; PUBLISH_STAGE_HEAD_REASON=""; PUBLISH_STAGE_HEAD_DETAIL=""
          return 0
        }
        ;;
      head_sync_head_moved_during_ready)
        change_identity_fresh() { CHANGE_IDENTITY_REASON="same-change-identity"; return 0; }
        ;;
      head_sync_head_moved_identity_differs)
        change_identity_fresh() { CHANGE_IDENTITY_REASON="change-identity-differs"; return 1; }
        ;;
      # The one resolver for (abc123, base) already launched and Ready still
      # sees the conflict: the budget terminalizes.
      conflict_persists_after_remediation)
        bounded_retry_increment "$STATE_DIR" "conflict-remediation-relaunch" "abc123" "main456" >/dev/null
        ;;
      pass_after_remediation)
        marker_write "$STATE_DIR/.conflict-remediation.json" --kind conflict-remediation --head abc123 \
          --expires-on "head,remote,operator-event" --detail-json "{\"launchHead\":\"abc123\"}"
        printf "%s\n" "stale attention" > "$STATE_DIR/.needs-attention"
        ;;
      # HOK-3241 primary: a resolver launched at resolverLaunchHead (charged,
      # marker written) and pushed resolverPushHead, the checkout now.
      replay_primary_guard_deferral)
        replay_launch_head="$(jq -r ".replay.resolverLaunchHead" "$PRIMARY_REPLAY_FIXTURE")"
        bounded_retry_increment "$STATE_DIR" "conflict-remediation-relaunch" "$replay_launch_head" "$REPLAY_BASE" >/dev/null
        marker_write "$STATE_DIR/.conflict-remediation.json" --kind conflict-remediation \
          --head "$replay_launch_head" --expires-on "head,remote,operator-event" \
          --detail-json "$(jq -cn --arg h "$replay_launch_head" --arg b "$REPLAY_BASE" "{head:\$h,base:\$b,launchHead:\$h,prNumber:304}")"
        ;;
      pass_clears_recheck)
        # HOK-3371: the pass clears the shared stage-failure-ready budget.
        bounded_retry_increment "$STATE_DIR" "stage-failure-ready" "abc123" >/dev/null
        bounded_retry_mark_exhausted "$STATE_DIR" "stage-failure-ready" "old exhaustion" || true
        ;;
      remediation_backoff_hold)
        printf "%s\n" "1" > "$STATE_DIR/.retry-ready-remediation-count"
        stage_failure_retry_key HOK-1300 "$STATE_DIR" ready ready-remediation "[\"ci-status\"]" | jq -r .head > "$STATE_DIR/.retry-ready-remediation-head"
        printf "%s\n" "$(date +%s)" > "$STATE_DIR/.retry-ready-remediation-last-at"
        ;;
      # HOK-3322: the remediation agent settled at the launch head and CI is
      # still red: the bounded bucket decides (backoff, then a charged relaunch).
      settled_same_head_backoff)
        bounded_retry_increment "$STATE_DIR" "ready-remediation" "$(stage_failure_retry_key HOK-1300 "$STATE_DIR" ready ready-remediation "[\"ci-status\"]" | jq -r .head)" >/dev/null
        ;;
      settled_same_head_due)
        bounded_retry_increment "$STATE_DIR" "ready-remediation" "$(stage_failure_retry_key HOK-1300 "$STATE_DIR" ready ready-remediation "[\"ci-status\"]" | jq -r .head)" >/dev/null
        printf "%s\n" "0" > "$STATE_DIR/.retry-ready-remediation-last-at"
        ;;
      remediation_head_reset)
        printf "%s\n" "2" > "$STATE_DIR/.retry-ready-remediation-count"
        stage_failure_retry_key HOK-1300 "$STATE_DIR" ready ready-remediation "[\"ci-status\"]" | jq -r .head > "$STATE_DIR/.retry-ready-remediation-head"
        printf "%s\n" "$(date +%s)" > "$STATE_DIR/.retry-ready-remediation-last-at"
        ;;
      clean_after_unknown)
        printf "%s\n" "stale transient attention" > "$STATE_DIR/.needs-attention"
        ;;
      review_tool_error_gate)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":304,"exitCode":2,"verdict":"error","iterations":2,"blockerCount":0,"warningCount":0,"reviewToolError":"provider failed"}}
EOF
        ;;
      infra_retry_healthy)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"native-runtime-unavailable"}}
EOF
        ;;
      infra_retry_unhealthy)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"native-runtime-unavailable"}}
EOF
        ;;
      infra_retry_capped)
        printf "%s\n" "2" > "$STATE_DIR/.retry-review-infra-recovery-count"
        printf "%s\n" "abc123" > "$STATE_DIR/.retry-review-infra-recovery-head"
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"native-runtime-unavailable"}}
EOF
        ;;
      # HOK-3249: a context-window overflow of the budgeted review input is
      # terminal under the failure policy (HOK-3176) — no reroute, no retry.
      infra_retry_context_window)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"native-context-window-exceeded","reviewHeadSha":"abc123"}}
EOF
        ;;
      # HOK-2964 REQ-F5: a typed provider credit failure recovers within the
      # bounded budget once relaunched (retryable, not a blind loop).
      infra_retry_provider_credit_exhausted)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"provider-credit-exhausted"}}
EOF
        ;;
      # HOK-2964 REQ-F6: exhaustion of a provider-capacity recovery keeps
      # Ready blocked and leaves an actionable terminal diagnostic.
      infra_retry_provider_credit_exhausted_capped)
        printf "%s\n" "2" > "$STATE_DIR/.retry-review-infra-recovery-count"
        printf "%s\n" "abc123" > "$STATE_DIR/.retry-review-infra-recovery-head"
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"failureCategory":"provider-credit-exhausted"}}
EOF
        ;;
      infra_retry_error_tool)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"gpt-5.6-terra","artifacts":{"type":"review","prNumber":304,"exitCode":2,"verdict":"error","iterations":1,"blockerCount":0,"warningCount":0,"reviewToolError":"spawnSync /bin/bash ETIMEDOUT"}}
EOF
        ;;
      infra_retry_scope_unverifiable)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"gpt-5.6-terra","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":1,"failureCategory":"review-scope-unverifiable","terminalReason":"review_complete"}}
EOF
        ;;
      verdictless_completed_recovery)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"gpt-5.6-terra","artifacts":{"type":"review","prNumber":304,"missingReviewEvidence":true}}
EOF
        ;;
      missing_review_recovery)
        rm -f "$STATE_DIR/.review-result.json"
        ;;
      verdictless_running_recovery)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"running","agent":"codex","model":"gpt-5.6-terra","artifacts":{"type":"review","prNumber":304,"recoveryReplay":{"status":"running","preservesPriorVerdict":true}}}
EOF
        ;;
      infra_retry_running_preserved_failure)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"running","agent":"native-openrouter","model":"qwen-3-coder","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":1,"failureCategory":"native-runtime-unavailable","history":["prior"]}}
EOF
        ;;
      review_not_ready_no_category)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"gpt-5.6-terra","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":1,"warningCount":0,"terminalReason":"review_complete"}}
EOF
        ;;
      dismissed_blockers_pass)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"claude-opus-4-7","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":2,"blockerCount":1,"warningCount":0,"dismissedBlockers":[{"location":"scope-guard","category":"plan_compliance","description":"Diff includes files from already-merged PRs","justification":"False positive: stale diff base; PR diff touches only in-scope files","evidence":"git log auto/integration..HEAD -- <in-scope paths>"}],"terminalReason":"review_complete"}}
EOF
        ;;
      dismissed_blockers_invalid)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"claude-opus-4-7","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":2,"blockerCount":1,"warningCount":0,"dismissedBlockers":[{"location":"scope-guard","description":"Diff includes files from already-merged PRs","justification":"   "}],"terminalReason":"review_complete"}}
EOF
        ;;
      review_refusal_two_blockers)
        # Hand-authored fixture (not incident-derived): a generic two-blocker
        # count with no real finding ids, used only to pin the mechanical
        # dispatch shape (rc, stage status, failureKind, phase). See
        # review_refusal_parity below for the real HOK-3636 obligation ids.
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"claude-opus-4-7","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":2,"warningCount":0,"terminalReason":"review_complete"}}
EOF
        ;;
      review_refusal_parity)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","agent":"codex","model":"claude-opus-4-7","artifacts":{"type":"review","prNumber":304,"exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":2,"warningCount":0,"terminalReason":"review_complete"}}
EOF
        ;;
      pass_operator_merge_needed)
        # HOK-3093: non-tend sessions must surface merge-needed, not publish
        # the tend handoff. TEST_EXECUTOR drives the session capability stubs.
        TEST_EXECUTOR="operator"
        ;;
    esac

    # The shared review-gate CLI reads current HEAD through the registered
    # worktree resolver. Give every substantive fake verdict matching tool
    # evidence at that actual head; copied verdict fields alone are not proof.
    if [[ -f "$STATE_DIR/.review-result.json" ]]; then
      fixture_head="$REPLAY_HEAD"
      [[ "$TEST_CASE" == head_sync_* ]] && fixture_head="$(command git -C "$WT_DIR" rev-parse HEAD)"
      jq --arg head "$fixture_head" --arg next_head "$SHA_NEW" "$(cat <<\JQ
        . as $result
        | .artifacts as $artifacts
        | if ($artifacts.type == "review" and ($artifacts.verdict | type) == "string") then
            def iteration($h): ({
              source: "tool",
              iteration: ($artifacts.iterations // 1),
              recordedAt: "2026-04-16T14:12:00.431Z",
              headSha: $h,
              verdict: $artifacts.verdict,
              findings: (
                if (($artifacts.failureCategory // "") | length) > 0 then []
                elif ($artifacts.verdict == "ready") then []
                elif (($artifacts.dismissedBlockers // []) | length) > 0 then
                  $artifacts.dismissedBlockers | map({
                    severity: "blocker",
                    location: .location,
                    category: (.category // "review-blocking-finding"),
                    description: (.description // "Fixture blocker"),
                    disposition: "dismissed",
                    dismissalJustification: (.justification // ""),
                    dismissalEvidence: .evidence
                  })
                elif (($artifacts.blockerCount // 0) > 0) then
                  [{severity:"blocker",location:"fixture",category:"review-blocking-finding",description:"Fixture blocker"}]
                else [] end
              ),
              failureCategory: $artifacts.failureCategory,
              reviewToolError: $artifacts.reviewToolError
            } | with_entries(select(.value != null)));
            .artifacts.reviewIterations = [iteration($head)]
              + (if ($next_head | length) > 0 then [iteration($next_head)] else [] end)
          else . end
JQ
      )" "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.json.tmp"
      mv "$STATE_DIR/.review-result.json.tmp" "$STATE_DIR/.review-result.json"
    fi

    # HOK-3695 REQ-F2/REQ-F5: seed the real HOK-3636 obligation ledger directly
    # (ids are content-hashed by reviewBlockerId; these two were already
    # carried from a prior review cycle, so the ledger -- not a fresh finding
    # -- is the source of truth, exactly as in the recorded incident). The
    # tool iteration priorBlockers/blockerAccounts fields must echo the same two
    # ids as open with sufficient evidence, or extractReviewOutcome reads the
    # ledger as having changed since analysis (review-obligations-changed) or
    # the accounting as malformed, both of which misclassify the disposition
    # as retryable instead of code-failure -- a fixture-construction hazard,
    # not something this test is trying to exercise.
    if [[ "$TEST_CASE" == "review_refusal_parity" ]]; then
      jq -n "$(cat <<\JQ
{schemaVersion:1,updatedAt:"2026-12-15T17:50:00.000Z",obligations:[
  {id:"rb-eb2ab37154d1",location:"shared/lib/terminal-cleanup.ts",category:"review-blocking-finding",description:"HOK-3636 obligation A"},
  {id:"rb-9ba2acadba95",location:"shared/lib/terminal-cleanup.ts",category:"review-blocking-finding",description:"HOK-3636 obligation B"}
]}
JQ
      )" > "$STATE_DIR/.review-blocker-obligations.json"
      jq "$(cat <<\JQ
(.artifacts.reviewIterations[-1]) += {
  priorBlockers: [
    {id:"rb-eb2ab37154d1",location:"shared/lib/terminal-cleanup.ts",category:"review-blocking-finding",description:"HOK-3636 obligation A"},
    {id:"rb-9ba2acadba95",location:"shared/lib/terminal-cleanup.ts",category:"review-blocking-finding",description:"HOK-3636 obligation B"}
  ],
  blockerAccounts: [
    {id:"rb-eb2ab37154d1",status:"open",evidence:"Still reproduces at this head"},
    {id:"rb-9ba2acadba95",status:"open",evidence:"Still reproduces at this head"}
  ]
}
JQ
      )" "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.json.tmp"
      mv "$STATE_DIR/.review-result.json.tmp" "$STATE_DIR/.review-result.json"
    fi

    WRITE_STAGE_CALLS=""
    READY_ATTENTION_CALLS=""
    LOG_OUTPUT=""
    LOG_ERROR_OUTPUT=""
    LOG_WARN_OUTPUT=""
    LAUNCH_AGENT_CALLS=0
    REVIEW_LAUNCH_CALLS=0
    PREPARE_RECOVERY_CALLS=0
    AGENT_VALIDATE_CALLS=0
    READY_PROMPT_CALLS=0
    READY_PROMPT_SUMMARY=""
    CHALLENGE_ORCH_CALLS=0

    _ensure_window_exists() { :; }
    handle_challenge_pending_ready() {
      CHALLENGE_ORCH_CALLS=$((CHALLENGE_ORCH_CALLS + 1))
      return 0
    }
    ready_state_dir() { printf "%s\n" "$STATE_DIR"; }
    read_state_value() {
      local filter="${5:-}${4:-}"
      if [[ "$filter" == *".tasks["*".model"* ]]; then
        case "$TEST_CASE" in
          no_model_available) printf "\n" ;;
          *) printf "%s\n" "gpt-5.4" ;;
        esac
        return 0
      fi
      if [[ "$filter" == *".tasks["*".coderModel"* ]]; then
        case "$TEST_CASE" in
          native_route_coder_model) printf "%s\n" "kimi-k2-thinking" ;;
          no_model_available) printf "\n" ;;
          *) printf "\n" ;;
        esac
        return 0
      fi
      if [[ "$filter" == *".tasks["*".reviewerModel"* ]]; then
        case "$TEST_CASE" in
          no_model_available) printf "\n" ;;
          *) printf "\n" ;;
        esac
        return 0
      fi
      if [[ "$filter" == *".tasks["*".plannerModel"* ]]; then
        case "$TEST_CASE" in
          no_model_available) printf "\n" ;;
          *) printf "\n" ;;
        esac
        return 0
      fi
      printf "\n"
    }
    read_stage_status() {
      case "$TEST_CASE" in
        pending_re_check) printf "%s\n" "running" ;;
        already_inflight_same_head|settled_same_head_backoff|settled_same_head_due) printf "%s\n" "running" ;;
        *) printf "\n" ;;
      esac
    }
    ready_stage_pending_verdict() {
      case "$TEST_CASE" in
        pending_re_check) printf "%s\n" "pending" ;;
        *) printf "\n" ;;
      esac
    }
    ready_remediation_attempts() {
      case "$TEST_CASE" in
        second_remediation_launch) printf "%s\n" "1" ;;
        remediation_exhausted) printf "%s\n" "3" ;;
        pass_after_remediation) printf "%s\n" "2" ;;
        sequential_failing_launch_2) printf "%s\n" "1" ;;
        sequential_failing_launch_3) printf "%s\n" "2" ;;
        *) printf "%s\n" "0" ;;
      esac
    }
    ready_remediation_disposition() {
      case "$TEST_CASE" in
        already_inflight_same_head) printf "%s\n" "in-flight agent-working" ;;
        settled_same_head_backoff|settled_same_head_due) printf "%s\n" "settled agent-idle-after-launch" ;;
        *) printf "%s\n" "inactive no-launch" ;;
      esac
    }
    ready_remediation_enabled() {
      case "$TEST_CASE" in
        remediation_disabled) printf "%s\n" "false" ;;
        *) printf "%s\n" "true" ;;
      esac
    }
    ready_remediation_max_attempts() { printf "%s\n" "3"; }
    ready_remediation_agent_cmd() { printf "\n"; }
    log() { LOG_OUTPUT+="$*\n"; }
    log_error() { LOG_ERROR_OUTPUT+="$*\n"; }
    log_warn() { LOG_WARN_OUTPUT+="$*\n"; }
    build_conflict_resolution_prompt() { :; }
    # HOK-3385: the mill-side base merge runs before the resolver launch.
    # Report a retained conflict so the launch path behaves as it does when
    # the merge is genuinely conflicted and left in progress.
    try_update_branch_from_base() {
      printf "conflict:%s\n" "package.json"
    }
    ensure_ready_worker_window() {
      printf "%s\n" "win-1"
    }
    _ensure_task_window_exists() { printf "%s\n" "win-1"; }
    persist_task_window_id() { :; }
    # HOK-3786: launch_remediation_agent now regenerates the invariant index
    # before dispatching; the tool is not materialised in TOOLS_DIR here.
    generate_invariant_index_for_worktree() { :; }
    build_ready_remediation_prompt() {
      READY_PROMPT_CALLS=$((READY_PROMPT_CALLS + 1))
      READY_PROMPT_SUMMARY="${8-}"
      printf "prompt\n"
    }
    LAUNCH_AGENT_PHASE=""
    _launch_agent_in_pane() {
      LAUNCH_AGENT_CALLS=$((LAUNCH_AGENT_CALLS + 1))
      LAUNCH_AGENT_PHASE="${7:-}"
      if [[ "${7:-}" == "coding" && -f "${4:-}" ]]; then
        cp "${4:-}" "/tmp/${SESSION}-${ISSUE_ID}-recovery-prompt.txt"
      fi
      case "$TEST_CASE" in
        remediation_launch_failure) return 1 ;;
        sequential_failing_launch_1|sequential_failing_launch_2|sequential_failing_launch_3) return 1 ;;
        *) return 0 ;;
      esac
    }
    _prepare_recovery_phase_launch() {
      PREPARE_RECOVERY_CALLS=$((PREPARE_RECOVERY_CALLS + 1))
      return 0
    }
    launch_review_phase() {
      REVIEW_LAUNCH_CALLS=$((REVIEW_LAUNCH_CALLS + 1))
      REVIEW_LAUNCH_MODEL="${7:-}"
      return 0
    }
    agent_resolve_from_model() {
      printf "%s\n" "native-openrouter"
    }
    agent_validate_phase_launch() {
      AGENT_VALIDATE_CALLS=$((AGENT_VALIDATE_CALLS + 1))
      case "$TEST_CASE" in
        infra_retry_unhealthy) return 1 ;;
        *) return 0 ;;
      esac
    }
    review_recovery_contract_payload() {
      jq -cn "{stageRole:\"review\",agent:\"claude\",model:\"claude-sonnet-5\",provider:\"anthropic\"}"
    }
    review_recovery_window_observable() { return 0; }
    check_stage_aborted() { return 1; }
    gh() {
      local head
      head=$(head -n 1 "$GH_HEADS_FILE")
      if [[ $(wc -l < "$GH_HEADS_FILE") -gt 1 ]]; then
        tail -n +2 "$GH_HEADS_FILE" > "$GH_HEADS_FILE.next" && mv "$GH_HEADS_FILE.next" "$GH_HEADS_FILE"
      fi
      [[ "$head" != "FAIL" ]] || return 1
      printf "%s\n" "$head"
    }
    git() {
      if [[ "$TEST_CASE" == head_sync_* ]]; then
        command git "$@"
        return
      fi
      if [[ "${1:-}" == "-C" && "${3:-}" == "rev-parse" && "${4:-}" == "--show-toplevel" ]]; then
        printf "%s\n" "$WT_DIR"
        return 0
      fi
      if [[ "${1:-}" == "-C" && "${3:-}" == "rev-parse" && "${4:-}" == "HEAD" ]]; then
        printf "%s\n" "$REPLAY_HEAD"
        return 0
      fi
      return 1
    }
    get_main_head_sha() { printf "%s\n" "$REPLAY_BASE"; }
    merge_queue_enabled() { return 1; }
    merge_queue_enrich_ready_artifacts() { printf "%s\n" "$2"; }
    # HOK-3102/HOK-3093: TEST_EXECUTOR env (default tend) picks the session
    # merge executor so a scenario can flip to operator/none for merge-needed.
    wavemill_session_merge_executor() { printf "%s\n" "${TEST_EXECUTOR:-tend}"; }
    wavemill_session_has() {
      [[ "${TEST_EXECUTOR:-tend}" == "tend" ]] || return 1
      case "${1:-}" in tend|observer|mergeQueue) return 0 ;; *) return 1 ;; esac
    }
    wavemill_session_capabilities_json() { printf "%s\n" "${TEST_SESSION_CAPS_JSON:-{\"tend\":true,\"observer\":false,\"mergeExecutor\":\"tend\",\"mergeQueue\":true}}"; }
    SURFACE_MERGE_NEEDED_CALLS=0
    SURFACE_MERGE_NEEDED_LOG=""
    surface_merge_needed() {
      SURFACE_MERGE_NEEDED_CALLS=$((SURFACE_MERGE_NEEDED_CALLS + 1))
      SURFACE_MERGE_NEEDED_LOG+="${1}|${2}|${3}|${5:-}"
      SURFACE_MERGE_NEEDED_LOG+=";"
    }
    write_stage_result() {
      printf -v WRITE_STAGE_CALLS "%s%s|%s|%s|%s|%s|%s|%s\n" \
        "$WRITE_STAGE_CALLS" "${1-}" "${2-}" "${3-}" "${4-}" "${5-}" "${6-}" "${7-}"
    }
    set_task_phase() { printf -v WRITE_STAGE_CALLS "%sphase:%s=%s\n" "$WRITE_STAGE_CALLS" "${1-}" "${2-}"; }
    write_stage_result_with_history() {
      write_stage_result "$@"
      if [[ "${2-}" == "review" ]]; then
        local feature_dir="${1-}" stage="${2-}" status="${3-}" agent="${4-}" model="${5-}" notes="${6-}" artifacts="${7-}"
        [[ -n "$artifacts" ]] || artifacts='{}'
        mkdir -p "$feature_dir"
        jq -cn --arg stage "$stage" --arg status "$status" --arg agent "$agent" --arg model "$model" --arg notes "$notes" --argjson artifacts "$artifacts" \
          "{stage:\$stage,status:\$status,agent:\$agent,model:\$model,notes:\$notes,artifacts:\$artifacts}" > "$feature_dir/.review-result.json"
      fi
    }
    # HOK-3360: the one escalation step; <state_dir> <basis> <basis_arg> <message>.
    escalate_operator_attention() {
      printf -v READY_ATTENTION_CALLS "%s%s|%s\n" "$READY_ATTENTION_CALLS" "$1" "$4"
      mkdir -p "$1"
      printf "%s\n" "$4" > "$1/.needs-attention"
      return 0
    }
    if [[ "$TEST_CASE" != "cross_pr_revert_tool_error_direct" && "$TEST_CASE" != "cross_pr_revert_blocked" && "$TEST_CASE" != "cross_pr_revert_error" ]]; then
      cross_pr_revert_gate_allows_merge() {
        case "$TEST_CASE" in
          cross_pr_revert_blocked)
            escalate_operator_attention "$2" operator-decision cross-pr-revert-unacknowledged "PR #$4 removes files from #437 without explicit acknowledgement. Affected files: strategy.txt."
            log "status" "⛔ $1 → Cross-PR revert guard blocked ready phase for PR #$4"
            return 1
            ;;
          cross_pr_revert_error)
            local diag_msg="Cross-PR revert guard tool failure for PR #$4: git-merge-base failed on ref '\''auto/integration'\''. Diagnostic: fatal: Not a valid object name '\''auto/integration'\''"
            # HOK-3360: a guard tool error is retryable — no page (records a failed result).
            log_error "  Cross-PR revert guard tool failure for $1 (PR #$4): git-merge-base on '\''auto/integration'\''"
            return 1
            ;;
          *)
            return 0
            ;;
        esac
      }
    fi
    # No reviewer is running in any of these cases.
    stage_agent_disposition() { printf "%s\n" "{\"kind\":\"inactive\",\"reason\":\"not-running\"}"; }
    wavemill_run_tool() {
      # HOK-3692: wavemill_run_tool replaces npx tsx as the single TS launcher.
      # Pass through review-gate-remediation-cli.ts to the real tool regardless
      # of whether it was invoked by basename or absolute path.
      if [[ "${1:-}" == *"review-gate-remediation-cli.ts" ]]; then
        node --experimental-strip-types --no-warnings "$REVIEW_GATE_CLI_PATH" "${@:2}"
        return $?
      fi

      if [[ "${1:-}" == "stage-launch-attempt-ref.ts" ]]; then
        return 1
      fi

      if [[ "${1:-}" == "check-cross-pr-reverts.ts" ]]; then
        case "$TEST_CASE" in
          cross_pr_revert_blocked)
            printf "%s\n" "{\"blocked\":true,\"reverts\":[{\"prNumber\":437,\"files\":[{\"path\":\"strategy.txt\"}]}],\"acknowledged\":[],\"unacknowledged\":[{\"prNumber\":437,\"files\":[{\"path\":\"strategy.txt\"}]}]}"
            return 1
            ;;
          cross_pr_revert_error)
            printf "%s\n" "{\"blocked\":false,\"reverts\":[],\"acknowledged\":[],\"unacknowledged\":[],\"toolError\":{\"commandClass\":\"git-merge-base\",\"command\":\"git merge-base auto/integration HEAD\",\"ref\":\"auto/integration\",\"stderr\":\"fatal: Not a valid object name '\''auto/integration'\''\"}}"
            return 2
            ;;
          cross_pr_revert_tool_error_direct)
            printf "%s\n" "{\"blocked\":false,\"reverts\":[],\"acknowledged\":[],\"unacknowledged\":[],\"toolError\":{\"commandClass\":\"git-merge-base\",\"command\":\"git merge-base auto/integration HEAD\",\"ref\":\"auto/integration\",\"stderr\":\"fatal: Not a valid object name '\''auto/integration'\''\"}}"
            return 2
            ;;
          *)
            printf "%s\n" "{\"blocked\":false,\"reverts\":[],\"acknowledged\":[],\"unacknowledged\":[]}"
            return 0
            ;;
        esac
      fi

      if [[ "${1:-}" == "ready-tend-handoff.ts" ]]; then
        local arg prev_arg="" head_arg=""
        for arg in "$@"; do
          [[ "$prev_arg" == "--head" ]] && head_arg="$arg"
          prev_arg="$arg"
        done
        printf "%s:%s\n" "$(basename "$1" .ts)${2:+-$2}" "$head_arg" >> "$HANDOFF_HEADS_FILE"
      fi


      if [[ "${1:-}" == "ready-tend-handoff.ts" ]]; then
        case "$TEST_CASE" in
          ready_label_failure)
            [[ "${2:-}" == "publish" ]] && return 1
            return 0
            ;;
          tend_claims_during_ready_label)
            printf "%s\n" "{\"outcome\":\"already-claimed\",\"record\":{\"state\":\"tend-claimed\",\"token\":\"test-token\"}}"
            printf "1\n" >> "$HANDOFF_CLAIM_COUNT_FILE"
            return 0
            ;;
          *) printf "%s\n" "{\"outcome\":\"published\",\"record\":{\"state\":\"ready-published\",\"token\":\"test-token\"}}"; return 0 ;;
        esac
      fi

      if [[ "${1:-}" == "stamp-pr-route.ts" ]]; then
        case "$TEST_CASE" in
          route_stamp_failure) return 1 ;;
          *) printf "%s\n" '{"prNumber":304,"updated":true,"complete":true,"diagnostics":[]}'; return 0 ;;
        esac
      fi

      # Failure policy (HOK-3176): only the context-window kind is terminal
      # here; anything else falls back to the bridge default (retryable).
      if [[ "${1:-}" == "failure-policy-cli.ts" ]]; then
        if [[ " $* " == *" --failure-kind=native-context-window-exceeded "* ]]; then
          printf "%s\n" "{\"class\":\"terminal\",\"failureKind\":\"native-context-window-exceeded\",\"terminalCode\":\"context-window-exceeded\",\"nextAction\":\"relaunch with compressed context or a larger-context model; the prompt exceeded the model context window\"}"
          return 0
        fi
        return 1
      fi

      case "$TEST_CASE" in
        pending|pending_re_check)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pending\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pending\",\"message\":\"2 CI check(s) still running\",\"details\":{\"pendingChecks\":[{\"name\":\"Shell and Unit Tests\",\"state\":\"QUEUED\"},{\"name\":\"Check Lifecycle Paths\",\"state\":\"QUEUED\"}],\"totalChecks\":2}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"CI checks still in progress - will retry\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 2
          ;;
        challenge_eval_pending)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pending\",\"pendingReason\":\"challenge-eval-pending\",\"pendingReasons\":[\"challenge-eval-pending\"],\"implementationReady\":true,\"headSha\":\"abc123\",\"ciConclusion\":\"pass\",\"challenge\":{\"pairId\":\"HOK-1300\",\"side\":\"challenger\",\"outcome\":\"eval-pending\",\"primaryEval\":{\"ok\":true,\"evalId\":\"eval-1\"},\"challengerEval\":{\"ok\":false,\"refusalReason\":\"no_pair_records\"},\"staleComparisons\":0},\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}},{\"name\":\"ready-policy\",\"status\":\"pending\",\"message\":\"Challenge pair HOK-1300 is waiting on current-head eval evidence.\",\"details\":{\"pendingReason\":\"challenge-eval-pending\",\"implementationReady\":true}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"Challenge pair HOK-1300 is waiting on current-head eval evidence.\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"BLOCKED\",\"attempts\":1}}"
          return 2
          ;;
        challenge_comparison_pending)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pending\",\"pendingReason\":\"challenge-comparison-pending\",\"pendingReasons\":[\"challenge-comparison-pending\"],\"implementationReady\":true,\"headSha\":\"abc123\",\"ciConclusion\":\"pass\",\"challenge\":{\"pairId\":\"HOK-1300\",\"side\":\"primary\",\"outcome\":\"comparison-pending\",\"primaryEval\":{\"ok\":true,\"evalId\":\"eval-1\"},\"challengerEval\":{\"ok\":true,\"evalId\":\"eval-2\"},\"staleComparisons\":0},\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}},{\"name\":\"ready-policy\",\"status\":\"pending\",\"message\":\"Challenge pair HOK-1300 has current-head evals but no comparison yet.\",\"details\":{\"pendingReason\":\"challenge-comparison-pending\",\"implementationReady\":true}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"Challenge pair HOK-1300 has current-head evals but no comparison yet.\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"BLOCKED\",\"attempts\":1}}"
          return 2
          ;;
        head_sync_*)
          command git -C "$WT_DIR" rev-parse HEAD > "$CASE_DIR/ready-checked-head"
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ready-policy\",\"status\":\"pass\",\"message\":\"Ready policy satisfied\",\"details\":{}}],\"timestamp\":\"2026-09-29T12:26:42.000Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"attempts\":1}}"
          return 0
          ;;
        pass_after_remediation|replay_primary_guard_deferral|pass_clears_recheck|dismissed_blockers_pass|route_stamp_failure|tend_claims_during_ready_label|pass_operator_merge_needed|pass_operator_merge_needed_second_tick)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"attempts\":1}}"
          return 0
          ;;
        ready_label_failure)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"attempts\":1}}"
          return 0
          ;;
        unknown_first|unknown_capped)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"UNKNOWN\",\"message\":\"GitHub is still computing mergeability\",\"mergeable\":\"UNKNOWN\",\"mergeStateStatus\":\"UNKNOWN\",\"attempts\":3}}"
          return 0
          ;;
        error_first)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"ERROR\",\"message\":\"Unable to fetch mergeability from GitHub\",\"attempts\":3,\"error\":\"HTTP 504\"}}"
          return 0
          ;;
        clean_after_unknown)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"attempts\":1}}"
          return 0
          ;;
        clean_with_stderr)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"pass\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"pass\",\"message\":\"All CI checks passing\",\"details\":{\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"All checks passed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"attempts\":1}}"
          return 0
          ;;
        fail_with_stderr)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"fail\",\"message\":\"1 CI check(s) failing\",\"details\":{\"failedChecks\":[{\"name\":\"Shell and Unit Tests\",\"state\":\"FAILURE\"}],\"pendingChecks\":[],\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"One or more checks failed - not safe to merge\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          printf "%s\n" "TypeError: ready crashed" >&2
          return 1
          ;;
        remediation_disabled|remediation_launch|second_remediation_launch|remediation_exhausted|remediation_launch_failure|already_inflight_same_head|sequential_failing_launch_1|sequential_failing_launch_2|sequential_failing_launch_3|native_route_coder_model|no_model_available|remediation_backoff_hold|remediation_head_reset|settled_same_head_backoff|settled_same_head_due|native_remediation_ci|native_remediation_ci_refused)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"fail\",\"message\":\"1 CI check(s) failing\",\"details\":{\"failedChecks\":[{\"name\":\"Shell and Unit Tests\",\"state\":\"FAILURE\"}],\"pendingChecks\":[],\"totalChecks\":3}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"One or more checks failed - not safe to merge\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 1
          ;;
        actionable_named_failure)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"lint\",\"status\":\"fail\",\"message\":\"eslint failed\",\"details\":{}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"Lint failed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 1
          ;;
        actionable_compound_failure)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"ci-status\",\"status\":\"fail\",\"message\":\"1 CI check(s) failing\",\"details\":{\"failedChecks\":[{\"name\":\"Shell and Unit Tests\",\"state\":\"FAILURE\"}],\"pendingChecks\":[],\"totalChecks\":3}},{\"name\":\"tests\",\"status\":\"fail\",\"message\":\"unit tests failed\",\"details\":{}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"Multiple checks failed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 1
          ;;
        actionable_message_failure)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"ci-suite\",\"status\":\"fail\",\"message\":\"Shell and Unit Tests failed\",\"details\":{}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"CI suite failed\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 1
          ;;
        conflict_persists_after_remediation|native_remediation_conflict|native_remediation_conflict_refused|native_remediation_conflict_guard_deferral)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"merge-conflict\",\"status\":\"fail\",\"message\":\"PR has conflicts\",\"details\":{}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"Merge conflicts detected\",\"mergeConflict\":{\"status\":\"CONFLICTED\",\"message\":\"PR #304 has conflicts with main\",\"mergeable\":\"CONFLICTING\",\"mergeStateStatus\":\"DIRTY\",\"attempts\":1}}"
          printf "%s\n" "⚠️  MERGE CONFLICT: PR #304 has conflicts with main" >&2
          return 1
          ;;
        non_ci_failure)
          printf "%s\n" "{\"prNumber\":304,\"branch\":\"task/fix-failing-ci-tests\",\"verdict\":\"fail\",\"checks\":[{\"name\":\"release-requirements\",\"status\":\"fail\",\"message\":\"Manual release steps missing\",\"details\":{}}],\"timestamp\":\"2026-04-16T14:12:00.431Z\",\"summary\":\"One or more checks failed - not safe to merge\",\"mergeConflict\":{\"status\":\"CLEAN\",\"message\":\"No merge conflicts detected\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"UNSTABLE\",\"attempts\":1}}"
          return 1
          ;;
        *)
          return 1
          ;;
      esac
    }

    ISSUE_ID="HOK-1300"
    if [[ "$TEST_CASE" == native_remediation_* ]]; then
      source "$NATIVE_HARNESS_FILE"
      ISSUE_ID="$(jq -r ".task.issue" "$REPLAY_FIXTURE")"
    fi
    # HOK-3273 replays run two monitor passes: on the first the cross-PR
    # revert guard job is still running (the HOK-3206 deferral), then the
    # condition reconciler ticks as it does between passes, and on the second
    # the guard result is clean.
    LAUNCH_PASSES=1
    if [[ "$TEST_CASE" == *_guard_deferral ]]; then
      LAUNCH_PASSES=2
      STATE_FILE="$CASE_DIR/workflow-state.json"
      printf "%s\n" "{\"tasks\":{}}" > "$STATE_FILE"
      source "$RECONCILER_SCRIPT"
      ready_cross_pr_revert_gate() { (( LAUNCH_PASS > 1 )) || return 4; return 0; }
    fi
    LAUNCH_PASS=0
    RC_BY_PASS=""
    BUDGET_BY_PASS=""
    while (( LAUNCH_PASS < LAUNCH_PASSES )); do
      LAUNCH_PASS=$((LAUNCH_PASS + 1))
      set +e
      launch_ready_phase "$ISSUE_ID" "fix-failing-ci-tests" "Fix failing CI tests" "$WT_DIR" "task/fix-failing-ci-tests" "main" "$LAUNCH_PR_OVERRIDE"
      rc=$?
      set -e
      RC_BY_PASS+="pass${LAUNCH_PASS}:${rc} "
      BUDGET_BY_PASS+="pass${LAUNCH_PASS}:$(bounded_retry_count "$STATE_DIR" "conflict-remediation-relaunch") "
      if (( LAUNCH_PASS < LAUNCH_PASSES )); then
        condition_reconcile_task "$ISSUE_ID" "$WT_DIR" "$STATE_DIR"
      fi
    done

    # HOK-3695: for review_refusal_parity, simulate the full recovery path
    RECOVERY_PROMPT_CONTENT=""
    if [[ "$TEST_CASE" == "review_refusal_parity" && "$rc" == "6" ]]; then
      _monitor_recover_failed_stage "$ISSUE_ID" "$STATE_DIR" "win-1" "review" >/dev/null 2>&1 || true
      if [[ -f "/tmp/${SESSION}-${ISSUE_ID}-recovery-prompt.txt" ]]; then
        RECOVERY_PROMPT_CONTENT="$(cat "/tmp/${SESSION}-${ISSUE_ID}-recovery-prompt.txt")"
        rm -f "/tmp/${SESSION}-${ISSUE_ID}-recovery-prompt.txt"
      fi
    fi

    if [[ "$TEST_CASE" == native_remediation_* ]]; then
      # Run what the pane would have run: the generated launcher script, with
      # the stub native launcher binary first on PATH.
      native_launcher_script=""
      [[ -s "$NATIVE_DISPATCHED" ]] && native_launcher_script="$(head -n 1 "$NATIVE_DISPATCHED")"
      if [[ -n "$native_launcher_script" ]]; then
        PATH="$CASE_DIR/bin:$PATH" bash "$native_launcher_script" >/dev/null 2>&1 || true
        rm -f "$native_launcher_script" "/tmp/win-1-${ISSUE_ID}-status.txt"
      fi
      printf "native_dispatched=%s\n" "$([[ -n "$native_launcher_script" ]] && echo yes || echo no)"
      printf "native_probe_phases=%s\n" "$(tr "\n" " " < "$NATIVE_PROBE_PHASES" 2>/dev/null || true)"
      printf "native_launcher_argv=%s\n" "$(tr "\n" " " < "$CASE_DIR/native-launcher-argv" 2>/dev/null || true)"
      printf "native_prompt_seen=%s\n" "$(cat "$CASE_DIR/native-prompt-seen" 2>/dev/null || true)"
      printf "needs_attention_text=%s\n" "$(cat "$STATE_DIR/.needs-attention" 2>/dev/null || true)"
      rm -f "/tmp/${SESSION}-${ISSUE_ID}-ready-remediation-prompt.txt" "/tmp/${SESSION}-${ISSUE_ID}-conflict-prompt.txt"
    fi

    stage_summary=$(printf "%s" "$WRITE_STAGE_CALLS" | tr "\n" ";")
    attention_summary=$(printf "%s" "$READY_ATTENTION_CALLS" | tr "\n" ";")
    attention_count=0
    [[ -n "$READY_ATTENTION_CALLS" ]] && attention_count=$(printf "%s" "$READY_ATTENTION_CALLS" | grep -c .)
    error_count=0
    [[ -n "$LOG_ERROR_OUTPUT" ]] && error_count=$(printf "%s" "$LOG_ERROR_OUTPUT" | grep -c .)
    conflict_marker="absent"
    [[ -f "$STATE_DIR/.conflict-remediation.json" ]] && conflict_marker="present"
    conflict_marker_json=""
    [[ -f "$STATE_DIR/.conflict-remediation.json" ]] && conflict_marker_json=$(jq -c "{kind, headSha, detail, expiresOn: .condition.expiresOn}" "$STATE_DIR/.conflict-remediation.json")
    conflict_retry_count="$(cat "$STATE_DIR/.retry-conflict-remediation-relaunch-count" 2>/dev/null || echo "")"
    conflict_retry_key="$(tr "\n" " " < "$STATE_DIR/.retry-conflict-remediation-relaunch-head" 2>/dev/null || echo "")"
    conflict_retry_exhausted="absent"
    [[ -f "$STATE_DIR/.retry-conflict-remediation-relaunch-exhausted" ]] && conflict_retry_exhausted="present"
    legacy_conflict_files="$(cd "$STATE_DIR" && ls -A | grep -E "conflict-detected|conflict-attention|conflict-recheck" | tr "\n" " " || true)"
    needs_attention="absent"
    [[ -f "$STATE_DIR/.needs-attention" ]] && needs_attention="present"
    transient_attention="absent"
    [[ -f "$STATE_DIR/.needs-attention-transient" ]] && transient_attention="present"
    infra_retry_count="$(cat "$STATE_DIR/.retry-review-infra-recovery-count" 2>/dev/null || echo "")"
    handoff_claims="$(cat "$HANDOFF_CLAIM_COUNT_FILE" 2>/dev/null || echo "0")"
    ready_result_payload=""
    [[ -f "$STATE_DIR/.ready-result.json" ]] && ready_result_payload=$(cat "$STATE_DIR/.ready-result.json")

    debug_line_count=0
    [[ -f "$DEBUG_FILE" ]] && debug_line_count=$(wc -l < "$DEBUG_FILE" | tr -d " ")
    debug_payload=""
    [[ -f "$DEBUG_FILE" ]] && debug_payload=$(cat "$DEBUG_FILE")

    printf "rc=%s\nstage_calls=%s\nattention_calls=%s\nattention_count=%s\nlaunch_calls=%s\nreview_launch_calls=%s\nreview_launch_model=%s\nprepare_recovery_calls=%s\nagent_validate_calls=%s\nprompt_calls=%s\nerror_count=%s\nlogs=%s\nwarn_logs=%s\nerror_payload=%s\ndebug_file=%s\ndebug_lines=%s\ndebug_payload=%s\nconflict_marker=%s\nconflict_marker_json=%s\nconflict_retry_count=%s\nconflict_retry_key=%s\nconflict_retry_exhausted=%s\nlegacy_conflict_files=%s\nneeds_attention=%s\ntransient_attention=%s\ninfra_retry_count=%s\nready_result_payload=%s\n" \
      "$rc" "$stage_summary" "$attention_summary" "$attention_count" "$LAUNCH_AGENT_CALLS" "$REVIEW_LAUNCH_CALLS" "${REVIEW_LAUNCH_MODEL:-}" "$PREPARE_RECOVERY_CALLS" "$AGENT_VALIDATE_CALLS" "$READY_PROMPT_CALLS" "$error_count" "$LOG_OUTPUT" "$LOG_WARN_OUTPUT" "$LOG_ERROR_OUTPUT" "$DEBUG_FILE" "$debug_line_count" "$debug_payload" "$conflict_marker" "$conflict_marker_json" "$conflict_retry_count" "$conflict_retry_key" "$conflict_retry_exhausted" "$legacy_conflict_files" "$needs_attention" "$transient_attention" "$infra_retry_count" "$ready_result_payload"
    printf "handoff_claims=%s\n" "$handoff_claims"
    printf "recovery_prompt=%s\n" "$RECOVERY_PROMPT_CONTENT"
    printf "rc_by_pass=%s\n" "$RC_BY_PASS"
    printf "budget_by_pass=%s\n" "$BUDGET_BY_PASS"
    printf "surface_merge_needed_calls=%s\n" "$SURFACE_MERGE_NEEDED_CALLS"
    printf "surface_merge_needed_log=%s\n" "$(printf "%s" "$SURFACE_MERGE_NEEDED_LOG" | tr "\n" ";")"
    printf "challenge_orch_calls=%s\n" "$CHALLENGE_ORCH_CALLS"
    printf "prompt_summary=%s\n" "$READY_PROMPT_SUMMARY"
    handoff_heads=""
    [[ -f "$HANDOFF_HEADS_FILE" ]] && handoff_heads=$(tr "\n" " " < "$HANDOFF_HEADS_FILE")
    printf "handoff_heads=[%s]\n" "$handoff_heads"
    printf "ready_checked_head=%s\n" "$(cat "$STATE_DIR/ready-checked-head" 2>/dev/null || echo none)"
    if [[ "$TEST_CASE" == head_sync_* ]]; then
      printf "sha_old=%s\nsha_new=%s\nsha_local=%s\n" "$SHA_OLD" "$SHA_NEW" "$SHA_LOCAL"
      printf "worktree_head_after=%s\n" "$(command git -C "$WT_DIR" rev-parse HEAD)"
      printf "lag_retry_head=%s\n" "$(head -n 1 "$STATE_DIR/.retry-ready-pr-head-lag-head" 2>/dev/null || echo none)"
      tend_marker="absent"
      [[ -f "$STATE_DIR/.tend-pushed-head.json" ]] && tend_marker="present"
      printf "tend_marker=%s\n" "$tend_marker"
    fi
    printf "phase_used=%s\n" "$LAUNCH_AGENT_PHASE"
    remediation_retry_count="$(cat "$STATE_DIR/.retry-ready-remediation-count" 2>/dev/null || echo "")"
    remediation_retry_exhausted="absent"
    [[ -f "$STATE_DIR/.retry-ready-remediation-exhausted" ]] && remediation_retry_exhausted="present"
    printf "remediation_retry_count=%s\nremediation_retry_exhausted=%s\n" \
      "$remediation_retry_count" "$remediation_retry_exhausted"
    recheck_count_file="absent"
    [[ -f "$STATE_DIR/.retry-stage-failure-ready-count" ]] && recheck_count_file="present"
    recheck_head_file="absent"
    [[ -f "$STATE_DIR/.retry-stage-failure-ready-head" ]] && recheck_head_file="present"
    recheck_last_at_file="absent"
    [[ -f "$STATE_DIR/.retry-stage-failure-ready-last-at" ]] && recheck_last_at_file="present"
    recheck_exhausted_file="absent"
    [[ -f "$STATE_DIR/.retry-stage-failure-ready-exhausted" ]] && recheck_exhausted_file="present"
    printf "recheck_files=%s,%s,%s,%s\n" \
      "$recheck_count_file" "$recheck_head_file" "$recheck_last_at_file" "$recheck_exhausted_file"
  ' 2>&1
}

run_watchdog_launch_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/watchdog-$test_case"
  mkdir -p "$case_dir"

  CASE_DIR="$case_dir" LAUNCH_FUNC_FILE="$LAUNCH_FUNC_FILE" COMMON_SCRIPT="$COMMON_SCRIPT" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$LAUNCH_FUNC_FILE"

    SESSION="ready-watchdog-test-$TEST_CASE"
    AGENT_CMD="codex"
    STATE_DIR="$CASE_DIR/feature/ready"
    WT_DIR="$CASE_DIR/worktree"
    mkdir -p "$STATE_DIR" "$WT_DIR"
    printf "%s\n" "{\"stage\":\"ready\",\"status\":\"running\",\"startedAt\":\"2026-05-05T11:55:00.000Z\",\"finishedAt\":null,\"agent\":\"codex\",\"model\":\"gpt-5.6-terra\",\"notes\":null,\"artifacts\":{\"type\":\"ready\",\"verdict\":\"fail\",\"prNumber\":304,\"checksRun\":3,\"checksPassed\":2,\"mergeConflict\":\"CLEAN\"}}" > "$STATE_DIR/.ready-result.json"

    WRITE_STAGE_CALLS=""
    READY_PROMPT_CALLS=0
    READY_PROMPT_SUMMARY=""
    LAUNCH_AGENT_CALLS=0

    _ensure_task_window_exists() { printf "%s\n" "win-1"; }
    persist_task_window_id() { :; }
    # HOK-3786: launch_remediation_agent now regenerates the invariant index
    # before dispatching; the tool is not materialised in TOOLS_DIR here.
    generate_invariant_index_for_worktree() { :; }
    ready_state_dir() { printf "%s\n" "$STATE_DIR"; }
    read_state_value() {
      local filter="${5:-}${4:-}"
      if [[ "$filter" == *".agent"* ]]; then
        printf "%s\n" "codex"
      elif [[ "$filter" == *".model"* ]]; then
        printf "%s\n" "gpt-5.6-terra"
      elif [[ "$filter" == *".coderModel"* ]]; then
        printf "%s\n" "kimi-k2-thinking"
      else
        printf "\n"
      fi
    }
    read_stage_status() {
      case "$TEST_CASE" in
        inflight_same_head) printf "%s\n" "running" ;;
        *) printf "\n" ;;
      esac
    }
    ready_remediation_attempts() {
      case "$TEST_CASE" in
        max_attempts) printf "%s\n" "3" ;;
        *) printf "%s\n" "0" ;;
      esac
    }
    ready_remediation_disposition() {
      case "$TEST_CASE" in
        inflight_same_head) printf "%s\n" "in-flight agent-working" ;;
        *) printf "%s\n" "inactive no-launch" ;;
      esac
    }
    ready_remediation_agent_cmd() { printf "\n"; }
    build_ready_remediation_prompt() {
      READY_PROMPT_CALLS=$((READY_PROMPT_CALLS + 1))
      READY_PROMPT_SUMMARY="${8-}"
      printf "prompt\n"
    }
    _launch_agent_in_pane() {
      LAUNCH_AGENT_CALLS=$((LAUNCH_AGENT_CALLS + 1))
      return 0
    }
    check_stage_aborted() { return 1; }
    git() {
      if [[ "${1:-}" == "-C" && "${3:-}" == "rev-parse" && "${4:-}" == "HEAD" ]]; then
        printf "%s\n" "abc123"
        return 0
      fi
      return 1
    }
    # ready_current_github_head shells out to `gh` via a subshell that inherits
    # exported functions; stubbing it here exercises the HOK-3051 authenticated
    # path under set -u instead of silently falling through when gh is absent.
    gh() {
      case "$TEST_CASE" in
        remote_head_matches) printf "%s\n" "abc123"; return 0 ;;
        remote_head_changed) printf "%s\n" "def456"; return 0 ;;
        *) return 1 ;;
      esac
    }
    export -f gh
    merge_queue_enrich_ready_artifacts() { printf "%s\n" "$2"; }
    write_stage_result() {
      printf -v WRITE_STAGE_CALLS "%s%s|%s|%s|%s|%s|%s|%s\n" \
        "$WRITE_STAGE_CALLS" "${1-}" "${2-}" "${3-}" "${4-}" "${5-}" "${6-}" "${7-}"
    }
    ensure_ready_worker_window() {
      _ensure_task_window_exists "$SESSION" "$1" "$2" "$4"
    }
    escalate_operator_attention() { :; }
    log() { :; }
    log_error() { :; }

    if [[ "$TEST_CASE" == "remote_head_changed" ]]; then
      printf "%s\n" "1"      > "$STATE_DIR/.retry-ready-remediation-count"
      stage_failure_retry_key HOK-1300 "$STATE_DIR" ready ready-remediation "[\"Alembic Check\"]" | jq -r .head > "$STATE_DIR/.retry-ready-remediation-head"
      printf "%s\n" "$(date +%s)" > "$STATE_DIR/.retry-ready-remediation-last-at"
      printf "%s\n" "1"      > "$STATE_DIR/.retry-pending-ready-recheck-count"
      printf "%s\n" "abc123" > "$STATE_DIR/.retry-pending-ready-recheck-head"
      printf "%s\n" "$(date +%s)" > "$STATE_DIR/.retry-pending-ready-recheck-last-at"
    fi

    output_file="$CASE_DIR/watchdog-output.json"
    rc=0
    launch_ready_watchdog_remediation \
      "HOK-1300" \
      "fix-failing-ci-tests" \
      "$WT_DIR" \
      "task/fix-failing-ci-tests" \
      "main" \
      "304" \
      "Alembic Check (FAILURE)" \
      "1" \
      "3" \
      "[\"Alembic Check\"]" > "$output_file" || rc=$?
    output=$(cat "$output_file")

    remediation_head_after="cleared"
    [[ -f "$STATE_DIR/.retry-ready-remediation-head" ]] && remediation_head_after=$(cat "$STATE_DIR/.retry-ready-remediation-head")
    pending_head_after="cleared"
    [[ -f "$STATE_DIR/.retry-pending-ready-recheck-head" ]] && pending_head_after=$(cat "$STATE_DIR/.retry-pending-ready-recheck-head")

    stage_summary=$(printf "%s" "$WRITE_STAGE_CALLS" | tr "\n" ";")
    printf "output=%s\nstage_calls=%s\nlaunch_calls=%s\nprompt_calls=%s\nprompt_summary=%s\nrc=%s\nremediation_head_after=%s\npending_head_after=%s\n" \
      "$output" "$stage_summary" "$LAUNCH_AGENT_CALLS" "$READY_PROMPT_CALLS" "$READY_PROMPT_SUMMARY" "$rc" "$remediation_head_after" "$pending_head_after"
  ' 2>&1
}

run_cross_pr_gate_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/gate-$test_case"
  mkdir -p "$case_dir"

  CASE_DIR="$case_dir" LAUNCH_FUNC_FILE="$LAUNCH_FUNC_FILE" COMMON_SCRIPT="$COMMON_SCRIPT" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$LAUNCH_FUNC_FILE"

    TOOLS_DIR="$CASE_DIR/tools"
    REVIEW_GATE_CLI_PATH="${COMMON_SCRIPT%/shared/lib/wavemill-common.sh}/tools/review-gate-remediation-cli.ts"
    mkdir -p "$TOOLS_DIR"

    STATE_DIR="$CASE_DIR/state"
    WT_DIR="$CASE_DIR/worktree"
    mkdir -p "$STATE_DIR" "$WT_DIR"

    CAPTURED_NPX_ARGS_FILE="$CASE_DIR/npx-args.txt"
    LOG_OUTPUT=""
    LOG_ERROR_OUTPUT=""

    log() { LOG_OUTPUT+="$*\n"; }
    log_error() { LOG_ERROR_OUTPUT+="$*\n"; }
    wavemill_run_tool() {
      # HOK-3692: wavemill_run_tool replaces npx tsx as the single TS launcher.
      if [[ "${1:-}" == *"review-gate-remediation-cli.ts" ]]; then
        node --experimental-strip-types --no-warnings "$@"
        return $?
      fi
      printf "%s\n" "$*" > "$CAPTURED_NPX_ARGS_FILE"
      printf "%s\n" "{\"blocked\":false,\"reverts\":[],\"acknowledged\":[],\"unacknowledged\":[]}"
      return 0
    }

    case "$TEST_CASE" in
      passes_base_branch)
        set +e
        cross_pr_revert_gate_allows_merge "HOK-1300" "$STATE_DIR" "$WT_DIR" "304" "main"
        rc=$?
        set -e
        ;;
      empty_base_branch)
        set +e
        cross_pr_revert_gate_allows_merge "HOK-1300" "$STATE_DIR" "$WT_DIR" "304" ""
        rc=$?
        set -e
        ;;
      omitted_base_branch)
        set +e
        cross_pr_revert_gate_allows_merge "HOK-1300" "$STATE_DIR" "$WT_DIR" "304"
        rc=$?
        set -e
        ;;
    esac

    printf "rc=%s\nargs=%s\nlogs=%s\nerrors=%s\n" "$rc" "$(cat "$CAPTURED_NPX_ARGS_FILE" 2>/dev/null || true)" "$LOG_OUTPUT" "$LOG_ERROR_OUTPUT"
  ' 2>&1
}

# HOK-3371: the failed-ready-recheck budget cases (counter roundtrip, head
# reset, backoff schedule, due logic, gate dispositions, identical streak,
# exhaustion one-shot, fresh budget after success) retired with the bucket.
# The shared stage-failure-ready relaunch is covered by
# tests/stage-failure-retry.test.sh (coding arm, same helper) and
# tests/ready-failure-classify-and-act.test.sh (Ready dispatch).

echo "=== Cross-PR Revert Gate ==="

output="$(run_cross_pr_gate_case passes_base_branch)"
check_contains "gate includes integration ref flag" "$output" "--integration-ref"
check_contains "gate invokes revert checker" "$output" "check-cross-pr-reverts.ts --repo-dir"
check_contains "gate passes explicit integration ref rc" "$output" "rc=0"

output="$(run_cross_pr_gate_case empty_base_branch)"
check_contains "gate omits empty integration ref rc" "$output" "rc=0"
check_not_contains "gate omits empty integration ref flag" "$output" "--integration-ref"

output="$(run_cross_pr_gate_case omitted_base_branch)"
check_contains "gate supports omitted base branch rc" "$output" "rc=0"
check_not_contains "gate omits missing integration ref flag" "$output" "--integration-ref"

echo "=== Launch Ready Phase ==="

output="$(run_launch_case pending)"
check_contains "pending ready returns retry code" "$output" "rc=4"
check_contains "pending ready writes running stage result" "$output" "|ready|running|"
check_contains "pending ready records pending verdict" "$output" "\"verdict\":\"pending\""
check_contains "pending ready logs launch at info level" "$output" "logs=info   HOK-1300: Launching ready phase (PR #304)"
check_contains "pending ready logs retry message" "$output" "will retry"
check_contains "pending ready logs retry at info level" "$output" "info   CI checks pending for HOK-1300 (PR #304) - will retry"
check_not_contains "pending ready does not demote first poll to debug" "$output" "debug   CI checks pending for HOK-1300 (PR #304) - will retry"
check_contains "pending ready skips attention file" "$output" "attention_count=0"
check_contains "pending ready emits no errors" "$output" "error_count=0"

output="$(run_launch_case pending_re_check)"
check_contains "pending re-check returns retry code" "$output" "rc=4"
check_contains "pending re-check logs launch at debug level" "$output" "logs=debug   HOK-1300: Launching ready phase (PR #304)"
check_contains "pending re-check logs retry at debug level" "$output" "debug   CI checks pending for HOK-1300 (PR #304) - will retry"
check_not_contains "pending re-check does not log launch at info level" "$output" "info   HOK-1300: Launching ready phase (PR #304)"
check_not_contains "pending re-check does not log retry at info level" "$output" "info   CI checks pending for HOK-1300 (PR #304) - will retry"

echo "=== Challenge Typed Pending (HOK-2963) ==="

# REQ-F1/F2: green, reviewed, mergeable challenge PR with a missing
# current-head eval writes a typed running result, launches orchestration in
# the same tick, and never logs the wait as CI pending.
output="$(run_launch_case challenge_eval_pending)"
check_contains "challenge eval pending returns retry code" "$output" "rc=4"
check_contains "challenge eval pending writes running stage result" "$output" "|ready|running|"
check_contains "challenge eval pending records typed reason" "$output" "\"pendingReason\":\"challenge-eval-pending\""
check_contains "challenge eval pending records implementation readiness" "$output" "\"implementationReady\":true"
check_contains "challenge eval pending records CI conclusion" "$output" "\"ciConclusion\":\"pass\""
check_contains "challenge eval pending records challenge diagnostics" "$output" "\"pairId\":\"HOK-1300\""
check_contains "challenge eval pending notes the typed wait" "$output" "Implementation-ready; waiting on challenge-eval-pending for PR #304"
check_contains "challenge eval pending logs the typed wait" "$output" "PR #304 implementation-ready; waiting on challenge-eval-pending (CI pass)"
check_not_contains "challenge eval pending never logs CI pending" "$output" "CI checks pending"
check_contains "challenge eval pending kicks orchestration once" "$output" "challenge_orch_calls=1"
check_contains "challenge eval pending skips attention file" "$output" "attention_count=0"
check_contains "challenge eval pending emits no errors" "$output" "error_count=0"

output="$(run_launch_case challenge_comparison_pending)"
check_contains "challenge comparison pending returns retry code" "$output" "rc=4"
check_contains "challenge comparison pending records typed reason" "$output" "\"pendingReason\":\"challenge-comparison-pending\""
check_contains "challenge comparison pending logs the typed wait" "$output" "PR #304 implementation-ready; waiting on challenge-comparison-pending (CI pass)"
check_not_contains "challenge comparison pending never logs CI pending" "$output" "CI checks pending"
check_contains "challenge comparison pending kicks orchestration once" "$output" "challenge_orch_calls=1"

# Existing untyped CI-pending behavior must keep its logs and never invoke
# challenge orchestration (REQ-F7).
output="$(run_launch_case pending)"
check_contains "untyped pending keeps CI pending log" "$output" "CI checks pending for HOK-1300 (PR #304) - will retry"
check_contains "untyped pending does not kick challenge orchestration" "$output" "challenge_orch_calls=0"
check_not_contains "untyped pending records no typed reason" "$output" "\"pendingReason\""

output="$(run_launch_case cross_pr_revert_blocked)"
check_contains "cross-pr revert block returns failure" "$output" "rc=1"
check_contains "cross-pr revert block writes attention" "$output" "PR #304 removes files from #437 without explicit acknowledgement."
check_contains "cross-pr revert block includes file list" "$output" "Affected files: strategy.txt."
check_contains "cross-pr revert block records failed ready verdict" "$output" "\"verdict\":\"fail\""
check_contains "cross-pr revert block records guard evidence" "$output" "\"source\":\"cross-pr-revert-guard\""
check_contains "cross-pr revert block records checked head" "$output" "\"checkedHeadSha\":\"abc123\""
check_contains "cross-pr revert block logs status" "$output" "Cross-PR revert guard blocked ready phase for PR #304"
check_not_contains "cross-pr revert block does not run ready tool" "$output" "\"checksRun\":3"

output="$(run_launch_case cross_pr_revert_error)"
check_contains "cross-pr revert tool error returns failure" "$output" "rc=1"
check_contains "cross-pr revert tool error writes attention" "$output" "Cross-PR revert guard tool failure for PR #304: git-merge-base failed on ref 'auto/integration'"
check_contains "cross-pr revert tool error records failed ready verdict" "$output" "\"verdict\":\"fail\""
check_contains "cross-pr revert tool error records guard evidence" "$output" "\"status\":\"tool-error\""
check_contains "cross-pr revert tool error logs failure" "$output" "Cross-PR revert guard tool failure for HOK-1300 (PR #304): git-merge-base on 'auto/integration'"
check_not_contains "cross-pr revert error does not run ready tool" "$output" "\"checksRun\":3"

output="$(run_launch_case cross_pr_revert_tool_error_direct)"
check_contains "direct cross-pr tool error returns failure" "$output" "rc=1"
check_contains "direct cross-pr tool error writes attention" "$output" "Cross-PR revert guard tool failure for PR #304: git-merge-base failed on ref 'auto/integration'"
check_contains "direct cross-pr tool error includes diagnostic" "$output" "Diagnostic: fatal: Not a valid object name 'auto/integration'"
check_contains "direct cross-pr tool error writes ready diagnostic" "$output" "\"crossPrDiagnostic\""
check_contains "direct cross-pr tool error records checked head" "$output" "\"checkedHeadSha\":\"abc123\""
check_contains "direct cross-pr tool error records command class" "$output" "\"commandClass\":\"git-merge-base\""
check_contains "direct cross-pr tool error logs failure" "$output" "Cross-PR revert guard tool failure for HOK-1300 (PR #304): git-merge-base on 'auto/integration'"
check_contains "direct cross-pr tool error skips stage helper writes" "$output" "stage_calls="
check_not_contains "direct cross-pr tool error does not run ready tool" "$output" "\"checksRun\":3"

output="$(run_launch_case unknown_first)"
check_contains "unknown mergeability returns the shared retry code" "$output" "rc=4"
check_contains "unknown mergeability writes a failed ready result" "$output" "|ready|failed|"
check_contains "unknown mergeability records its failure kind" "$output" "\"failureKind\":\"mergeability-unknown\""
check_contains "unknown mergeability records observed status" "$output" "\"mergeConflict\":\"UNKNOWN\""

output="$(run_launch_case error_first)"
check_contains "error first poll returns retry code" "$output" "rc=4"
check_contains "error first poll writes a failed ready result" "$output" "|ready|failed|"
check_contains "error first poll records its failure kind" "$output" "\"failureKind\":\"mergeability-unknown\""
check_contains "error first poll leaves no attention file" "$output" "needs_attention=absent"
check_contains "error first poll records a retryable mergeability failure" "$output" "Merge status for HOK-1300 is ERROR - recording a retryable Ready failure"

output="$(run_launch_case unknown_capped)"
check_contains "unknown capped compatibility case writes failure" "$output" "|ready|failed|"

output="$(run_launch_case remediation_launch)"
check_contains "first remediation launch returns rc 5" "$output" "rc=5"
check_contains "first remediation launch writes running stage result" "$output" "|ready|running|"
check_contains "first remediation launch records attempt 1" "$output" "\"remediationAttempts\":1"
check_contains "first remediation launch records current head" "$output" "\"remediationLaunchHead\":\"abc123\""
check_contains "first remediation launch records ci-status failure name" "$output" "\"remediationFailures\":[\"ci-status\"]"
check_contains "first remediation launch clears attention" "$output" "attention_count=0"
check_contains "first remediation launch invokes agent once" "$output" "launch_calls=1"
check_contains "first remediation launch builds prompt once" "$output" "prompt_calls=1"
check_contains "first remediation launch emits no errors" "$output" "error_count=0"

output="$(run_launch_case actionable_named_failure)"
check_contains "actionable named failure returns rc 5" "$output" "rc=5"
check_contains "actionable named failure launches remediation" "$output" "launch_calls=1"
check_contains "actionable named failure records failure name" "$output" "\"remediationFailures\":[\"lint\"]"
check_contains "actionable named failure summarizes direct check" "$output" "prompt_summary=lint: eslint failed"

output="$(run_launch_case actionable_compound_failure)"
check_contains "compound actionable failure returns rc 5" "$output" "rc=5"
check_contains "compound actionable failure launches once" "$output" "launch_calls=1"
check_contains "compound actionable failure records both failures" "$output" "\"remediationFailures\":[\"ci-status\",\"tests\"]"
check_contains "compound actionable failure summarizes both checks" "$output" "prompt_summary=ci-status: 1 CI check(s) failing (Shell and Unit Tests); tests: unit tests failed"

output="$(run_launch_case actionable_message_failure)"
check_contains "message-based actionable failure returns rc 5" "$output" "rc=5"
check_contains "message-based actionable failure launches remediation" "$output" "launch_calls=1"
check_contains "message-based actionable failure records direct name" "$output" "\"remediationFailures\":[\"ci-suite\"]"

output="$(run_launch_case second_remediation_launch)"
check_contains "second remediation launch returns rc 5" "$output" "rc=5"
check_contains "second remediation launch records attempt 2" "$output" "\"remediationAttempts\":2"

output="$(run_launch_case remediation_exhausted)"
check_contains "remediation exhaustion returns failure" "$output" "rc=1"
check_contains "remediation exhaustion writes failed stage result" "$output" "|ready|failed|"
check_contains "remediation exhaustion writes terse attention file" "$output" "Remediation exhausted after 3 attempt(s)"
check_contains "remediation exhaustion logs terse error" "$output" "Ready remediation exhausted"
check_not_contains "remediation exhaustion skips json dump" "$output" "error_payload=  {\"prNumber\":304"
check_contains "remediation exhaustion writes terminal sentinel" "$output" "remediation_retry_exhausted=present"

echo "=== Remediation Bounded Retry (HOK-2924) ==="

output="$(run_launch_case remediation_backoff_hold)"
check_contains "remediation backoff holds inside window" "$output" "rc=5"
check_contains "remediation backoff does not launch agent" "$output" "launch_calls=0"
check_contains "remediation backoff logs the hold" "$output" "holding ready remediation"

# protects: HOK-3322 — a settled same-head remediation with red checks either
# latching forever or relaunching every poll; it must go through the bucket.
output="$(run_launch_case settled_same_head_backoff)"
check_contains "settled agent with red checks holds inside the backoff window" "$output" "rc=5"
check_contains "settled agent with red checks does not relaunch inside backoff" "$output" "launch_calls=0"
check_contains "settled agent with red checks logs the bounded hold" "$output" "holding ready remediation"

output="$(run_launch_case settled_same_head_due)"
check_contains "settled agent with red checks relaunches once due" "$output" "launch_calls=1"
check_contains "settled agent relaunch charges the same-head bucket" "$output" "remediation_retry_count=2"
check_not_contains "settled agent with red checks never completes Ready" "$output" "|ready|completed|"

output="$(run_launch_case remediation_head_reset)"
check_contains "new head alone does not relaunch inside backoff" "$output" "launch_calls=0"
check_contains "new head alone preserves prior attempts" "$output" "remediation_retry_count=2"
check_contains "new head alone retains the backoff hold" "$output" "rc=5"

output="$(run_launch_case remediation_disabled)"
check_contains "disabled remediation falls back to ready failure" "$output" "rc=1"
# HOK-3360: the generic non-remediable Ready failure (the incident path)
# records a failed stage result and returns; the next tick's classify_and_act
# routes it through stage-failure-ready, and only that budget's exhaustion
# pages. The launcher raises no attention on the first occurrence.
check_contains "disabled remediation writes a failed ready result" "$output" "|ready|failed|"
check_contains "disabled remediation raises no attention" "$output" "needs_attention=absent"
check_contains "disabled remediation logs failing check summary" "$output" "Ready checks failed for HOK-1300 - 1 failed (ci-status: 1 check), 0 passed/skipped"
check_contains "disabled remediation logs debug file pointer" "$output" "Full ready result: /tmp/wavemill-ready-phase-test-remediati"
check_not_contains "disabled remediation omits raw json from error log" "$output" "error_payload=  {\"prNumber\":304"
check_contains "disabled remediation writes debug record" "$output" "debug_lines=1"
check_contains "disabled remediation debug record preserves payload" "$output" "\"prNumber\":304"

output="$(run_launch_case non_ci_failure)"
check_contains "non ci failure returns failure" "$output" "rc=1"
check_contains "non ci failure does not launch agent" "$output" "launch_calls=0"
check_contains "non ci failure logs failing check summary" "$output" "release-requirements"
check_not_contains "non ci failure omits raw json from error log" "$output" "error_payload=  {\"prNumber\":304"
check_contains "non ci failure writes debug record" "$output" "debug_lines=1"

output="$(run_launch_case remediation_launch_failure)"
check_contains "launch failure returns failure" "$output" "rc=1"
check_contains "launch failure records failed stage" "$output" "|ready|failed|"
# HOK-3360: a failed remediation launch records the failed stage result (the
# launchRefusal / "could not launch" evidence) and returns; stage-failure-ready
# owns retries. No operator page on the first occurrence.
check_contains "launch failure raises no attention" "$output" "needs_attention=absent"
check_contains "launch failure records attempt 1" "$output" "\"remediationAttempts\":1"

output="$(run_launch_case already_inflight_same_head)"
check_contains "inflight same head returns rc 5" "$output" "rc=5"
check_contains "inflight same head does not relaunch agent" "$output" "launch_calls=0"
check_contains "inflight same head does not rewrite stage" "$output" "stage_calls="

output="$(run_launch_case conflict_persists_after_remediation)"
check_contains "persistent conflict returns failure" "$output" "rc=1"
check_contains "persistent conflict writes attention" "$output" "Conflict remediation exhausted on identical (head=abc123, base=main456) for PR #304"
check_contains "persistent conflict terminalizes the bucket" "$output" "conflict_retry_exhausted=present"
check_contains "persistent conflict launches no second resolver" "$output" "launch_calls=0"
check_contains "persistent conflict writes no new marker" "$output" "conflict_marker=absent"
check_contains "persistent conflict logs one terse error" "$output" "Merge conflicts persist for HOK-1300 after remediation attempt"

output="$(run_launch_case pass_after_remediation)"
check_contains "pass after remediation returns success" "$output" "rc=0"
check_contains "pass after remediation writes completed stage" "$output" "|ready|completed|"
check_contains "pass after remediation records ready label update" "$output" "\"readyLabelsUpdated\":true"
check_not_contains "pass after remediation clears remediation artifacts" "$output" "\"remediationAttempts\":"
# HOK-3172: the gate never clears the conflict marker; the reconciler expires it.
check_contains "pass after remediation leaves the marker to the reconciler" "$output" "conflict_marker=present"
check_contains "pass after remediation charges no conflict attempt" "$output" "conflict_retry_count="$'\n'
check_contains "pass after remediation clears needs attention" "$output" "needs_attention=absent"
check_contains "pass after remediation demotes label canonicalization to debug" "$output" "debug   HOK-1300: Canonicalized ready labels for PR #304"
check_contains "pass after remediation demotes ready completion to debug" "$output" "debug   HOK-1300: Ready checks completed (verdict: pass)"
check_not_contains "pass after remediation no longer emits label canonicalization at status" "$output" "status   HOK-1300: Canonicalized ready labels for PR #304"

# HOK-3093: with no tend to merge, a passing Ready records merge-needed metadata
# and surfaces the operator notification instead of publishing the tend handoff.
output="$(run_launch_case pass_operator_merge_needed)"
check_contains "operator merge-needed: Ready passes" "$output" "rc=0"
check_contains "operator merge-needed: writes completed stage" "$output" "|ready|completed|"
check_contains "operator merge-needed: no tend handoff claim" "$output" "handoff_claims=0"
check_contains "operator merge-needed: nothing is published to GitHub" "$output" "handoff_heads=[]"
check_contains "operator merge-needed: surfaces one operator notification" "$output" "surface_merge_needed_calls=1"
check_contains "operator merge-needed: notification carries the operator executor" "$output" "HOK-1300|304|operator|"
check_contains "operator merge-needed: records readyLabelsUpdated false" "$output" "\"readyLabelsUpdated\":false"
check_contains "operator merge-needed: records operator executor" "$output" "\"mergeExecutor\":\"operator\""
check_contains "operator merge-needed: logs the status line" "$output" "ready, merge needed (operator)"

output="$(run_launch_case review_tool_error_gate)"
check_contains "review tool error gate retries review" "$output" "rc=6"
check_contains "review tool error gate probes runtime" "$output" "agent_validate_calls=1"
check_contains "review tool error gate relaunches review" "$output" "review_launch_calls=1"
check_contains "review tool error gate increments infra retry" "$output" "infra_retry_count=1"

output="$(run_launch_case infra_retry_healthy)"
check_contains "infra retry healthy returns relaunch rc" "$output" "rc=6"
check_contains "infra retry healthy probes runtime" "$output" "agent_validate_calls=1"
check_contains "infra retry healthy prepares recovery" "$output" "prepare_recovery_calls=1"
check_contains "infra retry healthy launches review" "$output" "review_launch_calls=1"
check_contains "infra retry healthy increments counter" "$output" "infra_retry_count=1"

output="$(run_launch_case infra_retry_unhealthy)"
check_contains "infra retry unhealthy refuses ready" "$output" "rc=1"
check_contains "infra retry unhealthy probes runtime" "$output" "agent_validate_calls=1"
check_contains "infra retry unhealthy does not launch review" "$output" "review_launch_calls=0"
check_contains "infra retry unhealthy does not increment counter" "$output" "infra_retry_count="
check_contains "infra retry unhealthy writes waiting attention" "$output" "waiting for reviewer runtime recovery"

output="$(run_launch_case infra_retry_capped)"
check_contains "infra retry capped refuses ready" "$output" "rc=1"
check_contains "infra retry capped does not probe" "$output" "agent_validate_calls=0"
check_contains "infra retry capped keeps counter" "$output" "infra_retry_count=2"
check_contains "infra retry capped writes manual attention" "$output" "manual re-review required"

# HOK-3249: the failure policy classifies a context-window overflow as
# terminal, so it escalates without a relaunch, a reroute or a retry.
output="$(run_launch_case infra_retry_context_window)"
check_contains "context window refuses ready" "$output" "rc=1"
check_contains "context window does not launch review" "$output" "review_launch_calls=0"
check_contains "context window does not consume the retry budget" "$output" "infra_retry_count="$'\n'
check_contains "context window escalates with attention" "$output" "needs_attention=present"
check_contains "context window names the category" "$output" "native-context-window-exceeded"
check_contains "context window carries the policy next action" "$output" "compressed context or a larger-context model"

# HOK-2964 REQ-F5: typed OpenRouter 402/credit failures recover within the
# bounded budget, keeping the same intended reviewer identity.
output="$(run_launch_case infra_retry_provider_credit_exhausted)"
check_contains "provider credit retries review" "$output" "rc=6"
check_contains "provider credit launches review" "$output" "review_launch_calls=1"
check_contains "provider credit increments infra retry" "$output" "infra_retry_count=1"

# HOK-2964 REQ-F6: exhausted provider-capacity recovery keeps Ready blocked
# and leaves actionable terminal evidence for challenge forfeit resolution.
output="$(run_launch_case infra_retry_provider_credit_exhausted_capped)"
check_contains "provider credit exhausted refuses ready" "$output" "rc=1"
check_contains "provider credit exhausted does not launch review" "$output" "review_launch_calls=0"
check_contains "provider credit exhausted names the category" "$output" "provider-credit-exhausted"
check_contains "provider credit exhausted gives actionable diagnostic" "$output" "Top up credits"

output="$(run_launch_case infra_retry_error_tool)"
check_contains "infra retry tool timeout retries review" "$output" "rc=6"
check_contains "infra retry tool timeout launches review" "$output" "review_launch_calls=1"

# HOK-2889: a not_ready verdict whose failure is classified as
# review-scope-unverifiable is retryable infrastructure, not a permanent refusal.
output="$(run_launch_case infra_retry_scope_unverifiable)"
check_contains "scope unverifiable retries review" "$output" "rc=6"
check_contains "scope unverifiable launches review" "$output" "review_launch_calls=1"
check_contains "scope unverifiable increments infra retry" "$output" "infra_retry_count=1"

output="$(run_launch_case verdictless_completed_recovery)"
check_contains "verdictless completed retries review" "$output" "rc=6"
check_contains "verdictless completed launches review" "$output" "review_launch_calls=1"
check_contains "verdictless completed increments infra retry" "$output" "infra_retry_count=1"

output="$(run_launch_case missing_review_recovery)"
check_contains "missing review retries review" "$output" "rc=6"
check_contains "missing review launches review" "$output" "review_launch_calls=1"
check_contains "missing review increments infra retry" "$output" "infra_retry_count=1"

output="$(run_launch_case verdictless_running_recovery)"
check_contains "verdictless running retries review" "$output" "rc=6"
check_contains "verdictless running launches review" "$output" "review_launch_calls=1"
check_contains "verdictless running increments infra retry" "$output" "infra_retry_count=1"

output="$(run_launch_case infra_retry_running_preserved_failure)"
check_contains "running preserved infra verdict retries review" "$output" "rc=6"
check_contains "running preserved infra verdict launches review" "$output" "review_launch_calls=1"
check_contains "running preserved infra verdict increments infra retry" "$output" "infra_retry_count=1"

# HOK-2889 (other direction): a plain not_ready with no failure category is a
# genuine review failure and must refuse without any infra retry.
# HOK-3547: its blocker is a fixable code/test finding, so it fails the review
# stage for the bounded return to coding instead of paging the operator.
output="$(run_launch_case review_not_ready_no_category)"
check_contains "plain not_ready refuses ready (recovery accepted)" "$output" "rc=6"
check_contains "plain not_ready does not launch review" "$output" "review_launch_calls=0"
check_not_contains "plain not_ready does not increment infra retry" "$output" "infra_retry_count=1"
check_contains "plain not_ready fails the review stage" "$output" "|review|failed|"
check_contains "plain not_ready routes the blocker to coding" "$output" "review-blocking-finding"
check_contains "plain not_ready hands the task back to the review phase" "$output" "=review"
check_not_contains "plain not_ready leaves failure ownership with review" "$output" "|ready|failed|"
check_not_contains "plain not_ready raises no policy attention" "$output" "Review verdict does not pass readiness gate"

# HOK-3695: a refused review with two open blockers passes through the unified
# code-failure path, returning 6 and failing the review stage with both blockers
# recorded, regardless of PR existence (HOK-3636 shape).
output="$(run_launch_case review_refusal_two_blockers)"
check_contains "two-blocker refusal refuses ready (recovery accepted)" "$output" "rc=6"
check_contains "two-blocker refusal does not launch review" "$output" "review_launch_calls=0"
check_contains "two-blocker refusal fails the review stage" "$output" "|review|failed|"
check_contains "two-blocker refusal records both blockers in artifacts" "$output" "\"blockerCount\":2"
check_contains "two-blocker refusal routes to coding via review-blocking-finding" "$output" "review-blocking-finding"
check_contains "two-blocker refusal hands task back to review phase" "$output" "=review"

# HOK-3695 REQ-F2: the HOK-3636 shape, replayed through handle_review_gate_refusal
# directly with and without a PR (via launch_ready_phase's pr_number argument,
# the only knob that distinguishes the two real call sites). Before this fix the
# PR-backed call took the `set_task_phase review; return 6` branch and the no-PR
# call took `return 1`; after it, both branches are identical. The obligation
# ledger is seeded with the two real HOK-3636 ids directly (they are content
# hashes of the original incident's findings text, which this fixture does not
# have — the ledger, not a freshly-hashed finding, is what the incident actually
# carried forward across review cycles) so parity is checked on literal values,
# not on freshly-derived ones that would pass by construction either way.
output_parity_pr="$(LAUNCH_PR_OVERRIDE=304 run_launch_case review_refusal_parity)"
output_parity_nopr="$(LAUNCH_PR_OVERRIDE="" run_launch_case review_refusal_parity)"
rc_parity_pr="$(grep -o '^rc=[0-9-]*' <<<"$output_parity_pr")"
rc_parity_nopr="$(grep -o '^rc=[0-9-]*' <<<"$output_parity_nopr")"
if [[ -n "$rc_parity_pr" && "$rc_parity_pr" == "$rc_parity_nopr" ]]; then
  pass "review refusal returns the same code with and without a PR ($rc_parity_pr)"
else
  echo "    PR case: $rc_parity_pr, no-PR case: $rc_parity_nopr"
  fail "review refusal returns the same code with and without a PR"
fi
check_contains "PR-backed refusal carries real obligation rb-eb2ab37154d1" "$output_parity_pr" "rb-eb2ab37154d1"
check_contains "PR-backed refusal carries real obligation rb-9ba2acadba95" "$output_parity_pr" "rb-9ba2acadba95"
check_contains "no-PR refusal carries the same real obligation rb-eb2ab37154d1" "$output_parity_nopr" "rb-eb2ab37154d1"
check_contains "no-PR refusal carries the same real obligation rb-9ba2acadba95" "$output_parity_nopr" "rb-9ba2acadba95"
check_contains "PR-backed refusal fails the review stage" "$output_parity_pr" "|review|failed|"
check_contains "no-PR refusal fails the review stage" "$output_parity_nopr" "|review|failed|"
check_contains "PR-backed refusal records review-blocking-finding" "$output_parity_pr" "review-blocking-finding"
check_contains "no-PR refusal records review-blocking-finding" "$output_parity_nopr" "review-blocking-finding"
# HOK-3695: both PR and no-PR dispatch paths record both open blockers in the
# stage result's openBlockers field. The recovery controller reads this field
# to populate the obligation set for the coding remediation launch. REQ-F1/REQ-F5
# require that the full recovery path generates a coding launch with blocker ids
# in its prompt. This test verifies parity of the dispatch logic and recovery path
# (same return code, blocker recording, and prompt content, regardless of PR).
check_contains "PR-backed refusal records openBlockers" "$output_parity_pr" "openBlockers"
check_contains "no-PR refusal records openBlockers" "$output_parity_nopr" "openBlockers"
check_contains "recovery_prompt_pr contains rb-eb2ab37154d1" "$output_parity_pr" "rb-eb2ab37154d1"
check_contains "recovery_prompt_pr contains rb-9ba2acadba95" "$output_parity_pr" "rb-9ba2acadba95"
check_contains "recovery_prompt_nopr contains rb-eb2ab37154d1" "$output_parity_nopr" "rb-eb2ab37154d1"
check_contains "recovery_prompt_nopr contains rb-9ba2acadba95" "$output_parity_nopr" "rb-9ba2acadba95"

# HOK-2932: a completed not_ready artifact whose only blocker is auditably
# dismissed (non-blank justification) passes the ready gate — the ready phase
# launches, completes, and applies wm:ready instead of parking the arm.
output="$(run_launch_case dismissed_blockers_pass)"
check_contains "dismissed blockers pass returns success" "$output" "rc=0"
check_contains "dismissed blockers pass writes completed stage" "$output" "|ready|completed|"
check_not_contains "dismissed blockers pass emits no readiness refusal" "$output" "Review verdict does not pass readiness gate"
check_not_contains "dismissed blockers pass does not relaunch review" "$output" "review_launch_calls=1"

# HOK-2932 fail-closed: a dismissal with a blank justification is rejected and
# the artifact still refuses readiness like any other unresolved blocker.
output="$(run_launch_case dismissed_blockers_invalid)"
check_contains "invalid dismissal refuses ready (recovery accepted)" "$output" "rc=6"
check_contains "invalid dismissal does not launch review" "$output" "review_launch_calls=0"
check_contains "invalid dismissal routes the blocker to coding" "$output" "review-blocking-finding"
check_contains "invalid dismissal fails the review stage" "$output" "|review|failed|"
check_not_contains "invalid dismissal leaves failure ownership with review" "$output" "|ready|failed|"

output="$(run_launch_case ready_label_failure)"
check_contains "ready label failure returns failure" "$output" "rc=1"
check_contains "ready label failure writes failed stage" "$output" "|ready|failed|"
# HOK-3360: the launcher records the transitionFailure evidence and returns;
# the next tick's ready_failure_classify_and_act decides (a transition
# code-failure pages via operator-decision, otherwise it retries). The
# launcher itself raises no attention.
check_contains "ready label failure raises no attention in the launcher" "$output" "needs_attention=absent"
check_contains "ready label failure records label update failure" "$output" "\"readyLabelsUpdated\":false"
check_contains "ready label failure records typed stage" "$output" "\"stage\":\"ready-label\""

# HOK-3030 / PR #1426: Tend can claim the already-published exact head while
# Ready is waiting for its final label write. That is a legal handoff, not a
# false "failed to restore labels" result or a retry-consuming failure.
output="$(run_launch_case tend_claims_during_ready_label)"
check_contains "Tend interleave returns Ready success" "$output" "rc=0"
check_contains "Tend interleave completes Ready" "$output" "|ready|completed|"
check_contains "Tend interleave retains one legal claim" "$output" "handoff_claims=1"
check_contains "Tend interleave does not charge Ready retry" "$output" "recheck_files=absent,absent,absent,absent"
check_not_contains "Tend interleave has no false label failure" "$output" "failed to restore PR labels"

echo "=== Stale Worktree Handoff Head (HOK-3112) ==="

field() { printf '%s\n' "$1" | sed -n "s/^$2=//p" | head -n 1; }

# PR #1520 shape: Tend rebased + force-pushed from its scratch worktree, the
# task worktree still sits at the pre-rebase commit, and Ready's output has no
# headSha. The handoff must be published at the live PR head, never the
# checkout HEAD, and Ready must have checked that same head.
if ! output="$(run_launch_case head_sync_stale_worktree)"; then
  printf 'head_sync_stale_worktree fixture failed:\n%s\n' "$output" >&2
  exit 1
fi
sha_old="$(field "$output" sha_old)"
sha_new="$(field "$output" sha_new)"
check_contains "stale worktree: Ready passes" "$output" "rc=0"
check_contains "stale worktree: worktree synced to PR head before Ready" "$output" "ready_checked_head=$sha_new"
check_contains "stale worktree: worktree left at PR head" "$output" "worktree_head_after=$sha_new"
check_contains "stale worktree: handoff checked at PR head" "$output" "ready-tend-handoff-checked:$sha_new"
check_contains "stale worktree: handoff published at PR head" "$output" "ready-tend-handoff-publish:$sha_new"
check_not_contains "stale worktree: never publishes at stale checkout HEAD" "$output" ":$sha_old"
check_contains "stale worktree: records the published head" "$output" "\"readyHeadSha\":\"$sha_new\""
check_contains "stale worktree: sync is logged" "$output" "(tend push) before Ready"
check_contains "stale worktree: tend stale marker consumed" "$output" "tend_marker=absent"

output="$(run_launch_case head_sync_github_unavailable)"
check_contains "GitHub head unavailable at preflight: Ready deferred as pending" "$output" "rc=4"
check_contains "GitHub head unavailable at preflight: typed pending reason" "$output" "\"pendingReason\":\"head-unverified\""
check_contains "GitHub head unavailable at preflight: Ready not run" "$output" "ready_checked_head=none"
check_contains "GitHub head unavailable at preflight: nothing published" "$output" "handoff_heads=[]"

output="$(run_launch_case head_sync_publish_head_unavailable)"
check_contains "GitHub head unavailable at publish: Ready ran" "$output" "ready_checked_head=$(field "$output" sha_old)"
check_contains "GitHub head unavailable at publish: fails closed" "$output" "rc=1"
check_contains "GitHub head unavailable at publish: typed ready-label" "$output" "\"stage\":\"ready-label\""
check_contains "GitHub head unavailable at publish: no checkout fallback" "$output" "handoff_heads=[]"

# HOK-3370: unpushed local work is published through the stage-head seam,
# never refused (HOK-3361 touches #1/#3). The seam (stubbed here) publishes
# the local head; the sync then holds for the PR view via the HOK-3171 lag
# path. Nothing is handed to tend at a stale head and no attention is raised.
output="$(run_launch_case head_sync_unpushed_commits)"
sha_local="$(field "$output" sha_local)"
check_contains "unpushed commits: published, held as pending (rc 4)" "$output" "rc=4"
check_contains "unpushed commits: detail names the seam publication" "$output" "published unpushed local head"
check_contains "unpushed commits: pending typed as pr-head-lag" "$output" "\"pendingReason\":\"pr-head-lag\""
check_contains "unpushed commits: local work kept" "$output" "worktree_head_after=$sha_local"
check_contains "unpushed commits: Ready not run yet" "$output" "ready_checked_head=none"
check_contains "unpushed commits: nothing handed to tend" "$output" "handoff_heads=[]"
check_contains "unpushed commits: no operator attention" "$output" "needs_attention=absent"

# HOK-3370 (deletes the HOK-3112 head-moved special case): a PR head that
# moved while Ready ran but holds the same change (tend rebase — the
# freshness primitive, stubbed fresh here) proceeds at the live head: the
# handoff is published at GitHub's head, never the stale checkout's.
output="$(run_launch_case head_sync_head_moved_during_ready)"
sha_new="$(field "$output" sha_new)"
check_contains "head moved during Ready: Ready checked the synced head" "$output" "ready_checked_head=$sha_new"
check_contains "head moved during Ready: same change proceeds (rc 0)" "$output" "rc=0"
check_contains "head moved during Ready: handoff checked at the live head" "$output" "ready-tend-handoff-checked:newer999"
check_contains "head moved during Ready: handoff published at the live head" "$output" "ready-tend-handoff-publish:newer999"
check_not_contains "head moved during Ready: retired head-changed pending never reappears" "$output" "\"pendingReason\":\"head-changed\""
check_not_contains "head moved during Ready: no needs-user failure" "$output" "|ready|failed|"

# HOK-3370: the same move with a *different* change identity (a code-changing
# commit landed) fails typed through ownership-changed; the HOK-3371
# disposition owns the retry. Never a silent publish of unreviewed work.
output="$(run_launch_case head_sync_head_moved_identity_differs)"
check_contains "head moved, identity differs: fails closed (rc 1)" "$output" "rc=1"
check_contains "head moved, identity differs: typed ownership-changed" "$output" "\"stage\":\"ownership-changed\""
check_contains "head moved, identity differs: detail names the identity divergence" "$output" "hold different changes"
check_contains "head moved, identity differs: nothing published" "$output" "handoff_heads=[]"

# The caller's lag branch runs under set -u; it once read the sync helper's
# private `local_head` and killed the monitor on the first lagging PR.
if ! output="$(run_launch_case head_sync_github_lag)"; then
  printf 'head_sync_github_lag fixture failed:\n%s\n' "$output" >&2
  exit 1
fi
sha_local="$(field "$output" sha_local)"
check_contains "GitHub head lag: Ready deferred as pending" "$output" "rc=4"
check_contains "GitHub head lag: typed pending reason" "$output" "\"pendingReason\":\"pr-head-lag\""
check_not_contains "GitHub head lag: no unbound variable" "$output" "unbound variable"
check_contains "GitHub head lag: pushed fix kept" "$output" "worktree_head_after=$sha_local"
check_contains "GitHub head lag: lag retry keyed on pushed head" "$output" "lag_retry_head=$sha_local"
check_contains "GitHub head lag: Ready not run" "$output" "ready_checked_head=none"
check_contains "GitHub head lag: nothing published" "$output" "handoff_heads=[]"

output="$(run_launch_case clean_after_unknown)"
check_contains "clean after unknown returns success" "$output" "rc=0"
check_contains "clean after unknown clears attention" "$output" "needs_attention=absent"
check_contains "clean after unknown clears transient marker" "$output" "transient_attention=absent"

output="$(run_launch_case clean_with_stderr)"
check_contains "success stderr is not treated as error" "$output" "error_count=0"
check_not_contains "success path does not log ready stderr" "$output" "[ready stderr] ⚠️  MERGE CONFLICT: PR #304 has conflicts with main"

output="$(run_launch_case fail_with_stderr)"
check_contains "failure stderr is logged as error" "$output" "error_payload=  [ready stderr] TypeError: ready crashed"
check_not_contains "failure stderr does not leak to terminal" "$output" $'\nTypeError: ready crashed\n'

# HOK-3371: the failed-ready-recheck budget assertions retired with the
# bucket (see the note above the retired run_recheck_case runner).

output="$(run_launch_case pass_clears_recheck)"
check_contains "ready pass returns success" "$output" "rc=0"
check_contains "ready pass writes completed stage result" "$output" "|ready|completed|"
check_contains "ready pass clears recheck budget files" "$output" "recheck_files=absent,absent,absent,absent"

output="$(run_launch_case route_stamp_failure)"
check_contains "route stamp failure blocks ready" "$output" "rc=1"
check_contains "route stamp failure writes failed stage result" "$output" "|ready|failed|"
# HOK-3360: the launcher records the transitionFailure evidence and returns;
# the next tick's ready_failure_classify_and_act classifies it (a transition
# code-failure pages via the operator-decision basis). The launcher itself
# raises no attention.
check_contains "route stamp failure raises no attention in the launcher" "$output" "needs_attention=absent"
check_contains "route stamp failure records typed stage" "$output" "\"stage\":\"route-stamp\""

echo "=== Watchdog Launch Helper ==="

output="$(run_watchdog_launch_case success)"
check_contains "watchdog launch succeeds" "$output" '"status":"launched"'
check_contains "watchdog launch writes running stage" "$output" "|ready|running|"
check_contains "watchdog launch invokes agent" "$output" "launch_calls=1"
check_contains "watchdog launch reuses prompt summary" "$output" "prompt_summary=Alembic Check (FAILURE)"

output="$(run_watchdog_launch_case max_attempts)"
check_contains "watchdog max attempts skips launch" "$output" '"status":"skipped-max-attempts"'
check_contains "watchdog max attempts does not relaunch agent" "$output" "launch_calls=0"
check_contains "watchdog max attempts does not rewrite stage" "$output" "stage_calls="

output="$(run_watchdog_launch_case inflight_same_head)"
check_contains "watchdog inflight skips launch" "$output" '"status":"skipped-in-flight"'
check_contains "watchdog inflight does not relaunch agent" "$output" "launch_calls=0"
check_contains "watchdog inflight does not rewrite stage" "$output" "stage_calls="

# HOK-3051 regression: non-empty remote head equal to local current_head must
# proceed to remediation instead of tripping nounset on the unset ready_head_sha.
output="$(run_watchdog_launch_case remote_head_matches)"
check_contains "watchdog remote head match launches" "$output" '"status":"launched"'
check_contains "watchdog remote head match writes running stage" "$output" "|ready|running|"
check_contains "watchdog remote head match invokes agent" "$output" "launch_calls=1"
check_contains "watchdog remote head match returns success" "$output" "rc=0"

# HOK-3051 acceptance: non-empty remote head differing from current_head reports
# head-changed without launching agents; only the pending re-check key follows the remote head.
output="$(run_watchdog_launch_case remote_head_changed)"
check_contains "watchdog remote head change returns head-changed" "$output" "rc=4"
check_contains "watchdog remote head change does not launch agent" "$output" "launch_calls=0"
check_contains "watchdog remote head change writes running stage" "$output" "|ready|running|"
check_contains "watchdog remote head change records remote sha" "$output" '"readyHeadSha":"def456"'
check_contains "watchdog remote head change records pending reason" "$output" '"pendingReason":"head-changed"'
check_not_contains "watchdog remote head change preserves remediation input key" "$output" "remediation_head_after=cleared"
check_contains "watchdog remote head change resets pending recheck bucket" "$output" "pending_head_after=cleared"

# HOK-3051: remote head unavailable (gh fails) must preserve pre-fix behavior.
output="$(run_watchdog_launch_case remote_head_unavailable)"
check_contains "watchdog remote head unavailable launches" "$output" '"status":"launched"'
check_contains "watchdog remote head unavailable invokes agent" "$output" "launch_calls=1"
check_contains "watchdog remote head unavailable returns success" "$output" "rc=0"

echo "=== Sequential Failing Launch Scenario ==="

output="$(run_launch_case sequential_failing_launch_1)"
check_contains "sequential attempt 1 returns failure" "$output" "rc=1"
check_contains "sequential attempt 1 records attempt 1" "$output" "\"remediationAttempts\":1"
check_contains "sequential attempt 1 invokes agent once" "$output" "launch_calls=1"

output="$(run_launch_case sequential_failing_launch_2)"
check_contains "sequential attempt 2 returns failure" "$output" "rc=1"
check_contains "sequential attempt 2 records attempt 2" "$output" "\"remediationAttempts\":2"
check_contains "sequential attempt 2 invokes agent once" "$output" "launch_calls=1"

output="$(run_launch_case sequential_failing_launch_3)"
check_contains "sequential attempt 3 returns failure" "$output" "rc=1"
check_contains "sequential attempt 3 records attempt 3" "$output" "\"remediationAttempts\":3"
check_contains "sequential attempt 3 invokes agent once" "$output" "launch_calls=1"

echo "=== Native Route Scenario ==="

output="$(run_launch_case native_route_coder_model)"
check_contains "native route uses coder model" "$output" "launch_calls=1"
check_contains "native route passes model to launch" "$output" "rc=5"
check_contains "native route records attempt 1" "$output" "\"remediationAttempts\":1"

echo "=== No Model Scenario ==="

output="$(run_launch_case no_model_available)"
check_contains "no model scenario fails" "$output" "rc=1"
check_contains "no model scenario records attempt 1" "$output" "\"remediationAttempts\":1"
check_contains "no model scenario does not invoke agent" "$output" "launch_calls=0"
check_contains "no model scenario writes clear reason" "$output" "No model configured for ready remediation"

echo "=== Launch Phase Propagation ==="

output="$(run_launch_case remediation_launch)"
check_contains "remediation passes explicit phase" "$output" "phase_used=coding"

echo "=== Native Remediation Launch, unmocked (HOK-3272) ==="

# Replay of HOK-3241_c: a native-openrouter challenger with a real merge
# conflict. Before HOK-3272 the conflict prompt filename normalized to an empty
# phase, the native preflight refused (reason=unsupported-native-stage), the
# reason was lost on stderr, and the arm parked at needs-user untried.
output="$(run_launch_case native_remediation_conflict)"
check_contains "native conflict: remediation launched" "$output" "rc=3"
check_contains "native conflict: launcher dispatched to the pane" "$output" "native_dispatched=yes"
check_contains "native conflict: preflight certifies the coding phase" "$output" "native_probe_phases=coding "
check_contains "native conflict: native launcher runs phase coding" "$output" "native_launcher_argv=phase=coding "
check_contains "native conflict: runs on the arm's own model" "$output" "model=gemini-3.8-flash "
check_contains "native conflict: invokes the native coding launcher" "$output" "tools/launch-native-coding.ts"
check_contains "native conflict: passes --prompt-file" "$output" "arg=--prompt-file arg=/tmp/ready-phase-test-native_remediation_conflict-HOK-3241_c-conflict-prompt.txt "
check_contains "native conflict: launcher receives the conflict prompt" "$output" "native_prompt_seen=RESOLVE CONFLICT on PR #304 against main: shared/lib/merge-labels.ts"
check_contains "native conflict: no needs-user written" "$output" "needs_attention=absent"
check_contains "native conflict: in-flight marker recorded" "$output" "conflict_marker=present"
check_contains "native conflict: marker carries head, base, launchHead, PR and nullable attempt" "$output" '"detail":{"head":"abc123","base":"main","launchHead":"abc123","prNumber":304,"attemptRef":null}'
check_contains "native conflict: marker is condition-keyed" "$output" '"expiresOn":["head","remote","operator-event"]'
check_contains "native conflict: launch charges exactly one attempt" "$output" "conflict_retry_count=1"$'\n'
check_contains "native conflict: attempt keyed on (head, base)" "$output" "conflict_retry_key=abc123 main456 "
check_contains "native conflict: no legacy conflict files" "$output" "legacy_conflict_files="$'\n'
check_not_contains "native conflict: no launch failure logged" "$output" "Failed to launch conflict-resolution agent"

output="$(run_launch_case native_remediation_ci)"
check_contains "native CI fix: remediation launched" "$output" "rc=5"
check_contains "native CI fix: preflight certifies the coding phase" "$output" "native_probe_phases=coding "
check_contains "native CI fix: native launcher runs phase coding" "$output" "native_launcher_argv=phase=coding "
check_contains "native CI fix: passes --prompt-file" "$output" "arg=--prompt-file arg=/tmp/ready-phase-test-native_remediation_ci-HOK-3241_c-ready-remediation-prompt.txt "
check_contains "native CI fix: launcher receives the CI-fix prompt" "$output" "native_prompt_seen=FIX CI: ci-status: 1 CI check(s) failing (Shell and Unit Tests) on PR #304"
check_contains "native CI fix: launch charges one attempt" "$output" "remediation_retry_count=1"
check_contains "native CI fix: no needs-user written" "$output" "needs_attention=absent"

# A deterministic refusal (uncertified model) never started an agent: it is a
# harness fault, escalated with its reason, and never charged to the arm.
output="$(run_launch_case native_remediation_ci_refused)"
check_contains "refused CI fix: returns failure" "$output" "rc=1"
check_contains "refused CI fix: nothing dispatched to the pane" "$output" "native_dispatched=no"
check_contains "refused CI fix: remediation budget untouched" "$output" "remediation_retry_count="$'\n'"remediation_retry_exhausted=absent"
# HOK-3360: the launcher records the refusal in the failed stage result and
# returns; the next tick's failure policy classifies it. No attention is raised
# here, so the refusal reason and typed code are surfaced in the stage result.
check_contains "refused CI fix: stage result names the refusal" "$output" "not an attempt): Error: native launch preflight failed: route=HOK-3241_c stage=coding"
check_contains "refused CI fix: stage result carries the typed code" "$output" "code=uncertified surface=certification"
check_contains "refused CI fix: status log records the reason" "$output" "reason=gemini-3.8-flash has no current coding certificate"
check_contains "refused CI fix: typed launch-refusal line for the observer" "$output" "[launch-refusal] issue=HOK-3241_c phase=coding model=gemini-3.8-flash provider=native-openrouter reason=uncertified"
check_contains "refused CI fix: stage result says not an attempt" "$output" "refused before an agent started (not an attempt)"
check_contains "refused CI fix: stage result records the policy decision" "$output" '"launchRefusal":{"class":'
check_not_contains "refused CI fix: no generic launch failure" "$output" "Could not launch remediation agent"

output="$(run_launch_case native_remediation_conflict_refused)"
check_contains "refused conflict: returns failure" "$output" "rc=1"
check_contains "refused conflict: nothing dispatched to the pane" "$output" "native_dispatched=no"
# HOK-3360: launch_remediation_agent no longer pages on a refusal; it logs the
# typed reason (not an attempt) and the caller returns without charging the
# conflict budget. The refusal is surfaced through the error log, not attention.
check_contains "refused conflict: logs the reason" "$output" "Merge-conflict remediation launch refused for PR #304 (not an attempt)"
check_contains "refused conflict: writes no in-flight marker" "$output" "conflict_marker=absent"
check_contains "refused conflict: does not consume the single attempt" "$output" "conflict_retry_count="$'\n'
check_contains "refused conflict: never terminalizes the bucket" "$output" "conflict_retry_exhausted=absent"
check_not_contains "refused conflict: no generic launch failure" "$output" "Automatic merge-conflict resolution could not be launched"

echo "=== Conflict Remediation Budget Charged Only on Launch (HOK-3273) ==="

# Replay of the HOK-3241 primary arm: the resolver pushed a clean fix, then the
# first Ready at the new head deferred on the pending cross-PR revert guard.
# Before HOK-3273 that deferral had spent the one-shot budget and the next pass
# wrote "Conflict remediation exhausted" over a MERGEABLE PR for 19 hours.
output="$(run_launch_case replay_primary_guard_deferral)"
check_contains "HOK-3241 replay: first Ready defers on the guard, second passes" "$output" "rc_by_pass=pass1:4 pass2:0 "
check_contains "HOK-3241 replay: the deferral charges nothing" "$output" "budget_by_pass=pass1:1 pass2:1 "
check_contains "HOK-3241 replay: no resolver relaunched" "$output" "launch_calls=0"
check_contains "HOK-3241 replay: nothing written as exhausted" "$output" "conflict_retry_exhausted=absent"
check_not_contains "HOK-3241 replay: no exhaustion message" "$output" "Conflict remediation exhausted"
check_contains "HOK-3241 replay: reconciler expired the marker on the resolver push" "$output" "conflict_marker=absent"
check_contains "HOK-3241 replay: Ready pass recorded" "$output" "|ready|completed|"
check_contains "HOK-3241 replay: no needs-user written" "$output" "needs_attention=absent"
check_contains "HOK-3241 replay: no legacy conflict files" "$output" "legacy_conflict_files="$'\n'

# Replay of HOK-3241_c: a fresh (head, base) where Ready deferred on the guard.
# The deferral leaves the budget at 0; the next pass launches the resolver and
# charges exactly one attempt.
output="$(run_launch_case native_remediation_conflict_guard_deferral)"
check_contains "HOK-3241_c replay: defer, then launch the resolver" "$output" "rc_by_pass=pass1:4 pass2:3 "
check_contains "HOK-3241_c replay: the deferral leaves the budget at 0" "$output" "budget_by_pass=pass1:0 pass2:1 "
check_contains "HOK-3241_c replay: resolver dispatched to the pane" "$output" "native_dispatched=yes"
check_contains "HOK-3241_c replay: in-flight marker written after the launch" "$output" "conflict_marker=present"
check_contains "HOK-3241_c replay: nothing written as exhausted" "$output" "conflict_retry_exhausted=absent"

echo "=== Post-PR Reconciliation Capsule (HOK-2936) ==="

run_recon_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/recon-$test_case"
  rm -rf "$case_dir"
  mkdir -p "$case_dir"

  CASE_DIR="$case_dir" LAUNCH_FUNC_FILE="$LAUNCH_FUNC_FILE" COMMON_SCRIPT="$COMMON_SCRIPT" \
    REAL_REPO_DIR="$REPO_DIR" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$LAUNCH_FUNC_FILE"

    # HOK-3360: the monitor logger is not sourced here; stub it so helpers that
    # surface a typed reason through log_warn (e.g. reconciliation_project_prompt)
    # write to stderr for the test to capture, matching the real emission path.
    log() { :; }
    log_error() { printf "%s\n" "$*" >&2; }
    log_warn() { printf "%s\n" "$*" >&2; }

    TOOLS_DIR="$REAL_REPO_DIR/tools"
    STATE_DIR="$CASE_DIR/feature"
    WT_DIR="$CASE_DIR/worktree"
    mkdir -p "$STATE_DIR" "$WT_DIR"

    case "$TEST_CASE" in
      flag_default_off)
        echo "default_enabled=$(post_pr_reconciliation_enabled "$WT_DIR")"
        printf "%s\n" "{\"ready\":{\"postPrReconciliation\":{\"enabled\":true}}}" > "$WT_DIR/.wavemill-config.json"
        HOME="$CASE_DIR" echo "repo_enabled=$(post_pr_reconciliation_enabled "$WT_DIR")"
        ;;
      input_key_reset)
        key_one=$(stage_failure_retry_key HOK-1 "$STATE_DIR" ready ready-remediation "[\"lint\",\"unit\"]" | jq -r .head)
        key_same=$(stage_failure_retry_key HOK-1 "$STATE_DIR" ready ready-remediation "[\"unit\",\"lint\",\"lint\"]" | jq -r .head)
        key_changed=$(stage_failure_retry_key HOK-1 "$STATE_DIR" ready ready-remediation "[\"lint\"]" | jq -r .head)
        bounded_retry_increment "$STATE_DIR" "ready-remediation" "$key_one" >/dev/null
        bounded_retry_reset_if_new_key "$STATE_DIR" "ready-remediation" "$key_same" ""
        echo "same_count=$(bounded_retry_count "$STATE_DIR" "ready-remediation")"
        bounded_retry_reset_if_new_key "$STATE_DIR" "ready-remediation" "$key_changed" ""
        echo "changed_count=$(bounded_retry_count "$STATE_DIR" "ready-remediation")"
        ;;
      capsule_gate)
        git -C "$CASE_DIR" init -q
        git -C "$CASE_DIR" -c user.email=t@t -c user.name=t commit -q --allow-empty -m fixture
        printf "%s\n" "{not json" > "$STATE_DIR/.reconciliation-context.json"
        # HOK-3360: reconciliation_project_prompt refuses (rc=1) and surfaces the
        # typed reason through log_warn (stderr), never a .needs-attention page.
        rc=0
        reconciliation_project_prompt "$STATE_DIR" 304 "$CASE_DIR/prompt.txt" 2>"$CASE_DIR/malformed.err" || rc=$?
        echo "malformed_rc=$rc"
        echo "malformed_reason=$(tr "\n" " " < "$CASE_DIR/malformed.err" 2>/dev/null)"
        echo "malformed_attention=$(cat "$STATE_DIR/.needs-attention" 2>/dev/null | tr "\n" " ")"
        rm -f "$STATE_DIR/.reconciliation-context.json" "$STATE_DIR/.needs-attention"
        rc=0
        reconciliation_project_prompt "$STATE_DIR" 304 "$CASE_DIR/prompt.txt" 2>"$CASE_DIR/missing.err" || rc=$?
        echo "missing_rc=$rc"
        echo "missing_reason=$(tr "\n" " " < "$CASE_DIR/missing.err" 2>/dev/null)"
        echo "missing_attention=$(cat "$STATE_DIR/.needs-attention" 2>/dev/null | tr "\n" " ")"
        ;;
      capsule_project)
        node "$TOOLS_DIR/reconciliation-capsule.ts" build \
          --feature-dir "$STATE_DIR" --task-id HOK-2936 --title "Recon test" \
          --slug recon-test --branch task/recon --base-branch main --pr 304 \
          --review-head aaa111aaa111aaa111aaa111aaa111aaa111aaa1 --review-verdict ready >/dev/null
        node "$TOOLS_DIR/reconciliation-capsule.ts" update-incident \
          --feature-dir "$STATE_DIR" --classification merge_conflict \
          --head aaa111aaa111aaa111aaa111aaa111aaa111aaa1 --detail "conflict test" >/dev/null
        rc=0
        reconciliation_project_prompt "$STATE_DIR" 304 "$CASE_DIR/prompt.txt" || rc=$?
        echo "project_rc=$rc"
        foundation_line=$(grep -n "Task foundation" "$CASE_DIR/prompt.txt" | head -1 | cut -d: -f1)
        incident_line=$(grep -n "Current incident" "$CASE_DIR/prompt.txt" | head -1 | cut -d: -f1)
        if [[ -n "$foundation_line" && -n "$incident_line" ]] && (( foundation_line < incident_line )); then
          echo "projection_order=foundation-first"
        else
          echo "projection_order=wrong"
        fi
        ;;
      review_invalidation)
        git -C "$WT_DIR" init -q
        git -C "$WT_DIR" -c user.email=t@t -c user.name=t commit -q --allow-empty -m one
        old_head=$(git -C "$WT_DIR" rev-parse HEAD)
        cat > "$STATE_DIR/.review-result.json" <<EOF
{"stage":"review","status":"completed","artifacts":{"type":"review","prNumber":304,"exitCode":0,"verdict":"ready","iterations":1,"blockerCount":0}}
EOF
        printf "%s\n" "{\"review\":{\"reviewHeadSha\":\"$old_head\"},\"attempts\":[]}" > "$STATE_DIR/.reconciliation-context.json"
        rc=0; reconciliation_review_invalidated_by_commit "$STATE_DIR" "$WT_DIR" || rc=$?
        echo "no_attempts_same_head_rc=$rc"
        git -C "$WT_DIR" -c user.email=t@t -c user.name=t commit -q --allow-empty -m two
        new_head=$(git -C "$WT_DIR" rev-parse HEAD)
        rc=0; reconciliation_review_invalidated_by_commit "$STATE_DIR" "$WT_DIR" || rc=$?
        echo "no_attempts_new_head_rc=$rc"
        printf "%s\n" "{\"review\":{\"reviewHeadSha\":\"$old_head\"},\"attempts\":[{\"attemptNumber\":1}]}" > "$STATE_DIR/.reconciliation-context.json"
        rc=0; reconciliation_review_invalidated_by_commit "$STATE_DIR" "$WT_DIR" || rc=$?
        echo "attempt_new_head_rc=$rc"
        reconciliation_mark_review_stale "$STATE_DIR" 304 "$old_head" "$new_head" || true
        echo "stale_status=$(jq -r .status "$STATE_DIR/.review-result.json")"
        rc=0; review_gate_passes "$STATE_DIR" || rc=$?
        echo "gate_after_stale_rc=$rc"
        ;;
    esac
  '
}

output="$(run_recon_case flag_default_off)"
check_contains "reconciliation flag defaults off" "$output" "default_enabled=false"
check_contains "reconciliation flag honors repo config" "$output" "repo_enabled=true"

output="$(run_recon_case input_key_reset)"
check_contains "same failing checks keep the retry budget" "$output" "same_count=1"
check_contains "changed failing checks start a new retry allowance" "$output" "changed_count=0"

output="$(run_recon_case capsule_gate)"
check_contains "malformed capsule refuses projection" "$output" "malformed_rc=1"
check_contains "malformed capsule surfaces typed reason" "$output" "malformed_reason=reconciliation capsule invalid (capsule_malformed)"
check_contains "malformed capsule raises no attention" "$output" "malformed_attention="$'\n'
check_contains "missing capsule refuses projection" "$output" "missing_rc=1"
check_contains "missing capsule surfaces typed reason" "$output" "missing_reason=reconciliation capsule invalid (capsule_missing)"

output="$(run_recon_case capsule_project)"
check_contains "valid capsule projects a prompt" "$output" "project_rc=0"
check_contains "projection puts foundation before incident" "$output" "projection_order=foundation-first"

output="$(run_recon_case review_invalidation)"
check_contains "no attempts and same head keeps review valid" "$output" "no_attempts_same_head_rc=1"
check_contains "head advance without attempts keeps review valid" "$output" "no_attempts_new_head_rc=1"
check_contains "reconciliation commit invalidates review" "$output" "attempt_new_head_rc=0"
check_contains "stale review is recorded" "$output" "stale_status=stale"
check_contains "ready gate refuses stale review" "$output" "gate_after_stale_rc=1"

echo "=== Challenge Pending Orchestration Handler (HOK-2963) ==="

run_challenge_pending_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/challenge-pending-$test_case"
  rm -rf "$case_dir"
  mkdir -p "$case_dir"

  CASE_DIR="$case_dir" LAUNCH_FUNC_FILE="$LAUNCH_FUNC_FILE" COMMON_SCRIPT="$COMMON_SCRIPT" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$LAUNCH_FUNC_FILE"

    STATE_DIR="$CASE_DIR/feature/ready"
    mkdir -p "$STATE_DIR"

    EVAL_CALLS=0
    COMPARISON_CALLS=0
    ATTENTION_CALLS=0
    FP_FILE="$CASE_DIR/fingerprint"
    printf "%s\n" "fp-initial" > "$FP_FILE"

    get_task_meta() {
      local field="$2"
      if [[ "$field" == "challengePairId" ]]; then
        case "$TEST_CASE" in
          no_pair) printf "\n" ;;
          *) printf "%s\n" "HOK-1300" ;;
        esac
        return 0
      fi
      printf "\n"
    }
    read_state_value() {
      local filter="${*: -1}"
      if [[ "$filter" == *"comparisonState"* ]]; then
        case "$TEST_CASE" in
          manual_state) printf "%s\n" "manual_comparison_needed" ;;
          invalid_state) printf "%s\n" "invalid_challenge" ;;
          terminal_after_tick)
            if (( EVAL_CALLS > 0 )); then
              printf "%s\n" "manual_comparison_needed"
            else
              printf "\n"
            fi
            ;;
          *) printf "\n" ;;
        esac
        return 0
      fi
      if [[ "$filter" == *"challengeCompared"* ]]; then
        case "$TEST_CASE" in
          already_compared) printf "%s\n" "true" ;;
          *) printf "%s\n" "false" ;;
        esac
        return 0
      fi
      printf "\n"
    }
    challenge_orchestration_fingerprint() { cat "$FP_FILE"; }
    maybe_run_challenge_eval() {
      EVAL_CALLS=$((EVAL_CALLS + 1))
      case "$TEST_CASE" in
        progress|terminal_after_tick) printf "%s\n" "fp-progress" > "$FP_FILE" ;;
      esac
    }
    maybe_run_challenge_comparison() { COMPARISON_CALLS=$((COMPARISON_CALLS + 1)); }
    escalate_operator_attention() {
      ATTENTION_CALLS=$((ATTENTION_CALLS + 1))
      printf "%s\n" "$4" > "$1/.needs-attention"
      return 0
    }
    log() { :; }
    log_warn() { :; }

    case "$TEST_CASE" in
      settled_marker|no_progress|already_compared)
        printf "%s\n" "2" > "$STATE_DIR/.retry-pending-ready-recheck-count"
        : > "$STATE_DIR/.retry-pending-ready-recheck-exhausted"
        printf "%s\n" "stale attention" > "$STATE_DIR/.needs-attention"
        ;;
      progress)
        printf "%s\n" "3" > "$STATE_DIR/.retry-pending-ready-recheck-count"
        : > "$STATE_DIR/.retry-pending-ready-recheck-exhausted"
        printf "%s\n" "stale attention" > "$STATE_DIR/.needs-attention"
        ;;
    esac
    [[ "$TEST_CASE" == "settled_marker" ]] && : > "$STATE_DIR/.challenge-comparison-settled"

    rc=0
    handle_challenge_pending_ready "HOK-1300" "304" "task/fix-failing-ci-tests" "fix-failing-ci-tests" "$STATE_DIR" || rc=$?

    marker="absent"
    [[ -f "$STATE_DIR/.challenge-comparison-settled" ]] && marker="present"
    attention="absent"
    [[ -f "$STATE_DIR/.needs-attention" ]] && attention="present"
    exhausted="absent"
    [[ -f "$STATE_DIR/.retry-pending-ready-recheck-exhausted" ]] && exhausted="present"
    recheck_count="$(cat "$STATE_DIR/.retry-pending-ready-recheck-count" 2>/dev/null || echo "")"
    printf "rc=%s eval_calls=%s comparison_calls=%s marker=%s attention=%s exhausted=%s recheck_count=%s attention_writes=%s\n" \
      "$rc" "$EVAL_CALLS" "$COMPARISON_CALLS" "$marker" "$attention" "$exhausted" "$recheck_count" "$ATTENTION_CALLS"
  ' 2>&1
}

# A settled comparison is one-shot structured progress: consume the marker,
# clear the generic budget markers, and request an immediate Ready re-run.
output="$(run_challenge_pending_case settled_marker)"
check_contains "settled marker requests ready re-run" "$output" "rc=2"
check_contains "settled marker is consumed" "$output" "marker=absent"
check_contains "settled marker clears stale attention" "$output" "attention=absent"
check_contains "settled marker clears exhaustion sentinel" "$output" "exhausted=absent"
check_contains "settled marker clears generic recheck budget" "$output" "recheck_count="
check_contains "settled marker skips orchestration this tick" "$output" "eval_calls=0"

# Terminal manual states surface operator attention instead of looping.
output="$(run_challenge_pending_case manual_state)"
check_contains "manual comparison state reports terminal" "$output" "rc=1"
check_contains "manual comparison state skips orchestration" "$output" "eval_calls=0 comparison_calls=0"

output="$(run_challenge_pending_case invalid_state)"
check_contains "invalid challenge state reports terminal" "$output" "rc=1"

# An already-compared pair with a typed pending verdict has no launchable
# work and re-running Ready cannot change the stale record: surface explicit
# operator attention instead of looping (rc=1).
output="$(run_challenge_pending_case already_compared)"
check_contains "already compared surfaces operator attention" "$output" "rc=1"
check_contains "already compared launches nothing" "$output" "eval_calls=0 comparison_calls=0"
check_contains "already compared keeps generic budget intact" "$output" "recheck_count=2"
check_contains "already compared writes an attention explanation" "$output" "attention=present"
check_contains "already compared names the stale-record cause" "$output" "attention_writes=1"

# Structured same-head progress clears stale attention and exhaustion.
output="$(run_challenge_pending_case progress)"
check_contains "progress keeps orchestrating" "$output" "rc=0"
check_contains "progress runs eval orchestration once" "$output" "eval_calls=1 comparison_calls=1"
check_contains "progress clears stale attention" "$output" "attention=absent"
check_contains "progress clears exhaustion sentinel" "$output" "exhausted=absent"
check_contains "progress clears generic recheck budget" "$output" "recheck_count="

# Mere polling (no state change) must not clear operator markers.
output="$(run_challenge_pending_case no_progress)"
check_contains "quiet tick stays active" "$output" "rc=0"
check_contains "quiet tick keeps attention" "$output" "attention=present"
check_contains "quiet tick keeps exhaustion sentinel" "$output" "exhausted=present"
check_contains "quiet tick keeps generic budget" "$output" "recheck_count=2"

# A terminal state reached inside the tick surfaces immediately.
output="$(run_challenge_pending_case terminal_after_tick)"
check_contains "terminal reached in tick reports terminal" "$output" "rc=1"
check_contains "terminal reached in tick still orchestrated" "$output" "eval_calls=1"

# Missing pair identity is not orchestration work.
output="$(run_challenge_pending_case no_pair)"
check_contains "missing pair id falls back to generic path" "$output" "rc=3"

echo "=== #1328/#1329 Deadlock Fixture (HOK-2963) ==="

# End-to-end regression for the HOK-2934 incident: two reviewed, green,
# mergeable challenge arms; the primary has a current-head eval, the
# challenger has none. Driving the REAL orchestration handler with the REAL
# eval/comparison launchers must launch exactly one challenger eval before
# Ready ever completes, deduplicate while the job runs, then launch exactly
# one comparison once both evals exist.
run_deadlock_fixture() {
  local case_dir="$TEST_TMP/deadlock-fixture"
  rm -rf "$case_dir"
  mkdir -p "$case_dir"

  local func_file="$case_dir/functions.sh"
  cat "$REPO_DIR/shared/lib/transient-marker.sh" > "$func_file"
  for fn in \
    sanitize_job_token \
    challenge_job_dir \
    build_eval_job_id \
    build_comparison_job_id \
    read_job_state_value \
    launch_tracked_job \
    challenge_eval_current_head_state \
    post_merge_eval_timeout_seconds \
    maybe_run_challenge_eval \
    challenge_comparison_check_only_evidence \
    maybe_run_challenge_comparison \
    challenge_orchestration_fingerprint \
    handle_challenge_pending_ready
  do
    extract_function "$MONITOR_SCRIPT_FILE" "$fn" >> "$func_file"
    printf '\n' >> "$func_file"
  done
  awk '/^mark_challenge_eval_running\(\) \{/,/^\}/' "$MONITOR_SCRIPT_FILE" >> "$func_file"
  printf '\n' >> "$func_file"
  awk '/^mark_challenge_comparison_running\(\) \{/,/^\}/' "$MONITOR_SCRIPT_FILE" >> "$func_file"

  CASE_DIR="$case_dir" FUNC_FILE="$func_file" COMMON_SCRIPT="$COMMON_SCRIPT" bash -lc '
    set -euo pipefail
    source "$COMMON_SCRIPT"
    source "$FUNC_FILE"

    SESSION="deadlock-fixture-test"
    STATE_FILE="$CASE_DIR/state.json"
    REPO_DIR="$CASE_DIR/repo"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    TOOLS_DIR="$CASE_DIR/tools"
    REVIEW_GATE_CLI_PATH="${COMMON_SCRIPT%/shared/lib/wavemill-common.sh}/tools/review-gate-remediation-cli.ts"
    AGENT_CMD="codex"
    EVAL_LAUNCH_FILE="$CASE_DIR/eval-launches"
    COMPARISON_LAUNCH_FILE="$CASE_DIR/comparison-launches"
    : > "$EVAL_LAUNCH_FILE"
    : > "$COMPARISON_LAUNCH_FILE"
    mkdir -p "$REPO_DIR" "$WORKTREE_ROOT/hok-1329/features/hok-1329" "$TOOLS_DIR"
    STATE_DIR="$WORKTREE_ROOT/hok-1329/features/hok-1329"

    log() { :; }
    log_warn() { :; }
    get_linear_issue_id() { printf "%s\n" "$1"; }
    wavemill_load_config() { printf "%s\n" "{}"; }
    read_state_value() {
      local default="${1:-}"
      shift || true
      local expr="${*: -1}"
      local jq_args=()
      if (( $# > 1 )); then
        jq_args=("${@:1:$#-1}")
      fi
      local result=""
      if result=$(jq -r "${jq_args[@]}" "$expr" "$STATE_FILE" 2>/dev/null); then
        :
      else
        result=""
      fi
      if [[ -z "$result" || "$result" == "null" ]]; then
        printf "%s\n" "$default"
      else
        printf "%s\n" "$result"
      fi
    }
    get_task_meta() {
      jq -r --arg issue "$1" --arg field "$2" ".tasks[\$issue][\$field] // empty" "$STATE_FILE"
    }
    wavemill_run_tool() {
      # HOK-3692: wavemill_run_tool replaces npx tsx as the single TS launcher.
      if [[ "${1:-}" == *"review-gate-remediation-cli.ts" ]]; then
        node --experimental-strip-types --no-warnings "$@"
        return $?
      fi
      if [[ "$*" == *"challenge-eval-evidence.ts"* ]]; then
        printf "%s\n" "{\"ok\":true,\"evalId\":\"eval-primary\",\"evaluatedPrHeadSha\":\"headA\"}"
        return 0
      fi
      if [[ "$*" == *"job-tracker.ts"* ]]; then
        return 0
      fi
      if [[ "$*" == *"run-eval-hook.ts"* ]]; then
        printf "launched\n" >> "$EVAL_LAUNCH_FILE"
        return 0
      fi
      if [[ "$*" == *"compare-prs.ts"* && "$*" == *"--check-only"* ]]; then
        printf "%s\n" "{\"pairId\":\"HOK-1328\",\"hasRequiredEvalRecords\":true,\"primary\":{\"evalId\":\"eval-primary\"},\"challenger\":{\"evalId\":\"eval-challenger\"}}"
        return 0
      fi
      if [[ "$*" == *"compare-prs.ts"* ]]; then
        printf "launched\n" >> "$COMPARISON_LAUNCH_FILE"
        return 0
      fi
      return 0
    }

    cat > "$STATE_FILE" <<JSON
{
  "tasks": {
    "HOK-1328": {
      "slug": "hok-1328",
      "branch": "task/hok-1328",
      "worktree": "$WORKTREE_ROOT/hok-1328",
      "pr": "1328",
      "status": "ready",
      "agent": "codex",
      "phase": "ready",
      "evalCompleted": true,
      "evalFailed": false,
      "challengeCompared": false,
      "challenge": true,
      "challengePairId": "HOK-1328",
      "challengeRole": "primary",
      "challengeModel": "model-a"
    },
    "HOK-1328_c": {
      "slug": "hok-1329",
      "branch": "task/hok-1329",
      "worktree": "$WORKTREE_ROOT/hok-1329",
      "pr": "1329",
      "status": "ready",
      "agent": "codex",
      "phase": "ready",
      "evalCompleted": false,
      "evalFailed": false,
      "challengeCompared": false,
      "challenge": true,
      "challengePairId": "HOK-1328",
      "challengeRole": "challenger",
      "challengeModel": "model-b"
    }
  },
  "jobs": {}
}
JSON

    printf "%s\n" "2" > "$STATE_DIR/.retry-pending-ready-recheck-count"
    : > "$STATE_DIR/.retry-pending-ready-recheck-exhausted"
    printf "%s\n" "stale attention" > "$STATE_DIR/.needs-attention"

    # Tick 1 (challenger arm, Ready reported challenge-eval-pending): exactly
    # one challenger eval launches; no comparison is possible yet.
    rc1=0
    handle_challenge_pending_ready "HOK-1328_c" "1329" "task/hok-1329" "hok-1329" "$STATE_DIR" || rc1=$?
    wait || true
    tick1_evals=$(grep -c launched "$EVAL_LAUNCH_FILE" || true)
    tick1_comparisons=$(grep -c launched "$COMPARISON_LAUNCH_FILE" || true)
    tick1_attention="absent"
    [[ -f "$STATE_DIR/.needs-attention" ]] && tick1_attention="present"
    tick1_exhausted="absent"
    [[ -f "$STATE_DIR/.retry-pending-ready-recheck-exhausted" ]] && tick1_exhausted="present"

    # Tick 2: the eval job is now registered as running; no duplicate launch.
    jq --arg id "eval-HOK-1328_c-challenger-1329" \
      ".jobs = {(\$id): {id: \$id, status: \"running\", pairId: \"HOK-1328\"}}" \
      "$STATE_FILE" > "$STATE_FILE.tmp"
    mv "$STATE_FILE.tmp" "$STATE_FILE"
    rc2=0
    handle_challenge_pending_ready "HOK-1328_c" "1329" "task/hok-1329" "hok-1329" "$STATE_DIR" || rc2=$?
    wait || true
    tick2_evals=$(grep -c launched "$EVAL_LAUNCH_FILE" || true)

    # Tick 3: challenger eval persisted; exactly one comparison launches.
    jq ".tasks[\"HOK-1328_c\"].evalCompleted = true
        | .tasks[\"HOK-1328_c\"] |= del(.evalRunning)
        | .jobs[\"eval-HOK-1328_c-challenger-1329\"].status = \"succeeded\"" \
      "$STATE_FILE" > "$STATE_FILE.tmp"
    mv "$STATE_FILE.tmp" "$STATE_FILE"
    rc3=0
    handle_challenge_pending_ready "HOK-1328_c" "1329" "task/hok-1329" "hok-1329" "$STATE_DIR" || rc3=$?
    wait || true
    tick3_evals=$(grep -c launched "$EVAL_LAUNCH_FILE" || true)
    tick3_comparisons=$(grep -c launched "$COMPARISON_LAUNCH_FILE" || true)
    launch_evidence=$(jq -r ".tasks[\"HOK-1328\"].comparisonLaunchEvidence // empty" "$STATE_FILE")

    # Tick 4: the comparison job is registered; duplicate ticks reuse it.
    jq --arg id "comparison-HOK-1328-1328-1329" \
      ".jobs[\$id] = {id: \$id, status: \"running\", pairId: \"HOK-1328\"}" \
      "$STATE_FILE" > "$STATE_FILE.tmp"
    mv "$STATE_FILE.tmp" "$STATE_FILE"
    rc4=0
    handle_challenge_pending_ready "HOK-1328_c" "1329" "task/hok-1329" "hok-1329" "$STATE_DIR" || rc4=$?
    wait || true
    tick4_comparisons=$(grep -c launched "$COMPARISON_LAUNCH_FILE" || true)

    # Tick 5: comparison settled - the settled marker requests a Ready re-run.
    : > "$STATE_DIR/.challenge-comparison-settled"
    rc5=0
    handle_challenge_pending_ready "HOK-1328_c" "1329" "task/hok-1329" "hok-1329" "$STATE_DIR" || rc5=$?
    marker="absent"
    [[ -f "$STATE_DIR/.challenge-comparison-settled" ]] && marker="present"

    printf "rc1=%s rc2=%s rc3=%s rc4=%s rc5=%s\n" "$rc1" "$rc2" "$rc3" "$rc4" "$rc5"
    printf "tick1_evals=%s tick1_comparisons=%s tick1_attention=%s tick1_exhausted=%s\n" \
      "$tick1_evals" "$tick1_comparisons" "$tick1_attention" "$tick1_exhausted"
    printf "tick2_evals=%s\n" "$tick2_evals"
    printf "tick3_evals=%s tick3_comparisons=%s launch_evidence=%s\n" \
      "$tick3_evals" "$tick3_comparisons" "$launch_evidence"
    printf "tick4_comparisons=%s marker_after_settle=%s\n" "$tick4_comparisons" "$marker"
  ' 2>&1
}

output="$(run_deadlock_fixture)"
check_contains "deadlock tick1 launches exactly one challenger eval" "$output" "tick1_evals=1"
check_contains "deadlock tick1 launches no comparison" "$output" "tick1_comparisons=0"
check_contains "deadlock tick1 stays active" "$output" "rc1=0 rc2=0 rc3=0 rc4=0 rc5=2"
check_contains "deadlock tick1 clears stale attention on progress" "$output" "tick1_attention=absent"
check_contains "deadlock tick1 clears pending-ready exhaustion on progress" "$output" "tick1_exhausted=absent"
check_contains "deadlock tick2 does not duplicate the running eval" "$output" "tick2_evals=1"
check_contains "deadlock tick3 launches exactly one comparison" "$output" "tick3_evals=1 tick3_comparisons=1"
check_contains "deadlock tick3 records launch evidence" "$output" "launch_evidence=eval-primary:eval-challenger"
check_contains "deadlock tick4 reuses the running comparison job" "$output" "tick4_comparisons=1"
check_contains "deadlock settled marker is consumed" "$output" "marker_after_settle=absent"

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
