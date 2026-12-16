#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMON_SCRIPT="$REPO_ROOT/shared/lib/wavemill-common.sh"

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

helper_file="$tmp/safe-cleanup-helper.sh"
{
  cat "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh"
  printf 'source %q\n' "$(dirname "$COMMON_SCRIPT")/task-identity.sh"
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
  extract_function "$COMMON_SCRIPT" "wavemill_tool_path"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_run_tool"
  printf '\n'
  printf 'declare -gA _WAVEMILL_CHANGE_ID_CACHE=()\n'
  extract_function "$COMMON_SCRIPT" "change_identity_fresh"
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
  extract_function "$COMMON_SCRIPT" "wavemill_task_worktree_identity"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_orphan_dir_scan"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_branch_content_matches_base"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_orphan_dir_in_bounds"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_remove_orphan_task_dir"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_path"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_disposition"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_mill_owned_dirty_line"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_worktree_dirty_status"
  printf '\n'
  extract_function "$(dirname "$COMMON_SCRIPT")/mill-owned-paths.sh" "wavemill_discard_mill_owned_untracked"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_fetch_pr_terminal_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_record_pr_delivery_evidence"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_record_cleanup_decision"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "_wavemill_build_cleanup_evidence_json"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "terminal_inbox_cleanup_active"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "cleanup_task_is_solo"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "wavemill_classify_task_cleanup"
  printf '\n'
  extract_function "$COMMON_SCRIPT" "safe_remove_task_worktree_and_branch"
} > "$helper_file"

fail() {
  echo "$1" >&2
  exit 1
}

setup_repo() {
  local case_name="$1"
  local case_dir="$tmp/$case_name"
  local origin="$case_dir/origin.git"
  local repo="$case_dir/repo"

  mkdir -p "$case_dir"
  git init --bare "$origin" >/dev/null
  git clone "$origin" "$repo" >/dev/null 2>&1
  jq -n '{cleanup:{branchDeletion:{enabled:true}}}' > "$repo/.wavemill-config.json"
  git -C "$repo" config user.email "test@example.com"
  git -C "$repo" config user.name "Wavemill Test"
  git -C "$repo" checkout -b auto/integration >/dev/null 2>&1
  printf 'base\n' > "$repo/README.md"
  git -C "$repo" add README.md
  git -C "$repo" commit -m "base" >/dev/null
  git -C "$repo" push -u origin auto/integration >/dev/null 2>&1
  printf '%s\n' "$repo"
}

add_task_worktree() {
  local repo="$1" branch="$2" wt_dir="$3"
  git -C "$repo" branch "$branch" auto/integration
  git -C "$repo" worktree add "$wt_dir" "$branch" >/dev/null 2>&1
}

commit_in_worktree() {
  local wt_dir="$1" file_name="$2" message="$3"
  printf '%s\n' "$message" > "$wt_dir/$file_name"
  git -C "$wt_dir" add "$file_name"
  git -C "$wt_dir" commit -m "$message" >/dev/null
}

run_helper() {
  local repo="$1" wt_dir="$2" branch="$3" base_branch="${4:-auto/integration}" caller="${5:-test}"
  local issue="${6:-}" pr="${7:-}" gh_fixture="${8:-}" gate="${9:-}"
  REPO_DIR="$repo" WT_DIR="$wt_dir" BRANCH="$branch" BASE="$base_branch" CALLER="$caller" \
  ISSUE_ARG="$issue" PR_ARG="$pr" GH_FIXTURE="$gh_fixture" GATE="$gate" HELPER_FILE="$helper_file" \
  TOOLS_DIR="${TOOLS_DIR:-$REPO_ROOT/tools}" WORKTREE_ROOT="$(dirname "$wt_dir")" bash -lc '
    set -euo pipefail
    source "$HELPER_FILE"
    MILL_LOG_FILE="$REPO_DIR/mill.log"
    LOG_OUTPUT=""
    WARN_OUTPUT=""
    [[ -n "$GATE" ]] && export WAVEMILL_PR_AWARE_CLEANUP="$GATE"
    completion_reason=""
    [[ "${TERMINAL_INBOX_CLEANUP:-0}" == "1" ]] && completion_reason="operator terminal inbox cleanup"
    cleanup_decision_action="${CLEANUP_DECISION_ACTION:-}"
    log() { LOG_OUTPUT+="$*\n"; }
    log_warn() { WARN_OUTPUT+="$*\n"; }
    _with_timeout() { shift; "$@"; }
    gh() {
      [[ -n "$GH_FIXTURE" && -f "$GH_FIXTURE" ]] || return 1
      cat "$GH_FIXTURE"
    }
    set +e
    safe_remove_task_worktree_and_branch "$WT_DIR" "$BRANCH" "$BASE" "$CALLER" "$ISSUE_ARG" "$PR_ARG"
    rc=$?
    set -e
    printf "rc=%s\n" "$rc"
    printf "outcome=%s\n" "${WAVEMILL_CLEANUP_OUTCOME:-}"
    printf "logs=%s\n" "$(printf "%s" "$LOG_OUTPUT" | tr "\n" ";")"
    printf "warns=%s\n" "$(printf "%s" "$WARN_OUTPUT" | tr "\n" ";")"
  '
}

branch_exists() {
  git -C "$1" show-ref --verify --quiet "refs/heads/$2"
}

marker_path() {
  local repo="$1" branch="$2"
  printf '%s/.wavemill/incidents/preserved-branches/%s.json\n' "$repo" "${branch//\//__}"
}

decision_path() {
  local repo="$1" branch="$2"
  printf '%s/.wavemill/incidents/cleanup-decisions/%s.json\n' "$repo" "${branch//\//__}"
}

# Locate a record by its JSON `branch` field rather than by filename. Long
# branches get a bounded hashed filename (HOK-3208), so readers must not
# assume "${branch//\//__}.json".
record_for_branch() {
  local dir="$1" branch="$2" file
  for file in "$dir"/*.json; do
    [[ -f "$file" ]] || continue
    if [[ "$(jq -r '.branch // empty' "$file")" == "$branch" ]]; then
      printf '%s\n' "$file"
      return 0
    fi
  done
  return 1
}

# record_pr_fixture <path> <state> <mergedAt|null> <headRefOid> <baseRefName>
record_pr_fixture() {
  local path="$1" state="$2" merged_at="$3" head_oid="$4" base_ref="$5"
  jq -cn --arg state "$state" --arg mergedAt "$merged_at" --arg headOid "$head_oid" --arg baseRef "$base_ref" \
    '{number: 4242, state: $state,
      mergedAt: (if $mergedAt == "null" or $mergedAt == "" then null else $mergedAt end),
      headRefOid: (if $headOid == "" then null else $headOid end),
      headRefName: "task/fixture", baseRefName: $baseRef, mergeCommit: null}' > "$path"
}

assert_exists() {
  [[ -e "$1" ]] || fail "expected to exist: $1"
}

assert_absent() {
  [[ ! -e "$1" ]] || fail "expected to be absent: $1"
}

assert_contains() {
  local haystack="$1" needle="$2" label="$3"
  [[ "$haystack" == *"$needle"* ]] || fail "$label missing '$needle': $haystack"
}

case_unpushed_commits_retained() {
  local repo branch wt out marker
  repo="$(setup_repo unpushed)"
  branch="task/unpushed"
  wt="$tmp/unpushed/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "unpushed return"
  assert_contains "$out" "outcome=retain_unpublished" "unpushed outcome"
  branch_exists "$repo" "$branch" || fail "unpushed branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.reason' "$marker")" == "unpushed_commits" ]] || fail "unpushed marker reason mismatch"
  [[ "$(jq -r '.commitsAhead' "$marker")" == "1" ]] || fail "unpushed marker commitsAhead mismatch"
  [[ "$(jq -r '.classification' "$marker")" == "retain_unpublished" ]] || fail "unpushed marker classification mismatch"
  [[ "$(jq -r '.safeToDelete' "$marker")" == "false" ]] || fail "unpushed marker safeToDelete mismatch"
  [[ "$(jq -r '.operatorGuidance' "$marker")" == *"push the branch or explicitly abandon"* ]] || fail "unpushed marker guidance mismatch"
  assert_contains "$out" "PRESERVED_UNPUSHED_WORK" "unpushed warning"
}

case_pushed_unmerged_deleted() {
  local repo branch wt out marker
  repo="$(setup_repo pushed)"
  branch="task/pushed"
  wt="$tmp/pushed/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  git -C "$repo" fetch origin "$branch" >/dev/null 2>&1

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "pushed return"
  assert_contains "$out" "outcome=safe_exact_remote" "pushed outcome"
  branch_exists "$repo" "$branch" && fail "pushed branch was retained"
  assert_absent "$wt"
  assert_absent "$marker"
  assert_exists "$(decision_path "$repo" "$branch")"
  [[ "$(jq -r '.classification' "$(decision_path "$repo" "$branch")")" == "safe_exact_remote" ]] || fail "pushed decision classification mismatch"
}

case_merged_deleted() {
  local repo branch wt out marker
  repo="$(setup_repo merged)"
  branch="task/merged"
  wt="$tmp/merged/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$repo" merge --ff-only "$branch" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "merged return"
  assert_contains "$out" "outcome=safe_ancestor" "merged outcome"
  branch_exists "$repo" "$branch" && fail "merged branch was retained"
  assert_absent "$wt"
  assert_absent "$marker"
  assert_exists "$(decision_path "$repo" "$branch")"
  [[ "$(jq -r '.classification' "$(decision_path "$repo" "$branch")")" == "safe_ancestor" ]] || fail "merged decision classification mismatch"
  [[ "$(jq -r '.finalCheckPassed' "$(decision_path "$repo" "$branch")")" == "true" ]] || fail "merged decision finalCheckPassed mismatch"
}

# HOK-3208: a 250-byte branch (long issue-title slug + "-challenger") used to
# make the cleanup-decision temp file name exceed 255 bytes, so the authority
# record never persisted and cleanup fell back to retain_unverifiable forever.
case_long_branch_merged_deleted() {
  local repo branch slug wt out decision
  repo="$(setup_repo long-branch)"
  slug="$(printf 'challenge-pair-routes-drift-after-sealing-post-expansion-re-routing-%.0s' 1 2 3 4)"
  slug="${slug:0:234}-challenger"
  branch="task/$slug"
  (( ${#branch} == 250 )) || fail "long-branch fixture length is ${#branch}, expected 250"
  wt="$tmp/long-branch/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$repo" merge --ff-only "$branch" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=0" "long-branch return"
  assert_contains "$out" "outcome=safe_ancestor" "long-branch outcome"
  [[ "$out" != *"Failed to persist cleanup authority record"* ]] || fail "long-branch decision record failed to persist: $out"
  branch_exists "$repo" "$branch" && fail "long-branch branch was retained"
  assert_absent "$wt"
  decision="$(record_for_branch "$repo/.wavemill/incidents/cleanup-decisions" "$branch")" \
    || fail "long-branch decision record not found by branch field"
  (( $(basename "$decision" | LC_ALL=C wc -c) <= 247 )) || fail "long-branch decision filename too long: $decision"
  [[ "$(jq -r '.classification' "$decision")" == "safe_ancestor" ]] || fail "long-branch decision classification mismatch"
  [[ "$(jq -r '.safeToDelete' "$decision")" == "true" ]] || fail "long-branch decision safeToDelete mismatch"
  compgen -G "$repo/.wavemill/incidents/cleanup-decisions/.*" >/dev/null && fail "long-branch left a temp file behind"
  return 0
}

case_pushed_then_local_commit_retained() {
  local repo branch wt out marker
  repo="$(setup_repo pushed-then-local)"
  branch="task/pushed-then-local"
  wt="$tmp/pushed-then-local/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  git -C "$repo" fetch origin "$branch" >/dev/null 2>&1
  commit_in_worktree "$wt" "local.txt" "local"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pushed-then-local return"
  branch_exists "$repo" "$branch" || fail "pushed-then-local branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.reason' "$marker")" == "unpushed_commits" ]] || fail "pushed-then-local marker reason mismatch"
  [[ "$(jq -r '.verificationReason' "$marker")" == "remote_missing_local_head" ]] || fail "pushed-then-local verification reason mismatch"
  assert_contains "$out" "PRESERVED_UNPUSHED_WORK" "pushed-then-local warning"
}

case_stale_local_base_uses_origin_base() {
  local repo branch wt out marker
  repo="$(setup_repo stale-local-base)"
  branch="task/stale-local-base"
  wt="$tmp/stale-local-base/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$wt" push origin HEAD:auto/integration >/dev/null 2>&1

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "stale-local-base return"
  branch_exists "$repo" "$branch" && fail "stale-local-base branch was retained"
  assert_absent "$wt"
  assert_absent "$marker"
}

case_remote_verification_failure_preserved() {
  local repo branch wt out marker
  repo="$(setup_repo remote-verification-failure)"
  branch="task/remote-verification-failure"
  wt="$tmp/remote-verification-failure/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$repo" remote set-url origin "$tmp/remote-verification-failure/missing-origin.git"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "remote-verification-failure return"
  branch_exists "$repo" "$branch" || fail "remote-verification-failure branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.verificationReason' "$marker")" == base_fetch_failed:* ]] || fail "remote-verification-failure reason mismatch"
  assert_contains "$out" "PRESERVED_UNPUSHED_WORK" "remote-verification-failure warning"
}

case_no_new_commits_deleted() {
  local repo branch wt out marker
  repo="$(setup_repo no-new-commits)"
  branch="task/no-new-commits"
  wt="$tmp/no-new-commits/wt"
  add_task_worktree "$repo" "$branch" "$wt"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "no-new return"
  branch_exists "$repo" "$branch" && fail "no-new branch was retained"
  assert_absent "$wt"
  assert_absent "$marker"
}

case_dirty_worktree_retained() {
  local repo branch wt out marker
  repo="$(setup_repo dirty)"
  branch="task/dirty"
  wt="$tmp/dirty/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  printf 'dirty\n' > "$wt/dirty.txt"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "dirty return"
  assert_contains "$out" "outcome=retain_dirty" "dirty outcome"
  branch_exists "$repo" "$branch" || fail "dirty branch was deleted"
  assert_exists "$wt/dirty.txt"
  assert_exists "$marker"
  [[ "$(jq -r '.reason' "$marker")" == "dirty_worktree" ]] || fail "dirty marker reason mismatch"
  [[ "$(jq -r '.classification' "$marker")" == "retain_dirty" ]] || fail "dirty marker classification mismatch"
  assert_contains "$out" "PRESERVED_DIRTY_WORKTREE" "dirty warning"
}

# HOK-2972: the controller-owned observer artifact alone never makes a
# worktree dirty; cleanup proceeds and the artifact is migrated to the
# repository-level findings file rather than lost.
case_observer_artifact_only_cleaned() {
  local repo branch wt out
  repo="$(setup_repo observer-artifact)"
  branch="task/observer-artifact"
  wt="$tmp/observer-artifact/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  mkdir -p "$wt/.wavemill"
  printf '{"title":"finding"}\n' > "$wt/.wavemill/observer-findings.jsonl"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=0" "observer-artifact return"
  branch_exists "$repo" "$branch" && fail "observer-artifact branch was retained"
  assert_absent "$wt"
  assert_exists "$repo/.wavemill/observer-findings.jsonl"
  grep -q '"title":"finding"' "$repo/.wavemill/observer-findings.jsonl" \
    || fail "observer-artifact content was not migrated to the repo-level findings file"
}

# Any other untracked content - even next to the excluded artifact, even
# under .wavemill/ - still blocks destructive cleanup.
case_observer_artifact_plus_user_file_retained() {
  local repo branch wt out
  repo="$(setup_repo observer-artifact-dirty)"
  branch="task/observer-artifact-dirty"
  wt="$tmp/observer-artifact-dirty/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  mkdir -p "$wt/.wavemill"
  printf '{"title":"finding"}\n' > "$wt/.wavemill/observer-findings.jsonl"
  printf 'user work\n' > "$wt/.wavemill/notes.md"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=10" "observer-artifact-dirty return"
  assert_contains "$out" "outcome=retain_dirty" "observer-artifact-dirty outcome"
  branch_exists "$repo" "$branch" || fail "observer-artifact-dirty branch was deleted"
  assert_exists "$wt/.wavemill/notes.md"
  assert_exists "$wt/.wavemill/observer-findings.jsonl"
}

# The root prompt-registry log written by native-agent runs is telemetry, not
# task work: an untracked copy never retains a terminal worktree.
case_prompt_registry_untracked_cleaned() {
  local repo branch wt out
  repo="$(setup_repo prompt-registry-untracked)"
  branch="task/prompt-registry-untracked"
  wt="$tmp/prompt-registry-untracked/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  printf '{"templateName":"native-read-only-phase"}\n' > "$wt/prompt-registry.jsonl"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=0" "prompt-registry-untracked return"
  branch_exists "$repo" "$branch" && fail "prompt-registry-untracked branch was retained"
  assert_absent "$wt"
}

# A tracked modification remains task work even when its path is known as
# legacy telemetry; only untracked telemetry is migrated and discarded.
case_prompt_registry_tracked_modified_retained() {
  local repo branch wt out
  repo="$(setup_repo prompt-registry-tracked)"
  printf '{"templateName":"old"}\n' > "$repo/prompt-registry.jsonl"
  git -C "$repo" add prompt-registry.jsonl
  git -C "$repo" commit -m "accidental registry commit" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1
  branch="task/prompt-registry-tracked"
  wt="$tmp/prompt-registry-tracked/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  printf '{"templateName":"new"}\n' >> "$wt/prompt-registry.jsonl"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=10" "prompt-registry-tracked return"
  assert_contains "$out" "outcome=retain_dirty" "prompt-registry-tracked outcome"
  branch_exists "$repo" "$branch" || fail "prompt-registry-tracked branch was deleted"
  assert_exists "$wt/prompt-registry.jsonl"
}

# The exclusion is exact: real work next to the registry log still retains.
case_prompt_registry_plus_user_file_retained() {
  local repo branch wt out
  repo="$(setup_repo prompt-registry-dirty)"
  branch="task/prompt-registry-dirty"
  wt="$tmp/prompt-registry-dirty/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  printf '{"templateName":"native-read-only-phase"}\n' > "$wt/prompt-registry.jsonl"
  printf 'user work\n' > "$wt/notes.md"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=10" "prompt-registry-dirty return"
  assert_contains "$out" "outcome=retain_dirty" "prompt-registry-dirty outcome"
  branch_exists "$repo" "$branch" || fail "prompt-registry-dirty branch was deleted"
  assert_exists "$wt/notes.md"
  assert_exists "$wt/prompt-registry.jsonl"
}

# Shared topology for the PR-aware cases: a squash-delivered branch. The task
# branch is pushed, origin auto/integration is rewritten with a squash commit
# of the branch tip, and the remote task branch is deleted, so neither the
# ancestry proof nor the exact-remote proof can authorize deletion.
setup_squash_delivery() {
  local case_name="$1"
  local repo branch wt origin squash_tree squash_commit origin_base_tip
  repo="$(setup_repo "$case_name")"
  branch="task/$case_name"
  wt="$tmp/$case_name/wt"
  origin="$tmp/$case_name/origin.git"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  origin_base_tip="$(git -C "$repo" rev-parse auto/integration)"
  squash_tree="$(git -C "$wt" rev-parse "HEAD^{tree}")"
  squash_commit="$(git -C "$repo" commit-tree "$squash_tree" -p "$origin_base_tip" -m "feature (squash)")"
  git -C "$repo" push origin "$squash_commit:refs/heads/auto/integration" >/dev/null 2>&1
  git -C "$origin" update-ref -d "refs/heads/$branch"
  printf '%s\n' "$repo"
}

case_squash_pr_head_deleted() {
  local repo branch wt out marker decision head fixture
  repo="$(setup_squash_delivery squash-pr)"
  branch="task/squash-pr"
  wt="$tmp/squash-pr/wt"
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/squash-pr/pr.json"
  record_pr_fixture "$fixture" "MERGED" "2026-09-04T12:00:00Z" "$head" "auto/integration"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9001" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  decision="$(decision_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "squash-pr return"
  assert_contains "$out" "outcome=safe_terminal_pr_head" "squash-pr outcome"
  branch_exists "$repo" "$branch" && fail "squash-pr branch was retained despite exact PR head proof"
  assert_absent "$wt"
  assert_absent "$marker"
  assert_exists "$decision"
  [[ "$(jq -r '.classification' "$decision")" == "safe_terminal_pr_head" ]] || fail "squash-pr decision classification mismatch"
  [[ "$(jq -r '.prHeadOid' "$decision")" == "$head" ]] || fail "squash-pr decision prHeadOid mismatch"
  [[ "$(jq -r '.localHeadSha' "$decision")" == "$head" ]] || fail "squash-pr decision localHeadSha mismatch"
  [[ "$(jq -r '.prState' "$decision")" == "MERGED" ]] || fail "squash-pr decision prState mismatch"
  [[ "$(jq -r '.baseSha' "$decision")" != "" ]] || fail "squash-pr decision baseSha missing"
  [[ "$(jq -r '.caller' "$decision")" == "test" ]] || fail "squash-pr decision caller mismatch"
  [[ "$(jq -r '.finalCheckPassed' "$decision")" == "true" ]] || fail "squash-pr decision finalCheckPassed mismatch"
  [[ "$(jq -r '.safeToDelete' "$decision")" == "true" ]] || fail "squash-pr decision safeToDelete mismatch"
  [[ "$(jq -r '.issue' "$decision")" == "HOK-9001" ]] || fail "squash-pr decision issue mismatch"
  [[ "$(jq -r '.prNumber' "$decision")" == "4242" ]] || fail "squash-pr decision prNumber mismatch"
}

case_pr_head_mismatch_retained() {
  local repo branch wt out marker fixture
  repo="$(setup_squash_delivery squash-pr-mismatch)"
  branch="task/squash-pr-mismatch"
  wt="$tmp/squash-pr-mismatch/wt"
  fixture="$tmp/squash-pr-mismatch/pr.json"
  record_pr_fixture "$fixture" "MERGED" "2026-09-04T12:00:00Z" \
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" "auto/integration"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9002" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pr-mismatch return"
  assert_contains "$out" "outcome=retain_unpublished" "pr-mismatch outcome"
  branch_exists "$repo" "$branch" || fail "pr-mismatch branch was deleted despite differing PR head"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.classification' "$marker")" == "retain_unpublished" ]] || fail "pr-mismatch marker classification mismatch"
  [[ "$(jq -r '.verificationReason' "$marker")" == "unique_local_patch" ]] || fail "pr-mismatch marker verification reason mismatch"
  [[ "$(jq -r '.operatorGuidance' "$marker")" == *"not patch-equivalent"* ]] || fail "pr-mismatch marker guidance mismatch"
}

case_pr_closed_unmerged_retained() {
  local repo branch wt out marker fixture head
  repo="$(setup_squash_delivery squash-pr-closed)"
  branch="task/squash-pr-closed"
  wt="$tmp/squash-pr-closed/wt"
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/squash-pr-closed/pr.json"
  record_pr_fixture "$fixture" "CLOSED" "null" "$head" "auto/integration"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9003" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pr-closed return"
  assert_contains "$out" "outcome=retain_closed_unmerged" "pr-closed outcome"
  branch_exists "$repo" "$branch" || fail "pr-closed branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.classification' "$marker")" == "retain_closed_unmerged" ]] || fail "pr-closed marker classification mismatch"
  [[ "$(jq -r '.operatorGuidance' "$marker")" == *"closed without merging"* ]] || fail "pr-closed marker guidance mismatch"
  assert_contains "$out" "closed without merging" "pr-closed scenario guidance in warning"
}

case_pr_lookup_failure_retained() {
  local repo branch wt out marker
  repo="$(setup_squash_delivery squash-pr-lookup)"
  branch="task/squash-pr-lookup"
  wt="$tmp/squash-pr-lookup/wt"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9004" "4242" "")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pr-lookup return"
  assert_contains "$out" "outcome=retain_unverifiable" "pr-lookup outcome"
  branch_exists "$repo" "$branch" || fail "pr-lookup branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.classification' "$marker")" == "retain_unverifiable" ]] || fail "pr-lookup marker classification mismatch"
  [[ "$(jq -r '.verificationReason' "$marker")" == "pr_lookup_failed" ]] || fail "pr-lookup marker verification reason mismatch"
}

case_pr_base_mismatch_retained() {
  local repo branch wt out marker fixture head
  repo="$(setup_squash_delivery squash-pr-base)"
  branch="task/squash-pr-base"
  wt="$tmp/squash-pr-base/wt"
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/squash-pr-base/pr.json"
  record_pr_fixture "$fixture" "MERGED" "2026-09-04T12:00:00Z" "$head" "main"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9005" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pr-base return"
  assert_contains "$out" "outcome=retain_unverifiable" "pr-base outcome"
  branch_exists "$repo" "$branch" || fail "pr-base branch was deleted"
  assert_exists "$marker"
  [[ "$(jq -r '.verificationReason' "$marker")" == pr_base_mismatch:* ]] || fail "pr-base marker verification reason mismatch"
}

case_pr_gate_disabled_retained() {
  local repo branch wt out marker fixture head
  repo="$(setup_squash_delivery squash-pr-gated)"
  branch="task/squash-pr-gated"
  wt="$tmp/squash-pr-gated/wt"
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/squash-pr-gated/pr.json"
  record_pr_fixture "$fixture" "MERGED" "2026-09-04T12:00:00Z" "$head" "auto/integration"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-9006" "4242" "$fixture" "0")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "pr-gated return"
  assert_contains "$out" "outcome=retain_unpublished" "pr-gated outcome"
  branch_exists "$repo" "$branch" || fail "pr-gated branch was deleted with PR-aware authority disabled"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.verificationReason' "$marker")" == "remote_missing_local_head" ]] || fail "pr-gated marker verification reason mismatch"
}

case_protected_branch_refused() {
  local repo out
  repo="$(setup_repo protected)"
  out="$(run_helper "$repo" "$repo" "main")"
  assert_contains "$out" "rc=0" "protected return"
  assert_contains "$out" "Refusing to delete protected branch: main" "protected warning"
  assert_absent "$repo/.wavemill/incidents/preserved-branches/main.json"
}

case_branch_already_absent() {
  local repo out
  repo="$(setup_repo absent)"
  out="$(run_helper "$repo" "" "task/absent")"
  assert_contains "$out" "rc=0" "absent return"
}

case_unresolvable_base_preserved() {
  local repo branch wt out marker
  repo="$(setup_repo missing-base)"
  branch="task/missing-base"
  wt="$tmp/missing-base/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"

  out="$(run_helper "$repo" "$wt" "$branch" "missing/base")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "missing-base return"
  branch_exists "$repo" "$branch" || fail "missing-base branch was deleted"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.reason' "$marker")" == "unpushed_commits" ]] || fail "missing-base marker reason mismatch"
}

case_all_sites_refactored() {
  local non_helper_matches helper_matches
  non_helper_matches="$(grep -nE 'branch -[dD]|worktree remove --force|worktree remove' \
    "$REPO_ROOT/shared/lib/wavemill-mill.sh" \
    "$REPO_ROOT/shared/lib/wavemill-monitor.sh" \
    "$REPO_ROOT/shared/lib/wavemill-startup-runner.sh" || true)"
  [[ -z "$non_helper_matches" ]] || fail "unsafe cleanup remains outside helper: $non_helper_matches"

  helper_matches="$(extract_function "$COMMON_SCRIPT" "safe_remove_task_worktree_and_branch")"
  assert_contains "$helper_matches" "worktree remove" "helper worktree cleanup"
  assert_contains "$helper_matches" "branch \"\$branch_delete_flag\"" "helper branch cleanup"
  assert_contains "$helper_matches" "branch_delete_flag=\"-D\"" "helper force cleanup only after guard"
  assert_contains "$helper_matches" "wavemill_discard_mill_owned_untracked \"\$wt_dir\"" "helper mill-owned discard"
  assert_contains "$helper_matches" "worktree remove \"\$wt_dir\"" "helper preserves real dirt after mill-owned discard"
}

# Assertion 1 (HOK-3042/HOK-3033 shape): an orphan task directory (no task-local
# .git metadata; git rev-parse --show-toplevel would walk up to the parent
# wavemill repo) must not inherit dirt from that parent. It must be classified
# retain_orphan_dir with the identity_verification reason, never retain_dirty.
case_orphan_dir_no_git_metadata_retained() {
  local repo branch wt out marker parent_top
  repo="$(setup_repo orphan-nested)"
  branch="task/orphan-nested"
  wt="$repo/wavemill-worktrees/orphan-nested"
  # Dirty the parent repo so the ancestor walk would report dirty state.
  printf 'stray\n' > "$repo/parent-dirty.txt"
  mkdir -p "$wt"
  printf 'feature\n' > "$wt/feature.txt"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "orphan-nested return"
  assert_contains "$out" "outcome=retain_orphan_dir" "orphan-nested classified as retain_orphan_dir, not retain_dirty"
  assert_exists "$wt"
  assert_exists "$wt/feature.txt"
  assert_exists "$marker"
  [[ "$(jq -r '.reason' "$marker")" == "orphan_worktree" ]] || fail "orphan-nested marker reason mismatch"
  [[ "$(jq -r '.verificationReason' "$marker")" == no_git_metadata* ]] \
    || [[ "$(jq -r '.verificationReason' "$marker")" == toplevel_mismatch* ]] \
    || fail "orphan-nested verification reason should be identity-related, got: $(jq -r '.verificationReason' "$marker")"
  assert_contains "$out" "PRESERVED_ORPHAN_DIR" "orphan-nested warning"
}

# Orphan with an independent user file must be retained (allowlist scan flags
# the file).
case_orphan_dir_with_user_file_retained() {
  local repo branch wt out marker
  repo="$(setup_repo orphan-userfile)"
  branch="task/orphan-userfile"
  wt="$repo/wavemill-worktrees/orphan-userfile"
  mkdir -p "$wt/features/orphan-userfile"
  printf 'ok\n' > "$wt/features/orphan-userfile/task-packet.md"
  printf 'user notes\n' > "$wt/notes-from-user.md"

  out="$(run_helper "$repo" "$wt" "$branch")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "orphan-userfile return"
  assert_contains "$out" "outcome=retain_orphan_dir" "orphan-userfile outcome"
  assert_exists "$wt/notes-from-user.md"
  assert_exists "$marker"
  assert_contains "$out" "notes-from-user.md" "orphan-userfile scan lists the offending path"
}

# Orphan containing ONLY wavemill-generated artifacts must be classified
# retain_orphan_dir (no branch present) but the directory is safe to delete via
# the orphan removal path.
case_orphan_dir_wavemill_artifacts_removable() {
  local repo branch wt marker
  repo="$(setup_repo orphan-wavemill)"
  branch="task/orphan-wavemill"
  wt="$repo/wavemill-worktrees/orphan-wavemill"
  mkdir -p "$wt/features/orphan-wavemill" "$wt/.claude" "$wt/.wavemill"
  printf 'ok\n' > "$wt/features/orphan-wavemill/task-packet.md"
  printf '{}\n' > "$wt/.claude/settings.local.json"
  printf '{"title":"finding"}\n' > "$wt/.wavemill/observer-findings.jsonl"

  # Direct helper call: classification alone (branch does not exist).
  local out
  out="$(run_helper "$repo" "$wt" "$branch")"
  # With no branch and only allowlisted files, orphan removal path applies.
  # rc=0 with successful removal, or rc=10 retained-orphan (still safe: dir
  # unchanged). Either way the directory must not be misclassified as dirty.
  [[ "$out" == *"outcome=retain_dirty"* ]] && fail "orphan-wavemill misclassified as dirty"
  [[ "$out" == *"outcome=retain_orphan_dir"* || "$out" == *"outcome=safe_noop"* ]] \
    || fail "orphan-wavemill unexpected outcome: $out"
}

# Bounded-path refusal: wavemill_remove_orphan_task_dir must refuse when the
# path is outside WORKTREE_ROOT.
case_orphan_removal_refuses_outside_bounded_root() {
  local repo out root
  repo="$(setup_repo orphan-outside)"
  root="$tmp/orphan-outside/root"
  mkdir -p "$root"
  local target="$tmp/orphan-outside-external/wt"
  mkdir -p "$target"
  printf 'x\n' > "$target/junk"

  # Invoke removal helper directly through a subshell that sources the
  # extracted helpers.
  out="$(REPO_DIR="$repo" WT="$target" WORKTREE_ROOT="$root" HELPER_FILE="$helper_file" bash -lc '
    set -euo pipefail
    source "$HELPER_FILE"
    log() { true; }
    log_warn() { true; }
    _with_timeout() { shift; "$@"; }
    set +e
    wavemill_remove_orphan_task_dir "$WT" "task/orphan-outside"
    printf "rc=%s\n" "$?"
  ')"
  assert_contains "$out" "rc=1" "orphan removal must refuse path outside WORKTREE_ROOT"
  assert_exists "$target/junk"
}

# A later local commit whose patch appears on the authoritative base cannot be
# proven published by whole-head identity when it differs from the PR head.
# Generic cleanup retains that uncertainty; terminal inbox cleanup archives
# the head ref before reap under its settled-outcome decision.
case_post_pr_patch_equivalent_retained() {
  local repo branch wt out marker head_at_pr head_final fixture
  local squash_tree_a squash_commit_a
  local unique_tree_b unique_commit_b_delivered
  local origin_base_tip origin
  repo="$(setup_repo post-pr-equiv)"
  branch="task/post-pr-equiv"
  wt="$tmp/post-pr-equiv/wt"
  origin="$tmp/post-pr-equiv/origin.git"
  add_task_worktree "$repo" "$branch" "$wt"

  # Commit A on the task branch, push it and record its SHA as the PR head.
  commit_in_worktree "$wt" "featureA.txt" "featureA"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  head_at_pr="$(git -C "$wt" rev-parse HEAD)"

  # Simulate squash-delivery of A: origin auto/integration gets a squash
  # commit with A's tree; the remote task branch is removed.
  origin_base_tip="$(git -C "$repo" rev-parse auto/integration)"
  squash_tree_a="$(git -C "$wt" rev-parse HEAD^{tree})"
  squash_commit_a="$(git -C "$repo" commit-tree "$squash_tree_a" -p "$origin_base_tip" -m "featureA (squash)")"
  git -C "$repo" push origin "$squash_commit_a:refs/heads/auto/integration" >/dev/null 2>&1
  git -C "$origin" update-ref -d "refs/heads/$branch"

  # Local commit B on the task branch after PR head — introduces featureB.
  commit_in_worktree "$wt" "featureB.txt" "featureB"
  head_final="$(git -C "$wt" rev-parse HEAD)"
  unique_tree_b="$(git -C "$wt" rev-parse HEAD^{tree})"

  # ALSO deliver B to origin/auto/integration via a distinct commit SHA —
  # same tree diff (featureB.txt) but different commit metadata. This is
  # HOK-3018 shape: post-PR commit is delivered elsewhere.
  unique_commit_b_delivered="$(git -C "$repo" commit-tree "$unique_tree_b" -p "$squash_commit_a" -m "featureB (delivered)")"
  git -C "$repo" push origin "$unique_commit_b_delivered:refs/heads/auto/integration" >/dev/null 2>&1

  fixture="$tmp/post-pr-equiv/pr.json"
  # Full fixture including mergeCommit — patch-equivalence path requires a
  # non-empty merge SHA to authorize deletion.
  jq -cn --arg headOid "$head_at_pr" --arg mergeSha "$squash_commit_a" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-09-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/fixture",
      baseRefName: "auto/integration",
      mergeCommit: {oid: $mergeSha}}' > "$fixture"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3018" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  # The aggregate identity differs from the PR head, so this independent
  # cleanup path conservatively retains the local branch.
  assert_contains "$out" "rc=10" "post-pr-equiv return"
  assert_contains "$out" "outcome=retain_unpublished" "post-pr-equiv outcome"
  branch_exists "$repo" "$branch" || fail "post-pr-equiv branch removed without a head-identity proof"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.classification' "$marker")" == "retain_unpublished" ]] \
    || fail "post-pr-equiv decision classification mismatch"
}

# Assertion 3: a merged-PR task with a genuinely unique post-PR commit must
# be retained with the SHA visible.
case_post_pr_unique_commit_retained() {
  local repo branch wt out marker fixture head_at_pr squash_tree squash_commit origin_base_tip origin
  repo="$(setup_repo post-pr-unique)"
  branch="task/post-pr-unique"
  wt="$tmp/post-pr-unique/wt"
  origin="$tmp/post-pr-unique/origin.git"
  add_task_worktree "$repo" "$branch" "$wt"

  commit_in_worktree "$wt" "featureA.txt" "featureA"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  head_at_pr="$(git -C "$wt" rev-parse HEAD)"

  origin_base_tip="$(git -C "$repo" rev-parse auto/integration)"
  squash_tree="$(git -C "$wt" rev-parse HEAD^{tree})"
  squash_commit="$(git -C "$repo" commit-tree "$squash_tree" -p "$origin_base_tip" -m "featureA (squash)")"
  git -C "$repo" push origin "$squash_commit:refs/heads/auto/integration" >/dev/null 2>&1
  git -C "$origin" update-ref -d "refs/heads/$branch"

  # Post-PR unique commit with brand new content.
  commit_in_worktree "$wt" "unique.txt" "unique post-PR work"

  fixture="$tmp/post-pr-unique/pr.json"
  jq -cn --arg headOid "$head_at_pr" --arg mergeSha "$squash_commit" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-09-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/fixture",
      baseRefName: "auto/integration", mergeCommit: {oid: $mergeSha}}' > "$fixture"

  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3018U" "4242" "$fixture")"
  marker="$(marker_path "$repo" "$branch")"
  assert_contains "$out" "rc=10" "post-pr-unique return"
  assert_contains "$out" "outcome=retain_unpublished" "post-pr-unique outcome"
  branch_exists "$repo" "$branch" || fail "post-pr-unique branch was deleted despite unique commit"
  assert_exists "$wt"
  assert_exists "$marker"
  [[ "$(jq -r '.classification' "$marker")" == "retain_unpublished" ]] \
    || fail "post-pr-unique marker classification mismatch"
  [[ "$(jq -r '.verificationReason' "$marker")" == "unique_local_patch" ]] \
    || fail "post-pr-unique marker should report unique_local_patch, got: $(jq -r '.verificationReason' "$marker")"
}

case_squash_content_equivalent_without_change_identity_retained() {
  local repo branch wt head_at_pr fixture out merge_sha
  repo="$(setup_repo content-equivalent)"
  branch="task/content-equivalent"
  wt="$tmp/content-equivalent/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "featureA.txt" "featureA"
  head_at_pr="$(git -C "$wt" rev-parse HEAD)"
  commit_in_worktree "$wt" "featureB.txt" "featureB"

  # The squash includes both task files and an unrelated base-only file. Its
  # patch ID cannot match the post-PR task commit, but merging the retained
  # branch into the base contributes no file content.
  cp "$wt/featureA.txt" "$repo/featureA.txt"
  cp "$wt/featureB.txt" "$repo/featureB.txt"
  printf 'base-only\n' > "$repo/base-only.txt"
  git -C "$repo" add featureA.txt featureB.txt base-only.txt
  git -C "$repo" commit -m "combined squash delivery" >/dev/null
  merge_sha="$(git -C "$repo" rev-parse HEAD)"
  git -C "$repo" push origin auto/integration >/dev/null 2>&1
  fixture="$tmp/content-equivalent/pr.json"
  jq -cn --arg headOid "$head_at_pr" --arg mergeSha "$merge_sha" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-09-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/fixture",
      baseRefName: "auto/integration", mergeCommit: {oid: $mergeSha}}' > "$fixture"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-9003 4242 "$fixture")"
  assert_contains "$out" "outcome=retain_unpublished" "content-equivalent outcome"
  branch_exists "$repo" "$branch" || fail "content-equivalent branch removed without change-identity proof"
  assert_exists "$wt"
}

case_orphan_generated_markers_with_merged_pr_deleted() {
  local repo branch wt head fixture out
  repo="$(setup_squash_delivery orphan-delivered)"
  branch="task/orphan-delivered"
  wt="$tmp/orphan-delivered/wt"
  head="$(git -C "$wt" rev-parse HEAD)"
  git -C "$repo" worktree remove --force "$wt"
  wt="$tmp/orphan-delivered/orphan-delivered"
  mkdir -p "$wt/features/orphan-delivered"
  printf 'done\n' > "$wt/features/orphan-delivered/.needs-attention"
  printf '{}\n' > "$wt/features/orphan-delivered/.terminal-history.jsonl"
  : > "$wt/features/orphan-delivered/.ready-bypass-warned"
  fixture="$tmp/orphan-delivered/pr.json"
  record_pr_fixture "$fixture" MERGED 2026-09-04T12:00:00Z "$head" auto/integration

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-9004 4242 "$fixture")"
  assert_contains "$out" "outcome=safe_terminal_pr_head" "orphan-delivered outcome"
  branch_exists "$repo" "$branch" && fail "delivered orphan branch was retained"
  assert_absent "$wt"
}

# Assertion 4: the read-only classifier delegates to the destructive path in
# WAVEMILL_CLASSIFY_ONLY=1 mode. Both must agree on classification for the same
# input, and the classifier must not touch state.
case_classifier_parity_read_only_matches_destructive() {
  local repo branch wt out classify_out classify_json destructive_class
  repo="$(setup_repo classify-parity)"
  branch="task/classify-parity"
  wt="$tmp/classify-parity/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "feature"

  # Snapshot .wavemill/incidents dir contents before the classify call.
  local before_incidents=""
  [[ -d "$repo/.wavemill/incidents" ]] && before_incidents="$(find "$repo/.wavemill/incidents" -type f 2>/dev/null | sort)"

  classify_out="$(REPO_DIR="$repo" WT="$wt" BRANCH="$branch" HELPER_FILE="$helper_file" bash -lc '
    set -euo pipefail
    source "$HELPER_FILE"
    log() { true; }
    log_warn() { true; }
    _with_timeout() { shift; "$@"; }
    set +e
    wavemill_classify_task_cleanup "$WT" "$BRANCH" auto/integration classify
    printf "rc=%s\n" "$?"
    printf "outcome=%s\n" "${WAVEMILL_CLEANUP_OUTCOME:-}"
  ')"
  classify_json="$(printf '%s\n' "$classify_out" | head -1)"
  [[ -n "$classify_json" ]] || fail "classifier produced no JSON"

  # State must not have changed after read-only classification.
  local after_incidents=""
  [[ -d "$repo/.wavemill/incidents" ]] && after_incidents="$(find "$repo/.wavemill/incidents" -type f 2>/dev/null | sort)"
  [[ "$before_incidents" == "$after_incidents" ]] \
    || fail "classifier wrote to .wavemill/incidents (read-only violation)"

  # The classifier returns facts only; its internal destructive verdict is
  # deliberately absent from the JSON consumed by the TS decision.
  printf '%s' "$classify_json" | jq -e 'has("localHeadSha") and has("prState") and (has("classification") | not)' >/dev/null \
    || fail "classifier output was not evidence-only"
}

case_unpushed_commits_retained
case_pushed_unmerged_deleted
case_merged_deleted
case_long_branch_merged_deleted
case_pushed_then_local_commit_retained
case_stale_local_base_uses_origin_base
case_remote_verification_failure_preserved
case_no_new_commits_deleted
case_dirty_worktree_retained
case_observer_artifact_only_cleaned
case_observer_artifact_plus_user_file_retained
case_prompt_registry_untracked_cleaned
case_prompt_registry_tracked_modified_retained
case_prompt_registry_plus_user_file_retained
case_squash_pr_head_deleted
case_pr_head_mismatch_retained
case_pr_closed_unmerged_retained
case_pr_lookup_failure_retained
case_pr_base_mismatch_retained
case_pr_gate_disabled_retained
case_protected_branch_refused
case_branch_already_absent
case_unresolvable_base_preserved
case_all_sites_refactored
case_orphan_dir_no_git_metadata_retained
case_orphan_dir_with_user_file_retained
case_orphan_dir_wavemill_artifacts_removable
case_orphan_removal_refuses_outside_bounded_root
case_post_pr_patch_equivalent_retained
case_post_pr_unique_commit_retained
case_squash_content_equivalent_without_change_identity_retained
case_orphan_generated_markers_with_merged_pr_deleted
case_classifier_parity_read_only_matches_destructive

# HOK-3160 Class A: a tend-rebase scenario in which the merged PR head is
# still reachable (the local reflog carries it) and every local commit is
# patch-equivalent to a commit reachable from the PR head. The whole-branch
# cherry against origin/base finds nothing (squash merge collapsed the
# patches into one), but the direct cherry against pr_head_oid should find
# every commit as `-` and classify the branch safe_patch_equivalent_pr.
case_tend_rebased_delivered_pr_head_cherry() {
  local repo branch wt out decision origin
  local original_head rebased_head fixture squash_tree squash_commit origin_base_after_unrelated
  repo="$(setup_repo tend-rebased)"
  branch="task/tend-rebased"
  wt="$tmp/tend-rebased/wt"
  origin="$tmp/tend-rebased/origin.git"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "featureA.txt" "featureA"
  commit_in_worktree "$wt" "featureB.txt" "featureB"
  commit_in_worktree "$wt" "featureC.txt" "featureC"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  original_head="$(git -C "$wt" rev-parse HEAD)"

  # Move origin/auto/integration forward with unrelated content BEFORE the
  # squash lands. Rebasing onto this new tip produces fresh commit SHAs
  # whose patches are still patch-equivalent to the pre-rebase A, B, C.
  printf 'unrelated\n' > "$repo/unrelated.txt"
  git -C "$repo" add unrelated.txt
  git -C "$repo" commit -m "unrelated base work" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1
  git -C "$wt" fetch origin auto/integration >/dev/null 2>&1

  # Keep the original PR head reachable locally; without a ref it would be
  # garbage-collected before cleanup runs.
  git -C "$wt" update-ref "refs/pr-heads/${branch}" "$original_head"

  # Rebase: the three commits replay cleanly on top of unrelated.txt with
  # new SHAs. Each patch (add featureA, add featureB, add featureC) is still
  # the same relative diff.
  git -C "$wt" rebase origin/auto/integration >/dev/null 2>&1
  rebased_head="$(git -C "$wt" rev-parse HEAD)"
  [[ "$original_head" != "$rebased_head" ]] || fail "tend-rebase fixture did not change the head"

  # Now land the squash merge: origin/auto/integration gets a single commit
  # with the full A+B+C tree. Base-vs-branch cherry can no longer prove
  # delivery because the squash's patch ID is distinct from each rebased
  # commit's patch ID. The PR-head cherry (HOK-3160) is the only proof.
  origin_base_after_unrelated="$(git -C "$repo" rev-parse auto/integration)"
  squash_tree="$(git -C "$wt" rev-parse "${rebased_head}^{tree}")"
  squash_commit="$(git -C "$repo" commit-tree "$squash_tree" -p "$origin_base_after_unrelated" -m "feature (squash)")"
  git -C "$repo" push origin "$squash_commit:refs/heads/auto/integration" >/dev/null 2>&1
  git -C "$origin" update-ref -d "refs/heads/$branch"
  git -C "$wt" fetch origin >/dev/null 2>&1

  fixture="$tmp/tend-rebased/pr.json"
  jq -cn --arg headOid "$original_head" --arg mergeSha "$squash_commit" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-10-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/tend-rebased",
      baseRefName: "auto/integration", mergeCommit: {oid: $mergeSha}}' > "$fixture"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-3160 4242 "$fixture")"
  decision="$(decision_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "tend-rebased return"
  # Either the content-equivalence check or the HOK-3160 PR-head cherry
  # proves delivery; both are correct outcomes for a tend-rebased merged PR.
  # retain_unpublished / retain_unverifiable must never appear here.
  [[ "$out" == *"outcome=safe_patch_equivalent_pr"* \
    || "$out" == *"outcome=safe_content_equivalent_pr"* ]] \
    || fail "tend-rebased must classify safe (patch-equivalent or content-equivalent); got: $out"
  [[ "$out" != *"outcome=retain_unpublished"* ]] \
    || fail "tend-rebased must not retain as retain_unpublished: $out"
  branch_exists "$repo" "$branch" && fail "tend-rebased branch was retained despite delivery proof"
  assert_absent "$wt"
  assert_exists "$decision"
  local tend_class
  tend_class="$(jq -r '.classification' "$decision")"
  [[ "$tend_class" == "safe_patch_equivalent_pr" || "$tend_class" == "safe_content_equivalent_pr" ]] \
    || fail "tend-rebased decision classification must be safe, got: $tend_class"
}

# HOK-3160 Class A fallback: a tend-rebased case where content-equivalence
# does NOT apply (the squash-merged content differs from the current base
# tree because of unrelated work landed afterwards), but the local commits
# are still patch-equivalent to the PR head.  The PR-head cherry is the
# only remaining proof of delivery.
case_tend_rebased_pr_head_cherry_only() {
  local repo branch wt out decision
  local original_head rebased_head fixture squash_tree squash_commit origin_base
  repo="$(setup_repo tend-rebased-cherry-only)"
  branch="task/tend-rebased-cherry-only"
  wt="$tmp/tend-rebased-cherry-only/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "featureA.txt" "featureA"
  commit_in_worktree "$wt" "featureB.txt" "featureB"
  commit_in_worktree "$wt" "featureC.txt" "featureC"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  original_head="$(git -C "$wt" rev-parse HEAD)"

  # Base moves forward with unrelated work before the squash.
  printf 'unrelated\n' > "$repo/unrelated.txt"
  git -C "$repo" add unrelated.txt
  git -C "$repo" commit -m "unrelated base work" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1
  git -C "$wt" fetch origin auto/integration >/dev/null 2>&1

  # Keep the original PR head reachable locally.
  git -C "$wt" update-ref "refs/pr-heads/${branch}" "$original_head"

  # Rebase: new SHAs with the same per-commit patches.
  git -C "$wt" rebase origin/auto/integration >/dev/null 2>&1
  rebased_head="$(git -C "$wt" rev-parse HEAD)"
  [[ "$original_head" != "$rebased_head" ]] || fail "tend-rebase fixture did not change the head"

  # Squash the delivered content onto base AND land additional unrelated
  # work on top so merge-tree(base, task) differs from base's own tree.
  origin_base="$(git -C "$repo" rev-parse auto/integration)"
  squash_tree="$(git -C "$wt" rev-parse "${rebased_head}^{tree}")"
  squash_commit="$(git -C "$repo" commit-tree "$squash_tree" -p "$origin_base" -m "feature (squash)")"
  git -C "$repo" push origin "$squash_commit:refs/heads/auto/integration" >/dev/null 2>&1
  # Land another unrelated commit on top of the squash so base's tree
  # includes a file the task branch does not.
  printf 'base-only\n' > "$repo/base-only.txt"
  git -C "$repo" fetch origin auto/integration >/dev/null 2>&1
  git -C "$repo" checkout -q auto/integration
  git -C "$repo" reset --hard origin/auto/integration >/dev/null 2>&1
  git -C "$repo" add base-only.txt
  git -C "$repo" commit -m "base-only follow-up" >/dev/null
  git -C "$repo" push origin auto/integration >/dev/null 2>&1
  git -C "$wt" fetch origin auto/integration >/dev/null 2>&1

  fixture="$tmp/tend-rebased-cherry-only/pr.json"
  jq -cn --arg headOid "$original_head" --arg mergeSha "$squash_commit" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-10-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/tend-rebased-cherry-only",
      baseRefName: "auto/integration", mergeCommit: {oid: $mergeSha}}' > "$fixture"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-3160 4242 "$fixture")"
  decision="$(decision_path "$repo" "$branch")"
  assert_contains "$out" "rc=0" "tend-rebased-cherry-only return"
  # Either content-equivalent or the HOK-3160 PR-head cherry proves delivery
  # for a rebased merged PR; both are acceptable safe classifications.
  # retain_unpublished / retain_unverifiable would be a regression.
  [[ "$out" == *"outcome=safe_patch_equivalent_pr"* \
    || "$out" == *"outcome=safe_content_equivalent_pr"* ]] \
    || fail "tend-rebased-cherry-only must classify safe (patch- or content-equivalent); got: $out"
  [[ "$out" != *"retain_unpublished"* ]] \
    || fail "tend-rebased-cherry-only must not retain as retain_unpublished: $out"
  branch_exists "$repo" "$branch" && fail "tend-rebased-cherry-only branch was retained"
  assert_absent "$wt"
}

# HOK-3160 Class B: a worktree whose only dirt is a tool-written audit JSON
# must not retain. The filter must drop `?? .wavemill/audits/*.json` lines
# before the dirty check runs.
case_wavemill_audit_only_cleaned() {
  local repo branch wt out
  repo="$(setup_repo wavemill-audit)"
  branch="task/wavemill-audit"
  wt="$tmp/wavemill-audit/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  mkdir -p "$wt/.wavemill/audits"
  printf '{"drift":true}\n' > "$wt/.wavemill/audits/openrouter-alias-drift.json"
  printf '{"ok":true}\n' > "$wt/.wavemill/audits/launch-priority-coverage.json"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=0" "wavemill-audit return"
  branch_exists "$repo" "$branch" && fail "wavemill-audit branch was retained despite tool-only dirt"
  assert_absent "$wt"
}

# HOK-3160 Class B: the audit allowlist is narrow. A real user file alongside
# the audit JSONs still retains.
case_wavemill_audit_plus_user_file_retained() {
  local repo branch wt out
  repo="$(setup_repo wavemill-audit-dirty)"
  branch="task/wavemill-audit-dirty"
  wt="$tmp/wavemill-audit-dirty/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  mkdir -p "$wt/.wavemill/audits"
  printf '{"drift":true}\n' > "$wt/.wavemill/audits/openrouter-alias-drift.json"
  printf 'user notes\n' > "$wt/notes.md"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=10" "wavemill-audit-dirty return"
  assert_contains "$out" "outcome=retain_dirty" "wavemill-audit-dirty outcome"
  assert_exists "$wt/notes.md"
}

# HOK-3503/HOK-3475 archive-then-discard: untracked evidence is hidden from
# the dirty decision, so a terminal reap must archive it through the shared
# inventory, discard only verified bytes, and then remove the worktree.
seed_task_evidence() {
  local wt="$1"
  mkdir -p "$wt/features/wt"
  printf '# plan\n' > "$wt/features/wt/plan.md"
  printf '{"stage":"review","status":"completed"}\n' > "$wt/features/wt/.review-result.json"
  printf '{}\n' > "$wt/features/wt/.terminal-history.jsonl"
}

case_terminal_evidence_archived_then_discarded() {
  local repo branch wt out archive
  repo="$(setup_repo evidence-archived)"
  branch="task/evidence-archived"
  wt="$tmp/evidence-archived/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  seed_task_evidence "$wt"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-9503)"
  archive="$repo/.wavemill/evals/artifacts/HOK-9503"
  assert_contains "$out" "rc=0" "evidence-archived return"
  branch_exists "$repo" "$branch" && fail "evidence-archived branch was retained"
  assert_absent "$wt"
  cmp -s <(printf '# plan\n') "$archive/plan.md" || fail "plan.md was not archived before discard"
  [[ -f "$archive/.review-result.json" && -f "$archive/.terminal-history.jsonl" ]] \
    || fail "stage evidence was not archived before discard"
  [[ "$(jq -r '[.artifacts[].name] | index("plan.md") != null' "$archive/.evidence-inventory.json")" == "true" ]] \
    || fail "evidence inventory does not record plan.md"
}

case_terminal_evidence_archive_failure_retains() {
  local repo branch wt out
  repo="$(setup_repo evidence-archive-fails)"
  branch="task/evidence-archive-fails"
  wt="$tmp/evidence-archive-fails/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  seed_task_evidence "$wt"
  mkdir -p "$wt/.wavemill"
  printf '{"title":"finding"}\n' > "$wt/.wavemill/observer-findings.jsonl"
  # The archive root cannot be created, so the capture fails.
  mkdir -p "$repo/.wavemill/evals"
  printf 'not a directory\n' > "$repo/.wavemill/evals/artifacts"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-9504 2>/dev/null)"
  assert_contains "$out" "rc=20" "evidence-archive-fails return"
  assert_contains "$out" "outcome=operation_failed" "evidence-archive-fails outcome"
  assert_contains "$out" "Could not archive task evidence" "evidence-archive-fails warning"
  branch_exists "$repo" "$branch" || fail "evidence-archive-fails branch was deleted"
  assert_exists "$wt/features/wt/plan.md"
  assert_exists "$wt/features/wt/.review-result.json"
  assert_exists "$wt/features/wt/.terminal-history.jsonl"
  # Nothing is discarded when the archive fails, not even runtime output.
  assert_exists "$wt/.wavemill/observer-findings.jsonl"
}

case_live_task_evidence_untouched() {
  local repo branch wt out
  repo="$(setup_repo evidence-live)"
  branch="task/evidence-live"
  wt="$tmp/evidence-live/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "feature.txt" "in-flight work"
  seed_task_evidence "$wt"

  out="$(run_helper "$repo" "$wt" "$branch" auto/integration test HOK-9505)"
  assert_contains "$out" "rc=10" "evidence-live return"
  assert_contains "$out" "outcome=retain_unpublished" "evidence-live outcome"
  assert_exists "$wt/features/wt/plan.md"
  assert_exists "$wt/features/wt/.review-result.json"
  assert_exists "$wt/features/wt/.terminal-history.jsonl"
  assert_absent "$repo/.wavemill/evals/artifacts/HOK-9505"
}

# HOK-3503 replay: exercise the recorded terminal-cleanup residue through the
# real linked-worktree reaper, not merely the generic incident observation loop.
case_hok3503_task_size_estimate_replay_reaped() {
  local repo branch wt out fixture row
  fixture="$REPO_ROOT/tests/fixtures/incident-replay/real/hok3503-task-size-estimates-retain-dirty.json"
  row="$(jq -r '.initialState.worktreeFiles[".wavemill/task-size-estimates.jsonl"]' "$fixture")"
  repo="$(setup_repo hok3503-task-size-replay)"
  branch="task/hok3503-task-size-replay"
  wt="$tmp/hok3503-task-size-replay/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  mkdir -p "$wt/.wavemill"
  printf '%s' "$row" > "$wt/.wavemill/task-size-estimates.jsonl"

  out="$(run_helper "$repo" "$wt" "$branch")"
  assert_contains "$out" "rc=0" "HOK-3503 replay return"
  branch_exists "$repo" "$branch" && fail "HOK-3503 replay branch was retained"
  assert_absent "$wt"
  cmp -s <(printf '%s' "$row") "$repo/.wavemill/task-size-estimates.jsonl" \
    || fail "HOK-3503 replay telemetry was not migrated to milled repo"
}

# The monitor consumer reaches this classifier with an archive-and-reap
# verdict; the TypeScript terminal-inbox executor (`wavemill cleanup <issue>
# --execute`) reaches it as an operator inbox cleanup with a plain reap
# verdict. Both must push the unique head to origin before deleting it.
case_terminal_merged_unique_commit_archived_to_ref() {
  local mode="${1:-monitor}" name repo branch wt origin head_at_pr squash_commit local_head fixture out archive_ref
  name="terminal-merged-unique-ref-${mode}"
  repo="$(setup_squash_delivery "$name")"
  branch="task/$name"
  wt="$tmp/$name/wt"
  origin="$tmp/$name/origin.git"
  head_at_pr="$(git -C "$wt" rev-parse HEAD)"
  squash_commit="$(git -C "$repo" rev-parse auto/integration)"
  commit_in_worktree "$wt" "terminal-unique.txt" "terminal unique work"
  local_head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/$name/pr.json"
  jq -cn --arg headOid "$head_at_pr" --arg mergeSha "$squash_commit" \
    '{number: 4242, state: "MERGED", mergedAt: "2026-09-04T12:00:00Z",
      headRefOid: $headOid, headRefName: "task/fixture",
      baseRefName: "auto/integration", mergeCommit: {oid: $mergeSha}}' > "$fixture"

  if [[ "$mode" == "inbox" ]]; then
    out="$(TERMINAL_INBOX_CLEANUP=1 CLEANUP_DECISION_ACTION=reap run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636" "4242" "$fixture")"
  else
    out="$(CLEANUP_DECISION_ACTION=archive-and-reap run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636" "4242" "$fixture")"
  fi
  archive_ref="refs/archive/wavemill/HOK-3636-${local_head:0:8}"
  assert_contains "$out" "rc=0" "terminal merged unique archive-ref return"
  assert_contains "$out" "outcome=safe_terminal_pr_head" "terminal merged unique archive-ref outcome"
  [[ "$(git --git-dir "$origin" rev-parse --verify "$archive_ref")" == "$local_head" ]] \
    || fail "terminal merged unique local head was not preserved at $archive_ref"
  branch_exists "$repo" "$branch" && fail "terminal merged unique branch was not removed after archive-ref push"
  assert_absent "$wt"
}

case_terminal_decision_authorizes_solo_closed_pr_reap() {
  local repo branch wt head fixture out
  repo="$(setup_repo terminal-solo-closed-pr-reap)"
  branch="task/terminal-solo-closed-pr-reap"
  wt="$tmp/terminal-solo-closed-pr-reap/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "published.txt" "published solo task work"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/terminal-solo-closed-pr-reap/pr.json"
  jq -cn --arg headOid "$head" '{number: 3636, state: "CLOSED", mergedAt: null,
    headRefOid: $headOid, headRefName: "task/terminal-solo-closed-pr-reap",
    baseRefName: "auto/integration"}' > "$fixture"

  out="$(CLEANUP_DECISION_ACTION=reap run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636" "3636" "$fixture" "1")"
  assert_contains "$out" "rc=0" "terminal solo closed PR reap return"
  assert_contains "$out" "outcome=safe_abandoned_closed_loser" "terminal solo closed PR outcome"
  branch_exists "$repo" "$branch" && fail "terminal solo closed PR branch was retained"
  assert_absent "$wt"
}

case_terminal_decision_retires_published_closed_pair_arm() {
  local repo branch wt head fixture out
  repo="$(setup_repo terminal-closed-pair-arm)"
  branch="task/terminal-closed-pair-arm"
  wt="$tmp/terminal-closed-pair-arm/wt"
  add_task_worktree "$repo" "$branch" "$wt"
  commit_in_worktree "$wt" "published.txt" "published losing arm work"
  git -C "$wt" push -u origin "$branch" >/dev/null 2>&1
  head="$(git -C "$wt" rev-parse HEAD)"
  fixture="$tmp/terminal-closed-pair-arm/pr.json"
  jq -cn --arg headOid "$head" '{number: 3637, state: "CLOSED", mergedAt: null,
    headRefOid: $headOid, headRefName: "task/terminal-closed-pair-arm",
    baseRefName: "auto/integration"}' > "$fixture"

  # Without a release decision or abandon, a closed challenge arm is retained.
  out="$(run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636_c" "3637" "$fixture" "1")"
  assert_contains "$out" "outcome=retain_closed_unmerged" "closed pair arm without a release decision is retained"
  branch_exists "$repo" "$branch" || fail "closed pair arm branch was removed without a release decision"

  # An unpublished head on top of the closed PR is never released, even with
  # an archive-and-reap decision and abandon authority.
  local published_head="$head"
  commit_in_worktree "$wt" "unpublished.txt" "unpublished losing arm work"
  out="$(WAVEMILL_CLEANUP_ABANDON_ISSUE=HOK-3636_c CLEANUP_DECISION_ACTION=archive-and-reap run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636_c" "3637" "$fixture" "1")"
  assert_contains "$out" "outcome=retain_closed_unmerged" "closed pair arm with unpublished head is retained"
  branch_exists "$repo" "$branch" || fail "closed pair arm unpublished head was removed"
  [[ -d "$wt" ]] || fail "closed pair arm worktree was removed"

  # With its head recoverably published, the release decision (which verified
  # the merged sibling) retires the losing arm unattended.
  git -C "$wt" reset -q --hard "$published_head"
  out="$(CLEANUP_DECISION_ACTION=reap run_helper "$repo" "$wt" "$branch" "auto/integration" "test" "HOK-3636_c" "3637" "$fixture" "1")"
  assert_contains "$out" "outcome=safe_abandoned_closed_loser" "published closed pair arm is retired by the release decision"
  assert_absent "$wt"
}

case_tend_rebased_delivered_pr_head_cherry
case_tend_rebased_pr_head_cherry_only
case_terminal_evidence_archived_then_discarded
case_terminal_evidence_archive_failure_retains
case_live_task_evidence_untouched
case_terminal_merged_unique_commit_archived_to_ref monitor
case_terminal_merged_unique_commit_archived_to_ref inbox
case_terminal_decision_authorizes_solo_closed_pr_reap
case_terminal_decision_retires_published_closed_pair_arm
case_wavemill_audit_only_cleaned
case_wavemill_audit_plus_user_file_retained
case_hok3503_task_size_estimate_replay_reaped

echo "safe-branch-cleanup test passed"
