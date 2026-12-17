#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"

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
      if (depth == 0) {
        exit
      }
    }
  ' "$source_file"
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

HELPERS_FILE="$TEST_TMP/tmux_helpers.sh"
{
  cat "$REPO_DIR/shared/lib/terminal-backend.sh"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_cleanup_run"
  printf '\n'
  # HOK-3359: wavemill_release_terminal_pane's kill step and
  # cleanup_completed_task's legacy fallback both delegate the window kill
  # to the one stage-agent teardown.
  extract_function "$REPO_DIR/shared/lib/stage-teardown.sh" "stage_agent_teardown"
} > "$HELPERS_FILE"

CLEANUP_FILE="$TEST_TMP/cleanup_completed_task.sh"
{
  cat "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh"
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
  extract_function "$COMMON_SCRIPT" "cleanup_hold_dir"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_hold_head"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_hold_current"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "terminal_inbox_cleanup_active"
  printf '\n'
  printf '%s\n' 'declare -gA _WAVEMILL_CHANGE_ID_CACHE=()'
  extract_function "$COMMON_SCRIPT" "change_identity_fresh"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_cleanup_operator_guidance"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_load_config"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_episode_enabled"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_episode_config_value"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_pr_aware_cleanup_enabled"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_branch_deletion_mode"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_fetch_pr_terminal_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_record_pr_delivery_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_record_cleanup_decision"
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
  extract_function "$COMMON_SCRIPT" "write_terminal_task_history_record"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "write_terminal_task_tombstone"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "monitor_deregister_terminal_task"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "safe_remove_task_worktree_and_branch"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_task_worktree_identity"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_build_cleanup_evidence_json"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_orphan_dir_scan"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_completed_task"
} > "$CLEANUP_FILE"
REMOTE_CLEANUP_FILE="$TEST_TMP/cleanup_remote_task_branch.sh"
extract_function "$COMMON_SCRIPT" "cleanup_remote_task_branch" > "$REMOTE_CLEANUP_FILE"
# HOK-2952: cleanup_completed_task releases the pane through the shared
# terminal release primitive; extract the real one so the pane/git decoupling
# is exercised rather than stubbed.
RECONCILER_SCRIPT="$REPO_DIR/shared/lib/terminal-reconciler.sh"
RELEASE_FILE="$TEST_TMP/release_terminal_pane.sh"
# The extracted production helper resolves the bash resolver next to its
# defining file; mirror that adjacency in this temp harness.
cp "$REPO_DIR/shared/lib/task-worktree-resolver.sh" "$TEST_TMP/task-worktree-resolver.sh"
# HOK-3312: `wavemill_terminal_agent_idle_evidence` is deleted; the release
# primitive is unconditional for terminal tasks (lifecycle decides release,
# not pane liveness).
{
  extract_function "$RECONCILER_SCRIPT" "wavemill_terminal_feature_dir"
  printf '\n'
  extract_function "$RECONCILER_SCRIPT" "wavemill_release_terminal_pane"
} > "$RELEASE_FILE"
if ! bash -n "$RELEASE_FILE" || ! grep -q 'wavemill_release_terminal_pane()' "$RELEASE_FILE"; then
  echo "Could not extract wavemill_release_terminal_pane"
  exit 1
fi
EXECUTE_FILE="$TEST_TMP/execute.sh"
extract_function "$MILL_SCRIPT" "execute" > "$EXECUTE_FILE"

run_target_resolution_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/target-$test_case"
  mkdir -p "$case_dir/worktrees/task-slug/features/task-slug"
  git -C "$case_dir/worktrees/task-slug" init -q

  CASE_DIR="$case_dir" HELPERS_FILE="$HELPERS_FILE" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$HELPERS_FILE"

    SESSION="wavemill"
    ISSUE="HOK-2348"
    SLUG="task-slug"
    STATE_FILE="$CASE_DIR/state.json"
    WT_DIR="$CASE_DIR/worktrees/$SLUG"

    cat > "$STATE_FILE" <<EOF
{"tasks":{"$ISSUE":{"windowId":"@31","slug":"$SLUG","worktree":"$WT_DIR"}}}
EOF

    tmux() {
      case "${1:-}" in
        display-message)
          case "$TEST_CASE:${4:-}:${5:-}" in
            stored-dead:@31:"#{session_name}") printf "%s\n" "wavemill" ;;
            stored-dead:@31:"#{pane_current_path}") printf "\n" ;;
            renamed-title:@31:"#{session_name}") printf "%s\n" "wavemill" ;;
            renamed-title:@31:"#{pane_current_path}") printf "%s\n" "$WT_DIR" ;;
            *) return 1 ;;
          esac
          ;;
        list-panes)
          case "$TEST_CASE:${3:-}:${5:-}" in
            stored-dead:@31:"#{pane_dead}") printf "%s\n" "1" ;;
            *) return 1 ;;
          esac
          ;;
        list-windows)
          if [[ "$TEST_CASE" == "renamed-title" ]]; then
            printf "%s\n" "@31|2348 · task-slug · PR#868 ✓ · review"
          fi
          ;;
        *)
          return 1
          ;;
      esac
    }

    target="$(_tmux_task_window_target "$SESSION" "$ISSUE" "$SLUG" "$STATE_FILE" "$WT_DIR")"
    printf "target=%s\n" "$target"
  ' 2>&1
}

run_cleanup_case() {
  local test_case="$1"
  local case_dir="$TEST_TMP/cleanup-$test_case"
  mkdir -p "$case_dir/repo" "$case_dir/worktrees/task-slug/features/task-slug"
  git -C "$case_dir/worktrees/task-slug" init -q

  CASE_DIR="$case_dir" HELPERS_FILE="$HELPERS_FILE" CLEANUP_FILE="$CLEANUP_FILE" REMOTE_CLEANUP_FILE="$REMOTE_CLEANUP_FILE" RELEASE_FILE="$RELEASE_FILE" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$HELPERS_FILE"
    source "$REMOTE_CLEANUP_FILE"
    source "$RELEASE_FILE"
    source "$CLEANUP_FILE"
    # The harness supplies Git evidence below; model the shared change-identity
    # primitive for the one case whose PR and local heads carry equal patches.
    wavemill_run_tool() {
      if [[ "$TEST_CASE" == "patch-equivalent-rebased" && "${1:-}" == "change-identity.ts" ]]; then
        printf "{\"fresh\":true,\"reason\":\"same-change-identity\"}\n"
        return 0
      fi
      return 1
    }
    wavemill_git_remote_with_timeout() { shift; git "$@"; }
    mill_pane_has_live_blocking_process() {
      [[ "$TEST_CASE" == "live-agent-blocks" ]] && return 0
      return 1
    }
    # Lock-free stand-in mirroring state_mutate arg order (path, filter, jq args).
    state_mutate() {
      local f="$1" filter="$2" tmp
      shift 2
      tmp="$(mktemp)"
      if jq "$@" "$filter" "$f" > "$tmp" 2>/dev/null; then
        mv "$tmp" "$f"
      else
        rm -f "$tmp"
        return 1
      fi
    }
    DISPOSITIONS=""
    set_task_lifecycle_disposition() { DISPOSITIONS+="${3:-}:${4:-};"; }
    terminal_inbox_cleanup_active() { return 1; }

    SESSION="wavemill"
    ISSUE="HOK-2348"
    SLUG="task-slug"
    REPO_DIR="$CASE_DIR/repo"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    STATE_FILE="$CASE_DIR/state.json"
    MILL_LOG_FILE="$CASE_DIR/mill.log"
    CLEANUP_DECISION_RESULT_MARKER=".cleanup-decision.json"
    API_TIMEOUT=5
    BASE_BRANCH="auto/integration"
    printf "%s\n" "{\"cleanup\":{\"branchDeletion\":{\"enabled\":true}}}" > "$REPO_DIR/.wavemill-config.json"

    state_pr_json=",\"pr\":4242"
    workflow_outcome="merged"
    if [[ "$TEST_CASE" == "no-pr" ]]; then
      state_pr_json=""
    fi
    if [[ "$TEST_CASE" == aborted-pr-less-* ]]; then
      state_pr_json=""
      workflow_outcome="aborted"
    fi
    cat > "$STATE_FILE" <<EOF
{"tasks":{"$ISSUE":{"windowId":"@31","slug":"$SLUG","worktree":"$WORKTREE_ROOT/$SLUG"$state_pr_json,"lifecycle":{"schemaVersion":1,"workflowOutcome":"$workflow_outcome","resourceDisposition":"reaping","launchContract":{"remoteBranchDeletionPolicy":{"allowed":true,"mode":"merged-pr-task-branch","source":"test"}}}}}}
EOF
    : > "$MILL_LOG_FILE"

    declare -Ag BRANCH_BY_ISSUE=()
    BRANCH_BY_ISSUE["$ISSUE"]="task/${SLUG:-$ISSUE}"
    declare -Ag PR_BY_ISSUE=()
    LOG_OUTPUT=""
    WARN_OUTPUT=""
    ATTENTION=""
    REMOVE_STATE_CALLS=0
    KILLED=0
    GIT_CALLS=""
    ORDER=""

    archive_stage_artifacts() {
      ORDER+="archive;"
      [[ "$TEST_CASE" != "archive-fails" ]]
    }
    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    set_window_attention_state() { ATTENTION="$2"; }
    remove_task_state() { REMOVE_STATE_CALLS=$((REMOVE_STATE_CALLS + 1)); ORDER+="remove-state;"; }
    check_challenge_sibling_merged() { [[ "$TEST_CASE" == "closed-loser-abandoned" ]]; }
    if [[ "$TEST_CASE" == "closed-unmerged-retained" ]]; then
      cleanup_decision_launch_job() {
        mkdir -p "$1"
        printf "{\"detail\":{\"decision\":{\"refusalReason\":\"closed_loser_sibling_not_merged\"}}}\n" \
          > "$1/.cleanup-decision.json"
        printf "retain\n"
      }
    fi
    _with_timeout() { shift; "$@"; }
    pr_state() {
      case "$TEST_CASE" in
        closed-unmerged|closed-loser-abandoned) printf "%s\n" "CLOSED" ;;
        *) printf "%s\n" "MERGED" ;;
      esac
    }
    gh() {
      case "$TEST_CASE" in
        preserved-local-work)
          printf "%s\n" "{\"number\":4242,\"state\":\"MERGED\",\"mergedAt\":\"2026-09-04T12:00:00Z\",\"headRefOid\":\"dddddddddddddddddddddddddddddddddddddddd\",\"headRefName\":\"task/task-slug\",\"baseRefName\":\"auto/integration\",\"mergeCommit\":null}"
          ;;
        patch-equivalent-rebased)
          printf "%s\n" "{\"number\":4242,\"state\":\"MERGED\",\"mergedAt\":\"2026-09-04T12:00:00Z\",\"headRefOid\":\"dddddddddddddddddddddddddddddddddddddddd\",\"headRefName\":\"task/task-slug\",\"baseRefName\":\"auto/integration\",\"mergeCommit\":{\"oid\":\"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\"}}"
          ;;
        closed-unmerged-retained)
          printf "%s\n" "{\"number\":4242,\"state\":\"CLOSED\",\"mergedAt\":null,\"headRefOid\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"headRefName\":\"task/task-slug\",\"baseRefName\":\"auto/integration\",\"mergeCommit\":null}"
          ;;
        closed-loser-abandoned)
          printf "%s\n" "{\"number\":4242,\"state\":\"CLOSED\",\"mergedAt\":null,\"headRefOid\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"headRefName\":\"task/task-slug\",\"baseRefName\":\"auto/integration\",\"mergeCommit\":null}"
          ;;
        *)
          return 1
          ;;
      esac
    }

    git() {
      if [[ "${1:-}" == "-C" ]]; then
        shift 2
      fi
      GIT_CALLS+="$*;"
      case "${1:-} ${2:-}" in
        "status --porcelain")
          [[ "$TEST_CASE" == "aborted-pr-less-dirty" ]] && printf "%s\n" " M src/file.ts"
          return 0
          ;;
        "worktree remove")
          ORDER+="worktree-remove;"
          [[ "$TEST_CASE" != "worktree-fails" ]]
          return $?
          ;;
        "worktree prune")
          ORDER+="prune;"
          return 0
          ;;
        "branch -D"|"branch -d")
          ORDER+="branch-delete;"
          [[ "$TEST_CASE" != "local-branch-fails" ]]
          return $?
          ;;
        "show-ref --verify")
          [[ "$TEST_CASE" != "local-branch-absent" ]]
          return $?
          ;;
        "fetch origin")
          return 0
          ;;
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
            *task-slug*) printf "%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ;;
            *auto/integration*) printf "%s\n" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ;;
            *) printf "%s\n" "cccccccccccccccccccccccccccccccccccccccc" ;;
          esac
          return 0
          ;;
        "merge-base --is-ancestor")
          [[ "$TEST_CASE" != "preserved-local-work" && "$TEST_CASE" != "patch-equivalent-rebased" && "$TEST_CASE" != "closed-unmerged-retained" && "$TEST_CASE" != "closed-loser-abandoned" && "$TEST_CASE" != aborted-pr-less-* ]]
          return $?
          ;;
        "cat-file -e")
          return 0
          ;;
        "rev-list --count")
          if [[ "$TEST_CASE" == "preserved-local-work" || "$TEST_CASE" == "patch-equivalent-rebased" || "$TEST_CASE" == "closed-unmerged-retained" || "$TEST_CASE" == "closed-loser-abandoned" || "$TEST_CASE" == aborted-pr-less-* ]]; then
            printf "1\n"
            return 0
          fi
          printf "0\n"
          return 0
          ;;
        "rev-list "*)
          if [[ "$TEST_CASE" == "preserved-local-work" || "$TEST_CASE" == "patch-equivalent-rebased" || "$TEST_CASE" == "closed-unmerged-retained" || "$TEST_CASE" == "closed-loser-abandoned" || "$TEST_CASE" == aborted-pr-less-* ]]; then
            printf "%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          fi
          return 0
          ;;
        "cherry "*)
          if [[ "$TEST_CASE" == "patch-equivalent-rebased" ]]; then
            printf "%s\n" "- aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            return 0
          fi
          if [[ "$TEST_CASE" == "preserved-local-work" ]]; then
            printf "%s\n" "+ aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            return 0
          fi
          return 1
          ;;
        "ls-remote --heads")
          return 0
          ;;
        "ls-remote --exit-code")
          ORDER+="ls-remote;"
          [[ "$TEST_CASE" == "merged-remote-absent" ]] && return 2
          [[ "$TEST_CASE" == "ls-remote-fails" ]] && return 128
          return 0
          ;;
        "push origin")
          if [[ "${3:-}" == *:refs/archive/wavemill/* ]]; then
            ORDER+="archive-push;"
            [[ "$TEST_CASE" != "aborted-pr-less-archive-push-fails" ]]
            return $?
          fi
          ORDER+="push-delete;"
          [[ "$TEST_CASE" != "push-fails" ]]
          return $?
          ;;
      esac
      return 0
    }

    tmux() {
      case "${1:-}" in
        display-message)
          case "${5:-}" in
            "#{session_name}")
              if [[ "${4:-}" != "@31" ]]; then
                return 1
              fi
              if [[ "$TEST_CASE" == "kill-persistent" && "$KILLED" -eq 1 ]]; then
                printf "%s\n" "wavemill"
                return 0
              fi
              if [[ "$TEST_CASE" != "kill-persistent" && "$KILLED" -eq 1 ]]; then
                return 1
              fi
              printf "%s\n" "wavemill"
              ;;
            "#{pane_current_path}")
              printf "\n"
              ;;
            *)
              return 1
              ;;
          esac
          ;;
        list-panes)
          if [[ "${2:-}" == "-t" && "${3:-}" == "@31" ]]; then
            printf "%s\n" "1"
            return 0
          fi
          return 1
          ;;
        kill-window)
          ORDER+="tmux-kill;"
          KILLED=1
          return 0
          ;;
        *)
          return 1
          ;;
      esac
    }

    if [[ "$TEST_CASE" == "closed-loser-abandoned" ]]; then
      WAVEMILL_CLEANUP_ABANDON_ISSUE="$ISSUE"
      export WAVEMILL_CLEANUP_ABANDON_ISSUE
      state_mutate "$STATE_FILE" ".tasks[\$issue].challenge = true | .tasks[\$issue].challengeRole = \"challenger\" | .tasks[\$issue].challengePairId = \"HOK-2348\"" --arg issue "$ISSUE" >/dev/null
    fi

    case "$TEST_CASE" in
      aborted-pr-less-abandoned|aborted-pr-less-archive-push-fails|aborted-pr-less-dirty)
        WAVEMILL_CLEANUP_ABANDON_ISSUE="$ISSUE"
        export WAVEMILL_CLEANUP_ABANDON_ISSUE
        ;;
    esac

    set +e
    cleanup_completed_task "$ISSUE" "$SLUG" "test cleanup"
    rc=$?
    set -e

    printf "rc=%s\n" "$rc"
    printf "outcome=%s\n" "${WAVEMILL_CLEANUP_OUTCOME:-}"
    printf "remove_state_calls=%s\n" "$REMOVE_STATE_CALLS"
    printf "cleaned=%s\n" "$(monitor_task_registered "$ISSUE" || echo 1)"
    printf "attention=%s\n" "$ATTENTION"
    printf "record=%s\n" "$([[ -f "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/terminal-record.json" ]] && echo present || echo absent)"
    printf "tombstone=%s\n" "$(jq -r "if ((.terminalTaskTombstones // {}) | length) > 0 then \"present\" else \"absent\" end" "$STATE_FILE" 2>/dev/null || echo absent)"
    printf "dispositions=%s\n" "$DISPOSITIONS"
    printf "git_calls=%s\n" "$GIT_CALLS"
    printf "order=%s\n" "$ORDER"
    printf "logs=%s\n" "$(printf "%s" "$LOG_OUTPUT" | tr "\n" ";")"
    printf "warns=%s\n" "$(printf "%s" "$WARN_OUTPUT" | tr "\n" ";")"
  ' 2>&1
}

run_protected_helper_case() {
  local branch="$1"
  local case_dir="$TEST_TMP/protected-helper-$branch"
  mkdir -p "$case_dir/repo"

  CASE_DIR="$case_dir" REMOTE_CLEANUP_FILE="$REMOTE_CLEANUP_FILE" BRANCH="$branch" bash -lc '
    set -euo pipefail
    source "$REMOTE_CLEANUP_FILE"
    REPO_DIR="$CASE_DIR/repo"
    API_TIMEOUT=5
    LOG_OUTPUT=""
    WARN_OUTPUT=""
    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    pr_state() { printf "%s\n" "MERGED"; }
    _with_timeout() { shift; "$@"; }
    git() { return 0; }

    cleanup_remote_task_branch "HOK-2348" "$BRANCH" "4242" || true
    printf "logs=%s\n" "$(printf "%s" "$LOG_OUTPUT" | tr "\n" ";")"
    printf "warns=%s\n" "$(printf "%s" "$WARN_OUTPUT" | tr "\n" ";")"
  ' 2>&1
}

run_legacy_remote_policy_case() {
  local case_dir="$TEST_TMP/legacy-remote-policy"
  mkdir -p "$case_dir/repo"

  CASE_DIR="$case_dir" REMOTE_CLEANUP_FILE="$REMOTE_CLEANUP_FILE" bash -lc '
    set -euo pipefail
    source "$REMOTE_CLEANUP_FILE"
    REPO_DIR="$CASE_DIR/repo"
    STATE_FILE="$CASE_DIR/state.json"
    API_TIMEOUT=5
    LOG_OUTPUT=""
    GIT_CALLS=""
    cat > "$STATE_FILE" <<EOF
{"tasks":{"HOK-2348":{"branch":"task/task-slug","status":"merged","phase":"done","pr":"4242"}}}
EOF
    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { :; }
    pr_state() { printf "%s\n" "MERGED"; }
    _with_timeout() { shift; "$@"; }
    git() { GIT_CALLS+="$*;"; return 0; }

    cleanup_remote_task_branch "HOK-2348" "task/task-slug" "4242" || true
    printf "logs=%s\n" "$(printf "%s" "$LOG_OUTPUT" | tr "\n" ";")"
    printf "git_calls=%s\n" "$GIT_CALLS"
  ' 2>&1
}

run_common_dry_run_case() {
  local case_dir="$TEST_TMP/common-dry-run"
  mkdir -p "$case_dir/repo" "$case_dir/worktrees/task-slug/features/task-slug"
  git -C "$case_dir/worktrees/task-slug" init -q

  CASE_DIR="$case_dir" HELPERS_FILE="$HELPERS_FILE" CLEANUP_FILE="$CLEANUP_FILE" REMOTE_CLEANUP_FILE="$REMOTE_CLEANUP_FILE" EXECUTE_FILE="$EXECUTE_FILE" bash -lc '
    set -euo pipefail
    source "$HELPERS_FILE"
    source "$EXECUTE_FILE"
    source "$REMOTE_CLEANUP_FILE"
    source "$CLEANUP_FILE"
    wavemill_git_remote_with_timeout() { shift; git "$@"; }

    SESSION="wavemill"
    ISSUE="HOK-2348"
    SLUG="task-slug"
    REPO_DIR="$CASE_DIR/repo"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    STATE_FILE="$CASE_DIR/state.json"
    MILL_LOG_FILE="$CASE_DIR/mill.log"
    API_TIMEOUT=5
    DRY_RUN=true
    printf "%s\n" "{\"cleanup\":{\"branchDeletion\":{\"enabled\":true}}}" > "$REPO_DIR/.wavemill-config.json"

    cat > "$STATE_FILE" <<EOF
{"tasks":{"$ISSUE":{"windowId":"@31","pr":4242,"slug":"$SLUG","worktree":"$WORKTREE_ROOT/$SLUG","lifecycle":{"schemaVersion":1,"workflowOutcome":"merged","resourceDisposition":"reaping","launchContract":{"remoteBranchDeletionPolicy":{"allowed":true,"mode":"merged-pr-task-branch","source":"test"}}}}}}
EOF
    : > "$MILL_LOG_FILE"

    declare -Ag BRANCH_BY_ISSUE=()
    BRANCH_BY_ISSUE["$ISSUE"]="task/${SLUG:-$ISSUE}"
    declare -Ag PR_BY_ISSUE=()
    REMOVE_STATE_CALLS=0
    LOG_OUTPUT=""
    WARN_OUTPUT=""

    archive_stage_artifacts() { :; }
    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    set_window_attention_state() { :; }
    remove_task_state() { REMOVE_STATE_CALLS=$((REMOVE_STATE_CALLS + 1)); }
    pr_state() { printf "%s\n" "MERGED"; }
    cleanup_episode_should_attempt() { printf "%s\n" "attempt"; return 0; }
    cleanup_episode_candidate_json() { return 0; }
    cleanup_episode_record_outcome() { return 0; }
    set_task_lifecycle_disposition() { :; }
    wavemill_remove_orphan_task_dir() { return 0; }
    reconciliation_lease_release() { return 0; }
    _with_timeout() { shift; "$@"; }
    git() {
      if [[ "${1:-}" == "-C" ]]; then
        shift 2
      fi
      case "${1:-} ${2:-}" in
        "rev-list --count") printf "0\n" ;;
        "rev-parse --show-toplevel") printf "%s\n" "$WORKTREE_ROOT/$SLUG" ;;
        "worktree list") printf "worktree %s\n" "$WORKTREE_ROOT/$SLUG" ;;
      esac
      return 0
    }
    tmux() { return 1; }

    cleanup_completed_task "$ISSUE" "$SLUG" "test cleanup" || true
    printf "mill_log=%s\n" "$(tr "\n" ";" < "$MILL_LOG_FILE")"
  ' 2>&1
}

echo "=== Completed Task Cleanup ==="

output="$(run_target_resolution_case stored-dead)"
check_contains "stored dead pane keeps persisted target" "$output" "target=@31"

output="$(run_target_resolution_case renamed-title)"
check_contains "renamed title resolves current window id" "$output" "target=@31"

output="$(run_cleanup_case dead-pane-success)"
check_contains "cleanup success returns zero" "$output" "rc=0"
check_contains "cleanup success reports safe structured outcome" "$output" "outcome=safe_ancestor"
  check_contains "cleanup archives before destructive cleanup" "$output" "order=archive;tmux-kill;worktree-remove;branch-delete;ls-remote;push-delete;prune;remove-state;"
check_contains "cleanup success removes task state" "$output" "remove_state_calls=1"
check_contains "cleanup success marks issue cleaned" "$output" "cleaned=1"
check_contains "cleanup success keeps attention clear" "$output" "attention="
check_not_contains "cleanup success avoids warnings" "$output" "keeping task state"

output="$(run_cleanup_case local-branch-absent)"
check_contains "missing local branch still completes" "$output" "rc=0"
  check_contains "missing local branch skips branch deletion" "$output" "order=archive;tmux-kill;worktree-remove;ls-remote;push-delete;prune;remove-state;"

output="$(run_cleanup_case merged-remote-present)"
check_contains "merged PR deletes remote branch" "$output" "push origin --delete task/task-slug"
check_contains "merged PR logs remote deletion" "$output" "Deleted remote branch: task/task-slug"
check_contains "merged PR cleanup removes state" "$output" "remove_state_calls=1"

output="$(run_cleanup_case merged-remote-absent)"
check_not_contains "absent remote avoids delete push" "$output" "push origin --delete task/task-slug"
check_contains "absent remote logs no-op" "$output" "remote branch already absent: task/task-slug"
check_contains "absent remote produces no warning" "$output" "warns="
check_contains "absent remote still completes" "$output" "rc=0"

output="$(run_cleanup_case closed-unmerged)"
check_not_contains "closed unmerged retains remote branch" "$output" "push origin --delete task/task-slug"
check_contains "closed unmerged logs retention" "$output" "retaining remote branch task/task-slug (PR #4242 state=CLOSED"
check_contains "closed unmerged completes" "$output" "rc=0"

output="$(run_cleanup_case no-pr)"
check_not_contains "missing PR avoids remote delete" "$output" "push origin --delete task/task-slug"
check_contains "missing PR logs retention" "$output" "retaining remote branch task/task-slug (no PR recorded)"
check_contains "missing PR completes" "$output" "rc=0"

output="$(run_legacy_remote_policy_case)"
check_not_contains "legacy state lacks branch deletion authority" "$output" "push origin --delete task/task-slug"
check_contains "legacy state logs lifecycle deletion-policy retention" "$output" "no authoritative lifecycle deletion policy"

output="$(run_cleanup_case preserved-local-work)"
check_contains "preserved local work returns non-zero" "$output" "rc=1"
check_contains "preserved local work classifies changed-after-PR-head as retained" "$output" "outcome=retain_unpublished"
check_contains "preserved local work records unique patch evidence" "$output" "unique_local_patch"
check_contains "preserved local work keeps state" "$output" "remove_state_calls=0"
check_contains "preserved local work requests attention" "$output" "attention=needs-user"
check_contains "preserved local work logs deferral" "$output" "cleanup deferred by physical step"
check_not_contains "preserved local work skips remote cleanup" "$output" "push origin --delete"
check_contains "preserved local work still released the pane" "$output" "order=archive;tmux-kill;"
check_contains "preserved local work keeps terminal record for recovery" "$output" "record=present"
# HOK-3312: physical-step preservation now records verification-required —
# `retained` is reserved for the TS decider's explicit retain verdict.
check_contains "preserved local work records verification-required disposition" "$output" "verification-required:retain_unpublished;"

output="$(run_cleanup_case patch-equivalent-rebased)"
check_contains "patch-equivalent cleanup returns zero" "$output" "rc=0"
check_contains "patch-equivalent cleanup classifies safe" "$output" "outcome=safe_patch_equivalent_pr"
check_contains "patch-equivalent cleanup removes state" "$output" "remove_state_calls=1"
check_contains "patch-equivalent cleanup writes tombstone before removal" "$output" "tombstone=present"

output="$(run_cleanup_case closed-unmerged-retained)"
check_contains "closed unmerged retain verdict is handled" "$output" "rc=0"
check_contains "closed unmerged retain verdict keeps state" "$output" "remove_state_calls=0"
check_contains "closed unmerged retain verdict requests attention" "$output" "attention=needs-user"
check_contains "closed unmerged retain reason is preserved" "$output" "retained:closed_loser_sibling_not_merged"
check_not_contains "closed unmerged retain skips remote cleanup" "$output" "push origin --delete"

output="$(run_cleanup_case closed-loser-abandoned)"
check_contains "closed loser abandon returns zero" "$output" "rc=0"
check_contains "closed loser abandon classifies safe" "$output" "outcome=safe_abandoned_closed_loser"
check_contains "closed loser abandon removes state" "$output" "remove_state_calls=1"
check_contains "closed loser abandon retains remote branch" "$output" "retaining remote branch task/task-slug (PR #4242 state=CLOSED"
check_not_contains "closed loser abandon does not delete remote" "$output" "push origin --delete"

# HOK-3089: PR-less aborted arm with an unpublished head.
output="$(run_cleanup_case aborted-pr-less-abandoned)"
check_contains "PR-less abandon returns zero" "$output" "rc=0"
check_contains "PR-less abandon classifies safe" "$output" "outcome=safe_abandoned_pr_less_arm"
check_contains "PR-less abandon archives head before removal" "$output" "archive-push;worktree-remove;"
check_contains "PR-less abandon pushes to archive ref" "$output" "push origin aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:refs/archive/wavemill/HOK-2348"
check_contains "PR-less abandon removes state" "$output" "remove_state_calls=1"
check_contains "PR-less abandon writes tombstone" "$output" "tombstone=present"
check_not_contains "PR-less abandon does not delete remote" "$output" "push origin --delete"

output="$(run_cleanup_case aborted-pr-less-archive-push-fails)"
check_contains "PR-less archive failure returns non-zero" "$output" "rc=1"
check_contains "PR-less archive failure retains unpublished" "$output" "outcome=retain_unpublished"
check_contains "PR-less archive failure names reason" "$output" "archive_push_failed:1"
check_contains "PR-less archive failure keeps state" "$output" "remove_state_calls=0"
check_not_contains "PR-less archive failure skips worktree removal" "$output" "worktree-remove;"
check_not_contains "PR-less archive failure skips branch deletion" "$output" "branch-delete;"

output="$(run_cleanup_case aborted-pr-less-dirty)"
check_contains "PR-less dirty abandon returns non-zero" "$output" "rc=1"
check_contains "PR-less dirty abandon retains dirty" "$output" "outcome=retain_dirty"
check_not_contains "PR-less dirty abandon never archives" "$output" "archive-push;"
check_contains "PR-less dirty abandon keeps state" "$output" "remove_state_calls=0"

output="$(run_cleanup_case aborted-pr-less-no-abandon)"
check_contains "PR-less without abandon returns non-zero" "$output" "rc=1"
check_contains "PR-less without abandon retains unpublished" "$output" "outcome=retain_unpublished"
check_not_contains "PR-less without abandon never archives" "$output" "archive-push;"
check_contains "PR-less without abandon guidance names --abandon" "$output" "--abandon --execute"

output="$(run_cleanup_case archive-fails)"
check_contains "handled archive refusal does not fail monitor command" "$output" "rc=0"
check_contains "archive failure stops before tmux/git" "$output" "order=archive;"
check_contains "archive failure preserves state" "$output" "remove_state_calls=0"
check_contains "archive failure warns" "$output" "cleanup could not archive task evidence; keeping resources"

output="$(run_cleanup_case worktree-fails)"
check_contains "worktree failure returns non-zero" "$output" "rc=1"
check_contains "worktree failure preserves state" "$output" "remove_state_calls=0"
check_not_contains "worktree failure skips branch deletion" "$output" "branch -D"
check_not_contains "worktree failure skips dynamic branch deletion" "$output" "branch -d"
check_contains "worktree failure still released the pane first" "$output" "order=archive;tmux-kill;worktree-remove;"
check_contains "worktree failure keeps terminal record" "$output" "record=present"
check_contains "worktree failure records verification-required disposition" "$output" "verification-required:worktree-or-local-branch-cleanup-failed;"

output="$(run_cleanup_case local-branch-fails)"
check_contains "local branch failure returns non-zero" "$output" "rc=1"
check_contains "local branch failure preserves state" "$output" "remove_state_calls=0"
check_contains "local branch failure warns" "$output" "Local branch cleanup failed after worktree removal: task/task-slug"
check_not_contains "local branch failure skips remote cleanup" "$output" "push origin --delete"

output="$(run_cleanup_case push-fails)"
check_contains "push failure returns non-zero" "$output" "rc=1"
check_contains "push failure warns" "$output" "Remote branch cleanup failed (retained): task/task-slug"
check_contains "push failure preserves state" "$output" "remove_state_calls=0"
check_contains "push failure keeps pane released" "$output" "order=archive;tmux-kill;"
check_contains "push failure keeps terminal record" "$output" "record=present"
check_contains "push failure records verification-required disposition" "$output" "verification-required:remote-branch-cleanup-unverified;"

output="$(run_cleanup_case ls-remote-fails)"
check_contains "ls-remote failure returns non-zero" "$output" "rc=1"
check_contains "ls-remote failure warns" "$output" "Remote branch cleanup could not verify branch (retained): task/task-slug"
check_contains "ls-remote failure preserves state" "$output" "remove_state_calls=0"
check_contains "ls-remote failure keeps pane released" "$output" "order=archive;tmux-kill;"
check_contains "ls-remote failure keeps terminal record" "$output" "record=present"

output="$(run_protected_helper_case main)"
check_contains "helper refuses protected branch" "$output" "Refusing to delete protected branch: main"

output="$(run_protected_helper_case feature/demo)"
check_contains "helper retains non-task branch" "$output" "retaining non-task remote branch feature/demo"

output="$(run_common_dry_run_case)"
check_contains "common dry run reports worktree remove" "$output" "[DRY-RUN] git -C"
check_contains "common dry run reports remote delete" "$output" "[DRY-RUN] _with_timeout 5 git -C"
check_contains "common dry run includes push delete" "$output" "push origin --delete task/task-slug"

output="$(run_cleanup_case kill-persistent)"
check_contains "cleanup failure returns non-zero" "$output" "rc=1"
check_contains "cleanup failure preserves task state" "$output" "remove_state_calls=0"
check_contains "cleanup failure does not mark issue cleaned" "$output" "cleaned="
check_contains "cleanup failure requests attention" "$output" "attention=needs-user"
check_contains "cleanup failure warns about persistent window" "$output" "keeping task state"
check_contains "cleanup failure wrote terminal record before kill attempt" "$output" "record=present"
# HOK-3312: physical-step failures (tmux kill fails, worktree remove fails)
# now record `verification-required`, not `retained` — `retained` is reserved
# for the TS decider's retain verdict.
check_contains "cleanup failure records truthful retention reason" "$output" "verification-required:tmux-window-close-failed;"
check_not_contains "cleanup failure never touches git work" "$output" "worktree-remove"

# HOK-3312: `live-agent-blocks` is no longer a reachable case. Pane release
# is unconditional for terminal tasks — a live child in the pane does not
# refuse release. The private hook reader `wavemill_terminal_agent_idle_evidence`
# that produced the `live-agent-process` block reason has been deleted.
output="$(run_cleanup_case live-agent-blocks)"
check_contains "live agent no longer blocks terminal release (HOK-3312)" "$output" "rc=0"
check_contains "live agent terminal release kills the window" "$output" "tmux-kill"
check_contains "live agent terminal release removes git work" "$output" "worktree-remove"

echo
if [[ "$FAIL" -eq 0 ]]; then
  echo "All $PASS assertions passed."
else
  echo "$FAIL assertion(s) failed; $PASS passed."
  exit 1
fi
