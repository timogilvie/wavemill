#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"
STAGE_TEARDOWN_SCRIPT="$REPO_DIR/shared/lib/stage-teardown.sh"

extract_function() {
  local source_file="$1"
  local function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
      depth = 0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$source_file"
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cleanup_file="$tmp/operator-abort-cleanup.sh"
{
  cat "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh"
  extract_function "$MILL_SCRIPT" "set_task_phase"
  printf '\n'
  printf '%s\n' 'WAVEMILL_GIT_REMOTE_TIMEOUT_DEFAULT=15'
  printf '%s\n' 'WAVEMILL_GIT_REMOTE_TIMEOUT_MIN=1'
  printf '%s\n' 'WAVEMILL_GIT_REMOTE_TIMEOUT_MAX=600'
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_warn"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_git_remote_timeout_seconds"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_kill_process_tree"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_git_remote_with_timeout"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_cleanup_run"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_incident_record_name"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_write_preserved_branch_incident"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_outcome_is_safe"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_outcome_is_retain"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_outcome_is_failed"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_cleanup_operator_guidance"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_load_config"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_episode_config_value"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_pr_aware_cleanup_enabled"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_branch_deletion_mode"
  printf '\n'
  printf '%s\n' 'WAVEMILL_CONTROLLER_OBSERVER_ARTIFACT=".wavemill/observer-findings.jsonl"'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_path"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_dirty_line"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_worktree_dirty_status"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_migrate_controller_observer_artifact"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_discard_mill_owned_untracked"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_disposition"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_sha256"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_evidence_released"
  printf '\n'
  # HOK-3190: cleanup_aborted_challenge_arm reads state via pass_task_field;
  # provide the fallback form that falls through to the read_state_value stub.
  extract_function "$COMMON_SCRIPT" "pass_task_field"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_fetch_pr_terminal_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_record_pr_delivery_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_record_cleanup_decision"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "safe_remove_task_worktree_and_branch"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_hold_head"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_decision_mark_spent"
  printf '\n'
  printf 'source %q\n' "$REPO_DIR/shared/lib/transient-marker.sh"
  extract_function "$COMMON_SCRIPT" "monitor_task_registered"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "monitor_deregister_terminal_task"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "remove_task_state"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_task_worktree_identity"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_build_cleanup_evidence_json"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_orphan_dir_scan"
  printf '\n'
  # HOK-3454: mark_task_aborted_for_cleanup stamps terminal retention through
  # the shared jq filter helper; extract its defs too.
  extract_function "$COMMON_SCRIPT" "task_lifecycle_jq_defs"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "task_lifecycle_jq_filter"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "mark_task_aborted_for_cleanup"
  printf '\n'
  # HOK-3359: the window kill is one call into the shared teardown
  # primitive (--no-settle short-circuits before its private helpers).
  extract_function "$STAGE_TEARDOWN_SCRIPT" "stage_agent_teardown"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "cleanup_aborted_challenge_arm"
  printf '\n'
  # HOK-3451: cleanup_aborted_challenge_arm now delegates pending-arm checks
  # to challenge-arms.sh helpers; source the whole module so the extracted
  # function has its primitives available.
  printf 'source %q\n' "$REPO_DIR/shared/lib/challenge-arms.sh"
} > "$cleanup_file"

run_operator_abort_case() {
  local test_case="$1"
  local pr="${2:-}"
  local case_dir="$tmp/$test_case"
  mkdir -p "$case_dir/repo" "$case_dir/worktrees/operator-abort-demo"

  CASE_DIR="$case_dir" CLEANUP_FILE="$cleanup_file" TEST_CASE="$test_case" TEST_PR="$pr" bash -lc '
    set -euo pipefail
    source "$CLEANUP_FILE"
    wavemill_git_remote_with_timeout() { shift; git "$@"; }

    SESSION="wavemill"
    ISSUE="HOK-2878"
    SLUG="operator-abort-demo"
    REPO_DIR="$CASE_DIR/repo"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    STATE_FILE="$CASE_DIR/state.json"
    MILL_LOG_FILE="$CASE_DIR/mill.log"
    mkdir -p "$REPO_DIR"
    printf "%s\n" "{\"cleanup\":{\"branchDeletion\":{\"enabled\":true}}}" > "$REPO_DIR/.wavemill-config.json"
    mkdir -p "$WORKTREE_ROOT/$SLUG/features/$SLUG"
    cat > "$STATE_FILE" <<EOF
{"tasks":{"$ISSUE":{"slug":"$SLUG","branch":"task/$SLUG","worktree":"$WORKTREE_ROOT/$SLUG","status":"active","phase":"planning","pr":"$TEST_PR","challengeAborted":""}}}
EOF
    : > "$MILL_LOG_FILE"

    declare -Ag BRANCH_BY_ISSUE=()
    BRANCH_BY_ISSUE["$ISSUE"]="task/${SLUG:-$ISSUE}"
    ORDER=""
    WARN_OUTPUT=""
    LOG_OUTPUT=""
    KILLED=0
    GIT_CALLS=""
    ATTENTION=""

    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    set_window_attention_state() { ATTENTION="$2"; }
    archive_stage_artifacts() { ORDER+="archive;"; }
    read_state_value() {
      local default="$1"
      shift
      jq -r "$@" "$STATE_FILE" 2>/dev/null || printf "%s\n" "$default"
    }
    state_mutate() {
      local file="$1" filter="$2"
      shift 2
      ORDER+="state;"
      jq "$filter" "$@" "$file" > "$file.tmp"
      mv "$file.tmp" "$file"
    }
    _tmux_task_window_target() { printf "%s\n" "@42"; }
    _tmux_target_join() { printf "%s\n" "$2"; }
    _tmux_window_target_exists() { [[ "$KILLED" -eq 0 ]]; }
    tmux() {
      if [[ "${1:-}" == "kill-window" ]]; then
        ORDER+="tmux;"
        KILLED=1
      fi
      return 0
    }
    git() {
      if [[ "${1:-}" == "-C" ]]; then
        shift 2
      fi
      GIT_CALLS+="$*;"
      case "${1:-} ${2:-}" in
        "status --porcelain") return 0 ;;
        "worktree remove") ORDER+="git-worktree;" ; return 0 ;;
        "fetch origin") return 0 ;;
        "show-ref --verify") return 0 ;;
        "rev-parse --show-toplevel")
          printf "%s\n" "$WORKTREE_ROOT/$SLUG"
          return 0
          ;;
        "worktree list")
          printf "worktree %s\n" "$WORKTREE_ROOT/$SLUG"
          return 0
          ;;
        "rev-parse --verify")
          case "${3:-}" in
            *operator-abort-demo*) printf "%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ;;
            *auto/integration*) printf "%s\n" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ;;
            *) printf "%s\n" "cccccccccccccccccccccccccccccccccccccccc" ;;
          esac
          return 0
          ;;
        "merge-base --is-ancestor") return 0 ;;
        "rev-list --count") printf "0\n" ; return 0 ;;
        "rev-list "*) return 0 ;;
        "branch -D"|"branch -d") ORDER+="git-branch;" ; return 0 ;;
        "worktree prune") return 0 ;;
      esac
      return 0
    }

    set_task_phase "$ISSUE" "aborted"
    printf "after_set_phase=%s/%s\n" \
      "$(jq -r ".tasks[\"$ISSUE\"].phase" "$STATE_FILE")" \
      "$(jq -r ".tasks[\"$ISSUE\"].status" "$STATE_FILE")"

    task_status=$(read_state_value "" --arg issue "$ISSUE" ".tasks[\$issue].status // empty")
    challenge_aborted=$(read_state_value "" --arg issue "$ISSUE" ".tasks[\$issue].challengeAborted // empty")
    if [[ "$task_status" == "aborted" ]]; then
      cleanup_aborted_challenge_arm "$ISSUE" "$SLUG" "operator abort retry" || true
    fi

    printf "challenge_aborted=%s\n" "${challenge_aborted:-}"
    printf "order=%s\n" "$ORDER"
    printf "present=%s\n" "$(jq -r "has(\"tasks\") and (.tasks | has(\"$ISSUE\"))" "$STATE_FILE")"
    printf "cleaned=%s\n" "$(monitor_task_registered "$ISSUE" || echo 1)"
    printf "git_calls=%s\n" "$GIT_CALLS"
    printf "attention=%s\n" "$ATTENTION"
    printf "warn=%s\n" "$WARN_OUTPUT"
    printf "log=%s\n" "$LOG_OUTPUT"
  '
}

output="$(run_operator_abort_case no-pr)"
[[ "$output" == *"after_set_phase=aborted/aborted"* ]] || { echo "$output"; echo "set_task_phase did not terminalize status" >&2; exit 1; }
[[ "$output" == *"challenge_aborted="* ]] || { echo "$output"; echo "challengeAborted should be empty in regression case" >&2; exit 1; }
[[ "$output" == *"present=false"* ]] || { echo "$output"; echo "operator-aborted no-PR task state was not removed" >&2; exit 1; }
[[ "$output" == *"cleaned=1"* ]] || { echo "$output"; echo "operator-aborted no-PR task not marked cleaned" >&2; exit 1; }
[[ "$output" == *"tmux;archive;git-worktree;git-branch;"* ]] || { echo "$output"; echo "operator-aborted no-PR resources were not fully cleaned" >&2; exit 1; }

output="$(run_operator_abort_case with-pr 1234)"
[[ "$output" == *"after_set_phase=aborted/aborted"* ]] || { echo "$output"; echo "set_task_phase did not terminalize PR task status" >&2; exit 1; }
[[ "$output" == *"present=false"* ]] || { echo "$output"; echo "operator-aborted PR task state was not removed" >&2; exit 1; }
[[ "$output" == *"cleaned=1"* ]] || { echo "$output"; echo "operator-aborted PR task not marked cleaned" >&2; exit 1; }
[[ "$output" == *"tmux;"* ]] || { echo "$output"; echo "operator-aborted PR task window was not closed" >&2; exit 1; }
# HOK-3312: the shell cleanup no longer special-cases PR-exists; the TS
# decider (decideTerminalTask) owns the preserve-vs-reap call. When the
# decider says reap, local worktree and local branch are both deleted;
# only the remote branch is retained to keep the PR alive.
[[ "$output" == *"git-worktree"* ]] || { echo "$output"; echo "operator-aborted PR task worktree should be removed when decider says reap" >&2; exit 1; }
[[ "$output" == *"git-branch"* ]] || { echo "$output"; echo "operator-aborted PR task local branch should be removed when decider says reap" >&2; exit 1; }
[[ "$output" == *"retaining remote branch task/operator-abort-demo (aborted cleanup does not delete PR branches)"* ]] || { echo "$output"; echo "operator-aborted PR task did not log remote-branch retention" >&2; exit 1; }

echo "operator-abort-cleanup test passed"
