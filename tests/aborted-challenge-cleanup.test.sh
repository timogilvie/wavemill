#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"
STAGE_TEARDOWN_SCRIPT="$REPO_DIR/shared/lib/stage-teardown.sh"
DEFAULT_FIXTURE="$REPO_DIR/tests/fixtures/incident-replay/real/hok3528-dirty-reap/incident.json"
INCIDENT_FIXTURE="${1:-$DEFAULT_FIXTURE}"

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
  extract_function "$COMMON_SCRIPT" "terminal_inbox_cleanup_active"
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
  # HOK-3528: the archive step and the verified release run for real in the
  # real-worktree cases below; the stubbed cases override both.
  extract_function "$COMMON_SCRIPT" "cleanup_archive_residue_step"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_release_archived_residue"
  printf '\n'
  extract_function "$MONITOR_SCRIPT_FILE" "cleanup_quarantined_no_pr_challenge_arm"
  printf '\n'
  # The release only hands a registered worktree to git.
  printf 'source %q\n' "$REPO_DIR/shared/lib/task-worktree-resolver.sh"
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
  extract_function "$COMMON_SCRIPT" "cleanup_hold_head"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_decision_mark_spent"
  printf '\n'
  printf 'source %q\n' "$REPO_DIR/shared/lib/transient-marker.sh"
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
  extract_function "$(dirname "$MONITOR_SCRIPT_FILE")/monitor-async-jobs.sh" "cleanup_decision_marker_sibling_merged"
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
    RELEASED=0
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
    cleanup_release_archived_residue() { ORDER+="release;"; RELEASED=1; }
    cleanup_decision_marker_sibling_merged() { [[ "$TEST_CASE" == "sibling-merged-unpublished" ]]; }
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
            new-dirt-after-archive) [[ "$RELEASED" -eq 1 ]] && printf " M shared/lib/new-output.ts\\n" ;;
          esac
          return 0
          ;;
        "stash push") ORDER+="stash;"; return 0 ;;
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
[[ "$output" == *"coding_guidance=the coding agent settled without recording a terminal result. Inspect the worktree"* && "$output" != *"ommits beyond base are preserved"* ]] || { echo "$output"; echo "base-head failure guidance claimed durable commits" >&2; exit 1; }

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
[[ "$output" == *"coding_guidance=the coding agent settled without recording a terminal result. Durable commits beyond base are preserved"* ]] || { echo "$output"; echo "commit-backed failure guidance omitted preserved commits" >&2; exit 1; }

output="$(run_cleanup_case archive-failure)"
[[ "$output" == *"order=state;tmux;archive;"* && "$output" == *"present=true"* && "$output" != *"git-worktree"* ]] || { echo "$output"; echo "archive failure released task resources after teardown" >&2; exit 1; }


output="$(run_cleanup_case dirty-archive)"
[[ "$output" == *"order=state;tmux;residue;archive;release;git-worktree;git-branch;state;"* && "$output" == *"present=false"* ]] \
  && [[ "$output" != *"reset;"* && "$output" != *"clean;"* && "$output" != *"stash;"* ]] \
  || { echo "$output"; echo "archived dirty residue was not safely reaped" >&2; exit 1; }

output="$(run_cleanup_case new-dirt-after-archive)"
[[ "$output" == *"order=state;tmux;residue;archive;release;"* && "$output" == *"present=true"* && "$output" != *"reset;"* && "$output" != *"clean;"* && "$output" != *"git-worktree"* ]] || { echo "$output"; echo "new residue after the release was not retained before destructive cleanup" >&2; exit 1; }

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


# ---------------------------------------------------------------------------
# HOK-3528 race-safe finalization, on real Git worktrees.
#
# These cases run two monitor passes against a real repository, a real bare
# origin and a real `git worktree`:
#   pass 1 (escalation)  cleanup_quarantined_no_pr_challenge_arm, the call
#                        every quarantine emitter makes in the pass that
#                        escalates the arm.
#   pass 2 (later)       cleanup_aborted_challenge_arm ->
#                        cleanup_archive_residue_step (the real
#                        archive-task-residue tool) ->
#                        cleanup_release_archived_residue ->
#                        safe_remove_task_worktree_and_branch.
# Nothing in Git is stubbed. Only the seams outside this path are: the
# cleanup verdict (pinned to archive-and-reap), tmux, and the state writer.
#
# A "late writer" is injected at the two points where the old reset/clean and
# the interim stash could lose work: after the archive completes (before the
# release) and after the release (inside the final guard, before removal).
# ---------------------------------------------------------------------------
# shellcheck source=lib/state-fixtures.sh
source "$SCRIPT_DIR/lib/state-fixtures.sh"

real_driver="$tmp/real-worktree-driver.sh"
cat > "$real_driver" <<'DRIVER'
set -euo pipefail
source "$CLEANUP_FILE"

SESSION="wavemill"
ISSUE="HOK-FIXTURE-3528_c"
SLUG="aborted-challenge-dirty-coding-output"
ORIGIN_DIR="$CASE_DIR/origin.git"
REPO_DIR="$CASE_DIR/repo"
WORKTREE_ROOT="$CASE_DIR/worktrees"
STATE_FILE="$CASE_DIR/state.json"
MILL_LOG_FILE="$CASE_DIR/mill.log"
BASE_BRANCH="auto/integration"
WT="$WORKTREE_ROOT/$SLUG"
BRANCH="task/$SLUG"
: > "$MILL_LOG_FILE"
: > "$CASE_DIR/warn.log"

tracked_path() {
  if (( $1 <= 4 )); then printf 'shared/lib/recovered-%s.ts\n' "$1"; else printf 'tests/recovered-%s.test.ts\n' "$1"; fi
}

git init -q --bare "$ORIGIN_DIR"
git init -q -b auto/integration "$REPO_DIR"
git -C "$REPO_DIR" config user.email test@example.com
git -C "$REPO_DIR" config user.name "Wavemill test"
mkdir -p "$REPO_DIR/shared/lib" "$REPO_DIR/tests" "$REPO_DIR/assets"
for n in $(seq 1 "$TRACKED_COUNT"); do printf 'base %s\n' "$n" > "$REPO_DIR/$(tracked_path "$n")"; done
printf '\000\001\002\003' > "$REPO_DIR/assets/blob.bin"
git -C "$REPO_DIR" add shared tests assets
git -C "$REPO_DIR" commit -qm seed
git -C "$REPO_DIR" remote add origin "$ORIGIN_DIR"
git -C "$REPO_DIR" push -q origin auto/integration
printf '%s\n' '{"cleanup":{"branchDeletion":{"enabled":true}}}' > "$REPO_DIR/.wavemill-config.json"
mkdir -p "$WORKTREE_ROOT"
git -C "$REPO_DIR" worktree add -q -b "$BRANCH" "$WT" auto/integration
git -C "$WT" config user.email test@example.com
git -C "$WT" config user.name "Wavemill test"

# The incident's residue: eight tracked edits at the launch base, plus an
# untracked coding artifact. A binary edit and a staged edit ride along so the
# release is proven on them too; the mill's own marker is declared output.
for n in $(seq 1 "$TRACKED_COUNT"); do printf 'uncommitted coding output %s\n' "$n" >> "$WT/$(tracked_path "$n")"; done
printf '\000\011\011\011\377' > "$WT/assets/blob.bin"
git -C "$WT" add "$(tracked_path 3)"
printf 'untracked coding output\n' > "$WT/coding-output.txt"
mkdir -p "$WT/features/$SLUG"
printf '{}\n' > "$WT/features/$SLUG/.needs-attention"
if [[ "$TEST_CASE" == "archive-churn" ]]; then
  git -C "$WT" commit -q -m "unpublished coding commit"
fi
if [[ "$TEST_CASE" == "staged-then-edited" || "$TEST_CASE" == "repeated-attempts" ]]; then
  printf 'edited again after staging\n' >> "$WT/$(tracked_path 3)"
fi
BASE_HEAD="$(git -C "$WT" rev-parse HEAD)"

log() { printf '%s\n' "$*" >> "$CASE_DIR/log.log"; }
log_warn() { printf '%s\n' "$*" >> "$CASE_DIR/warn.log"; }
set_window_attention_state() { printf '%s\n' "$2" > "$CASE_DIR/attention"; }
cleanup_decision_launch_job() { printf '%s' 'archive-and-reap'; }
effective_task_base_branch() { printf '%s\n' "$BASE_BRANCH"; }
wavemill_run_tool() {
  local tool="$1"; shift
  (cd "$INSTALL_DIR" && npx tsx "$INSTALL_DIR/tools/$tool" "$@")
}
read_state_value() {
  local default="$1"; shift
  jq -r "$@" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$default"
}
state_mutate() {
  local file="$1" filter="$2"; shift 2
  jq "$filter" "$@" "$file" > "$file.tmp"
  mv "$file.tmp" "$file"
}
get_task_meta() {
  jq -r --arg issue "$1" --arg field "$2" '.tasks[$issue][$field] // empty' "$STATE_FILE"
}
_tmux_task_window_target() { printf '%s\n' "@31"; }
_tmux_target_join() { printf '%s\n' "$2"; }
_tmux_window_target_exists() { return 1; }
tmux() { printf '%s\n' "$*" >> "$CASE_DIR/tmux.log"; return 0; }

late_commit() {
  git -C "$WT" commit -q --allow-empty -m "late commit after the archive"
  git -C "$WT" rev-parse HEAD > "$CASE_DIR/late-head"
}

# Injection point 1: the archive has completed, the release has not run.
archive_stage_artifacts() {
  case "$TEST_CASE" in
    dirt-after-archive)
      printf 'late untracked output\n' > "$WT/late-output.txt"
      printf 'late tracked edit\n' >> "$WT/$(tracked_path 1)"
      printf 'rewritten after the archive\n' > "$WT/coding-output.txt"
      ;;
    head-change-after-archive) late_commit ;;
  esac
  return 0
}
# Injection point 2a: the archive has run, before verified residue release.
cleanup_decision_marker_sibling_merged() {
  [[ "$TEST_CASE" == "head-change-after-release" || "$TEST_CASE" == "head-change-before-removal" ]] || return 1
  [[ "$TEST_CASE" == "head-change-before-removal" || -f "$CASE_DIR/late-head" ]] || late_commit
  # A merged sibling is the abandon authority that would otherwise archive
  # this head to refs/archive and delete the branch.
  return 0
}
# Injection point 2c: the release has succeeded, the removal has not started.
eval "real_release_archived_residue() $(declare -f cleanup_release_archived_residue | tail -n +2)"
cleanup_release_archived_residue() {
  real_release_archived_residue "$@" || return $?
  [[ "$TEST_CASE" != "head-change-before-removal" ]] || late_commit
}
# Injection point 2b: inside the final guard, after its first dirty check.
wavemill_git_remote_with_timeout() {
  shift
  if [[ "$TEST_CASE" == "dirt-after-release" && ! -f "$WT/late-output.txt" ]]; then
    printf 'late untracked output\n' > "$WT/late-output.txt"
  fi
  git "$@"
}

declare -Ag BRANCH_BY_ISSUE=()
BRANCH_BY_ISSUE["$ISSUE"]="$BRANCH"

# Pass 1 is the escalation pass: the incident's retry-exhausted coding stage
# quarantines the arm. It may terminalize the row and nothing else.
cleanup_quarantined_no_pr_challenge_arm "$ISSUE" "$WT/features/$SLUG" "coding" "retry exhausted:coding-exited-without-result"
printf 'pass1_status=%s\n' "$(jq -r --arg i "$ISSUE" '.tasks[$i].status' "$STATE_FILE")"
printf 'pass1_resources=%s\n' "$([[ -d "$WT" && ! -s "$CASE_DIR/tmux.log" ]] && git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$BRANCH" && echo held || echo released)"
printf 'pass1_dirty=%s\n' "$(git -C "$WT" status --porcelain --untracked-files=all | grep -vc '^?? features/' || true)"
printf 'pass1_archives=%s\n' "$(find "$REPO_DIR/.wavemill/evals/artifacts" -name index.json 2>/dev/null | wc -l | tr -d ' ')"

# Pass 2 is the later cleanup pass.
rc=0
for attempt in $(seq 1 "$ATTEMPTS"); do
  if [[ "$TEST_CASE" == "repeated-attempts" ]]; then
    # The mill rewrites its own markers between passes; that is not residue.
    printf '{"attempt":%s}\n' "$attempt" > "$WT/features/$SLUG/.needs-attention"
    [[ "$attempt" -ne 3 ]] || printf 'edited between attempts\n' >> "$WT/$(tracked_path 1)"
  fi
  rc=0
  cleanup_aborted_challenge_arm "$ISSUE" "$SLUG" "aborted challenge retry" || rc=$?
done
printf 'archive_dirs=%s\n' "$(find "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/retired-arm-residue" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
printf 'archived_logs=%s\n' "$(grep -c 'task residue archived at' "$CASE_DIR/log.log" || true)"
printf 'reused_logs=%s\n' "$(grep -c 'task residue archive reused at' "$CASE_DIR/log.log" || true)"

archive="$(find "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/retired-arm-residue" -name index.json 2>/dev/null | sort | tail -1)"
archive="${archive%/index.json}"
printf 'rc=%s\n' "$rc"
printf 'archive=%s\n' "$archive"
printf 'worktree=%s\n' "$([[ -d "$WT" ]] && echo present || echo gone)"
printf 'branch=%s\n' "$(git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$BRANCH" && echo present || echo gone)"
printf 'branch_head=%s\n' "$(git -C "$REPO_DIR" rev-parse --verify --quiet "refs/heads/$BRANCH" || true)"
printf 'base_head=%s\n' "$BASE_HEAD"
printf 'late_head=%s\n' "$(cat "$CASE_DIR/late-head" 2>/dev/null || true)"
printf 'state=%s\n' "$(jq -r --arg i "$ISSUE" 'if .tasks[$i] then "present:" + (.tasks[$i].status // "") else "removed" end' "$STATE_FILE")"
printf 'attention=%s\n' "$(cat "$CASE_DIR/attention" 2>/dev/null || true)"
printf 'archive_ref=%s\n' "$(git -C "$ORIGIN_DIR" for-each-ref --format='%(refname)' refs/archive | head -1)"
if [[ -d "$WT" ]]; then
  printf 'wt_status<<\n%s\n>>\n' "$(git -C "$WT" status --porcelain --untracked-files=all | grep -v '^?? features/' || true)"
  printf 'late_untracked=%s\n' "$(cat "$WT/late-output.txt" 2>/dev/null || true)"
  printf 'coding_output=%s\n' "$(cat "$WT/coding-output.txt" 2>/dev/null || true)"
  printf 'tracked1_tail=%s\n' "$(tail -1 "$WT/$(tracked_path 1)")"
  printf 'tracked3_tail=%s\n' "$(tail -1 "$WT/$(tracked_path 3)")"
fi
if [[ -n "$archive" ]]; then
  # The archive must restore the residue onto a clean checkout of the base.
  restore="$CASE_DIR/restore"
  git -C "$REPO_DIR" worktree add -q --detach "$restore" "$BASE_HEAD"
  if git -C "$restore" apply "$archive/diff.patch" 2>/dev/null; then
    printf 'restored_tracked=%s\n' "$(git -C "$restore" status --porcelain | grep -c '^ M' || true)"
    printf 'restored_blob=%s\n' "$(od -An -tx1 "$restore/assets/blob.bin" | tr -d ' \n')"
  else
    printf 'restored_tracked=apply-failed\n'
  fi
  printf 'archived_untracked=%s\n' "$(cat "$archive/untracked/coding-output.txt" 2>/dev/null || true)"
fi
printf 'warn<<\n%s\n>>\n' "$(cat "$CASE_DIR/warn.log")"
DRIVER

real_fixture="${INCIDENT_FIXTURE:-$REPO_DIR/tests/fixtures/incident-replay/real/hok3528-dirty-reap/incident.json}"
real_tracked_count="$(jq -r '.incident.metadata.modifiedTrackedFiles' "$real_fixture")"
[[ "$real_tracked_count" == "8" ]] || { echo "fixture tracked-file count changed: $real_tracked_count" >&2; exit 1; }

run_real_cleanup_case() {
  local test_case="$1" attempts="${2:-1}" case_dir
  mkdir -p "$tmp/real-$test_case"
  case_dir="$(cd "$tmp/real-$test_case" && pwd -P)"
  fixture_workflow_state "$case_dir/state.json" "HOK-FIXTURE-3528_c" \
    slug=aborted-challenge-dirty-coding-output \
    branch=task/aborted-challenge-dirty-coding-output \
    worktree="$case_dir/worktrees/aborted-challenge-dirty-coding-output" \
    status=active phase=coding challenge=true challengeRole=challenger \
    challengeAborted=terminal_stage_failure
  CASE_DIR="$case_dir" CLEANUP_FILE="$cleanup_file" TEST_CASE="$test_case" INSTALL_DIR="$REPO_DIR" \
    TRACKED_COUNT="$real_tracked_count" ATTEMPTS="$attempts" bash "$real_driver"
}

real_fail() { echo "$output"; echo "real worktree [$1]: $2" >&2; exit 1; }
# Every case: the escalation pass terminalizes and leaves all residue in place
# (8 tracked edits + binary edit + untracked artifact = 10 dirty paths).
assert_pass1_held() {
  [[ "$output" == *"pass1_status=aborted"* && "$output" == *"pass1_resources=held"* && "$output" == *"pass1_dirty=10"* && "$output" == *"pass1_archives=0"* ]] \
    || real_fail "$1" "the escalation pass did more than terminalize: worktree, branch, pane or dirt changed"
}
# Every retained case: worktree, branch and task row all survive, and the
# archive taken before the late writer still restores the original residue.
assert_retained() {
  [[ "$output" == *"worktree=present"* && "$output" == *"branch=present"* && "$output" == *"state=present:aborted"* && "$output" == *"attention=needs-user"* ]] \
    || real_fail "$1" "worktree, branch or task state was released"
  [[ "$output" == *"restored_tracked=9"* && "$output" == *"archived_untracked=untracked coding output"* ]] \
    || real_fail "$1" "the archive does not restore the original residue"
}

# 1. Clean archive: nothing changes after the archive, so the later pass
#    archives, releases exactly that residue, and reaps.
output="$(run_real_cleanup_case clean-archive)"
assert_pass1_held clean-archive
[[ "$output" == *"rc=0"* && "$output" == *"worktree=gone"* && "$output" == *"branch=gone"* && "$output" == *"state=removed"* ]] \
  || real_fail clean-archive "an archived, unchanged arm was not reaped"
[[ "$output" == *"restored_tracked=9"* && "$output" == *"restored_blob=00090909ff"* && "$output" == *"archived_untracked=untracked coding output"* ]] \
  || real_fail clean-archive "the reaped arm's residue is not restorable from its archive"

# 2. Dirt between archive and removal: a new file, a further edit to an
#    archived tracked file, and a rewrite of an archived untracked file. All
#    three survive in the retained worktree.
output="$(run_real_cleanup_case dirt-after-archive)"
assert_pass1_held dirt-after-archive
assert_retained dirt-after-archive
[[ "$output" == *"late_untracked=late untracked output"* && "$output" == *"tracked1_tail=late tracked edit"* && "$output" == *"coding_output=rewritten after the archive"* ]] \
  || real_fail dirt-after-archive "output written after the archive was destroyed"

# 3. Head change between archive and removal: the arm is retained at the new
#    head with its residue still in the tree.
output="$(run_real_cleanup_case head-change-after-archive)"
assert_pass1_held head-change-after-archive
assert_retained head-change-after-archive
late_head="$(sed -n 's/^late_head=//p' <<<"$output")"
[[ -n "$late_head" && "$output" == *"branch_head=$late_head"* && "$output" == *"coding_output=untracked coding output"* && "$output" == *"tracked1_tail=uncommitted coding output 1"* ]] \
  || real_fail head-change-after-archive "a commit made after the archive was not retained with its worktree"

# 4. Dirt after the release, inside the final guard: the released residue is
#    in the archive, the late file is retained by the guard's own re-check.
output="$(run_real_cleanup_case dirt-after-release)"
assert_pass1_held dirt-after-release
assert_retained dirt-after-release
[[ "$output" == *"late_untracked=late untracked output"* && "$output" == *$'wt_status<<\n?? late-output.txt\n>>'* ]] \
  || real_fail dirt-after-release "a file written during final verification was not retained"

# 5. Head change after the archive, with abandon authority (merged sibling):
#    the verified release must retain it before the final guard could push
#    a head the archive does not hold.
output="$(run_real_cleanup_case head-change-after-release)"
assert_pass1_held head-change-after-release
assert_retained head-change-after-release
late_head="$(sed -n 's/^late_head=//p' <<<"$output")"
[[ -n "$late_head" && "$output" == *"branch_head=$late_head"* && "$output" == *"archive_ref="$'\n'* && "$output" == *"head moved after the archive"* ]] \
  || real_fail head-change-after-release "a head that moved after the archive was abandoned instead of retained"

# 6. A path staged and then edited again: the archive holds only its worktree
#    version, so nothing is released, the index included.
output="$(run_real_cleanup_case staged-then-edited)"
assert_retained staged-then-edited
[[ "$output" == *"tracked3_tail=edited again after staging"* && "$output" == *"MM shared/lib/recovered-3.ts"* && "$output" == *"coding_output=untracked coding output"* ]] \
  || real_fail staged-then-edited "a staged-then-edited path was not retained with its index intact"

# 7. Head change between the verified release and the removal, with abandon
#    authority: only the final guard's expected head can catch this one.
output="$(run_real_cleanup_case head-change-before-removal)"
assert_pass1_held head-change-before-removal
assert_retained head-change-before-removal
late_head="$(sed -n 's/^late_head=//p' <<<"$output")"
[[ -n "$late_head" && "$output" == *"branch_head=$late_head"* && "$output" == *"archive_ref="$'\n'* && "$output" == *"local_head_changed"* ]] \
  || real_fail head-change-before-removal "a head that moved after the release was abandoned instead of retained"

# 8. HOK-3538: a retained arm is archived once per change. The release refuses
#    this arm, so four attempts see the same residue except for one edit.
output="$(run_real_cleanup_case repeated-attempts 4)"
[[ "$output" == *"worktree=present"* && "$output" == *"archive_dirs=2"$'\n'* && "$output" == *"archived_logs=2"$'\n'* && "$output" == *"reused_logs=2"$'\n'* ]] \
  || real_fail repeated-attempts "an unchanged retained arm was archived again"

# 9. HOK-3538 incident replay: the arm's unpublished commit keeps it retained
#    after its dirt was archived and released.
churn_fixture="$REPO_DIR/tests/fixtures/incident-replay/real/hok3538-residue-archive-churn/incident.json"
output="$(run_real_cleanup_case archive-churn "$(jq -r '.expected.cleanup.attempts' "$churn_fixture")")"
[[ "$output" == *"worktree=present"* && "$output" == *"$(jq -r '.incident.metadata.retentionReason' "$churn_fixture")"* \
  && "$output" == *"archive_dirs=$(jq -r '.expected.cleanup.archives' "$churn_fixture")"$'\n'* ]] \
  || real_fail archive-churn "the recorded archive churn recurred"

echo "aborted-challenge-cleanup test passed"
