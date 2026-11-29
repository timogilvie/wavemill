#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"
STAGE_TEARDOWN_SCRIPT="$REPO_DIR/shared/lib/stage-teardown.sh"
INCIDENT_FIXTURE="${1:-}"

if [[ -n "$INCIDENT_FIXTURE" ]]; then
  [[ -f "$INCIDENT_FIXTURE" ]] || { echo "incident fixture not found: $INCIDENT_FIXTURE" >&2; exit 1; }
  [[ "$(jq -r '.expected.cleanup.samePass // empty' "$INCIDENT_FIXTURE")" == "retain" ]] \
    || { echo "fixture must require same-pass retention" >&2; exit 1; }
  [[ "$(jq -r '.expected.cleanup.laterOutcome // empty' "$INCIDENT_FIXTURE")" == "archive-and-reap" ]] \
    || { echo "fixture must require archive-and-reap on a later pass" >&2; exit 1; }
fi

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

cleanup_file="$tmp/aborted-cleanup.sh"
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
  extract_function "$COMMON_SCRIPT" "monitor_task_registered"
  printf '\n'
  # HOK-3454: mark_task_aborted_for_cleanup stamps terminal retention through
  # the shared jq filter helper; extract its defs too.
  extract_function "$COMMON_SCRIPT" "task_lifecycle_jq_defs"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "task_lifecycle_jq_filter"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "mark_task_aborted_for_cleanup"
  printf '\n'
  # HOK-3359: cleanup_aborted_challenge_arm's window kill is now one call
  # into the shared teardown primitive. --no-settle short-circuits the
  # settle phase without calling its private helpers, and the terminate /
  # record phases are declare -F-guarded no-ops without agent_terminate_in_pane
  # / wavemill_hook_write_controller_termination, so only the top-level
  # function needs extracting here.
  extract_function "$STAGE_TEARDOWN_SCRIPT" "stage_agent_teardown"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "cleanup_aborted_challenge_arm"
  printf '\n'
  # HOK-3451: cleanup_aborted_challenge_arm now delegates pending-arm checks
  # to challenge-arms.sh helpers; source the whole module so the extracted
  # function has its primitives available.
  printf 'source %q\n' "$REPO_DIR/shared/lib/challenge-arms.sh"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_base_compare_ref"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "task_has_local_commit_evidence"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "coding_failure_next_action"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "should_skip_post_completion_eval"
} > "$cleanup_file"

run_cleanup_case() {
  local test_case="$1"
  local case_dir="$tmp/$test_case"
  mkdir -p "$case_dir/repo" "$case_dir/worktrees/demo-challenger"

  CASE_DIR="$case_dir" CLEANUP_FILE="$cleanup_file" TEST_CASE="$test_case" bash -lc '
    set -euo pipefail
    source "$CLEANUP_FILE"
    wavemill_git_remote_with_timeout() { shift; git "$@"; }

    SESSION="wavemill"
    ISSUE="HOK-2839_c"
    SLUG="demo-challenger"
    REPO_DIR="$CASE_DIR/repo"
    WORKTREE_ROOT="$CASE_DIR/worktrees"
    STATE_FILE="$CASE_DIR/state.json"
    MILL_LOG_FILE="$CASE_DIR/mill.log"
    BASE_BRANCH="auto/integration"
    AUTO_EVAL=true
    AGENT_CMD=codex
    mkdir -p "$WORKTREE_ROOT/$SLUG/features/$SLUG"
    printf "%s\n" "{\"cleanup\":{\"branchDeletion\":{\"enabled\":true}}}" > "$REPO_DIR/.wavemill-config.json"
    printf "{\"reason\":\"failed\"}\n" > "$WORKTREE_ROOT/$SLUG/features/$SLUG/.challenge-aborted.json"
    printf "{\"transcriptPath\":\"native-session.jsonl\"}\n" > "$WORKTREE_ROOT/$SLUG/features/$SLUG/.coding-failure-handoff.json"
    printf "{}\n" > "$WORKTREE_ROOT/$SLUG/features/$SLUG/native-session.jsonl"
    cat > "$STATE_FILE" <<EOF
{"tasks":{"$ISSUE":{"slug":"$SLUG","branch":"task/$SLUG","worktree":"$WORKTREE_ROOT/$SLUG","status":"active","phase":"coding","pr":"","challengeRole":"challenger","challengeAborted":"terminal_stage_failure"}}}
EOF
    : > "$MILL_LOG_FILE"

    declare -Ag BRANCH_BY_ISSUE=()
    BRANCH_BY_ISSUE["$ISSUE"]="task/${SLUG:-$ISSUE}"
    ORDER=""
    WARN_OUTPUT=""
    LOG_OUTPUT=""
    KILLED=0
    RESIDUE_ARCHIVES=0
    GIT_CALLS=""
    ATTENTION=""

    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    set_window_attention_state() { ATTENTION="$2"; }
    cleanup_decision_launch_job() {
      case "$TEST_CASE" in
        dirty-archive|archive-residue-failure|new-dirt-after-archive) printf '%s' 'archive-and-reap' ;;
        *) printf '%s' 'reap' ;;
      esac
    }
    cleanup_archive_residue_step() {
      RESIDUE_ARCHIVES=$((RESIDUE_ARCHIVES + 1))
      ORDER+="residue;"
      [[ "$TEST_CASE" != "archive-residue-failure" ]] || return 1
      [[ "$TEST_CASE" != "new-dirt-after-archive" || "$RESIDUE_ARCHIVES" -eq 1 ]] || return 1
      printf '%s\n' "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/retired-arm-residue/manifest.json" > "$CASE_DIR/archive-location"
    }
    check_challenge_sibling_merged() { [[ "$TEST_CASE" == "sibling-merged-unpublished" ]]; }
    archive_stage_artifacts() {
      ORDER+="archive;"
      [[ "$TEST_CASE" != "archive-failure" ]] || return 1
      mkdir -p "$REPO_DIR/.wavemill/evals/artifacts/$1"
      cp "$WORKTREE_ROOT/$2/features/$2/.challenge-aborted.json" "$REPO_DIR/.wavemill/evals/artifacts/$1/.challenge-aborted.json"
      cp "$WORKTREE_ROOT/$2/features/$2/.coding-failure-handoff.json" "$REPO_DIR/.wavemill/evals/artifacts/$1/.coding-failure-handoff.json"
    }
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
    _tmux_task_window_target() { printf "%s\n" "@31"; }
    _tmux_target_join() { printf "%s\n" "$2"; }
    _tmux_window_target_exists() {
      [[ "$TEST_CASE" == "persistent-window" && "$KILLED" -eq 1 ]]
    }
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
        "status --porcelain")
          case "$TEST_CASE" in
            dirty-archive|new-dirt-after-archive) printf " M shared/lib/coding-output.ts\\n" ;;
          esac
          return 0
          ;;
        "reset --hard") ORDER+="reset;"; return 0 ;;
        "clean -fdx") ORDER+="clean;"; return 0 ;;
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
            *demo-challenger*) printf "%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ;;
            *auto/integration*) printf "%s\n" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ;;
            *) printf "%s\n" "cccccccccccccccccccccccccccccccccccccccc" ;;
          esac
          return 0
          ;;
        "merge-base --is-ancestor")
          [[ "$TEST_CASE" != "preserved-local-work" && "$TEST_CASE" != "sibling-merged-unpublished" ]]
          return $?
          ;;
        "rev-list --count")
          if [[ "$TEST_CASE" == "preserved-local-work" || "$TEST_CASE" == "sibling-merged-unpublished" ]]; then
            printf "1\n"
          else
            printf "0\n"
          fi
          return 0
          ;;
        "rev-list "*)
          if [[ "$TEST_CASE" == "preserved-local-work" || "$TEST_CASE" == "sibling-merged-unpublished" ]]; then
            printf "%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          fi
          return 0
          ;;
        "ls-remote --heads") return 0 ;;
        "push origin") ORDER+="push:${3:-};" ; return 0 ;;
        "branch -D"|"branch -d") ORDER+="git-branch;" ; return 0 ;;
        "worktree prune") return 0 ;;
      esac
      return 0
    }

    cleanup_aborted_challenge_arm "$ISSUE" "$SLUG" "test abort" || true
    printf "order=%s\n" "$ORDER"
    printf "present=%s\n" "$(jq -r "has(\"tasks\") and (.tasks | has(\"$ISSUE\"))" "$STATE_FILE")"
    printf "status=%s\n" "$(jq -r ".tasks[\"$ISSUE\"].status" "$STATE_FILE")"
    printf "phase=%s\n" "$(jq -r ".tasks[\"$ISSUE\"].phase" "$STATE_FILE")"
    printf "cleaned=%s\n" "$(monitor_task_registered "$ISSUE" || echo 1)"
    printf "git_calls=%s\n" "$GIT_CALLS"
    printf "attention=%s\n" "$ATTENTION"
    printf "coding_guidance=%s\n" "$(coding_failure_next_action "$ISSUE" "$SLUG" "task/$SLUG")"
    printf "skip_eval=%s\n" "$(should_skip_post_completion_eval "$ISSUE" "" "task/$SLUG" "$SLUG" && echo yes || echo no)"
    [[ -f "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.challenge-aborted.json" ]] && printf "archived_abort=yes\n"
    [[ -f "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.coding-failure-handoff.json" ]] && printf "archived_handoff=yes\n"
    true
  '
}

output="$(run_cleanup_case success)"
[[ "$output" == *"order=state;tmux;archive;git-worktree;git-branch;state;"* ]] || { echo "$output"; echo "cleanup did not quiesce the writer before archiving" >&2; exit 1; }
[[ "$output" == *"present=false"* ]] || { echo "$output"; echo "task state was not removed" >&2; exit 1; }
[[ "$output" == *"cleaned=1"* ]] || { echo "$output"; echo "task not marked cleaned" >&2; exit 1; }
[[ "$output" == *"skip_eval=yes"* ]] || { echo "$output"; echo "eval guard did not skip" >&2; exit 1; }
[[ "$output" == *"archived_abort=yes"* && "$output" == *"archived_handoff=yes"* ]] || { echo "$output"; echo "failure artifacts missing" >&2; exit 1; }
[[ "$output" == *"coding_guidance=the coding agent settled without recording a terminal result; inspect the worktree"* && "$output" != *"durable commits beyond base are preserved"* ]] || { echo "$output"; echo "base-head failure guidance claimed durable commits" >&2; exit 1; }

output="$(run_cleanup_case persistent-window)"
[[ "$output" == *"present=true"* ]] || { echo "$output"; echo "persistent window should keep task state" >&2; exit 1; }
[[ "$output" == *"status=aborted"* ]] || { echo "$output"; echo "persistent window did not terminalize" >&2; exit 1; }
[[ "$output" == *"phase=aborted"* ]] || { echo "$output"; echo "persistent window phase not terminal" >&2; exit 1; }
[[ "$output" == *"attention=needs-user"* ]] || { echo "$output"; echo "persistent window did not request attention" >&2; exit 1; }
[[ "$output" != *"git-worktree"* ]] || { echo "$output"; echo "persistent window should not remove worktree" >&2; exit 1; }

output="$(run_cleanup_case preserved-local-work)"
[[ "$output" == *"present=true"* ]] || { echo "$output"; echo "preserved local work should keep task state" >&2; exit 1; }
[[ "$output" == *"status=aborted"* ]] || { echo "$output"; echo "preserved local work did not terminalize" >&2; exit 1; }
[[ "$output" == *"phase=aborted"* ]] || { echo "$output"; echo "preserved local work phase not terminal" >&2; exit 1; }
[[ "$output" == *"attention=needs-user"* ]] || { echo "$output"; echo "preserved local work did not request attention" >&2; exit 1; }
[[ "$output" != *"cleaned=1"* ]] || { echo "$output"; echo "preserved local work should not be marked cleaned" >&2; exit 1; }
[[ "$output" != *"push:"* ]] || { echo "$output"; echo "unmerged sibling must not archive-and-abandon" >&2; exit 1; }

# HOK-3089: a PR-less aborted arm whose sibling merged is archived, then reaped.
output="$(run_cleanup_case sibling-merged-unpublished)"
[[ "$output" == *"push:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:refs/archive/wavemill/HOK-2839_c;git-worktree;git-branch;"* ]] || { echo "$output"; echo "sibling-merged arm was not archived before removal" >&2; exit 1; }
[[ "$output" == *"present=false"* ]] || { echo "$output"; echo "sibling-merged arm state was not removed" >&2; exit 1; }
[[ "$output" == *"coding_guidance=the coding agent settled without recording a terminal result; durable commits beyond base are preserved"* ]] || { echo "$output"; echo "commit-backed failure guidance omitted preserved commits" >&2; exit 1; }

output="$(run_cleanup_case archive-failure)"
[[ "$output" == *"order=state;tmux;archive;"* && "$output" == *"present=true"* && "$output" != *"git-worktree"* ]] || { echo "$output"; echo "archive failure released task resources after teardown" >&2; exit 1; }


output="$(run_cleanup_case dirty-archive)"
[[ "$output" == *"order=state;tmux;residue;archive;"* && "$output" == *"present=true"* ]] \
  && [[ "$output" != *"reset;"* && "$output" != *"clean;"* && "$output" != *"git-worktree;"* ]] \
  || { echo "$output"; echo "dirty residue was not retained after its durable archive" >&2; exit 1; }

output="$(run_cleanup_case new-dirt-after-archive)"
[[ "$output" == *"order=state;tmux;residue;archive;"* && "$output" == *"present=true"* && "$output" != *"reset;"* && "$output" != *"git-worktree"* ]] || { echo "$output"; echo "new residue after the archive was not retained before destructive cleanup" >&2; exit 1; }

output="$(run_cleanup_case archive-residue-failure)"
[[ "$output" == *"order=state;tmux;residue;"* && "$output" == *"present=true"* && "$output" != *"reset;"* && "$output" != *"git-worktree"* ]] || { echo "$output"; echo "residue archive failure released task resources after teardown" >&2; exit 1; }

# HOK-3528 incident replay: use the sanitized fixture to create the same
# eight tracked edits plus an untracked coding artifact in a real Git worktree.
# The residue archive must contain both forms of output and cleanup must leave
# the tree intact for the later monitor pass instead of reset/cleaning it.
real_fixture="${INCIDENT_FIXTURE:-$REPO_DIR/tests/fixtures/incident-replay/real/hok3528-dirty-reap/incident.json}"
tracked_count="$(jq -r '.incident.metadata.modifiedTrackedFiles' "$real_fixture")"
[[ "$tracked_count" == "8" ]] || { echo "fixture tracked-file count changed: $tracked_count" >&2; exit 1; }
real_repo="$tmp/hok3528-real-worktree"
mkdir -p "$real_repo/shared/lib" "$real_repo/tests"
git init -q -b auto/integration "$real_repo"
git -C "$real_repo" config user.email test@example.com
git -C "$real_repo" config user.name "Wavemill test"
for n in $(seq 1 "$tracked_count"); do
  if (( n <= 4 )); then path="$real_repo/shared/lib/recovered-$n.ts"; else path="$real_repo/tests/recovered-$n.test.ts"; fi
  printf 'base %s\n' "$n" > "$path"
done
git -C "$real_repo" add shared tests
git -C "$real_repo" commit -qm seed
git -C "$real_repo" checkout -qb task/aborted-challenge-dirty-coding-output
for n in $(seq 1 "$tracked_count"); do
  if (( n <= 4 )); then path="$real_repo/shared/lib/recovered-$n.ts"; else path="$real_repo/tests/recovered-$n.test.ts"; fi
  printf 'uncommitted coding output %s\n' "$n" >> "$path"
done
printf 'untracked coding output\n' > "$real_repo/coding-output.txt"
archive_json="$(npx tsx "$REPO_DIR/tools/archive-task-residue.ts" --issue HOK-FIXTURE-3528_c --worktree "$real_repo" --repo-dir "$real_repo" --branch task/aborted-challenge-dirty-coding-output --base-branch auto/integration)"
archive_path="$(printf '%s' "$archive_json" | jq -r '.archivePath // empty')"
[[ -n "$archive_path" && -f "$archive_path/index.json" && -f "$archive_path/diff.patch" ]] || { echo "$archive_json"; echo "real fixture did not produce a durable residue archive" >&2; exit 1; }
[[ "$(jq -r '.untrackedCount' "$archive_path/index.json")" == "1" ]] || { echo "real fixture archive missed untracked output" >&2; exit 1; }
grep -q 'uncommitted coding output 1' "$archive_path/diff.patch" || { echo "real fixture archive missed tracked diff" >&2; exit 1; }
[[ -f "$archive_path/untracked/coding-output.txt" ]] || { echo "real fixture archive missed untracked file" >&2; exit 1; }
[[ -n "$(git -C "$real_repo" status --porcelain)" ]] || { echo "real fixture cleanup erased the dirty worktree" >&2; exit 1; }

echo "aborted-challenge-cleanup test passed"
